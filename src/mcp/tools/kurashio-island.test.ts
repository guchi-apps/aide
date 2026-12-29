import { test } from "node:test";
import assert from "node:assert/strict";
import { createAddIslandItemTool, EXAMPLE_ART, findArtProblems } from "./kurashio-island.ts";
import type { ToolContext } from "../types.ts";

const CONFIG = { baseUrl: "http://kurashio.test", token: "island-token" };
const ARGS = { idempotencyKey: "hobby-1", kind: "gym", name: "ダンベル", art: EXAMPLE_ART };

async function call(args: Record<string, unknown>, respond: () => Response | Promise<Response>) {
  const sent: { url: string; init: RequestInit }[] = [];
  const tool = createAddIslandItemTool({
    writeConfig: async () => CONFIG,
    fetchImpl: (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return respond();
    }) as typeof fetch,
  });
  const res = await tool.handler(args, {} as ToolContext);
  const first = res.content[0] as { text: string };
  return { sent, isError: res.isError ?? false, body: JSON.parse(first.text) as Record<string, unknown> };
}

const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });

test("説明の例の絵は上限と色に収まる", () => {
  assert.deepEqual(findArtProblems(EXAMPLE_ART), []);
});

test("決めた項目だけを送る（会話の文などは送らない）", async () => {
  const { sent, body } = await call({ ...ARGS, conversation: "会話の文" }, json(200, { status: "created", id: "h1" }));
  assert.equal(sent[0]?.url, "http://kurashio.test/api/internal/island-items");
  assert.deepEqual(JSON.parse(String(sent[0]?.init.body)), {
    idempotency_key: "hobby-1",
    kind: "gym",
    name: "ダンベル",
    art: EXAMPLE_ART,
    afloat: false,
  });
  assert.deepEqual(body, { status: "created", id: "h1" });
});

test("再送は duplicate をそのまま返し、エラーにしない", async () => {
  const { body, isError } = await call(ARGS, json(200, { status: "duplicate", id: "h1" }));
  assert.equal(body["status"], "duplicate");
  assert.equal(isError, false);
});

test("消した飾りのキーは id が null の duplicate になる", async () => {
  const { body, isError } = await call(ARGS, json(200, { status: "duplicate", id: null }));
  assert.deepEqual(body, { status: "duplicate", id: null });
  assert.equal(isError, false);
});

test("422は理由と、直すべき行・上限を返す", async () => {
  const art = ["KKKK", "KKKKKKKKKKKKKKK", "KLK"];
  const { body, isError } = await call({ ...ARGS, art }, json(422, { detail: "art rows must be 1 to 14 characters" }));
  assert.equal(isError, true);
  assert.equal(body["status"], "invalid");
  assert.equal(body["reason"], "art rows must be 1 to 14 characters");
  assert.deepEqual(body["problems"], [
    "2行目: 幅は1〜14文字です（いまは15文字）",
    '3行目: 使えない文字があります（"L"）',
  ]);
  assert.equal((body["limits"] as { maxHeight: number }).maxHeight, 10);
});

test("配列の422は項目名と理由だけを返す", async () => {
  const { body } = await call(ARGS, json(422, { detail: [{ loc: ["body", "afloat"], msg: "bad", input: "secret" }] }));
  assert.equal(body["reason"], "afloat: bad");
});

test("失敗を分類する", async () => {
  for (const [status, expected] of [[401, "unauthorized"], [404, "unsupported"], [503, "not_configured"], [500, "unknown"]] as const) {
    const { body } = await call(ARGS, json(status, {}));
    assert.equal(body["status"], expected);
  }
  const timeout = await call(ARGS, () => Promise.reject(new DOMException("x", "TimeoutError")));
  assert.equal(timeout.body["status"], "unknown");
});

test("トークンが取れなければ送らない・絵が配列でなければ送らない", async () => {
  let called = false;
  const tool = createAddIslandItemTool({
    writeConfig: async () => null,
    fetchImpl: (async () => {
      called = true;
      return new Response();
    }) as typeof fetch,
  });
  const res = await tool.handler(ARGS, {} as ToolContext);
  assert.match((res.content[0] as { text: string }).text, /not_configured/);
  const bad = await call({ ...ARGS, art: "KKK" }, json(200, {}));
  assert.equal(bad.body["status"], "invalid");
  assert.equal(bad.sent.length, 0);
  assert.equal(called, false);
});
