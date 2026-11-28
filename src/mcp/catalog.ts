import { ToolRegistry } from "./registry.ts";
import { airconControlTool } from "./tools/aircon-control.ts";
import { claudeSessionsTool } from "./tools/claude-sessions.ts";
import { createEventTool } from "./tools/create-event.ts";
import { deleteEventTool } from "./tools/delete-event.ts";
import { updateEventTool } from "./tools/update-event.ts";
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
import { shoppingAddTool, shoppingListTool, shoppingPurchasedTool } from "./tools/shopping.ts";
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
import { createTravelTool, getTravelTool } from "./tools/travels.ts";
import { utilityBillsTool } from "./tools/utility-bills.ts";
import { kurashioGetKepcoHourlyTool, kurashioImportKepcoHourlyTool } from "./tools/kurashio-kepco-hourly.ts";
import { kurashioBillContractsTool, kurashioGetBillTool, kurashioImportBillTool } from "./tools/kurashio-bills.ts";
import { vpsMemoryTool } from "./tools/vps-memory.ts";
import { weatherTool } from "./tools/weather.ts";
import { setWorkerAssignmentTool, workerAssignmentTool } from "./tools/worker-assignment.ts";
import { zaimMasterTool, zaimPaymentTool } from "./tools/zaim.ts";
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
  assetManagerSalaryApprovalStatusTool,
  assetManagerSalaryCommitTool,
  assetManagerSalaryLookupTool,
  assetManagerSalaryPreviewTool,
} from "./tools/salary-agent.ts";
import { researchDeskImportWeeklyReportTool } from "./tools/research-desk.ts";
import { reportWorkTool, workReportsTool } from "./tools/work-reports.ts";

/** 環境を一切変更しないツール。`readOnlyHint: true` を宣言する。迷うものは入れない（書き込み扱いが安全側）。 */
export const READ_ONLY_TOOLS = [
  "aide_ping",
  "aide_connection_permissions",
  "aide_balances",
  "aide_fixed_costs",
  "aide_utility_bills",
  "kurashio_utility_bill_contracts",
  "kurashio_get_utility_bill",
  "kurashio_get_kepco_hourly",
  "aide_host_status",
  "aide_uptime_monitors",
  "aide_service_quotas",
  "aide_room_sensors",
  "aide_aircon_status",
  "aide_printer_status",
  "aide_room_buttons",
  "aide_current_location",
  "aide_mail_search",
  "aide_mail_get",
  "aide_weather",
  "aide_schedule",
  "aide_tasks",
  "aide_get_task",
  "aide_shopping_list",
  "aide_garbage_collection",
  "aide_get_travel",
  "aide_dev_status",
  "aide_repo_status",
  "aide_repo_labels",
  "aide_issue_deck_summary",
  "aide_issue_deck_items",
  "aide_vps_memory",
  "aide_claude_sessions",
  "aide_worker_assignment",
  "aide_work_reports",
  "aide_zaim_master", // 廃止済み。呼んでも何も書かない
  "aide_zaim_payment", // 廃止済み。呼んでも何も書かない
  "asset_manager_subscriptions",
  "asset_manager_card_withdrawals",
  "asset_manager_salary_approval_status",
  "asset_manager_salary_lookup",
  "issue_deck_list_release_candidates",
  "issue_deck_get_release_candidate",
  "issue_deck_get_fix_status",
] as const;

/** 取り消せない書き込み。`destructiveHint: true` を宣言する。 */
export const DESTRUCTIVE_TOOLS = ["aide_delete_event"] as const;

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
  // kurashioの月次請求（#678）。aide_utility_bills も同じ請求を推移として読む（#714）。読み取りと書き込みは別ツール・別scope。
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
  // エアコンの操作（#316）。読み取り（aide_aircon_status）と分けている（照明・Zaimと同じ理由）。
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
  registry.register(garbageCollectionTool);
  // 予定の新規作成（#243）。読み取り（aide_schedule）と書き込みを分けている（Zaimと同じ理由）。
  registry.register(createEventTool);
  registry.register(updateEventTool);
  registry.register(deleteEventTool);
  // YoteiFlowの移動（#707）。通常予定の作成では代替しない。読戻しと登録はscopeも別。
  registry.register(createTravelTool);
  registry.register(getTravelTool);
  // 開発状況は俯瞰・1リポジトリの詳細・起票用ラベルで分ける（#373）。
  registry.register(devStatusTool);
  registry.register(repoStatusTool);
  registry.register(repoLabelsTool);
  registry.register(createIssueTool);
  // IssueDeckへの画像アップロード（#449）。起票（aide_create_issue）とは別ツールにしている。
  registry.register(issueDeckUploadImageTool);
  // issue-deckの全体レビュー・修正API（#651）。issue-deckの専用トークンで中継するだけで、判断はissue-deck側。
  for (const tool of issueDeckReviewAgentTools) registry.register(tool);
  // IssueDeckの進捗・要対応・予約の読み取り（#569）。GitHub由来の aide_dev_status とは別。集計はIssueDeck側。
  registry.register(issueDeckSummaryTool);
  registry.register(issueDeckItemsTool);
  // 本番issue-deckのVPSメモリ計測結果の読み取り（#608）。計測・集計はissue-deck側で、AIDEは中継のみ。
  registry.register(vpsMemoryTool);
  registry.register(claudeSessionsTool);
  registry.register(workerAssignmentTool);
  registry.register(setWorkerAssignmentTool);
  // Zaimへの支出登録（#135）。**読み取り（候補の一覧）と書き込み（登録）を分けている。**
  // 1本に畳むと、Claude Code側で「常に許可」にしたときに書き込みまで素通しになる。
  registry.register(zaimMasterTool);
  registry.register(zaimPaymentTool);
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
  // 給与明細メールの代理登録（#725）。給与専用で、支出ツールとは別。プレビュー・読み戻しと保存はscopeも別。
  registry.register(assetManagerSalaryPreviewTool);
  registry.register(assetManagerSalaryApprovalStatusTool);
  registry.register(assetManagerSalaryCommitTool);
  registry.register(assetManagerSalaryLookupTool);
  registry.register(researchDeskImportWeeklyReportTool);
  registry.register(createNotificationTool);
  registry.register(createTaskCandidateTool);
  registry.register(saveDailyBriefTool);
  // dotの作業報告（#609）。読み取りと書き込みは別ツール・別scope。通知・タスク候補の登録では代用しない。
  registry.register(reportWorkTool);
  registry.register(workReportsTool);
  // 振る舞いの宣言（#823）。Hermes Agent などは readOnlyHint の無い道具を書き込みとして毎回承認にする。
  for (const name of READ_ONLY_TOOLS) registry.annotate(name, { readOnlyHint: true });
  for (const name of DESTRUCTIVE_TOOLS) registry.annotate(name, { readOnlyHint: false, destructiveHint: true });
  registry.annotate("aide_update_event", { readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  // 同じ sourceKey の再送は何も変えない（冪等）。別の sourceKey では見込みを上書きする。
  registry.annotate("asset_manager_confirm_card_withdrawal", { readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  return registry;
}
