/** ツールの分野。機能一覧（`/features`）はこの順にカードを並べる。 */
export const TOOL_AREAS = ["接続", "お金", "予定・タスク", "暮らし", "メール・知らせ", "開発・運用"] as const;
export type ToolArea = (typeof TOOL_AREAS)[number];

/**
 * 読み書きの区分。Morrow（`guchi-apps/morrow` の `docs/hermes-actions.md`）と同じ3つに揃える。
 *
 * - `read`: 環境を一切変更しない。`readOnlyHint: true` はこの区分から作る
 * - `reversible`: 書き込むが、対になる道具・相手の画面で元に戻せる
 * - `irreversible`: この経路から元に戻せない（削除・台帳への登録・送信・物理操作）
 *
 * **迷うものは書き込み側へ倒す**（書き込み扱いが安全側）。
 */
export type ToolAccess = "read" | "reversible" | "irreversible";

export interface ToolProfile {
  area: ToolArea;
  access: ToolAccess;
}

/**
 * 全ツールの分野と区分（#927）。**ツールを足すときはここへも足す**（足し忘れは `catalog.test.ts` が止める）。
 * scope は各ツールの `requiredScopes`、利用元は `src/web/map.ts` の `CALLERS` が正で、ここには持たない。
 */
export const TOOL_PROFILES: Record<string, ToolProfile> = {
  ping: { area: "接続", access: "read" },
  get_connection_permissions: { area: "接続", access: "read" },

  get_balances: { area: "お金", access: "read" },
  get_fixed_costs: { area: "お金", access: "read" },
  get_utility_bill_trend: { area: "お金", access: "read" },
  list_utility_bill_contracts: { area: "お金", access: "read" },
  get_utility_bill: { area: "お金", access: "read" },
  import_utility_bill: { area: "お金", access: "irreversible" },
  get_hourly_power_usage: { area: "お金", access: "read" },
  import_hourly_power_usage: { area: "お金", access: "irreversible" },
  list_subscriptions: { area: "お金", access: "read" },
  create_subscription: { area: "お金", access: "irreversible" },
  add_subscription_price: { area: "お金", access: "irreversible" },
  update_subscription: { area: "お金", access: "irreversible" },
  record_subscription_cancellation: { area: "お金", access: "irreversible" },
  list_card_withdrawals: { area: "お金", access: "read" },
  confirm_card_withdrawal: { area: "お金", access: "irreversible" },
  get_ledger_balances: { area: "お金", access: "read" },
  get_investment_performance: { area: "お金", access: "read" },
  get_subscription_breakdown: { area: "お金", access: "read" },
  list_credit_cards: { area: "お金", access: "read" },
  import_payment: { area: "お金", access: "irreversible" },
  // 保存はしないが、30分で切れる下書き（previewId）を Asset Manager に作る。
  preview_salary: { area: "お金", access: "reversible" },
  get_salary_approval_status: { area: "お金", access: "read" },
  commit_salary: { area: "お金", access: "irreversible" },
  get_salary: { area: "お金", access: "read" },
  get_furusato_status: { area: "お金", access: "read" },
  // 削除はこの経路に無い（誤登録は Asset Manager の画面で消す）。
  create_furusato_donation: { area: "お金", access: "irreversible" },

  list_events: { area: "予定・タスク", access: "read" },
  create_event: { area: "予定・タスク", access: "reversible" },
  // 変えられる項目はすべて同じ道具で設定し直せる（Morrowの判断と同じ）。上書きなので destructiveHint は別に付ける。
  update_event: { area: "予定・タスク", access: "reversible" },
  delete_event: { area: "予定・タスク", access: "irreversible" },
  list_tasks: { area: "予定・タスク", access: "read" },
  get_task: { area: "予定・タスク", access: "read" },
  create_task: { area: "予定・タスク", access: "reversible" },
  update_task: { area: "予定・タスク", access: "reversible" },
  complete_task: { area: "予定・タスク", access: "reversible" },
  reopen_task: { area: "予定・タスク", access: "reversible" },
  skip_task: { area: "予定・タスク", access: "reversible" },
  unskip_task: { area: "予定・タスク", access: "reversible" },
  create_travel: { area: "予定・タスク", access: "reversible" },
  get_travel: { area: "予定・タスク", access: "read" },
  // 追記は置き換えで戻せる。置き換え・消去は打ち直しが難しい内容が消えるので、利用側で確認を挟む（#974）。
  get_event_note: { area: "予定・タスク", access: "read" },
  append_event_note: { area: "予定・タスク", access: "reversible" },
  replace_event_note: { area: "予定・タスク", access: "irreversible" },
  append_travel_note: { area: "予定・タスク", access: "reversible" },
  replace_travel_note: { area: "予定・タスク", access: "irreversible" },
  // 停止・切り替えで出来た記録は delete_event で消せ、時刻・項目名は直し直せる。
  list_pending_work_records: { area: "予定・タスク", access: "read" },
  get_activity_status: { area: "予定・タスク", access: "read" },
  list_activity_records: { area: "予定・タスク", access: "read" },
  start_activity: { area: "予定・タスク", access: "reversible" },
  stop_activity: { area: "予定・タスク", access: "reversible" },
  update_running_activity: { area: "予定・タスク", access: "reversible" },
  update_activity_record: { area: "予定・タスク", access: "reversible" },

  get_weather: { area: "暮らし", access: "read" },
  get_garbage_collection: { area: "暮らし", access: "read" },
  get_current_location: { area: "暮らし", access: "read" },
  // 各アプリの目録と取得の中継（#1023）。
  list_data_sources: { area: "暮らし", access: "read" },
  query_data: { area: "暮らし", access: "read" },
  get_room_sensors: { area: "暮らし", access: "read" },
  get_aircon_status: { area: "暮らし", access: "read" },
  control_aircon: { area: "暮らし", access: "reversible" },
  list_room_buttons: { area: "暮らし", access: "read" },
  // 押したボタンの効果が道具から分からない物理操作。
  press_room_button: { area: "暮らし", access: "irreversible" },
  get_printer_status: { area: "暮らし", access: "read" },
  list_shopping_items: { area: "暮らし", access: "read" },
  // Notionの画面で戻せる（ページはゴミ箱から戻せる。購入済みは同じ道具の purchased: false で外せる）。
  add_shopping_item: { area: "暮らし", access: "reversible" },
  mark_shopping_item_purchased: { area: "暮らし", access: "reversible" },
  update_shopping_item: { area: "暮らし", access: "reversible" },
  // ゴミ箱から戻すのはNotionの画面で、この経路には戻す道具が無い（#1027）。
  delete_shopping_item: { area: "暮らし", access: "irreversible" },

  search_mail: { area: "メール・知らせ", access: "read" },
  get_mail: { area: "メール・知らせ", access: "read" },
  create_notification: { area: "メール・知らせ", access: "irreversible" },
  create_task_candidate: { area: "メール・知らせ", access: "irreversible" },
  save_daily_brief: { area: "メール・知らせ", access: "irreversible" },
  import_weekly_industry_report: { area: "メール・知らせ", access: "irreversible" },

  get_host_status: { area: "開発・運用", access: "read" },
  list_uptime_monitors: { area: "開発・運用", access: "read" },
  get_service_quotas: { area: "開発・運用", access: "read" },
  get_vps_memory: { area: "開発・運用", access: "read" },
  get_worker_assignment: { area: "開発・運用", access: "read" },
  set_worker_assignment: { area: "開発・運用", access: "reversible" },
  get_dev_status: { area: "開発・運用", access: "read" },
  get_repo_status: { area: "開発・運用", access: "read" },
  list_repo_labels: { area: "開発・運用", access: "read" },
  create_issue: { area: "開発・運用", access: "reversible" },
  upload_issue_image: { area: "開発・運用", access: "irreversible" },
  get_issue_deck_summary: { area: "開発・運用", access: "read" },
  list_issue_deck_items: { area: "開発・運用", access: "read" },
  list_claude_sessions: { area: "開発・運用", access: "read" },
  list_release_candidates: { area: "開発・運用", access: "read" },
  get_release_candidate: { area: "開発・運用", access: "read" },
  get_fix_status: { area: "開発・運用", access: "read" },
  claim_fix: { area: "開発・運用", access: "reversible" },
  release_fix: { area: "開発・運用", access: "reversible" },
  pause_fix: { area: "開発・運用", access: "reversible" },
  resume_fix: { area: "開発・運用", access: "reversible" },
  report_fix_test: { area: "開発・運用", access: "irreversible" },
  report_fix_review: { area: "開発・運用", access: "irreversible" },
  report_work: { area: "開発・運用", access: "irreversible" },
  list_work_reports: { area: "開発・運用", access: "read" },
};

/**
 * 改名前の名前（#927）。**一覧（`tools/list`）には出さず、呼び出し（`tools/call`）だけ新しい名前へ通す。**
 *
 * 接頭辞（`aide_` / `asset_manager_` / `kurashio_` / `issue_deck_`）をやめ「動作_対象」へ揃えた。
 * クライアントは道具の名前にサーバー名を前置きして見せるため（`mcp__…AIDE__aide_ping`）、
 * `aide_` は二重になっていた。旧名を一覧へ並べると同じ道具が2つずつ出てツールの選択が曖昧になるので、
 * 呼び出しだけを受ける。呼ばれた旧名はアクセス記録（`data/mcp-access.json` の `tool`）にそのまま残るため、
 * **旧名が呼ばれなくなったのを確かめてから、この表ごと消す。**
 */
export const RENAMED_TOOLS: Record<string, string> = {
  aide_ping: "ping",
  aide_connection_permissions: "get_connection_permissions",
  aide_balances: "get_balances",
  aide_fixed_costs: "get_fixed_costs",
  aide_utility_bills: "get_utility_bill_trend",
  kurashio_utility_bill_contracts: "list_utility_bill_contracts",
  kurashio_get_utility_bill: "get_utility_bill",
  kurashio_import_utility_bill: "import_utility_bill",
  kurashio_get_kepco_hourly: "get_hourly_power_usage",
  kurashio_import_kepco_hourly: "import_hourly_power_usage",
  asset_manager_subscriptions: "list_subscriptions",
  asset_manager_create_subscription: "create_subscription",
  asset_manager_add_subscription_price: "add_subscription_price",
  asset_manager_update_subscription: "update_subscription",
  asset_manager_record_subscription_cancellation: "record_subscription_cancellation",
  asset_manager_card_withdrawals: "list_card_withdrawals",
  asset_manager_confirm_card_withdrawal: "confirm_card_withdrawal",
  asset_manager_import_payment: "import_payment",
  asset_manager_salary_preview: "preview_salary",
  asset_manager_salary_approval_status: "get_salary_approval_status",
  asset_manager_salary_commit: "commit_salary",
  asset_manager_salary_lookup: "get_salary",
  aide_schedule: "list_events",
  aide_create_event: "create_event",
  aide_update_event: "update_event",
  aide_delete_event: "delete_event",
  aide_tasks: "list_tasks",
  aide_get_task: "get_task",
  aide_create_task: "create_task",
  aide_update_task: "update_task",
  aide_complete_task: "complete_task",
  aide_reopen_task: "reopen_task",
  aide_skip_task: "skip_task",
  aide_unskip_task: "unskip_task",
  aide_shopping_list: "list_shopping_items",
  aide_shopping_add: "add_shopping_item",
  aide_shopping_purchased: "mark_shopping_item_purchased",
  aide_create_travel: "create_travel",
  aide_get_travel: "get_travel",
  aide_weather: "get_weather",
  aide_garbage_collection: "get_garbage_collection",
  aide_current_location: "get_current_location",
  aide_room_sensors: "get_room_sensors",
  aide_aircon_status: "get_aircon_status",
  aide_aircon_control: "control_aircon",
  aide_room_buttons: "list_room_buttons",
  aide_room_press: "press_room_button",
  aide_printer_status: "get_printer_status",
  aide_mail_search: "search_mail",
  aide_mail_get: "get_mail",
  aide_create_notification: "create_notification",
  aide_create_task_candidate: "create_task_candidate",
  aide_save_daily_brief: "save_daily_brief",
  aide_research_desk_import_weekly_report: "import_weekly_industry_report",
  aide_host_status: "get_host_status",
  aide_uptime_monitors: "list_uptime_monitors",
  aide_service_quotas: "get_service_quotas",
  aide_vps_memory: "get_vps_memory",
  aide_worker_assignment: "get_worker_assignment",
  aide_set_worker_assignment: "set_worker_assignment",
  aide_dev_status: "get_dev_status",
  aide_repo_status: "get_repo_status",
  aide_repo_labels: "list_repo_labels",
  aide_create_issue: "create_issue",
  issue_deck_upload_image: "upload_issue_image",
  aide_issue_deck_summary: "get_issue_deck_summary",
  aide_issue_deck_items: "list_issue_deck_items",
  aide_claude_sessions: "list_claude_sessions",
  issue_deck_list_release_candidates: "list_release_candidates",
  issue_deck_get_release_candidate: "get_release_candidate",
  issue_deck_get_fix_status: "get_fix_status",
  issue_deck_claim_fix: "claim_fix",
  issue_deck_release_fix: "release_fix",
  issue_deck_pause_fix: "pause_fix",
  issue_deck_resume_fix: "resume_fix",
  issue_deck_report_fix_test: "report_fix_test",
  issue_deck_report_fix_review: "report_fix_review",
  aide_report_work: "report_work",
  aide_work_reports: "list_work_reports",
};
