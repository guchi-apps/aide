import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { SHOPPING_DATA_SOURCE_ID } from "../../core/connectors/notion/shopping.ts";
import type { Tool } from "../types.ts";
import { shoppingAddTool, shoppingDeleteTool, shoppingListTool, shoppingPurchasedTool, shoppingUpdateTool } from "./shopping.ts";

const ITEM_ID = "11111111-2222-3333-4444-555555555555";

function page(overrides: { name?: string; purchased?: boolean; wanted?: boolean; dataSource?: string; inTrash?: boolean } = {}) {
  return {
    id: ITEM_ID,
    parent: { type: "data_source_id", data_source_id: overrides.dataSource ?? SHOPPING_DATA_SOURCE_ID },
    in_trash: overrides.inTrash ?? false,
    properties: {
      項目: { title: [{ plain_text: overrides.name ?? "牛乳" }] },
      カテゴリ: { select: { name: "食品" } },
      優先度: { select: { name: "中" } },
      メモ: { rich_text: [{ plain_text: "2本" }] },
      購入済み: { checkbox: overrides.purchased ?? false },
      ほしい物: { checkbox: overrides.wanted ?? false },
    },
  };
}

interface Sent {
  method: string;
  path: string;
  body: any;
}

let sent: Sent[] = [];

/** Notionの代わりに応答する。実際のNotionへは出ない。 */
function notion(respond: (request: Sent) => { status?: number; body: unknown }) {
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const request = {
      method: init.method ?? "GET",
      path: url.replace("https://api.notion.com/v1", ""),
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
    sent.push(request);
    const { status = 200, body } = respond(request);
    return new Response(JSON.stringify(body), { status });
  });
}

async function run(tool: Tool, args: Record<string, unknown>): Promise<any> {
  const output = await tool.handler(args, { sessionId: null });
  return JSON.parse((output.content[0] as { text: string }).text);
}

const writes = () => sent.filter((request) => request.method === "PATCH" || request.path === "/pages");

beforeEach(() => {
  sent = [];
  process.env["AIDE_NOTION_SHOPPING_TOKEN"] = "test-token";
});
afterEach(() => {
  mock.restoreAll();
  delete process.env["AIDE_NOTION_SHOPPING_TOKEN"];
});

describe("買い物リストのMCPツール", () => {
  it("読み取りと書き込みでOAuth scopeを分け、対象DBを指定する引数を持たない", () => {
    assert.deepEqual(shoppingListTool.requiredScopes, ["shopping:read"]);
    assert.deepEqual(shoppingAddTool.requiredScopes, ["shopping:write"]);
    assert.deepEqual(shoppingPurchasedTool.requiredScopes, ["shopping:write"]);
    const names = [shoppingListTool, shoppingAddTool, shoppingPurchasedTool].map((tool) =>
      Object.keys(tool.inputSchema["properties"] as object),
    );
    assert.deepEqual(names, [[], ["name", "wanted", "category", "priority", "memo", "dryRun"], ["itemId", "purchased", "dryRun"]]);
    assert.deepEqual(shoppingAddTool.inputSchema["required"], ["name", "wanted"]);
    assert.deepEqual(shoppingUpdateTool.requiredScopes, ["shopping:write"]);
    assert.deepEqual(shoppingDeleteTool.requiredScopes, ["shopping:write"]);
    assert.deepEqual(Object.keys(shoppingUpdateTool.inputSchema["properties"] as object), ["itemId", "name", "wanted", "category", "priority", "memo", "dryRun"]);
    assert.deepEqual(Object.keys(shoppingDeleteTool.inputSchema["properties"] as object), ["itemId", "dryRun"]);
  });

  it("未設定ならNotionへ出ずに unavailable を返す", async () => {
    delete process.env["AIDE_NOTION_SHOPPING_TOKEN"];
    notion(() => ({ body: {} }));
    for (const [tool, args] of [[shoppingListTool, {}], [shoppingAddTool, { name: "牛乳", wanted: false }], [shoppingPurchasedTool, { itemId: ITEM_ID }], [shoppingUpdateTool, { itemId: ITEM_ID, name: "卵" }], [shoppingDeleteTool, { itemId: ITEM_ID }]] as const) {
      assert.equal((await run(tool, args)).kind, "unavailable");
    }
    assert.equal(sent.length, 0);
  });

  it("一覧は固定DBの未購入を続きまで読み、カテゴリの選択肢を添える", async () => {
    notion((request) => {
      if (request.method === "GET") return { body: { properties: { カテゴリ: { select: { options: [{ name: "食品" }] } } } } };
      return request.body.start_cursor
        ? { body: { results: [page({ name: "卵" })], has_more: false } }
        : { body: { results: [page({ wanted: true })], has_more: true, next_cursor: "next" } };
    });
    const output = await run(shoppingListTool, {});
    assert.deepEqual(output.items[0], { id: ITEM_ID, name: "牛乳", category: "食品", priority: "中", memo: "2本", purchased: false, wanted: true });
    assert.equal(output.items[1].wanted, false);
    assert.equal(output.items[1].name, "卵");
    assert.equal(output.hasMore, false);
    assert.deepEqual(output.categories, ["食品"]);
    assert.equal(sent[0]!.path, `/data_sources/${SHOPPING_DATA_SOURCE_ID}/query`);
    assert.deepEqual(sent[0]!.body.filter, { property: "購入済み", checkbox: { equals: false } });
  });

  it("追加は固定DBへ作り、優先度の既定は中・購入済みは外す", async () => {
    notion((request) => (request.path === "/pages" ? { body: page() } : { body: { results: [], has_more: false } }));
    const output = await run(shoppingAddTool, { name: " 牛乳 ", wanted: false, memo: "2本" });
    assert.equal(output.created, true);
    assert.equal(output.item.id, ITEM_ID);
    assert.deepEqual(writes()[0]!.body, {
      parent: { type: "data_source_id", data_source_id: SHOPPING_DATA_SOURCE_ID },
      properties: {
        項目: { title: [{ text: { content: "牛乳" } }] },
        優先度: { select: { name: "中" } },
        メモ: { rich_text: [{ text: { content: "2本" } }] },
        購入済み: { checkbox: false },
        ほしい物: { checkbox: false },
      },
    });
    assert.equal(output.item.wanted, false);
  });

  it("欲しいものは「ほしい物」にチェックを付けて作る", async () => {
    notion((request) => (request.path === "/pages" ? { body: page({ wanted: true }) } : { body: { results: [], has_more: false } }));
    const output = await run(shoppingAddTool, { name: "イヤホン", wanted: true });
    assert.deepEqual(writes()[0]!.body.properties.ほしい物, { checkbox: true });
    assert.equal(output.item.wanted, true);
  });

  it("同名の未購入があれば表記ゆれでも作らない", async () => {
    notion(() => ({ body: { results: [page({ name: "Ａセット", wanted: true })], has_more: false } }));
    // 区分が違っても同名とみなし、どちらにあるかは item.wanted で返す。
    const output = await run(shoppingAddTool, { name: "a セット", wanted: false });
    assert.equal(output.created, false);
    assert.equal(output.item.id, ITEM_ID);
    assert.equal(output.item.wanted, true);
    assert.match(output.reason, /同名/);
    assert.equal(writes().length, 0);
  });

  it("同時に同じ項目を追加しても1件しか作らない", async () => {
    let created = false;
    notion((request) => {
      if (request.path !== "/pages") return { body: { results: created ? [page()] : [], has_more: false } };
      created = true;
      return { body: page() };
    });
    const outputs = await Promise.all([run(shoppingAddTool, { name: "牛乳", wanted: false }), run(shoppingAddTool, { name: "牛乳", wanted: false })]);
    assert.deepEqual(outputs.map((output) => output.created), [true, false]);
    assert.equal(writes().length, 1);
  });

  it("dryRun は追加も変更もしない", async () => {
    notion((request) => (request.method === "GET" ? { body: page() } : { body: { results: [], has_more: false } }));
    const added = await run(shoppingAddTool, { name: "牛乳", wanted: true, dryRun: true });
    assert.equal(added.wouldCreate, true);
    assert.equal(added.item.wanted, true);
    const changed = await run(shoppingPurchasedTool, { itemId: ITEM_ID, dryRun: true });
    assert.equal(changed.wouldChange, true);
    assert.equal(changed.item.wanted, false);
    assert.equal(writes().length, 0);
  });

  it("入力の誤りはNotionへ出ずに invalid を返す", async () => {
    notion(() => ({ body: {} }));
    const cases: [Tool, Record<string, unknown>][] = [
      [shoppingAddTool, {}],
      [shoppingAddTool, { name: "  ", wanted: false }],
      [shoppingAddTool, { name: "x".repeat(201), wanted: false }],
      [shoppingAddTool, { name: "牛乳" }],
      [shoppingAddTool, { name: "牛乳", wanted: null }],
      [shoppingAddTool, { name: "牛乳", wanted: "true" }],
      [shoppingAddTool, { name: "牛乳", wanted: 1 }],
      [shoppingAddTool, { name: "牛乳", wanted: false, priority: "急ぎ" }],
      [shoppingAddTool, { name: "牛乳", wanted: false, category: "a,b" }],
      [shoppingAddTool, { name: "牛乳", wanted: false, memo: "x".repeat(2001) }],
      [shoppingAddTool, { name: "牛乳", wanted: false, dryRun: "true" }],
      [shoppingPurchasedTool, {}],
      [shoppingPurchasedTool, { itemId: ITEM_ID, purchased: "false" }],
      [shoppingUpdateTool, { name: "卵" }],
      [shoppingUpdateTool, { itemId: ITEM_ID }],
      [shoppingUpdateTool, { itemId: ITEM_ID, name: " " }],
      [shoppingUpdateTool, { itemId: ITEM_ID, name: null }],
      [shoppingUpdateTool, { itemId: ITEM_ID, memo: "" }],
      [shoppingUpdateTool, { itemId: ITEM_ID, category: "a,b" }],
      [shoppingUpdateTool, { itemId: ITEM_ID, priority: null }],
      [shoppingUpdateTool, { itemId: ITEM_ID, wanted: "true" }],
      [shoppingUpdateTool, { itemId: ITEM_ID, name: "卵", dryRun: "true" }],
      [shoppingDeleteTool, {}],
      [shoppingDeleteTool, { itemId: ITEM_ID, dryRun: 1 }],
    ];
    for (const [tool, args] of cases) assert.equal((await run(tool, args)).kind, "invalid", JSON.stringify(args).slice(0, 80));
    assert.equal(sent.length, 0);
  });

  it("購入済みは「購入済み」だけを書き換え、取り消せる", async () => {
    let purchased = false;
    notion((request) => {
      if (request.method === "PATCH") purchased = request.body.properties.購入済み.checkbox;
      return { body: page({ purchased }) };
    });
    const done = await run(shoppingPurchasedTool, { itemId: ITEM_ID });
    assert.equal(done.changed, true);
    assert.equal(done.item.purchased, true);
    assert.equal(done.item.wanted, false);
    assert.deepEqual(writes()[0]!.body, { properties: { 購入済み: { checkbox: true } } });
    const again = await run(shoppingPurchasedTool, { itemId: ITEM_ID });
    assert.equal(again.changed, false);
    const undone = await run(shoppingPurchasedTool, { itemId: ITEM_ID, purchased: false });
    assert.equal(undone.item.purchased, false);
    assert.equal(writes().length, 2);
  });

  it("買い物リスト以外のページ・ゴミ箱の項目・IDでない値は書き換えない", async () => {
    const tools: [Tool, Record<string, unknown>][] = [[shoppingPurchasedTool, {}], [shoppingUpdateTool, { name: "卵" }], [shoppingDeleteTool, {}]];
    for (const [tool, args] of tools) {
      for (const target of [page({ dataSource: "00000000-0000-0000-0000-000000000000" }), page({ inTrash: true })]) {
        notion(() => ({ body: target }));
        assert.equal((await run(tool, { ...args, itemId: ITEM_ID })).kind, "not_found", tool.name);
        mock.restoreAll();
      }
      notion(() => ({ body: page() }));
      assert.equal((await run(tool, { ...args, itemId: "../data_sources/x" })).kind, "not_found", tool.name);
      mock.restoreAll();
    }
    assert.equal(writes().length, 0);
    assert.equal(sent.length, 6);
  });

  it("編集は渡した項目だけを書き換え、未指定は送らない", async () => {
    notion(() => ({ body: page() }));
    const cases: [Record<string, unknown>, Record<string, unknown>][] = [
      [{ name: " 低脂肪乳 " }, { 項目: { title: [{ text: { content: "低脂肪乳" } }] } }],
      [{ category: "日用品" }, { カテゴリ: { select: { name: "日用品" } } }],
      [{ priority: "高" }, { 優先度: { select: { name: "高" } } }],
      [{ memo: "1本" }, { メモ: { rich_text: [{ text: { content: "1本" } }] } }],
      [{ wanted: true }, { ほしい物: { checkbox: true } }],
      [{ category: null, memo: null }, { カテゴリ: { select: null }, メモ: { rich_text: [] } }],
    ];
    for (const [args, properties] of cases) {
      sent = [];
      const output = await run(shoppingUpdateTool, { itemId: ITEM_ID, ...args });
      assert.equal(output.changed, true);
      assert.deepEqual(writes().map((request) => request.body), [{ properties }], JSON.stringify(args));
    }
  });

  it("今と同じ値の編集と dryRun は書かない", async () => {
    notion(() => ({ body: page() }));
    const same = await run(shoppingUpdateTool, { itemId: ITEM_ID, name: "牛乳", memo: "2本" });
    assert.equal(same.changed, false);
    const preview = await run(shoppingUpdateTool, { itemId: ITEM_ID, name: "卵", dryRun: true });
    assert.equal(preview.wouldChange, true);
    assert.equal(preview.item.name, "牛乳");
    const deleting = await run(shoppingDeleteTool, { itemId: ITEM_ID, dryRun: true });
    assert.equal(deleting.deleted, false);
    assert.equal(deleting.item.name, "牛乳");
    assert.equal(writes().length, 0);
  });

  it("削除はゴミ箱へ移し、削除前の項目を返す", async () => {
    notion((request) => ({ body: page({ inTrash: request.method === "PATCH" }) }));
    const output = await run(shoppingDeleteTool, { itemId: ITEM_ID });
    assert.equal(output.deleted, true);
    assert.equal(output.item.name, "牛乳");
    assert.deepEqual(writes(), [{ method: "PATCH", path: `/pages/${ITEM_ID}`, body: { in_trash: true } }]);
  });

  it("Notionの失敗は種類を分けて返し、messageは中継しない", async () => {
    for (const [status, kind] of [[401, "unauthorized"], [404, "not_found"], [429, "unavailable"], [500, "unknown"]] as const) {
      notion(() => ({ status, body: { code: "some_code", message: "secret detail" } }));
      const output = await run(shoppingListTool, {});
      assert.equal(output.kind, kind);
      assert.doesNotMatch(output.reason, /secret detail/);
      mock.restoreAll();
    }
  });
});
