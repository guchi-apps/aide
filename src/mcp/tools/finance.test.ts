import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { seedAssetManagerTokens } from "../../core/connectors/asset-manager/test-support.ts";
import type { ToolResult } from "../types.ts";
import {
  assetManagerAccountBalancesTool,
  assetManagerCreditCardsTool,
  assetManagerInvestmentsTool,
  assetManagerSubscriptionBreakdownTool,
} from "./finance.ts";

const SECRET = "test-secret";
const ctx = { sessionId: null };

function parsed(result: ToolResult): { status: string; reason?: string } {
  const first = result.content[0];
  assert.equal(first?.type, "text");
  return JSON.parse((first as { text: string }).text) as { status: string; reason?: string };
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response) {
  process.env["AIDE_ASSET_MANAGER_URL"] = "https://asset.example.test/";
  return mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => handler(String(input), init));
}

describe("金融情報の読み取り（#1020）", () => {
  beforeEach(() => seedAssetManagerTokens(SECRET));

  it("4本はそれぞれのAPIをBearer付きのGETで呼び、引数はクエリへ渡し、応答はそのまま返す", async () => {
    const calls: string[] = [];
    const fetchMock = stubFetch((url, init) => {
      assert.equal(init?.method, "GET");
      assert.equal((init?.headers as Record<string, string>).Authorization, `Bearer ${SECRET}`);
      calls.push(url.replace("https://asset.example.test", ""));
      return new Response(JSON.stringify({ status: "ok", value: 1 }), { status: 200 });
    });
    try {
      for (const [tool, args] of [
        [assetManagerAccountBalancesTool, {}],
        [assetManagerAccountBalancesTool, { purpose: "SAVINGS" }],
        [assetManagerInvestmentsTool, {}],
        [assetManagerSubscriptionBreakdownTool, {}],
        [assetManagerSubscriptionBreakdownTool, { limit: 3 }],
        [assetManagerCreditCardsTool, {}],
        [assetManagerCreditCardsTool, { days: 90 }],
      ] as const) {
        const out = await tool.handler(args, ctx);
        assert.equal(out.isError, false);
        assert.deepEqual(parsed(out), { status: "ok", value: 1 });
      }
    } finally {
      fetchMock.mock.restore();
    }
    assert.deepEqual(calls, [
      "/api/finance/accounts",
      "/api/finance/accounts?purpose=SAVINGS",
      "/api/finance/investments",
      "/api/finance/subscriptions/breakdown",
      "/api/finance/subscriptions/breakdown?limit=3",
      "/api/finance/credit-cards",
      "/api/finance/credit-cards?days=90",
    ]);
  });

  it("範囲外の引数は呼ばずに拒否する", async () => {
    const fetchMock = stubFetch(() => assert.fail("呼ばれてはいけない"));
    try {
      for (const [tool, args] of [
        [assetManagerAccountBalancesTool, { purpose: "OTHER" }],
        [assetManagerAccountBalancesTool, { purpose: "SAVINGS&x=1" }],
        [assetManagerSubscriptionBreakdownTool, { limit: 0 }],
        [assetManagerSubscriptionBreakdownTool, { limit: 51 }],
        [assetManagerCreditCardsTool, { days: 367 }],
        [assetManagerCreditCardsTool, { days: "30" }],
      ] as const) {
        assert.equal(parsed(await tool.handler(args, ctx)).status, "error", JSON.stringify(args));
      }
    } finally {
      fetchMock.mock.restore();
    }
  });

  it("未対応の版が返すログイン画面のHTMLは、中身を流さず失敗にする", async () => {
    const fetchMock = stubFetch(() => new Response("<!DOCTYPE html><title>login</title>", { status: 200 }));
    try {
      const out = await assetManagerInvestmentsTool.handler({}, ctx);
      assert.equal(out.isError, true);
      assert.equal(parsed(out).status, "error");
      assert.doesNotMatch(JSON.stringify(out.content), /DOCTYPE/);
    } finally {
      fetchMock.mock.restore();
    }
  });

  it("2xx以外は失敗にする", async () => {
    const fetchMock = stubFetch(() => new Response(JSON.stringify({ status: "error", reason: "Unauthorized" }), { status: 401 }));
    try {
      const out = await assetManagerCreditCardsTool.handler({}, ctx);
      assert.equal(out.isError, true);
      assert.equal(parsed(out).reason, "Unauthorized");
    } finally {
      fetchMock.mock.restore();
    }
  });
});
