import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { resetSharedTokenCacheForTest } from "../../core/connectors/issue-deck/shared-tokens.ts";
import { listPendingWorkRecordsTool } from "./work-pending.ts";

const originalFetch = globalThis.fetch;
const ENV = {
  AIDE_DAYSPAN_URL: "http://dayspan.test",
  AIDE_DAYSPAN_TOKEN: "read-token",
  AIDE_DAYSPAN_TARGET_EMAIL: "user@example.com",
};

let requests: { url: string; method: string; authorization: string; email: string }[] = [];

function respondWith(status: number, body: unknown): void {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(ENV.AIDE_DAYSPAN_URL)) return new Response("{}", { status: 404 });
    const headers = init?.headers as Record<string, string>;
    requests.push({ url, method: init?.method ?? "GET", authorization: headers["authorization"]!, email: headers["x-target-email"]! });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

async function run() {
  const result = await listPendingWorkRecordsTool.handler({}, { sessionId: null });
  return { isError: result.isError, body: JSON.parse(result.content[0]!.text) as Record<string, unknown> };
}

const SAMPLE = {
  timeZone: "Asia/Tokyo",
  today: "2026-12-12",
  records: [
    { id: "abc", kind: "business_trip", startDate: "2026-12-01", endDate: "2026-12-02", todos: ["pre_apply", "post_register"], path: "/work?month=2026-12" },
  ],
};

describe("list_pending_work_records", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    requests = [];
    resetSharedTokenCacheForTest();
    for (const [k, v] of Object.entries(ENV)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const k of Object.keys(ENV)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("読み取りscope work:read だけを要求する", () => {
    assert.deepEqual(listPendingWorkRecordsTool.requiredScopes, ["work:read"]);
  });

  it("YoteiFlowの未申請の記録を、読み取り鍵のGETでそのまま返す", async () => {
    respondWith(200, SAMPLE);
    const { isError, body } = await run();
    assert.equal(isError, false);
    assert.equal(body["ok"], true);
    assert.deepEqual(body["records"], SAMPLE.records);
    assert.equal(body["today"], "2026-12-12");
    assert.deepEqual(requests, [
      { url: "http://dayspan.test/api/internal/work/pending", method: "GET", authorization: "Bearer read-token", email: "user@example.com" },
    ]);
  });

  it("未申請が無いときだけ、エラーでない空の records を返す", async () => {
    respondWith(200, { ...SAMPLE, records: [] });
    const { isError, body } = await run();
    assert.equal(isError, false);
    assert.deepEqual(body["records"], []);
  });

  it("YoteiFlowが取得に失敗（502）したら、空の結果ではなく isError のエラーを返す", async () => {
    respondWith(502, { error: "work_unavailable" });
    const { isError, body } = await run();
    assert.equal(isError, true);
    assert.equal(body["ok"], false);
    assert.equal(body["kind"], "upstream_unavailable");
    assert.ok(!("records" in body));
    assert.match(String(body["next"]), /未申請なし/);
  });

  it("勤務記録DB未設定（409）・認証拒否（401）・未デプロイ（404）をそれぞれ区別して失敗にする", async () => {
    for (const [status, payload, kind] of [
      [409, { error: "work_database_not_configured" }, "not_configured"],
      [401, { error: "unauthorized" }, "unauthorized"],
      [404, "", "unavailable"],
      [500, { error: "x" }, "failed"],
    ] as const) {
      respondWith(status, payload);
      const { isError, body } = await run();
      assert.equal(isError, true, String(status));
      assert.equal(body["kind"], kind, String(status));
    }
  });

  it("届かない・形が違う応答は失敗にし、空とみなさない", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed http://secret.internal");
    }) as typeof fetch;
    let r = await run();
    assert.equal(r.isError, true);
    assert.equal(r.body["kind"], "failed");
    assert.ok(!JSON.stringify(r.body).includes("secret.internal"));

    respondWith(200, { timeZone: "Asia/Tokyo", today: "2026-12-12" });
    r = await run();
    assert.equal(r.isError, true);
    assert.ok(!("records" in r.body));
  });

  it("鍵・対象メールが無ければ、何も送らずエラーで返す", async () => {
    delete process.env["AIDE_DAYSPAN_TOKEN"];
    respondWith(200, SAMPLE);
    const { isError, body } = await run();
    assert.equal(isError, true);
    assert.equal(body["kind"], "not_configured");
    assert.equal(requests.length, 0);
  });
});
