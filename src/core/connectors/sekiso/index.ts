import { forgetSharedToken, getSharedToken } from "../issue-deck/shared-tokens.ts";
import type { SekisoPrinterSnapshot } from "./types.ts";

/**
 * sekiso コネクタ（#1112）。
 *
 * 3Dプリンターの状態の正本は [sekiso](https://github.com/guchi-apps/sekiso) が持つ。**AIDEは集め直さず、
 * サーバー間参照用の読み取りAPI（`GET /api/internal/printer`）を叩くだけにする。**
 * フィラメントの在庫は専用の口を作らず、汎用の読み取り中継（`query_data`。`AIDE_DATA_APPS`）で読む。
 *
 * **キャッシュを挟まない。** 進捗も完了も鮮度そのものが価値で、ジョブ間隔ぶん古くなると
 * 「終わったか」に答えられなくなる。
 */

export const DEFAULT_BASE_URL = "https://sekiso.gucchii.com";

/** MCPの同期リクエストの中で叩くため、相手が落ちていてもツールが固まらないよう切る。 */
export const TIMEOUT_MS = 8_000;

const TOKEN_NAME = "SEKISO_AIDE_DATA_TOKEN";

export interface SekisoConfig {
  baseUrl: string;
  token: string;
}

/**
 * 設定を読む。トークンが取れなければ null（＝401を叩きに行かない）。
 * 値は issue-deck の共有トークンAPIから取得し、環境変数には置かない。
 *
 * **トークンは認証情報として扱う。** 戻り値をログ・レスポンスへ出さないこと。
 */
export async function readSekisoConfig(): Promise<SekisoConfig | null> {
  const token = await getSharedToken(TOKEN_NAME, "aide");
  if (!token) return null;

  const baseUrl = process.env["AIDE_SEKISO_URL"] ?? DEFAULT_BASE_URL;
  return { baseUrl: baseUrl.replace(/\/+$/, ""), token };
}

/**
 * 失敗の理由を、外へ出してよい粒度まで丸める。例外の `message` にはURLが載ることがあるため、
 * HTTPステータスと例外の種別だけに落とす。
 */
export function describeFailure(cause: unknown): string {
  if (cause instanceof Response) {
    if (cause.status === 401) return "HTTP 401（トークンが一致しない）";
    if (cause.status === 404) return "HTTP 404（内部APIが未実装のバージョン）";
    if (cause.status === 503) return "HTTP 503（相手側でトークンが未設定）";
    return `HTTP ${cause.status}`;
  }
  if (cause instanceof Error) {
    if (cause.name === "TimeoutError") return `${TIMEOUT_MS}ms 以内に応答しなかった`;
    if (cause.name === "SyntaxError") return "JSONとして読めない応答が返った";
    return "接続できなかった";
  }
  return "取得に失敗した";
}

/** 3Dプリンターの状態を1回で取得する。整形は行わない（`src/core/views/printer.ts` の仕事）。 */
export async function fetchPrinterState(config: SekisoConfig): Promise<SekisoPrinterSnapshot> {
  const res = await fetch(`${config.baseUrl}/api/internal/printer`, {
    headers: { authorization: `Bearer ${config.token}`, accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    // トークンを作り直した直後に、古い値をキャッシュの期限まで使い続けないため。
    if (res.status === 401) forgetSharedToken(TOKEN_NAME);
    // Response 自体を throw する。describeFailure がステータスだけを取り出す。
    throw res;
  }
  return (await res.json()) as SekisoPrinterSnapshot;
}
