import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, beforeEach, describe, it } from "node:test";
import { resetRateLimits } from "../auth/ratelimit.ts";
import { createKakitoriUsageStore, type KakitoriUsageStore } from "../core/ai-usage/kakitori.ts";
import { resetSharedTokenCacheForTest } from "../core/connectors/issue-deck/shared-tokens.ts";
import { handleKakitoriUsage } from "./kakitori-usage.ts";

// 日本時間では 2026-11-10 の 08:00（UTCでは前日）。
const NOW = new Date("2026-11-09T23:00:00Z");
const SEND = "send-token-for-test";
const READ = "read-token-for-test";
const ENV_NAMES = ["AIDE_KAKITORI_USAGE_TOKEN", "AIDE_OPS_DASHBOARD_TOKEN", "SHARED_TOKEN_API_SECRET"] as const;
const original = ENV_NAMES.map((name) => [name, process.env[name]] as const);

const record = (date: string, calls: number, model = "claude-test-1") => ({
  date,
  model,
  calls,
  inputTokens: calls * 100,
  outputTokens: calls * 10,
});

let store: KakitoriUsageStore;

async function call(method: string, token: string | null, body?: unknown, type = "application/json") {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), {
    method,
    url: "/api/ai-usage/kakitori",
    headers: { "content-type": type, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;
  const out = { status: 0, body: "" };
  const res = {
    headersSent: false,
    writeHead(status: number) {
      out.status = status;
      return res;
    },
    end(chunk?: string) {
      out.body = chunk ?? "";
    },
  };
  await handleKakitoriUsage(req, res as unknown as ServerResponse, { store, now: () => NOW, failureDelayMs: 0 });
  return { status: out.status, json: JSON.parse(out.body) as Record<string, unknown> };
}

describe("/api/ai-usage/kakitori", () => {
  beforeEach(async () => {
    process.env["AIDE_KAKITORI_USAGE_TOKEN"] = SEND;
    process.env["AIDE_OPS_DASHBOARD_TOKEN"] = READ;
    delete process.env["SHARED_TOKEN_API_SECRET"];
    resetSharedTokenCacheForTest();
    resetRateLimits();
    store = createKakitoriUsageStore(join(await mkdtemp(join(tmpdir(), "aide-kakitori-")), "u.json"));
  });
  after(() => {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("記録が無ければ features は空", async () => {
    assert.deepEqual(await call("GET", READ), { status: 200, json: { features: [] } });
  });

  it("同じ日付・モデルは上書きし、当日分と7日分を返す", async () => {
    const first = [record("2026-11-10", 2), record("2026-11-04", 3), record("2026-11-03", 50)];
    assert.equal((await call("POST", SEND, { records: first })).status, 200);
    await call("POST", SEND, { records: [record("2026-11-10", 5)] });
    await call("POST", SEND, { records: [record("2026-11-10", 5)] });
    const totals = (calls: number) => ({
      calls,
      inputTokens: calls * 100,
      outputTokens: calls * 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    assert.deepEqual((await call("GET", READ)).json, {
      features: [{ label: "文の整形", model: "claude-test-1", last24h: totals(5), last7d: totals(8) }],
    });
  });

  it("保存期間を過ぎた記録は残さない", async () => {
    await call("POST", SEND, { records: [record("2026-09-01", 1), record("2026-11-10", 1)] });
    assert.deepEqual((await store.list()).map((r) => r.date), ["2026-11-10"]);
  });

  it("送信と読み取りのトークンは入れ替えて使えない", async () => {
    assert.equal((await call("POST", READ, { records: [] })).status, 401);
    assert.equal((await call("GET", SEND)).status, 401);
    assert.equal((await call("GET", null)).status, 401);
  });

  it("トークンが未設定なら503", async () => {
    delete process.env["AIDE_KAKITORI_USAGE_TOKEN"];
    delete process.env["AIDE_OPS_DASHBOARD_TOKEN"];
    assert.equal((await call("POST", SEND, { records: [] })).status, 503);
    assert.equal((await call("GET", READ)).status, 503);
  });

  it("決めた項目以外や不正な値は受け付けず、何も保存しない", async () => {
    const ok = record("2026-11-10", 1);
    const bad: unknown[] = [
      { records: [ok], device: "x" },
      { records: [{ ...ok, text: "本文" }] },
      { records: [ok, { ...ok, model: "文が入る" }] },
      { records: [{ ...ok, date: "2026-02-30" }] },
      { records: [{ ...ok, date: "2026-11-12" }] },
      { records: [{ ...ok, calls: -1 }] },
      { records: [{ ...ok, inputTokens: 1.5 }] },
      [ok],
      "{",
    ];
    for (const body of bad) assert.equal((await call("POST", SEND, body)).status, 400, JSON.stringify(body));
    assert.equal((await call("POST", SEND, { records: [ok] }, "text/plain")).status, 415);
    assert.equal((await call("POST", SEND, "x".repeat(70_000))).status, 413);
    assert.deepEqual(await store.list(), []);
  });

  it("GET・POST以外は405", async () => {
    assert.equal((await call("DELETE", READ)).status, 405);
  });
});
