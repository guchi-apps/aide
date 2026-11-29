import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { resetSharedTokenCacheForTest } from "../../core/connectors/issue-deck/shared-tokens.ts";
import type { Tool } from "../types.ts";
import {
  activityRecordsTool,
  activityStatusTool,
  startActivityTool,
  stopActivityTool,
  updateActivityRecordTool,
  updateRunningActivityTool,
} from "./activities.ts";

const originalFetch = globalThis.fetch;
const ENV = {
  AIDE_DAYSPAN_URL: "http://dayspan.test",
  AIDE_DAYSPAN_TOKEN: "read-token",
  AIDE_DAYSPAN_WRITE_TOKEN: "write-token",
  AIDE_DAYSPAN_TARGET_EMAIL: "user@example.com",
};

interface Sent {
  url: string;
  method: string;
  authorization: string;
  body: unknown;
  idempotencyKey?: string;
}

let sent: Sent[] = [];

function respondWith(status: number, body: unknown): void {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    // 共有トークンAPIは使わず、環境変数のフォールバックで確かめる。
    if (!url.startsWith(ENV.AIDE_DAYSPAN_URL)) return new Response("{}", { status: 404 });
    const key = (init?.headers as Record<string, string>)["idempotency-key"];
    sent.push({
      ...(key ? { idempotencyKey: key } : {}),
      url,
      method: init?.method ?? "GET",
      authorization: (init?.headers as Record<string, string>)["authorization"]!,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

async function run(tool: Tool, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await tool.handler(args, { sessionId: null });
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

const EXPECTED = { expectedTitle: "読書", expectedStartedAt: "2026-11-29T09:00:12.000Z" };

const IDLE = { expectedTitle: null, expectedStartedAt: null };
const KEY = "start-key-0001";
const START = { title: "散歩", ...EXPECTED, idempotencyKey: KEY };

beforeEach(() => {
  Object.assign(process.env, ENV);
  sent = [];
});

afterEach(() => {
  for (const key of Object.keys(ENV)) delete process.env[key];
  globalThis.fetch = originalFetch;
  resetSharedTokenCacheForTest();
});

describe("活動記録の読み取り", () => {
  it("状態と一覧は読み取り鍵でGETする", async () => {
    respondWith(200, { running: null });
    assert.equal((await run(activityStatusTool))["ok"], true);
    await run(activityRecordsTool, { from: "2026-11-01", to: "2026-11-07" });
    assert.deepEqual(
      sent.map((s) => [s.method, s.url, s.authorization]),
      [
        ["GET", "http://dayspan.test/api/internal/activities", "Bearer read-token"],
        ["GET", "http://dayspan.test/api/internal/activities/records?from=2026-11-01&to=2026-11-07", "Bearer read-token"],
      ],
    );
  });

  it("本文の無い404は、APIが無い版として unavailable にする", async () => {
    respondWith(404, "<html></html>");
    assert.equal((await run(activityStatusTool))["kind"], "unavailable");
  });
});

describe("活動記録の書き込み", () => {
  it("開始・停止・開始時刻の修正・記録の修正を、書込鍵で契約どおりに送る", async () => {
    respondWith(200, {});
    await run(startActivityTool, { presetId: "p1", startedAt: "2026-11-29T18:00", ...IDLE, idempotencyKey: KEY });
    await run(stopActivityTool, EXPECTED);
    await run(updateRunningActivityTool, { ...EXPECTED, startedAt: "2026-11-29T17:30" });
    await run(updateActivityRecordTool, { recordId: "ev1", calendarId: "cal", expectedTitle: "読書", end: "2026-11-29T19:00" });

    assert.ok(sent.every((s) => s.authorization === "Bearer write-token"));
    assert.deepEqual(
      sent.map((s) => [s.method, s.url.replace("http://dayspan.test/api/internal/activities", ""), s.body]),
      [
        ["POST", "/start", { presetId: "p1", startedAt: "2026-11-29T18:00", ...IDLE }],
        ["POST", "/stop", EXPECTED],
        ["PATCH", "/running", { ...EXPECTED, startedAt: "2026-11-29T17:30" }],
        ["PATCH", "/records/ev1", { calendarId: "cal", expectedTitle: "読書", end: "2026-11-29T19:00" }],
      ],
    );
  });

  it("形が違う入力と dryRun は何も送らない", async () => {
    respondWith(200, {});
    const invalid: [Tool, Record<string, unknown>][] = [
      [startActivityTool, {}],
      [startActivityTool, { title: "読書", presetId: "p1" }],
      [startActivityTool, { title: "読書", startedAt: "2026-11-29T18:00:00+09:00" }],
      // 前提の状態は省略も片方だけの null も不可。キーも必須。
      [startActivityTool, { title: "読書", idempotencyKey: KEY }],
      [startActivityTool, { title: "読書", expectedTitle: null, idempotencyKey: KEY }],
      [startActivityTool, { title: "読書", ...EXPECTED, expectedStartedAt: null, idempotencyKey: KEY }],
      [startActivityTool, { title: "読書", ...IDLE }],
      [startActivityTool, { title: "読書", ...IDLE, idempotencyKey: "has space key" }],
      [stopActivityTool, { expectedTitle: "読書" }],
      [updateRunningActivityTool, EXPECTED],
      [updateActivityRecordTool, { recordId: "ev1", calendarId: "cal", expectedTitle: "読書" }],
      [updateActivityRecordTool, { recordId: "../x", calendarId: "cal", expectedTitle: "読書", title: "散歩" }],
    ];
    for (const [tool, args] of invalid) assert.equal((await run(tool, args))["kind"], "invalid", JSON.stringify(args));
    assert.equal((await run(stopActivityTool, { ...EXPECTED, dryRun: true }))["dryRun"], true);
    assert.equal(sent.length, 0);
  });

  it("開始の再試行は同じキーと同じ本文を送り、再送の結果だと伝える", async () => {
    respondWith(502, {});
    const first = await run(startActivityTool, START);
    assert.equal(first["kind"], "result_unknown");
    assert.match(String(first["next"]), /同じ idempotencyKey/);
    respondWith(200, { status: "started", saved: null, replayed: true });
    const second = await run(startActivityTool, START);
    assert.match(String(second["next"]), /何も実行していません/);
    assert.deepEqual(sent.map((s) => s.idempotencyKey), [KEY, KEY]);
    assert.deepEqual(sent[0]!.body, sent[1]!.body);
    assert.deepEqual(sent[0]!.body, { title: "散歩", ...EXPECTED });
  });

  it("要確認の結果不明は、同じキーで再送させず状態の確認と新しいキーを案内する", async () => {
    respondWith(502, {
      error: "result_unknown",
      executed: "unknown",
      retryWithSameKey: false,
      reconciliationRequired: true,
      message: "実行し直していません。",
    });
    const result = await run(startActivityTool, START);
    assert.equal(result["kind"], "result_unknown");
    assert.equal(result["executed"], "unknown");
    assert.equal(result["retryWithSameKey"], false);
    assert.equal(result["reconciliationRequired"], true);
    const next = String(result["next"]);
    assert.match(next, /同じ idempotencyKey で呼び直さないでください/);
    assert.match(next, /get_activity_status/);
    assert.match(next, /新しい idempotencyKey/);
    assert.match(next, /expectedTitle・expectedStartedAt/);
    assert.doesNotMatch(next, /新しいキーで呼び直さないでください/);
  });

  it("実行中の再送は、何も変えていないと案内しない", async () => {
    respondWith(409, { error: "operation_in_progress", retryAfterSeconds: 5 });
    const result = await run(startActivityTool, START);
    assert.equal(result["kind"], "in_progress");
    assert.equal(result["executed"], "unknown");
    assert.equal(result["retryAfterSeconds"], 5);
    assert.doesNotMatch(String(result["next"]), /何も変えていません/);
  });

  it("record_changed で saved があれば、前の記録の保存を伝える", async () => {
    const saved = { start: "2026-11-29T09:00:12.000Z", end: "2026-11-29T10:00:00.000Z" };
    respondWith(409, { error: "record_changed", running: null, saved, replayed: false });
    const result = await run(startActivityTool, START);
    assert.deepEqual(result["saved"], saved);
    assert.match(String(result["next"]), /前の記録は予定として保存されました/);
    assert.doesNotMatch(String(result["next"]), /何も変えていません/);

    respondWith(409, { error: "record_changed", running: null, saved: null, replayed: false });
    assert.doesNotMatch(String((await run(startActivityTool, START))["next"]), /保存されました/);

    respondWith(409, { error: "idempotency_key_reused" });
    assert.match(String((await run(startActivityTool, START))["next"]), /違う内容/);
  });

  it("食い違いは conflict として現在の項目名を返す", async () => {
    respondWith(409, { error: "title_mismatch", currentTitle: "散歩" });
    const result = await run(updateActivityRecordTool, { recordId: "ev1", calendarId: "cal", expectedTitle: "読書", title: "勉強" });
    assert.equal(result["kind"], "conflict");
    assert.equal(result["currentTitle"], "散歩");
  });

  it("5xxの書き込みは結果不明にする", async () => {
    respondWith(502, {});
    const result = await run(stopActivityTool, EXPECTED);
    assert.equal(result["kind"], "result_unknown");
    assert.equal(result["executed"], "unknown");
  });

  it("鍵が無ければ何も送らない", async () => {
    respondWith(200, {});
    delete process.env["AIDE_DAYSPAN_WRITE_TOKEN"];
    assert.equal((await run(stopActivityTool, EXPECTED))["ok"], false);
    assert.equal(sent.length, 0);
  });
});
