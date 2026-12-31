import { getSharedToken, resetSharedTokenCacheForTest } from "../issue-deck/shared-tokens.ts";

/**
 * テスト専用。Asset Manager の操作ごとの値を共有トークンのキャッシュへ入れる。
 *
 * 共有トークンAPIへの通信を起こさないので、呼んだあとで `fetch` を差し替えれば
 * Asset Manager への呼び出しだけを見られる。**401を受けた値はキャッシュから消える**ため、
 * 続けて呼ぶテストはもう一度入れる。
 */
export async function seedAssetManagerTokens(secret: string): Promise<void> {
  resetSharedTokenCacheForTest();
  const options = {
    env: { AIDE_ISSUE_DECK_URL: "https://deck.example.test", SHARED_TOKEN_API_SECRET: "test" },
    fetchImpl: (async () => Response.json({ value: secret })) as typeof fetch,
  };
  await getSharedToken("ASSET_MANAGER_AIDE_READ_SECRET", "aide", options);
  await getSharedToken("ASSET_MANAGER_AIDE_WRITE_SECRET", "aide", options);
}
