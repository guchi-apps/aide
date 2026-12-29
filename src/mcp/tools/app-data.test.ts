import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { capItems, parseCatalog, readAppDataApps, type AppDataApp } from "../../core/connectors/app-data/index.ts";
import type { ToolResult } from "../types.ts";
import { createAppDataTools } from "./app-data.ts";

const APP: AppDataApp = { name: "car-care", baseUrl: "https://car.example.test", tokenName: "TEST_TOKEN" };
const TOKEN = "test-token";
const ctx = { sessionId: null };

/** 架空のアプリ。目録は引数で差し替えられ、取得は受け取った本文を記録する。 */
function fakeApp(catalog: () => unknown, query: (body: Record<string, unknown>) => Response | unknown) {
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.equal((init?.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`);
    const path = url.replace(APP.baseUrl, "");
    if (path === "/api/aide-data/catalog") {
      calls.push({ path });
      return Response.json(catalog());
    }
    if (path === "/api/aide-data/query") {
      assert.equal(init?.method, "POST");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ path, body });
      const out = query(body);
      return out instanceof Response ? out : Response.json(out);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const VEHICLES = {
  name: "vehicles",
  description: "登録している車両",
  params: [{ name: "active", type: "boolean", description: "使用中だけ", required: false }],
  fields: [
    { name: "name", description: "車両名" },
    { name: "inspectionExpiry", description: "車検期限" },
  ],
};
const FUEL_LOGS = {
  name: "fuel-logs",
  description: "給油記録",
  params: [
    { name: "from", type: "date", description: "この日以降", required: false },
    { name: "vehicle", type: "string", description: "車両名", required: true },
  ],
  fields: [{ name: "date", description: "給油日" }],
};

function tools(fake: ReturnType<typeof fakeApp>, apps: AppDataApp[] = [APP]) {
  return createAppDataTools({ apps: () => apps, fetchImpl: fake.fetchImpl, getToken: async () => TOKEN, forgetToken: () => {} });
}

function body(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

describe("目録と取得の中継（#1023）", () => {
  it("どちらの道具も読み取り専用のscope data:read を要求する", () => {
    const { listDataSourcesTool, queryDataTool } = tools(fakeApp(() => ({}), () => ({})));
    assert.deepEqual(listDataSourcesTool.requiredScopes, ["data:read"]);
    assert.deepEqual(queryDataTool.requiredScopes, ["data:read"]);
  });

  it("目録に情報を1種類足すと、AIDEのコードを変えずに目録と取得へ現れる", async () => {
    let sources: unknown[] = [VEHICLES];
    const fake = fakeApp(() => ({ version: 1, sources }), () => ({ items: [{ date: "2026-12-01" }], hasMore: false }));
    let now = 0;
    const t = createAppDataTools({ apps: () => [APP], fetchImpl: fake.fetchImpl, getToken: async () => TOKEN, forgetToken: () => {}, now: () => now });

    const before = body(await t.listDataSourcesTool.handler({}, ctx));
    assert.deepEqual((before["apps"] as { sources: { name: string }[] }[])[0]!.sources.map((s) => s.name), ["vehicles"]);

    sources = [VEHICLES, FUEL_LOGS];
    now += 60_000; // 目録の短い記憶が切れたあと
    const after = body(await t.listDataSourcesTool.handler({}, ctx));
    assert.deepEqual((after["apps"] as { sources: { name: string }[] }[])[0]!.sources.map((s) => s.name), ["vehicles", "fuel-logs"]);

    const result = await t.queryDataTool.handler({ app: "car-care", source: "fuel-logs", params: { vehicle: "ミニバン" } }, ctx);
    assert.equal(result.isError, false);
    assert.deepEqual(body(result)["items"], [{ date: "2026-12-01" }]);
  });

  it("条件と件数をアプリへ渡し、目録の fields にある項目だけを返す", async () => {
    const fake = fakeApp(
      () => ({ version: 1, sources: [VEHICLES] }),
      () => ({ items: [{ name: "ミニバン", inspectionExpiry: "2027-05-01", licensePlate: "出さない項目" }], hasMore: false }),
    );
    const result = await tools(fake).queryDataTool.handler({ app: "car-care", source: "vehicles", params: { active: true }, limit: 5 }, ctx);
    assert.equal(result.isError, false);
    assert.deepEqual(body(result), {
      ok: true,
      app: "car-care",
      source: "vehicles",
      count: 1,
      items: [{ name: "ミニバン", inspectionExpiry: "2027-05-01" }],
      hasMore: false,
    });
    assert.deepEqual(fake.calls.at(-1)?.body, { source: "vehicles", params: { active: true }, limit: 5 });
  });

  it("0件は ok: true の空配列で、失敗とは区別する", async () => {
    const empty = fakeApp(() => ({ version: 1, sources: [VEHICLES] }), () => ({ items: [], hasMore: false }));
    const ok = await tools(empty).queryDataTool.handler({ app: "car-care", source: "vehicles" }, ctx);
    assert.equal(ok.isError, false);
    assert.equal(body(ok)["count"], 0);

    const broken = fakeApp(() => ({ version: 1, sources: [VEHICLES] }), () => new Response("boom", { status: 500 }));
    const ng = await tools(broken).queryDataTool.handler({ app: "car-care", source: "vehicles" }, ctx);
    assert.equal(ng.isError, true);
    assert.equal(body(ng)["kind"], "upstream_error");
    assert.equal("items" in body(ng), false);
  });

  it("目録に無い情報・条件・接続されていないアプリは、アプリへ取得を送らずに断る", async () => {
    const fake = fakeApp(() => ({ version: 1, sources: [VEHICLES, FUEL_LOGS] }), () => assert.fail("取得を送ってはいけない"));
    const { queryDataTool } = tools(fake);
    const cases: [Record<string, unknown>, string][] = [
      [{ app: "car-care", source: "users" }, "unknown_source"],
      [{ app: "car-care", source: "vehicles", params: { userId: "x" } }, "invalid_params"],
      [{ app: "car-care", source: "vehicles", params: { active: "yes" } }, "invalid_params"],
      [{ app: "car-care", source: "fuel-logs", params: {} }, "invalid_params"],
      [{ app: "car-care", source: "fuel-logs", params: { vehicle: "a", from: "12/01" } }, "invalid_params"],
      [{ app: "car-care", source: "vehicles", limit: 51 }, "invalid_params"],
      [{ app: "other", source: "vehicles" }, "unknown_app"],
    ];
    for (const [args, kind] of cases) {
      const result = await queryDataTool.handler(args, ctx);
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.equal(body(result)["kind"], kind, JSON.stringify(args));
    }
    assert.equal(fake.calls.some((c) => c.path === "/api/aide-data/query"), false);
  });

  it("件数の上限を超えた分は落として hasMore を立てる", async () => {
    const fake = fakeApp(
      () => ({ version: 1, sources: [VEHICLES] }),
      () => ({ items: Array.from({ length: 5 }, (_, i) => ({ name: `車${i}` })), hasMore: false }),
    );
    const result = body(await tools(fake).queryDataTool.handler({ app: "car-care", source: "vehicles", limit: 2 }, ctx));
    assert.equal(result["count"], 2);
    assert.equal(result["hasMore"], true);
  });

  it("camelCase の条件名を持つ目録も受ける（情報名は小文字のまま）", () => {
    const source = {
      name: "filament_spools",
      description: "在庫",
      params: [{ name: "includeArchived", type: "boolean" }],
      fields: [{ name: "name" }],
    };
    assert.equal(parseCatalog({ version: 1, sources: [source] })?.sources[0]?.params[0]?.name, "includeArchived");
    assert.equal(parseCatalog({ version: 1, sources: [{ ...source, name: "filamentSpools" }] }), null);
  });

  it("文字数の上限に収まる先頭だけを残す", () => {
    const items = Array.from({ length: 3 }, () => ({ text: "あ".repeat(10) }));
    const capped = capItems(items, 50); // 1件は21文字＋区切り。3件目で上限を超える
    assert.equal(capped.items.length, 2);
    assert.equal(capped.capped, true);
  });

  it("認証の拒否・契約外の目録・未設定を、それぞれ失敗として返す", async () => {
    const denied = createAppDataTools({
      apps: () => [APP],
      fetchImpl: (async () => new Response("", { status: 401 })) as typeof fetch,
      getToken: async () => TOKEN,
      forgetToken: () => {},
    });
    const r1 = await denied.queryDataTool.handler({ app: "car-care", source: "vehicles" }, ctx);
    assert.equal(body(r1)["kind"], "unauthorized");

    const malformed = fakeApp(() => ({ sources: [VEHICLES] }), () => ({}));
    const r2 = await tools(malformed).queryDataTool.handler({ app: "car-care", source: "vehicles" }, ctx);
    assert.equal(body(r2)["kind"], "bad_response");

    const r3 = await tools(malformed, []).listDataSourcesTool.handler({}, ctx);
    assert.equal(r3.isError, true);
    assert.equal(body(r3)["kind"], "not_configured");

    const noToken = createAppDataTools({ apps: () => [APP], fetchImpl: malformed.fetchImpl, getToken: async () => null, forgetToken: () => {} });
    const r4 = await noToken.queryDataTool.handler({ app: "car-care", source: "vehicles" }, ctx);
    assert.equal(body(r4)["kind"], "not_configured");
  });

  it("目録を取れなかったアプリがあっても、他のアプリの目録は返す", async () => {
    const other: AppDataApp = { name: "other", baseUrl: "https://other.example.test", tokenName: "T" };
    const fake = fakeApp(() => ({ version: 1, sources: [VEHICLES] }), () => ({}));
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith(other.baseUrl) ? new Response("", { status: 503 }) : fake.fetchImpl(input, init)) as typeof fetch;
    const t = createAppDataTools({ apps: () => [APP, other], fetchImpl, getToken: async () => TOKEN, forgetToken: () => {} });
    const result = await t.listDataSourcesTool.handler({}, ctx);
    assert.equal(result.isError, false);
    const apps = body(result)["apps"] as { app: string; ok: boolean; kind?: string }[];
    assert.deepEqual(apps.map((a) => [a.app, a.ok, a.kind ?? null]), [["car-care", true, null], ["other", false, "upstream_error"]]);
  });

  it("接続先の設定を読む（書き損じた行は捨てる）", () => {
    assert.deepEqual(readAppDataApps(" car-care|https://car.example.test/|CAR_TOKEN , broken|ftp://x|T, bad, "), [
      { name: "car-care", baseUrl: "https://car.example.test", tokenName: "CAR_TOKEN" },
    ]);
    assert.deepEqual(readAppDataApps(""), []);
  });
});
