import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { resetSharedTokenCacheForTest } from "../issue-deck/shared-tokens.ts";
import { fetchAssetManager, readAssetManagerConfig } from "./index.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  delete process.env["AIDE_ASSET_MANAGER_ZAIM_SYNC_SECRET"];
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
  ASSET_MANAGER_ZAIM_SYNC_SECRET: "legacy-secret",
};

describe("readAssetManagerConfig", () => {
  it("どの値も無ければ null（＝叩きに行かない）", async () => {
    assert.equal(await readAssetManagerConfig("read"), null);
    assert.equal(await readAssetManagerConfig("write"), null);
  });

  it("共有トークンAPIが未設定なら従来の環境変数を使う", async () => {
    process.env["AIDE_ASSET_MANAGER_ZAIM_SYNC_SECRET"] = "env-secret";
    assert.deepEqual(await readAssetManagerConfig("read"), { baseUrl: BASE, secret: "env-secret" });
  });

  it("操作ごとの値を読み分け、従来の値は呼び直し用に持つ", async () => {
    stubFetch(ALL_TOKENS, []);
    assert.equal((await readAssetManagerConfig("read"))?.secret, "read-secret");
    assert.equal((await readAssetManagerConfig("write"))?.secret, "write-secret");
    assert.equal((await readAssetManagerConfig("write"))?.legacySecret, "legacy-secret");
  });

  it("従来の値が無くても操作ごとの値だけで動く", async () => {
    stubFetch({ ASSET_MANAGER_AIDE_READ_SECRET: "read-secret" }, []);
    assert.deepEqual(await readAssetManagerConfig("read"), {
      baseUrl: BASE,
      secret: "read-secret",
      tokenName: "ASSET_MANAGER_AIDE_READ_SECRET",
    });
  });
});

describe("fetchAssetManager", () => {
  async function call(tokens: Record<string, string>, accepted: string[], method: "GET" | "POST") {
    const sent = stubFetch(tokens, accepted);
    const config = await readAssetManagerConfig(method === "GET" ? "read" : "write");
    assert.ok(config);
    const response = await fetchAssetManager(config, "/api/subscriptions", { method });
    return { sent, status: response.status };
  }

  it("操作ごとの値で通れば従来の値は送らない", async () => {
    assert.deepEqual(await call(ALL_TOKENS, ["write-secret", "legacy-secret"], "POST"), {
      sent: ["write-secret"],
      status: 200,
    });
  });

  it("受け口が未反映で401なら従来の値で呼び直す", async () => {
    assert.deepEqual(await call(ALL_TOKENS, ["legacy-secret"], "POST"), {
      sent: ["write-secret", "legacy-secret"],
      status: 200,
    });
  });

  it("操作ごとの値が未登録なら従来の値だけを送る", async () => {
    const tokens = { ASSET_MANAGER_ZAIM_SYNC_SECRET: "legacy-secret" };
    assert.deepEqual(await call(tokens, ["legacy-secret"], "GET"), { sent: ["legacy-secret"], status: 200 });
  });

  it("従来の値が無ければ401をそのまま返す", async () => {
    const tokens = { ASSET_MANAGER_AIDE_READ_SECRET: "read-secret" };
    assert.deepEqual(await call(tokens, [], "GET"), { sent: ["read-secret"], status: 401 });
  });
});
