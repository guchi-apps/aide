import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { resetSharedTokenCacheForTest } from "../../core/connectors/issue-deck/shared-tokens.ts";
import type { ToolResult } from "../types.ts";
import {
  appendEventNoteTool,
  appendTravelNoteTool,
  getEventNoteTool,
  replaceEventNoteTool,
  replaceTravelNoteTool,
} from "./notes.ts";
import { updateEventTool } from "./update-event.ts";

const CTX = { sessionId: null };
const originalFetch = globalThis.fetch;
const EVENT = { eventId: "abc123", calendarId: "primary" };

function parse(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

interface Seen { url: string; method: string; body: unknown }

function stub(status: number, body: unknown): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    // 共有トークンの問い合わせは数えない。
    if (String(url).includes("/api/internal/")) {
      seen.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body as string) : undefined });
    }
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return seen;
}

beforeEach(() => {
  process.env["AIDE_DAYSPAN_WRITE_TOKEN"] = "write-secret";
  process.env["AIDE_DAYSPAN_TARGET_EMAIL"] = "me@example.com";
});

afterEach(() => {
  delete process.env["AIDE_DAYSPAN_WRITE_TOKEN"];
  delete process.env["AIDE_DAYSPAN_TARGET_EMAIL"];
  globalThis.fetch = originalFetch;
  resetSharedTokenCacheForTest();
});

describe("予定のメモ", () => {
  it("追記は appendDescription で送り、直前の内容を返す", async () => {
    const seen = stub(200, { id: "abc123", description: "a\nb", previousDescription: "a" });
    const p = parse(await appendEventNoteTool.handler({ ...EVENT, text: " b " }, CTX));
    assert.deepEqual(seen[0]!.body, { calendarId: "primary", appendDescription: "b" });
    assert.equal(p["note"], "a\nb");
    assert.equal(p["previousNote"], "a");
  });

  it("置き換えは description で送り、空文字で消せる", async () => {
    const seen = stub(200, { id: "abc123", description: "", previousDescription: "a" });
    const p = parse(await replaceEventNoteTool.handler({ ...EVENT, text: "" }, CTX));
    assert.deepEqual(seen[0]!.body, { calendarId: "primary", description: "" });
    assert.equal(p["ok"], true);
  });

  it("空の追記と dryRun は送らない", async () => {
    const seen = stub(200, {});
    assert.equal(parse(await appendEventNoteTool.handler({ ...EVENT, text: " " }, CTX))["kind"], "invalid");
    assert.equal(parse(await appendEventNoteTool.handler({ ...EVENT, text: "b", dryRun: true }, CTX))["dryRun"], true);
    assert.equal(seen.length, 0);
  });

  it("結果が分からない失敗は、読み直してからの再送を案内する", async () => {
    stub(502, {});
    const p = parse(await appendEventNoteTool.handler({ ...EVENT, text: "b" }, CTX));
    assert.equal(p["executed"], "unknown");
    assert.match(String(p["next"]), /get_event_note/);
  });

  it("全文を切り詰めずに読む", async () => {
    const long = "あ".repeat(1000);
    const seen = stub(200, { id: "abc123", title: "出張", description: long });
    const p = parse(await getEventNoteTool.handler(EVENT, CTX));
    assert.equal(seen[0]!.method, "GET");
    assert.match(seen[0]!.url, /\/events\/abc123\?calendarId=primary$/);
    assert.equal(p["note"], long);
  });

  it("update_event はメモを受けず、何も送らない", async () => {
    const seen = stub(200, {});
    const p = parse(await updateEventTool.handler({ ...EVENT, title: "x", description: "y" }, CTX));
    assert.equal(p["kind"], "invalid");
    assert.match(String(p["reason"]), /append_event_note/);
    assert.equal(seen.length, 0);
  });
});

describe("移動のメモ", () => {
  it("追記は appendNote、置き換えは note で送る", async () => {
    const seen = stub(200, { id: "t1", note: "b", previousNote: "", googleExport: { status: "skipped" } });
    const p = parse(await appendTravelNoteTool.handler({ travelId: "t1", text: "b" }, CTX));
    await replaceTravelNoteTool.handler({ travelId: "t1", text: "" }, CTX);
    assert.deepEqual(seen.map((s) => [s.method, s.body]), [
      ["PATCH", { appendNote: "b" }],
      ["PATCH", { note: "" }],
    ]);
    assert.equal(p["previousNote"], "");
  });

  it("同時の書き換えは conflict、通信の失敗は結果不明にする", async () => {
    stub(409, { error: "travel_changed" });
    assert.equal(parse(await appendTravelNoteTool.handler({ travelId: "t1", text: "b" }, CTX))["kind"], "conflict");
    stub(502, {});
    const p = parse(await appendTravelNoteTool.handler({ travelId: "t1", text: "b" }, CTX));
    assert.equal(p["executed"], "unknown");
    assert.match(String(p["next"]), /get_travel/);
  });

  it("長すぎる内容は送らない", async () => {
    const seen = stub(200, {});
    const p = parse(await replaceTravelNoteTool.handler({ travelId: "t1", text: "あ".repeat(2001) }, CTX));
    assert.equal(p["kind"], "invalid");
    assert.equal(seen.length, 0);
  });

  it("書き込みの道具は travel:write を要る", () => {
    for (const tool of [appendTravelNoteTool, replaceTravelNoteTool]) {
      assert.deepEqual(tool.requiredScopes, ["travel:write"]);
    }
  });
});
