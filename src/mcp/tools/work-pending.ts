import { listPendingWorkRecords, type WorkPendingFailureKind } from "../../core/connectors/dayspan/work.ts";
import type { Tool, ToolResult } from "../types.ts";

/**
 * YoteiFlowの勤務記録のうち、手続きが残っているもの（出張の事前申請・事後登録、年休の事前申請）の読み取り（aide#1011）。
 *
 * Morrowが仕事開始の合図で申請漏れを確かめるための道具。**読み取り専用**で、判定はYoteiFlow側が正（AIDEは行わない）。
 * 契約の正本は dayspan の docs/internal-api.md。OAuth scope は `work:read`。
 *
 * **失敗は必ず `isError: true` と `{ ok: false, kind }` で返す。** 成功時の `records: []` は
 * 「確かめた結果、未申請なし」を意味し、取得できなかったこととは混ぜない。
 */
const WORK_READ = ["work:read"] as const;

function success(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false };
}

function failure(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: true };
}

const NOT_CHECKED = "**申請漏れの有無は確かめられていません。「未申請なし」とは伝えないでください。**";

const NEXT: Record<WorkPendingFailureKind, string> = {
  unauthorized: `認証が拒否されました。鍵の設定を確認してください（再試行しても同じです）。${NOT_CHECKED}`,
  not_configured: `YoteiFlow側で勤務記録DBが未設定です（再試行しても直りません）。${NOT_CHECKED}`,
  upstream_unavailable: `YoteiFlowが勤務記録（Notion）を取得できませんでした。時間を置いて再試行できます。${NOT_CHECKED}`,
  unavailable: `YoteiFlow側がこのAPIを受け付けていません（未デプロイ・鍵未設定など）。${NOT_CHECKED}`,
  failed: `取得できませんでした。時間を置いて再試行できます。${NOT_CHECKED}`,
};

export const listPendingWorkRecordsTool: Tool = {
  name: "list_pending_work_records",
  requiredScopes: WORK_READ,
  description:
    "YoteiFlowの勤務記録のうち、手続きが残っている出張・年休を返す読み取り専用ツール。" +
    "出張の事前申請が未、または終了日を過ぎても事後登録が未のもの（年休は事前申請が未のもの）だけが対象。" +
    "各記録の id・kind（business_trip=出張／annual_leave=年休）・startDate・endDate・todos" +
    "（pre_apply=事前申請／post_register=事後登録）・path（YoteiFlowで開く画面のパス）を、開始日順に返す。" +
    "メモ・場所・金額などは返さない。**何が未申請かの判定はYoteiFlow側が正で、AIDEでは行わない。**" +
    "仕事の開始時に申請漏れを知らせる用途。入力は無い。" +
    "**records が空配列なら、確かめたうえで未申請なし。** 取得に失敗したときは isError: true で " +
    "{ ok: false, kind, reason, next } を返し、records は含めない（失敗を「未申請なし」と伝えない）。",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => {
    const outcome = await listPendingWorkRecords();
    if (outcome === "unconfigured") {
      return failure({
        ok: false,
        kind: "not_configured",
        reason: "未設定（YoteiFlowの鍵または AIDE_DAYSPAN_TARGET_EMAIL が無い）",
        next: `AIDE側の設定が不足しています。${NOT_CHECKED}`,
      });
    }
    if (!outcome.ok) {
      return failure({ ok: false, kind: outcome.kind, reason: outcome.reason, next: NEXT[outcome.kind] });
    }
    return success({ ok: true, ...outcome.body });
  },
};
