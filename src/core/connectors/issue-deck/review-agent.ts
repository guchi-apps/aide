/**
 * issue-deck の全体レビュー・修正API（`POST /api/review-agent/tools/<name>`。issue-deck#4588）への中継（#651）。
 *
 * 認証・認可・状態遷移・冪等性の検証はすべて issue-deck 側にある。AIDEは**引数をそのまま渡し、
 * 応答をそのまま返すだけ**で、独自の判断を足さない（食い違いを作らない）。
 *
 * **専用トークン（`ida_…`）は、既存の共有鍵（共有トークンAPI・アップロード用シークレット）とは別物。**
 * issue-deck の設定＞フリート運用で発行し、取得/更新/再開の範囲と許可repositoryがトークン側で絞られる。
 * 値はAIDEだけが持ち、MCPの入力・出力・ログへは出さない。
 */

export const REVIEW_AGENT_TOOLS = [
  "list_release_candidates",
  "get_release_candidate",
  "get_fix_status",
  "claim_fix",
  "release_fix",
  "pause_fix",
  "resume_fix",
  "report_fix_test",
  "report_fix_review",
] as const;

export type ReviewAgentToolName = (typeof REVIEW_AGENT_TOOLS)[number];

export interface ReviewAgentConfig {
  baseUrl: string;
  token: string;
}

const REQUEST_TIMEOUT_MS = 30_000;

/** どちらかが無ければ null（＝送信しない）。戻り値はログ・応答へ出さない。 */
export function readReviewAgentConfig(env: NodeJS.ProcessEnv = process.env): ReviewAgentConfig | null {
  const baseUrl = (env["AIDE_ISSUE_DECK_URL"] ?? "").trim().replace(/\/+$/, "");
  const token = (env["AIDE_ISSUE_DECK_REVIEW_AGENT_TOKEN"] ?? "").trim();
  if (!baseUrl || !token) return null;
  return { baseUrl, token };
}

export type ReviewAgentOutcome =
  | { ok: true; body: unknown }
  | { ok: false; httpStatus: number | null; body: unknown; reason: string };

/** 例外の message にはURLが載りうるので、外へ出してよい粒度に丸める。 */
export async function callReviewAgentTool(
  config: ReviewAgentConfig,
  name: ReviewAgentToolName,
  args: Record<string, unknown>,
): Promise<ReviewAgentOutcome> {
  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}/api/review-agent/tools/${name}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    const kind = cause instanceof Error ? cause.name : "Error";
    return { ok: false, httpStatus: null, body: null, reason: `issue-deckへ届きませんでした（${kind}）` };
  }

  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    // 拒否の応答（error・message・refetchRequired・details）は、呼び出し側が次の手を決める材料なのでそのまま返す。
    return { ok: false, httpStatus: response.status, body, reason: describeRejection(response.status, body) };
  }
  return { ok: true, body };
}

/**
 * 専用トークンの期限切れ・失効（`401 token_expired`／`token_revoked`）は、呼び出し側（Claude Code等）が
 * 取得し直しや再試行で回復できず、**人がトークンを差し替えるまで全ツールが失敗し続ける**（#957）。
 * 「HTTP 401」だけでは原因も直し方も伝わらないため、差し替え先まで reason に書く。値そのものは出さない。
 */
const TOKEN_REPLACE_STEPS =
  "issue-deckの設定＞フリート運用で同じ名前・操作範囲・repositoryの新トークンを発行し、" +
  "1Passwordの op://apps/aide/issue-deck-review-agent-token を差し替えて本番AIDEへ反映（GitHubのsecret同期・デプロイ）してください。" +
  "再試行では回復しません。";

function describeRejection(status: number, body: unknown): string {
  const error = body && typeof body === "object" ? (body as Record<string, unknown>)["error"] : undefined;
  if (status === 401 && error === "token_expired") {
    return `AIDEが持つissue-deck用の専用トークン（AIDE_ISSUE_DECK_REVIEW_AGENT_TOKEN）の期限が切れています。${TOKEN_REPLACE_STEPS}`;
  }
  if (status === 401 && error === "token_revoked") {
    return `AIDEが持つissue-deck用の専用トークン（AIDE_ISSUE_DECK_REVIEW_AGENT_TOKEN）は失効済みです。${TOKEN_REPLACE_STEPS}`;
  }
  return `issue-deckがHTTP ${status}を返しました`;
}
