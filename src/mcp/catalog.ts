import { ToolRegistry } from "./registry.ts";
import { activityTools } from "./tools/activities.ts";
import { airconControlTool } from "./tools/aircon-control.ts";
import { claudeSessionsTool } from "./tools/claude-sessions.ts";
import { createEventTool } from "./tools/create-event.ts";
import { deleteEventTool } from "./tools/delete-event.ts";
import { updateEventTool } from "./tools/update-event.ts";
import { noteTools } from "./tools/notes.ts";
import { devStatusTool, repoLabelsTool, repoStatusTool } from "./tools/dev.ts";
import { garbageCollectionTool } from "./tools/garbage.ts";
import { issueDeckUploadImageTool } from "./tools/issue-deck.ts";
import { issueDeckReviewAgentTools } from "./tools/issue-deck-review-agent.ts";
import { issueDeckItemsTool, issueDeckSummaryTool } from "./tools/issue-deck-summary.ts";
import { createIssueTool } from "./tools/issue.ts";
import { balancesTool, fixedCostsTool } from "./tools/money.ts";
import {
  createNotificationTool,
  createTaskCandidateTool,
  saveDailyBriefTool,
} from "./tools/notifications.ts";
import { hostStatusTool, serviceQuotasTool, uptimeMonitorsTool } from "./tools/ops.ts";
import { connectionPermissionsTool } from "./tools/connection-permissions.ts";
import { currentLocationTool } from "./tools/location.ts";
import { mailGetTool, mailSearchTool } from "./tools/mail.ts";
import { pingTool } from "./tools/ping.ts";
import { printerStatusTool } from "./tools/printer.ts";
import { roomButtonsTool, roomPressTool } from "./tools/room-control.ts";
import { airconStatusTool, roomSensorsTool } from "./tools/room.ts";
import { scheduleTool } from "./tools/schedule.ts";
import { shoppingAddTool, shoppingDeleteTool, shoppingListTool, shoppingPurchasedTool, shoppingUpdateTool } from "./tools/shopping.ts";
import {
  completeTaskTool,
  createTaskTool,
  getTaskTool,
  listTasksTool,
  reopenTaskTool,
  skipTaskTool,
  unskipTaskTool,
  updateTaskTool,
} from "./tools/tasks.ts";
import { listPendingWorkRecordsTool } from "./tools/work-pending.ts";
import { listDataSourcesTool, queryDataTool } from "./tools/app-data.ts";
import { createTravelTool, getTravelTool } from "./tools/travels.ts";
import { utilityBillsTool } from "./tools/utility-bills.ts";
import { kurashioGetKepcoHourlyTool, kurashioImportKepcoHourlyTool } from "./tools/kurashio-kepco-hourly.ts";
import { kurashioBillContractsTool, kurashioGetBillTool, kurashioImportBillTool } from "./tools/kurashio-bills.ts";
import { vpsMemoryTool } from "./tools/vps-memory.ts";
import { weatherTool } from "./tools/weather.ts";
import { setWorkerAssignmentTool, workerAssignmentTool } from "./tools/worker-assignment.ts";
import {
  assetManagerAddSubscriptionPriceTool,
  assetManagerRecordSubscriptionCancellationTool,
  assetManagerUpdateSubscriptionTool,
  assetManagerCreateSubscriptionTool,
  assetManagerImportPaymentTool,
  assetManagerSubscriptionsTool,
  assetManagerCardWithdrawalsTool,
  assetManagerConfirmCardWithdrawalTool,
} from "./tools/asset-manager.ts";
import {
  assetManagerAccountBalancesTool,
  assetManagerCreditCardsTool,
  assetManagerInvestmentsTool,
  assetManagerSubscriptionBreakdownTool,
} from "./tools/finance.ts";
import {
  assetManagerSalaryApprovalStatusTool,
  assetManagerSalaryCommitTool,
  assetManagerSalaryLookupTool,
  assetManagerSalaryPreviewTool,
} from "./tools/salary-agent.ts";
import { createFurusatoDonationTool, getFurusatoStatusTool } from "./tools/furusato.ts";
import { researchDeskImportWeeklyReportTool } from "./tools/research-desk.ts";
import { reportWorkTool, workReportsTool } from "./tools/work-reports.ts";
import { RENAMED_TOOLS, TOOL_PROFILES } from "./tool-profiles.ts";

/** 既存のものを上書き・削除しうるツール。`destructiveHint: true` を宣言する（区分の「取り消せない」とは別の軸）。 */
export const DESTRUCTIVE_TOOLS = ["delete_event", "delete_shopping_item"] as const;

/**
 * MCPに出すツールの登録簿を組み立てる。**ツールを足すときはここへ足す。**
 *
 * `src/server.ts` のモジュール直下で組み立てていたものを関数へ切り出した（#328）。
 * `server.ts` は読み込んだ時点で認証設定を読み `listen()` まで走るためテストから読み込めず、
 * アプリ連携の図（`src/web/map.ts`）に全ツールが載っているかを本物の登録簿で確かめられなかった。
 *
 * **ツールは「1つの問い」ごとに立てる**（#373）。1本に複数の問いを畳むと、片方だけ
 * 尋ねられたときにも全部が返り、応答がその問いに対して大きすぎる。読み取りと書き込みは
 * 必ず別のツールにする（クライアント側で「常に許可」にしたときに書き込みまで素通しになる）。
 */
export function buildToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(pingTool);
  // 接続診断（#629）。pingへ足さず専用の読み取りツールにし、どのscopeも要求しない。
  registry.register(connectionPermissionsTool);
  // お金は「いま持っている額」（ストック）と「毎月出ていく額」（フロー）で分ける（#373）。
  registry.register(balancesTool);
  registry.register(fixedCostsTool);
  // 電気代・ガス代（#324）。種類と期間を取るため固定費・残高へは畳まない。
  registry.register(utilityBillsTool);
  // kurashioの月次請求（#678）。get_utility_bill_trend も同じ請求を推移として読む（#714）。読み取りと書き込みは別ツール・別scope。
  registry.register(kurashioBillContractsTool);
  registry.register(kurashioGetBillTool);
  registry.register(kurashioImportBillTool);
  // kurashioの関西電力 時間別kWh（#692）。月次請求とは別のscope・別の書込トークン。
  registry.register(kurashioGetKepcoHourlyTool);
  registry.register(kurashioImportKepcoHourlyTool);
  // 運用は区画ごとに分ける（#373）。ホスト指標・外形監視・残枠は別々の問い。
  registry.register(hostStatusTool);
  registry.register(uptimeMonitorsTool);
  registry.register(serviceQuotasTool);
  // 部屋も測定値とエアコンで問いが違う（#373）。
  registry.register(roomSensorsTool);
  registry.register(airconStatusTool);
  // 3Dプリンター（#378）。部屋の測定値とは問いが違う。進捗・完了・エラー・温度は同じ1台の同じ時点の値なので1本。
  registry.register(printerStatusTool);
  // 照明などの操作（#317）。**一覧と押すを分けている**（Zaimと同じ理由）。
  registry.register(roomButtonsTool);
  registry.register(roomPressTool);
  // エアコンの操作（#316）。読み取り（get_aircon_status）と分けている（照明・Zaimと同じ理由）。
  registry.register(airconControlTool);
  // 現在地の最終測位（#715）。専用scope `location:read`。保存位置の書き込みはMCPには置かない。
  registry.register(currentLocationTool);
  // 受信メールの検索・本文取得（#905）。読み取りだけ。専用scope `mail:read` と本人照合つき。送信・整理の道具は置かない。
  registry.register(mailSearchTool);
  registry.register(mailGetTool);
  registry.register(weatherTool);
  registry.register(scheduleTool);
  // 正式なNotionタスクはYoteiFlowの専用APIだけを通す。読み取りと書き込みはOAuth scopeも別。
  registry.register(listTasksTool);
  registry.register(getTaskTool);
  registry.register(createTaskTool);
  registry.register(updateTaskTool);
  registry.register(completeTaskTool);
  registry.register(reopenTaskTool);
  registry.register(skipTaskTool);
  registry.register(unskipTaskTool);
  // 固定の買い物リスト（#926）。AIDEがNotionを直接叩くのはこれだけ。読み取りと書き込みは別ツール・別scope。
  registry.register(shoppingListTool);
  registry.register(shoppingAddTool);
  registry.register(shoppingPurchasedTool);
  registry.register(shoppingUpdateTool);
  registry.register(shoppingDeleteTool);
  registry.register(garbageCollectionTool);
  // 予定の新規作成（#243）。読み取り（list_events）と書き込みを分けている（Zaimと同じ理由）。
  registry.register(createEventTool);
  registry.register(updateEventTool);
  registry.register(deleteEventTool);
  // YoteiFlowの移動（#707）。通常予定の作成では代替しない。読戻しと登録はscopeも別。
  registry.register(createTravelTool);
  registry.register(getTravelTool);
  // 予定・移動のメモ（#974）。追記と置き換えは、利用側が確認の要否を道具名で分けられるよう別ツール。
  for (const tool of noteTools) registry.register(tool);
  // YoteiFlowの未申請の勤務記録（#1011）。読み取り専用。
  registry.register(listPendingWorkRecordsTool);
  // 各アプリの目録と取得の中継（#1023）。読み取り専用・scope data:read。アプリを足しても道具は増やさない。
  registry.register(listDataSourcesTool);
  registry.register(queryDataTool);
  // YoteiFlowの活動記録（#939）。読み取りと書き込みは別ツール・別scope。
  for (const tool of activityTools) registry.register(tool);
  // 開発状況は俯瞰・1リポジトリの詳細・起票用ラベルで分ける（#373）。
  registry.register(devStatusTool);
  registry.register(repoStatusTool);
  registry.register(repoLabelsTool);
  registry.register(createIssueTool);
  // IssueDeckへの画像アップロード（#449）。起票（create_issue）とは別ツールにしている。
  registry.register(issueDeckUploadImageTool);
  // issue-deckの全体レビュー・修正API（#651）。issue-deckの専用トークンで中継するだけで、判断はissue-deck側。
  for (const tool of issueDeckReviewAgentTools) registry.register(tool);
  // IssueDeckの進捗・要対応・予約の読み取り（#569）。GitHub由来の get_dev_status とは別。集計はIssueDeck側。
  registry.register(issueDeckSummaryTool);
  registry.register(issueDeckItemsTool);
  // 本番issue-deckのVPSメモリ計測結果の読み取り（#608）。計測・集計はissue-deck側で、AIDEは中継のみ。
  registry.register(vpsMemoryTool);
  registry.register(claudeSessionsTool);
  registry.register(workerAssignmentTool);
  registry.register(setWorkerAssignmentTool);
  registry.register(assetManagerImportPaymentTool);
  // サブスクの読み取りと書き込みは、クライアント側の承認を分けるため別ツールにする（#345, #346）。
  registry.register(assetManagerSubscriptionsTool);
  registry.register(assetManagerCreateSubscriptionTool);
  registry.register(assetManagerAddSubscriptionPriceTool);
  registry.register(assetManagerUpdateSubscriptionTool);
  registry.register(assetManagerRecordSubscriptionCancellationTool);
  // カード引き落とし見込み（Morrow#910）。読み取りと、メールの確定額での上書きは別ツール。
  registry.register(assetManagerCardWithdrawalsTool);
  registry.register(assetManagerConfirmCardWithdrawalTool);
  // 金融情報の読み取り（#1020。Asset Manager 側は asset-manager#1960）。必要なものだけ渡すため種類ごとに分ける。
  registry.register(assetManagerAccountBalancesTool);
  registry.register(assetManagerInvestmentsTool);
  registry.register(assetManagerSubscriptionBreakdownTool);
  registry.register(assetManagerCreditCardsTool);
  // 給与明細メールの代理登録（#725）。給与専用で、支出ツールとは別。プレビュー・読み戻しと保存はscopeも別。
  registry.register(assetManagerSalaryPreviewTool);
  registry.register(assetManagerSalaryApprovalStatusTool);
  registry.register(assetManagerSalaryCommitTool);
  registry.register(assetManagerSalaryLookupTool);
  // ふるさと納税の残り枠の確認と寄付の登録（#987。Asset Manager 側は asset-manager#1877）。
  registry.register(getFurusatoStatusTool);
  registry.register(createFurusatoDonationTool);
  registry.register(researchDeskImportWeeklyReportTool);
  registry.register(createNotificationTool);
  registry.register(createTaskCandidateTool);
  registry.register(saveDailyBriefTool);
  // dotの作業報告（#609）。読み取りと書き込みは別ツール・別scope。通知・タスク候補の登録では代用しない。
  registry.register(reportWorkTool);
  registry.register(workReportsTool);
  // 振る舞いの宣言（#823）。Hermes Agent などは readOnlyHint の無い道具を書き込みとして毎回承認にする。
  // 読み取りの宣言は区分（`tool-profiles.ts`）から作る。手書きの表を別に持たない（#927）。
  for (const [name, profile] of Object.entries(TOOL_PROFILES)) {
    if (profile.access === "read") registry.annotate(name, { readOnlyHint: true });
  }
  for (const name of DESTRUCTIVE_TOOLS) registry.annotate(name, { readOnlyHint: false, destructiveHint: true });
  registry.annotate("update_event", { readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  // 買い物リストの項目の上書き（#1027）。同じ内容の再送は何も書かない。
  registry.annotate("update_shopping_item", { readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  // メモの置き換え・消去は上書き（#974）。
  for (const name of ["replace_travel_note", "replace_event_note"]) {
    registry.annotate(name, { readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  }
  // 時刻・項目名の上書き。同じ内容の再送は照合で止まり、追加の影響が無い（#939）。
  for (const name of ["update_running_activity", "update_activity_record"]) {
    registry.annotate(name, { readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  }
  // 同じ sourceKey の再送は何も変えない（冪等）。別の sourceKey では見込みを上書きする。
  registry.annotate("confirm_card_withdrawal", { readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  // 改名前の名前は呼び出しだけ受ける（一覧には出さない）。
  for (const [oldName, newName] of Object.entries(RENAMED_TOOLS)) registry.alias(oldName, newName);
  return registry;
}
