import { forgetSharedToken, getSharedToken } from "../issue-deck/shared-tokens.ts";
import type { AssetManagerSubscriptionsSnapshot } from "./types.ts";

/**
 * Asset Manager コネクタ。
 *
 * 月額固定費と次の請求日は Asset Manager が既に持っている（サブスク管理は asset-manager#491 で
 * 旧 subscription-lists から移管された）。**AIDEは持ち直さず、サーバー間参照用の読み取りAPI
 * （`GET /api/subscriptions`）を叩くだけにする。**
 *
 * 月額換算・次回請求日・契約状況・円換算は向こうが計算済みで、こちらで再実装すれば必ずズレる。
 * そのため**計算済みの値を受け取る**（相手の仕様は `docs/subscriptions.md`）。
 *
 * 認証・宛先は MCP のAsset Manager向けツール（`import_payment`・サブスクの読み書き）と同じく
 * この設定（`readAssetManagerConfig`・`fetchAssetManager`）を通る。値は操作ごとに分かれている（#1169）。
 * `fetch` しか使わないので実行時依存も増えない。
 */

/** 本番の Asset Manager。デプロイ時は GitHub の variable（`AIDE_ASSET_MANAGER_URL`）で上書きされる。 */
export const DEFAULT_ASSET_MANAGER_URL = "https://asset.gucchii.com";

/**
 * 固定費の取得の制限時間。
 *
 * `GET /api/money/summary` の中で叩くため、相手が落ちていても残高まで返せなくならないよう切る。
 * **その `/api/money/summary` を読む Asset Manager 自身の待ち時間（10秒）より短くしておく**
 * （Asset Manager → AIDE → Asset Manager と往復するため、ここが長いと向こうが先に諦める）。
 */
const TIMEOUT_MS = 5_000;

/**
 * 呼び出しの操作。`GET` は `read`、登録・更新・削除（レシートの取り込みを含む）は `write`。
 * 受け口の対応表は asset-manager の `docs/automation-auth.md`。
 */
export type AssetManagerAccess = "read" | "write";

const SCOPED_TOKEN_NAMES: Record<AssetManagerAccess, string> = {
  read: "ASSET_MANAGER_AIDE_READ_SECRET",
  write: "ASSET_MANAGER_AIDE_WRITE_SECRET",
};

export interface AssetManagerConfig {
  baseUrl: string;
  /** 最初に使う値。操作ごとの値が取れればそれ、取れなければ従来の値。 */
  secret: string;
  /** `secret` が操作ごとの値のときの共有トークン名。従来の値を使うときは無い。 */
  tokenName?: string;
  /** 操作ごとの値が401だったときに呼び直す従来の値。 */
  legacySecret?: string;
}

/**
 * 切り替え前の値（全操作に通る）。asset-manager が操作ごとの値を本番で受け付けるまでの移行用で、
 * asset-manager#2163 で受け付けが止まったら消す。
 */
async function readLegacySecret(): Promise<string | undefined> {
  const shared = await getSharedToken("ASSET_MANAGER_ZAIM_SYNC_SECRET", "aide");
  return shared || process.env["AIDE_ASSET_MANAGER_ZAIM_SYNC_SECRET"] || undefined;
}

/**
 * 設定を読む。シークレットが無ければ null（＝401を叩きに行かない）。
 *
 * **シークレットは認証情報として扱う。** 戻り値をログ・レスポンスへ出さないこと。
 *
 * 操作ごとの値は issue-deck の共有トークンAPIだけから取り、環境変数へは倒さない。
 */
export async function readAssetManagerConfig(access: AssetManagerAccess): Promise<AssetManagerConfig | null> {
  const tokenName = SCOPED_TOKEN_NAMES[access];
  const [scoped, legacy] = await Promise.all([getSharedToken(tokenName, "aide"), readLegacySecret()]);
  const secret = scoped ?? legacy;
  if (!secret) return null;

  const baseUrl = (process.env["AIDE_ASSET_MANAGER_URL"] || DEFAULT_ASSET_MANAGER_URL).replace(/\/+$/, "");
  if (!scoped) return { baseUrl, secret };
  return { baseUrl, secret, tokenName, ...(legacy ? { legacySecret: legacy } : {}) };
}

/**
 * Asset Manager を呼ぶ。`authorization` はここで付ける。
 *
 * 操作ごとの値が401なら従来の値で1回だけ呼び直す（受け口が本番へ反映される前でも通すため）。
 * **401は処理の前に断る応答なので、書き込みを呼び直しても二重にならない。**
 * 従来の値を使ったときはログへ残す（残っていないことを確かめてから移行用の経路を消す）。
 */
export async function fetchAssetManager(
  config: AssetManagerConfig,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {},
): Promise<Response> {
  const send = (secret: string) =>
    fetch(`${config.baseUrl}${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${secret}` } });
  const call = `${init.method ?? "GET"} ${path.split("?")[0]}`;

  if (!config.tokenName) {
    console.warn(`[asset-manager] 操作ごとの値が無いため、従来の値で呼びます: ${call}`);
    return send(config.secret);
  }

  const response = await send(config.secret);
  if (response.status !== 401) return response;
  // 作り直された値を次の呼び出しで読み直す。
  forgetSharedToken(config.tokenName);
  if (!config.legacySecret) return response;
  console.warn(`[asset-manager] ${config.tokenName} が401のため、従来の値で呼び直します: ${call}`);
  return send(config.legacySecret);
}

/**
 * 失敗の理由を、外へ出してよい粒度まで丸める。
 *
 * 例外の `message` にはURLが載ることがあり、URLが出ると内部の構成が漏れる。
 * HTTPステータスと例外の種別だけに落とす。
 */
export function describeFailure(cause: unknown): string {
  if (cause instanceof Response) {
    // 401（シークレット不一致）と404（相手側で対象ユーザーが決まらない）は原因が違うので、意味を添える。
    if (cause.status === 401) return "HTTP 401（シークレットが一致しない）";
    if (cause.status === 404) return "HTTP 404（Asset Manager側で対象ユーザーが見つからない）";
    return `HTTP ${cause.status}`;
  }
  if (cause instanceof Error) {
    if (cause.name === "TimeoutError") return `${TIMEOUT_MS}ms 以内に応答しなかった`;
    if (cause.name === "SyntaxError") return "JSONとして読めない応答が返った";
    if (cause.name === "UnexpectedResponseError") return "想定と異なる形の応答が返った";
    return "接続できなかった";
  }
  return "取得に失敗した";
}

/** 使うフィールドが揃っているかだけを確かめる。相手の仕様変更で黙って空になるのを防ぐ。 */
function isSnapshot(value: unknown): value is AssetManagerSubscriptionsSnapshot {
  if (value === null || typeof value !== "object") return false;
  const body = value as Record<string, unknown>;
  const summary = body["summary"];
  return (
    typeof body["asOf"] === "string" &&
    Array.isArray(body["subscriptions"]) &&
    summary !== null &&
    typeof summary === "object" &&
    typeof (summary as Record<string, unknown>)["fixedCostMonthlyTotalJpy"] === "number"
  );
}

/**
 * 固定費の一覧を取得する。整形は行わない（`src/core/views/money.ts` の仕事）。
 *
 * 解約済み（`ENDED`）は既定で除外されるため、クエリでは指定しない。
 */
export async function fetchSubscriptions(
  config: AssetManagerConfig,
): Promise<AssetManagerSubscriptionsSnapshot> {
  const res = await fetchAssetManager(config, "/api/subscriptions", {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // ここで Response 自体を throw する。describeFailure がステータスだけを取り出す。
  if (!res.ok) throw res;

  const body: unknown = await res.json();
  if (!isSnapshot(body)) {
    const error = new Error("unexpected response shape");
    error.name = "UnexpectedResponseError";
    throw error;
  }
  return body;
}
