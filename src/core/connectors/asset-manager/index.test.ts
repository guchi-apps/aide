import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { resetSharedTokenCacheForTest } from "../issue-deck/shared-tokens.ts";
import { fetchAssetManager, readAssetManagerConfig } from "./index.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  delete process.env["AIDE_ASSET_MANAGER_URL"];
  delete process.env["AIDE_ISSUE_DECK_URL"];
  delete process.env["SHARED_TOKEN_API_SECRET"];
  globalThis.fetch = originalFetch;
  resetSharedTokenCacheForTest();
});

const BASE = "https://asset.gucchii.com";

/** 共有トークンAPIと Asset Manager の両方を差し替え、Asset Manager へ送った値を記録する。 */
function stubFetch(tokens: Record<string, string>, accepted: string[]): string[] {
  process.env["AIDE_ISSUE_DECK_URL"] = "https://deck.example.test";
  process.env["SHARED_TOKEN_API_SECRET"] = "shared-token-api-secret";
  const sent: string[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "deck.example.test") {
      const value = tokens[url.searchParams.get("name") ?? ""];
      return value ? Response.json({ value }) : new Response(null, { status: 404 });
    }
    const secret = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    sent.push(secret);
    return new Response(null, { status: accepted.includes(secret) ? 200 : 401 });
  }) as typeof fetch;
  return sent;
}

const ALL_TOKENS = {
  ASSET_MANAGER_AIDE_READ_SECRET: "read-secret",
  ASSET_MANAGER_AIDE_WRITE_SECRET: "write-secret",
};

describe("readAssetManagerConfig", () => {
  it("値が取れなければ null（＝叩きに行かない）", async () => {
    assert.equal(await readAssetManagerConfig("read"), null);
    assert.equal(await readAssetManagerConfig("write"), null);
  });

  it("操作ごとの値を読み分ける", async () => {
    stubFetch(ALL_TOKENS, []);
    assert.deepEqual(await readAssetManagerConfig("read"), {
      baseUrl: BASE,
      secret: "read-secret",
      tokenName: "ASSET_MANAGER_AIDE_READ_SECRET",
    });
    assert.equal((await readAssetManagerConfig("write"))?.secret, "write-secret");
  });
});

describe("fetchAssetManager", () => {
  async function call(accepted: string[], method: "GET" | "POST") {
    const sent = stubFetch(ALL_TOKENS, accepted);
    const config = await readAssetManagerConfig(method === "GET" ? "read" : "write");
    assert.ok(config);
    const response = await fetchAssetManager(config, "/api/subscriptions", { method });
    return { sent, status: response.status };
  }

  it("操作ごとの値を付けて呼ぶ", async () => {
    assert.deepEqual(await call(["write-secret"], "POST"), { sent: ["write-secret"], status: 200 });
  });

  it("401は呼び直さずに返し、次の呼び出しで値を読み直す", async () => {
    assert.deepEqual(await call([], "GET"), { sent: ["read-secret"], status: 401 });
    const tokens = { ASSET_MANAGER_AIDE_READ_SECRET: "rotated-secret" };
    stubFetch(tokens, []);
    assert.equal((await readAssetManagerConfig("read"))?.secret, "rotated-secret");
  });
});
