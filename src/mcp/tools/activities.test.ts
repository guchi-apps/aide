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
}

let sent: Sent[] = [];

function respondWith(status: number, body: unknown): void {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    // 共有トークンAPIは使わず、環境変数のフォールバックで確かめる。
    if (!url.startsWith(ENV.AIDE_DAYSPAN_URL)) return new Response("{}", { status: 404 });
    sent.push({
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
    await run(startActivityTool, { presetId: "p1", startedAt: "2026-11-29T18:00" });
    await run(stopActivityTool, EXPECTED);
    await run(updateRunningActivityTool, { ...EXPECTED, startedAt: "2026-11-29T17:30" });
    await run(updateActivityRecordTool, { recordId: "ev1", calendarId: "cal", expectedTitle: "読書", end: "2026-11-29T19:00" });

    assert.ok(sent.every((s) => s.authorization === "Bearer write-token"));
    assert.deepEqual(
      sent.map((s) => [s.method, s.url.replace("http://dayspan.test/api/internal/activities", ""), s.body]),
      [
        ["POST", "/start", { presetId: "p1", startedAt: "2026-11-29T18:00" }],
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
      [stopActivityTool, { expectedTitle: "読書" }],
      [updateRunningActivityTool, EXPECTED],
      [updateActivityRecordTool, { recordId: "ev1", calendarId: "cal", expectedTitle: "読書" }],
      [updateActivityRecordTool, { recordId: "../x", calendarId: "cal", expectedTitle: "読書", title: "散歩" }],
    ];
    for (const [tool, args] of invalid) assert.equal((await run(tool, args))["kind"], "invalid", JSON.stringify(args));
    assert.equal((await run(stopActivityTool, { ...EXPECTED, dryRun: true }))["dryRun"], true);
    assert.equal(sent.length, 0);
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
