import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// 本番のキャッシュを汚さないよう、読み込み前に置き場を一時ディレクトリへ差し替える。
// CACHE_DIR はモジュール読み込み時に確定するため、import より前に設定する必要がある。
const cacheDir = await mkdtemp(join(tmpdir(), "aide-ingest-test-"));
process.env["AIDE_CACHE_DIR"] = cacheDir;
const { handleIngest } = await import("./ingest.ts");
const { readCache } = await import("../core/cache/store.ts");
const { jobRecordKey } = await import("../worker/record.ts");

const SECRET = "test-only-ingest-secret";

interface Captured {
  status: number;
  body: string;
}

/** `writeHead` / `end` だけを記録する最小のスタブ。 */
function fakeRes(): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, body: "" };
  const res = {
    writeHead(status: number) {
      captured.status = status;
      return res;
    },
    end(body?: string) {
      captured.body = body ?? "";
      return res;
    },
  };
  return { res: res as unknown as ServerResponse, captured };
}

/** 受け口はボディを非同期イテレータとして読むため、そこだけ本物に合わせる。 */
function fakeReq(body: string, authorization: string | null): IncomingMessage {
  const headers: Record<string, string> = {};
  if (authorization !== null) headers["authorization"] = authorization;
  return {
    method: "POST",
    headers,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body, "utf8");
    },
  } as unknown as IncomingMessage;
}

async function post(key: string, body: unknown, authorization = `Bearer ${SECRET}`): Promise<Captured> {
  const { res, captured } = fakeRes();
  await handleIngest(fakeReq(JSON.stringify(body), authorization), res, key);
  return captured;
}

process.env["AIDE_INGEST_SECRET"] = SECRET;

after(async () => {
  delete process.env["AIDE_INGEST_SECRET"];
  await rm(cacheDir, { recursive: true, force: true });
});

describe("worker からの取り込み", () => {
  it("Zaim残高・保有銘柄の巡回結果を受け入れてキャッシュへ書く", async () => {
    const { ZAIM_CACHE_KEY } = await import("../worker/jobs/zaim-sync.ts");
    const captured = await post(ZAIM_CACHE_KEY, { source: "zaim", data: { balances: [] } });

    assert.equal(captured.status, 200);
    const cached = await readCache<{ balances: unknown[] }>(ZAIM_CACHE_KEY);
    assert.deepEqual(cached?.data, { balances: [] });
  });

  // ALLOWED_KEYS にキーが無く、送信のたびに404になっていた（#272。#108と同じ形）。
  it("Zaim家計簿明細一覧の巡回結果を受け入れてキャッシュへ書く", async () => {
    const { ZAIM_MONEY_CACHE_KEY } = await import("../worker/jobs/zaim-money-sync.ts");
    const list = { month: "202609", entries: [] };

    const captured = await post(ZAIM_MONEY_CACHE_KEY, { source: "zaim-money", data: list });

    assert.equal(captured.status, 200);
    const cached = await readCache<typeof list>(ZAIM_MONEY_CACHE_KEY);
    assert.deepEqual(cached?.data, list);
  });

  // 記録もworkerから同じ経路で届く。ここで弾くと本番の /status が永久に「記録なし」になる（#89）。
  it("ジョブの実行記録を受け入れてキャッシュへ書く", async () => {
    const key = jobRecordKey("weather-sync");
    const record = { job: "weather-sync", ok: true, startedAt: "2026-08-18T14:35:08.000Z", seconds: 12.9, message: "取得した", host: "subpc" };

    const captured = await post(key, { source: "worker", data: record });

    assert.equal(captured.status, 200);
    const cached = await readCache<typeof record>(key);
    assert.deepEqual(cached?.data, record);
  });

  it("カタログにある全ジョブの記録キーを受け入れる", async () => {
    const { JOB_CATALOG } = await import("../worker/jobs/catalog.ts");

    for (const job of JOB_CATALOG) {
      const captured = await post(jobRecordKey(job.name), { source: "worker", data: { job: job.name } });
      assert.equal(captured.status, 200, `${job.name} の記録が受け入れられていない`);
    }
  });

  // 天気予報のキーが漏れていて、送信のたびに404になっていた（#108）。
  it("天気予報を受け入れてキャッシュへ書く", async () => {
    const { WEATHER_CACHE_KEY } = await import("../worker/jobs/weather-sync.ts");
    const forecast = { days: [{ date: "2026-08-19", summary: "晴れ" }] };

    const captured = await post(WEATHER_CACHE_KEY, { source: "open-meteo", data: forecast });

    assert.equal(captured.status, 200);
    const cached = await readCache<typeof forecast>(WEATHER_CACHE_KEY);
    assert.deepEqual(cached?.data, forecast);
  });

  // 同じ取りこぼし（#108）を繰り返さないよう、キーを足したジョブごとにここへ1件足す。
  it("Claude Code のセッション一覧を受け入れてキャッシュへ書く", async () => {
    const { CLAUDE_SESSIONS_CACHE_KEY } = await import("../worker/jobs/claude-sessions-sync.ts");
    const snapshot = {
      hostname: "subpc",
      collectedAt: "2026-08-20T12:00:00.000Z",
      sessions: [],
      unreadable: 0,
    };

    const captured = await post(CLAUDE_SESSIONS_CACHE_KEY, { source: "claude-code", data: snapshot });

    assert.equal(captured.status, 200);
    const cached = await readCache<typeof snapshot>(CLAUDE_SESSIONS_CACHE_KEY);
    assert.deepEqual(cached?.data, snapshot);
  });

  /**
   * 個別のテスト（上記）はジョブを追加した人がここへも1件足すこと前提で、足し忘れると
   * 検出できない。今回の漏れ（#272）もまさにその足し忘れで起きた。
   *
   * `worker/jobs/*.ts` が export する `*_CACHE_KEY` を実行時に集めて全件POSTする形にし、
   * ジョブ側にキー定数さえ足せば、ALLOWED_KEYSへの追加漏れをこのテスト1件で拾えるようにする
   * （#272の計画レビュー指摘）。
   */
  it("workerジョブが export する *_CACHE_KEY を漏れなく受け入れる", async () => {
    const jobsDir = fileURLToPath(new URL("../worker/jobs/", import.meta.url));
    const files = (await readdir(jobsDir)).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "catalog.ts",
    );

    let checkedKeys = 0;
    for (const file of files) {
      const mod: Record<string, unknown> = await import(`../worker/jobs/${file}`);
      for (const [name, value] of Object.entries(mod)) {
        if (!name.endsWith("_CACHE_KEY") || typeof value !== "string") continue;
        checkedKeys++;
        const captured = await post(value, { source: "worker", data: { probe: true } });
        assert.equal(captured.status, 200, `${file} の ${name}（${value}）がALLOWED_KEYSに無い`);
      }
    }
    // 検出ロジック自体が壊れて0件チェックのまま緑になる事故を防ぐ。
    assert.ok(checkedKeys > 0, "CACHE_KEYをexportするジョブが1件も見つからなかった");
  });

  it("商品内訳の手動再取得の結果（zaim-money-detail-<取引id>）は受け入れ、形の違うキーは弾く（#600）", async () => {
    const accepted = await post("zaim-money-detail-9001", { source: "zaim-receipt-detail", data: { fetchedAt: "x" } });
    assert.equal(accepted.status, 200);
    assert.ok(await readCache("zaim-money-detail-9001"));

    for (const key of ["zaim-money-detail-", "zaim-money-detail-0", "zaim-money-detail-abc", "zaim-money-detail-1-2"]) {
      assert.equal((await post(key, { source: "x", data: {} })).status, 404, key);
    }
  });

  it("未知のキーは404で弾く", async () => {
    const captured = await post("unknown-key", { source: "worker", data: {} });

    assert.equal(captured.status, 404);
    assert.equal(await readCache("unknown-key"), null);
  });

  it("JSONがオブジェクトでない本文（null・配列・文字列）は例外にせず400で弾く", async () => {
    for (const body of [null, [1], "text"]) {
      const captured = await post("zaim-snapshot", body);
      assert.equal(captured.status, 400, `${JSON.stringify(body)} は400になるべき`);
    }
  });

  it("シークレットが違えば401で弾く", async () => {
    const captured = await post("zaim-snapshot", { source: "zaim", data: { balances: [1] } }, "Bearer wrong");

    assert.equal(captured.status, 401);
  });
});
