import { readDaySpanConfig, TIMEOUT_MS } from "./index.ts";

/**
 * YoteiFlow（DaySpan）の未申請の勤務記録の読み取り（aide#1011、依存: yoteiflow#1973）。
 *
 * 正本は dayspan の docs/internal-api.md「`GET /api/internal/work/pending`」。
 * **判定（何が未申請か）はYoteiFlow側が正で、AIDEでは行わない。** 応答をそのまま橋渡しするだけで、
 * 日付の規則も記録の絞り込みも持たない。
 *
 * - 読み取り鍵（`AIDE_DAYSPAN_TOKEN`）で呼ぶ。書き込みは持たない
 * - 対象ユーザーは `AIDE_DAYSPAN_TARGET_EMAIL` 固定。引数には持たない
 * - **取得失敗を空の結果へ丸めない。** 「申請漏れなし」と「取れなかった」を混ぜると、
 *   利用者は漏れがあるのに安心してしまう。失敗は必ず `ok: false` で返す
 * - 勤務の記録は利用者の予定そのものなので、ここでは何もログへ出力しない
 */

export type WorkPendingFailureKind =
  | "unauthorized"
  | "not_configured"
  | "upstream_unavailable"
  | "unavailable"
  | "failed";

export type WorkPendingOutcome =
  | { ok: true; body: { timeZone: string; today: string; records: unknown[] } }
  | { ok: false; kind: WorkPendingFailureKind; reason: string }
  | "unconfigured";

function classify(status: number, body: Record<string, unknown> | null): WorkPendingFailureKind {
  const code = typeof body?.["error"] === "string" ? body["error"] : "";
  if (status === 401 || status === 403) return "unauthorized";
  // 勤務記録DBを繋いでいない。YoteiFlowの設定の問題で、再試行しても直らない。
  if (status === 409 && code === "work_database_not_configured") return "not_configured";
  // Notionの障害など。時間を置けば直りうる。
  if (status === 502) return "upstream_unavailable";
  if (status === 503) return "unavailable";
  // 本文の無い404は、この内部APIがまだ無い版のYoteiFlow。
  if (status === 404) return "unavailable";
  return "failed";
}

/** 応答がこの契約の形か。`records` が配列でなければ「空」と読まず失敗にする。 */
function isPendingBody(value: unknown): value is { timeZone: string; today: string; records: unknown[] } {
  if (!value || typeof value !== "object") return false;
  const body = value as Record<string, unknown>;
  return typeof body["timeZone"] === "string" && typeof body["today"] === "string" && Array.isArray(body["records"]);
}

export async function listPendingWorkRecords(): Promise<WorkPendingOutcome> {
  const config = await readDaySpanConfig();
  if (!config) return "unconfigured";
  try {
    const res = await fetch(`${config.baseUrl}/api/internal/work/pending`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${config.token}`,
        "x-target-email": config.targetEmail,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const parsed: unknown = await res.json().catch(() => null);
    if (res.ok) {
      return isPendingBody(parsed)
        ? { ok: true, body: parsed }
        : { ok: false, kind: "failed", reason: "応答を読み取れなかった" };
    }
    const body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    return { ok: false, kind: classify(res.status, body), reason: `HTTP ${res.status}` };
  } catch (cause) {
    const reason =
      cause instanceof Error && cause.name === "TimeoutError" ? `${TIMEOUT_MS}ms 以内に応答しなかった` : "接続できなかった";
    return { ok: false, kind: "failed", reason };
  }
}
