import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { createImportWeeklyReportTool } from "./research-desk.ts";

const URL_ENV = "AIDE_RESEARCH_DESK_URL";
const TOKEN_ENV = "AIDE_RESEARCH_DESK_TOKEN";
const SECRET = "test-research-desk-secret";

/** 架空の事業。実際の事業名は公開リポジトリへ書かない（#1186）。 */
const BUSINESSES = [{ id: "GARDEN", label: "園芸" }, { id: "TOY", label: "玩具" }];

const tool = createImportWeeklyReportTool(BUSINESSES);

function parsed(result: Awaited<ReturnType<typeof tool.handler>>): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

function args(articles?: Record<string, unknown>[]): Record<string, unknown> {
  return {
    executedAt: "2026-08-30T18:00:00+09:00",
    targetFrom: "2026-08-23T18:00:00+09:00",
    targetTo: "2026-08-30T18:00:00+09:00",
    articles: articles ?? [
      {
        business: "GARDEN",
        informationType: "MARKET_STATISTICS",
        title: "園芸用品の販売統計が公表された",
        url: "https://news.example.test/articles/1",
        sourceName: "園芸ニュース",
      },
      {
        business: "TOY",
        informationType: "NEW_PRODUCT",
        title: "新しい積み木が発表された",
        url: "https://news.example.test/articles/2",
        sourceName: "玩具ニュース",
      },
    ],
  };
}

const importResult = {
  runId: "run-1",
  status: "SUCCEEDED",
  insertedCount: 1,
  mergedCount: 1,
  duplicateCount: 1,
  excludedCount: 1,
  failedCount: 0,
  businessCounts: { GARDEN: 1, TOY: 1 },
  duplicateBusinessCounts: { GARDEN: 0, TOY: 1 },
  errors: [],
};

async function withEnv<T>(run: () => T | Promise<T>): Promise<T> {
  const previousUrl = process.env[URL_ENV];
  const previousToken = process.env[TOKEN_ENV];
  process.env[URL_ENV] = "https://research.example.test";
  process.env[TOKEN_ENV] = SECRET;
  try {
    return await run();
  } finally {
    if (previousUrl === undefined) delete process.env[URL_ENV];
    else process.env[URL_ENV] = previousUrl;
    if (previousToken === undefined) delete process.env[TOKEN_ENV];
    else process.env[TOKEN_ENV] = previousToken;
  }
}

describe("import_weekly_industry_report", () => {
  it("書き込みツールとして必要な入力を必須にする", () => {
    assert.deepEqual(tool.inputSchema["required"], ["executedAt", "targetFrom", "targetTo", "articles"]);
    const properties = tool.inputSchema["properties"] as Record<string, Record<string, unknown>>;
    assert.equal(properties["articles"]?.["maxItems"], 15);
    assert.match(tool.description, /書き込みツール/);
    // 認証情報はサーバー側の設定から決まる。引数として受け取らない。
    assert.deepEqual(Object.keys(properties).sort(), ["articles", "executedAt", "targetFrom", "targetTo"]);
  });

  it("同一イベント判定に使う項目をChatGPTへ説明する（#226）", () => {
    const items = (tool.inputSchema["properties"] as Record<string, Record<string, unknown>>)["articles"]?.["items"] as Record<string, unknown>;
    const articleProperties = items["properties"] as Record<string, Record<string, unknown>>;
    assert.equal(articleProperties["extractedMetrics"]?.["type"], "object");
    for (const field of ["publisher", "targetCompany", "targetProduct", "occurredAt"]) {
      assert.match(String(articleProperties[field]?.["description"]), /同一/, `${field} の説明に同一性判定の用途が要る`);
    }
    // 新規・統合更新・重複・除外の4区分を応答から読めることを説明に含める。
    for (const pattern of [/insertedCount/, /mergedCount/, /duplicateCount/, /excludedCount/]) {
      assert.match(tool.description, pattern);
    }
  });

  it("Research Deskの内部APIへ送り、件数と実行IDを返す", async () => {
    await withEnv(async () => {
      const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
        assert.equal(input, "https://research.example.test/api/internal/weekly-report");
        assert.equal(init?.method, "POST");
        assert.equal((init?.headers as Record<string, string>)["Authorization"], `Bearer ${SECRET}`);
        return new Response(JSON.stringify(importResult), { status: 200, headers: { "content-type": "application/json" } });
      });
      try {
        const payload = parsed(await tool.handler(args(), { sessionId: null }));
        assert.equal(payload["ok"], true);
        assert.equal(payload["status"], "SUCCEEDED");
        assert.equal(payload["runId"], "run-1");
        assert.equal(payload["duplicateCount"], 1);
        assert.equal(payload["mergedCount"], 1);
        assert.equal(payload["excludedCount"], 1);
        assert.deepEqual(payload["businessCounts"], { GARDEN: 1, TOY: 1 });
      } finally {
        fetchMock.mock.restore();
      }
    });
  });

  it("business の選択肢と説明文は登録簿から作られる（#314）", () => {
    const schema = tool.inputSchema as {
      properties: { articles: { items: { properties: { business: { enum: string[]; description: string } } } } };
    };
    const business = schema.properties.articles.items.properties.business;
    assert.deepEqual(business.enum, BUSINESSES.map((entry) => entry.id));
    for (const entry of BUSINESSES) {
      assert.ok(business.description.includes(`${entry.id}=${entry.label}`));
      assert.ok(tool.description.includes(`${entry.label}（${entry.id}）`));
    }
  });

  it("登録簿に無い事業は外部へ送らずINVALID_REQUESTを返す", async () => {
    await withEnv(async () => {
      const fetchMock = mock.method(globalThis, "fetch", async () => {
        throw new Error("送信してはいけない");
      });
      try {
        const payload = parsed(await tool.handler(args([{
          business: "MUSIC",
          informationType: "OTHER",
          title: "音楽の記事",
          url: "https://news.example.test/articles/3",
          sourceName: "音楽ニュース",
        }]), { sessionId: null }));
        assert.equal(payload["ok"], false);
        assert.equal(payload["status"], "INVALID_REQUEST");
        assert.match(String(payload["reason"]), /business/);
        assert.equal(fetchMock.mock.callCount(), 0);
      } finally {
        fetchMock.mock.restore();
      }
    });
  });

  it("事業が未設定なら、enumを付けず、呼ばれても外部へ送らない（#1186）", async () => {
    const unset = createImportWeeklyReportTool([]);
    const schema = unset.inputSchema as {
      properties: { articles: { items: { properties: { business: Record<string, unknown> } } } };
    };
    assert.equal("enum" in schema.properties.articles.items.properties.business, false);
    await withEnv(async () => {
      const fetchMock = mock.method(globalThis, "fetch", async () => {
        throw new Error("送信してはいけない");
      });
      try {
        const payload = parsed(await unset.handler(args(), { sessionId: null }));
        assert.equal(payload["status"], "FAILED");
        assert.match(String(payload["reason"]), /AIDE_RESEARCH_DESK_BUSINESSES/);
        assert.equal(fetchMock.mock.callCount(), 0);
      } finally {
        fetchMock.mock.restore();
      }
    });
  });

  it("入力が不正なら外部へ送らずINVALID_REQUESTを返す", async () => {
    await withEnv(async () => {
      const fetchMock = mock.method(globalThis, "fetch", async () => {
        throw new Error("送信してはいけない");
      });
      try {
        const payload = parsed(await tool.handler(args([]), { sessionId: null }));
        assert.equal(payload["ok"], false);
        assert.equal(payload["status"], "INVALID_REQUEST");
        assert.equal(fetchMock.mock.callCount(), 0);
      } finally {
        fetchMock.mock.restore();
      }
    });
  });

  it("未設定なら外部へ送らず失敗理由を返す", async () => {
    const previousUrl = process.env[URL_ENV];
    const previousToken = process.env[TOKEN_ENV];
    delete process.env[URL_ENV];
    delete process.env[TOKEN_ENV];
    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("送信してはいけない");
    });
    try {
      const payload = parsed(await tool.handler(args(), { sessionId: null }));
      assert.equal(payload["ok"], false);
      assert.equal(payload["status"], "FAILED");
      assert.match(String(payload["reason"]), /未設定/);
      assert.equal(fetchMock.mock.callCount(), 0);
    } finally {
      fetchMock.mock.restore();
      if (previousUrl !== undefined) process.env[URL_ENV] = previousUrl;
      if (previousToken !== undefined) process.env[TOKEN_ENV] = previousToken;
    }
  });
});
