import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { seedAssetManagerTokens } from "../../core/connectors/asset-manager/test-support.ts";
import type { ToolResult } from "../types.ts";
import { buildDonationPayload, createFurusatoDonationTool, donationSourceKey, getFurusatoStatusTool } from "./furusato.ts";

const SECRET = "test-asset-manager-secret";
const BASE = "https://asset.example.test";

function parsed(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const QUOTA = { available: true, limit: 120000, donated: 50000, remaining: 70000, excess: 0, status: "estimate", isWithholdingConfirmed: false, isLimitOverridden: false };
const EXISTING = { id: "d1", donatedAt: "2026-05-01", municipality: "北海道紋別市", amount: 30000, returnItem: null, category: null, portalSite: null, receiveFrom: null, receiveTo: null, oneStopStatus: "notApplied", certificateStatus: "notReceived", memo: null };

function yearBody(donations: unknown[], quota = QUOTA) {
  return { status: "ok", year: 2026, quota, summary: { donationCount: donations.length }, donations };
}

describe("ふるさと納税（#987）", () => {
  beforeEach(async () => {
    process.env["AIDE_ASSET_MANAGER_URL"] = BASE;
    await seedAssetManagerTokens(SECRET);
  });
  afterEach(() => mock.restoreAll());

  describe("get_furusato_status", () => {
    it("年を指定して Asset Manager の応答をそのまま返す", async () => {
      const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
        assert.equal(String(input), `${BASE}/api/furusato?year=2025`);
        assert.equal(init?.method, "GET");
        assert.equal((init?.headers as Record<string, string>).Authorization, `Bearer ${SECRET}`);
        return json(yearBody([EXISTING]));
      });
      const result = await getFurusatoStatusTool.handler({ year: 2025 }, { sessionId: null });
      assert.equal(result.isError, false);
      assert.deepEqual(parsed(result)["quota"], QUOTA);
      assert.equal(fetchMock.mock.callCount(), 1);
    });

    it("年を省略すると year を付けない（今年は Asset Manager が決める）", async () => {
      mock.method(globalThis, "fetch", async (input: string | URL) => {
        assert.equal(String(input), `${BASE}/api/furusato`);
        return json(yearBody([]));
      });
      await getFurusatoStatusTool.handler({}, { sessionId: null });
    });

    it("不正な年は送らない", async () => {
      const fetchMock = mock.method(globalThis, "fetch", async () => json({}));
      const result = await getFurusatoStatusTool.handler({ year: 26 }, { sessionId: null });
      assert.equal(parsed(result)["status"], "error");
      assert.equal(fetchMock.mock.callCount(), 0);
    });

    it("401 は isError にする", async () => {
      mock.method(globalThis, "fetch", async () => json({ status: "error", reason: "Unauthorized" }, 401));
      const result = await getFurusatoStatusTool.handler({}, { sessionId: null });
      assert.equal(result.isError, true);
      assert.equal(parsed(result)["httpStatus"], 401);
    });
  });

  describe("buildDonationPayload", () => {
    it("必須項目と任意項目を整えて組み立てる", () => {
      assert.deepEqual(
        buildDonationPayload({ donatedAt: "2026-05-01", municipality: " 紋別市 ", amount: 10000, returnItem: "ホタテ", memo: "", receiveFrom: null }),
        { donatedAt: "2026-05-01", municipality: "紋別市", amount: 10000, returnItem: "ホタテ" },
      );
    });

    it("存在しない日付・0円・小数・状態の矛盾・受取予定の逆転を弾く", () => {
      const base = { donatedAt: "2026-05-01", municipality: "紋別市", amount: 10000 };
      assert.equal(typeof buildDonationPayload({ ...base, donatedAt: "2026-02-30" }), "string");
      assert.equal(typeof buildDonationPayload({ ...base, amount: 0 }), "string");
      assert.equal(typeof buildDonationPayload({ ...base, amount: 100.5 }), "string");
      assert.equal(typeof buildDonationPayload({ ...base, municipality: "  " }), "string");
      assert.equal(typeof buildDonationPayload({ ...base, oneStopStatus: "switchedToTaxReturn", certificateStatus: "notNeeded" }), "string");
      assert.equal(typeof buildDonationPayload({ ...base, receiveFrom: "2026-06-10", receiveTo: "2026-06-01" }), "string");
      assert.equal(typeof buildDonationPayload({ ...base, oneStopStatus: "done" }), "string");
    });
  });

  describe("create_furusato_donation", () => {
    const args = { donatedAt: "2026-06-01", municipality: "宮崎県都城市", amount: 20000, portalSite: "さとふる" };

    it("dryRun は何も送らない", async () => {
      const fetchMock = mock.method(globalThis, "fetch", async () => json({}));
      const result = await createFurusatoDonationTool.handler({ ...args, dryRun: true }, { sessionId: null });
      assert.deepEqual(parsed(result), { status: "dryRun", applied: false, payload: { ...args, sourceKey: donationSourceKey(args, 1) } });
      assert.equal(fetchMock.mock.callCount(), 0);
    });

    it("重複を確かめてから登録し、登録後の残り枠を添える", async () => {
      const calls: string[] = [];
      mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
        calls.push(`${init?.method} ${String(input)}`);
        if (init?.method === "POST") {
          assert.deepEqual(JSON.parse(String(init.body)), { ...args, sourceKey: donationSourceKey(args, 1) });
          return json({ status: "ok", donation: { ...EXISTING, id: "d2", ...args } }, 201);
        }
        return json(yearBody([EXISTING], calls.length > 1 ? { ...QUOTA, remaining: 50000 } : QUOTA));
      });
      const result = parsed(await createFurusatoDonationTool.handler(args, { sessionId: null }));
      assert.deepEqual(calls, [
        `GET ${BASE}/api/furusato?year=2026`,
        `POST ${BASE}/api/furusato/donations`,
        `GET ${BASE}/api/furusato?year=2026`,
      ]);
      assert.equal(result["status"], "ok");
      assert.equal(result["applied"], true);
      assert.equal((result["donation"] as { id: string }).id, "d2");
      assert.equal((result["quota"] as { remaining: number }).remaining, 50000);
    });

    it("受領日・自治体・金額が同じ寄付があれば登録しない", async () => {
      const fetchMock = mock.method(globalThis, "fetch", async () =>
        json(yearBody([{ ...EXISTING, donatedAt: "2026-06-01", municipality: "宮崎県 都城市", amount: 20000 }])),
      );
      const result = parsed(await createFurusatoDonationTool.handler(args, { sessionId: null }));
      assert.equal(result["status"], "duplicateCandidates");
      assert.equal(result["applied"], false);
      assert.equal(result["nextOccurrence"], 2);
      assert.equal(fetchMock.mock.callCount(), 1);
    });

    it("allowDuplicate なら確認を飛ばして登録する", async () => {
      const methods: string[] = [];
      mock.method(globalThis, "fetch", async (_input: string | URL, init?: RequestInit) => {
        methods.push(String(init?.method));
        return init?.method === "POST" ? json({ status: "ok", donation: EXISTING }, 201) : json(yearBody([EXISTING]));
      });
      const result = parsed(await createFurusatoDonationTool.handler({ ...args, allowDuplicate: true, occurrence: 2 }, { sessionId: null }));
      assert.deepEqual(methods, ["POST", "GET"]);
      assert.equal(result["applied"], true);
    });

    it("冪等キーは同じ寄付なら同じ、occurrence や内容が違えば別になる（#1006）", () => {
      const key = donationSourceKey(args, 1);
      assert.ok(key.length <= 191);
      assert.equal(donationSourceKey({ ...args, municipality: "宮崎県　都城市", returnItem: "牛肉" }, 1), key);
      assert.notEqual(donationSourceKey(args, 2), key);
      assert.notEqual(donationSourceKey({ ...args, amount: 20001 }, 1), key);
      assert.notEqual(donationSourceKey({ ...args, donatedAt: "2026-06-02" }, 1), key);
    });

    it("同じ allowDuplicate の呼び出しの再送は同じキーを送り、unchanged は新規登録と答えない（#1006）", async () => {
      const keys: unknown[] = [];
      mock.method(globalThis, "fetch", async (_input: string | URL, init?: RequestInit) => {
        if (init?.method !== "POST") return json(yearBody([EXISTING]));
        const { sourceKey } = JSON.parse(String(init.body)) as { sourceKey: string };
        const created = !keys.includes(sourceKey);
        keys.push(sourceKey);
        return json({ status: "ok", result: created ? "created" : "unchanged", donation: EXISTING }, created ? 201 : 200);
      });
      const call = { ...args, allowDuplicate: true, occurrence: 2 };
      const first = parsed(await createFurusatoDonationTool.handler(call, { sessionId: null }));
      const second = parsed(await createFurusatoDonationTool.handler(call, { sessionId: null }));
      assert.equal(keys[0], keys[1]);
      assert.equal(first["status"], "ok");
      assert.equal(first["applied"], true);
      assert.equal(second["status"], "unchanged");
      assert.equal(second["applied"], false);
      assert.equal((second["donation"] as { id: string }).id, "d1");
      assert.deepEqual(second["quota"], QUOTA);
    });

    it("allowDuplicate で occurrence が無い・不正な occurrence は何も送らない（#1006）", async () => {
      const fetchMock = mock.method(globalThis, "fetch", async () => json({}));
      for (const extra of [{ allowDuplicate: true }, { allowDuplicate: true, occurrence: 1 }, { occurrence: 0 }, { occurrence: 1.5 }]) {
        const result = parsed(await createFurusatoDonationTool.handler({ ...args, ...extra }, { sessionId: null }));
        assert.equal(result["status"], "error");
        assert.equal(result["applied"], false);
      }
      assert.equal(fetchMock.mock.callCount(), 0);
    });

    it("削除済みの寄付と同じキー（409）は、occurrence で登録し直す案内にする（#1006）", async () => {
      mock.method(globalThis, "fetch", async (_input: string | URL, init?: RequestInit) =>
        init?.method === "POST" ? json({ status: "error", reason: "別の sourceKey で送ってください" }, 409) : json(yearBody([])),
      );
      const result = await createFurusatoDonationTool.handler(args, { sessionId: null });
      assert.equal(result.isError, true);
      assert.equal(parsed(result)["applied"], false);
      assert.match(String(parsed(result)["reason"]), /occurrence/);
    });

    it("Asset Manager の入力エラー（400）は isError で理由を返す", async () => {
      mock.method(globalThis, "fetch", async (_input: string | URL, init?: RequestInit) =>
        init?.method === "POST" ? json({ status: "error", reason: "寄付額が大きすぎます" }, 400) : json(yearBody([])),
      );
      const result = await createFurusatoDonationTool.handler(args, { sessionId: null });
      assert.equal(result.isError, true);
      assert.equal(parsed(result)["reason"], "寄付額が大きすぎます");
    });

    for (const [label, post] of [
      ["タイムアウト", async () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }))],
      ["切断", async () => Promise.reject(new TypeError("fetch failed"))],
      ["502", async () => new Response("<html></html>", { status: 502 })],
      ["読めない2xx", async () => new Response("<html></html>", { status: 200 })],
    ] as const) {
      it(`POST が${label}なら、未登録と言い切らない`, async () => {
        mock.method(globalThis, "fetch", async (_input: string | URL, init?: RequestInit) =>
          init?.method === "POST" ? post() : json(yearBody([])),
        );
        const result = parsed(await createFurusatoDonationTool.handler(args, { sessionId: null }));
        assert.equal(result["status"], "unknown");
        assert.equal(result["applied"], null);
        assert.match(String(result["reason"]), /get_furusato_status/);
      });
    }

    it("503（切替前の受付拒否）は結果不明にしない", async () => {
      mock.method(globalThis, "fetch", async (_input: string | URL, init?: RequestInit) =>
        init?.method === "POST" ? json({ status: "error", reason: "準備中" }, 503) : json(yearBody([])),
      );
      const result = await createFurusatoDonationTool.handler(args, { sessionId: null });
      assert.equal(result.isError, true);
      assert.equal(parsed(result)["status"], "error");
    });

    it("登録後の残り枠が読めなくても、登録の成功は返す", async () => {
      let gets = 0;
      mock.method(globalThis, "fetch", async (_input: string | URL, init?: RequestInit) => {
        if (init?.method === "POST") return json({ status: "ok", donation: EXISTING }, 201);
        gets += 1;
        return gets === 1 ? json(yearBody([])) : json({ status: "error", reason: "boom" }, 500);
      });
      const result = parsed(await createFurusatoDonationTool.handler(args, { sessionId: null }));
      assert.equal(result["applied"], true);
      assert.equal(result["quota"], undefined);
      assert.equal(typeof result["quotaUnavailable"], "string");
    });
  });
});
