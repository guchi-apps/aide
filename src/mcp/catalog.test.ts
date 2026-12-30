import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildToolRegistry } from "./catalog.ts";
import { RENAMED_TOOLS, TOOL_AREAS, TOOL_PROFILES } from "./tool-profiles.ts";

/**
 * 登録簿の形を守る（#373）。
 *
 * MCPツールは「1つの問い」ごとに立てる方針へ寄せた。**方針は description の文面にしか
 * 残らないので、畳み戻し・取り違えをここで機械的に止める。**
 */

const TOOLS = buildToolRegistry().list();
const NAMES = TOOLS.map((tool) => tool.name);

function tool(name: string) {
  const found = TOOLS.find((candidate) => candidate.name === name);
  assert.ok(found, `登録されていないツール: ${name}`);
  return found;
}

describe("MCPツールの登録簿", () => {
  it("問いの単位へ分けたツールがすべて登録されている", () => {
    for (const name of [
      "get_balances",
      "get_fixed_costs",
      "get_host_status",
      "list_uptime_monitors",
      "get_service_quotas",
      "get_room_sensors",
      "get_aircon_status",
      "get_printer_status",
      "get_weather",
      "get_garbage_collection",
      "get_dev_status",
      "get_repo_status",
      "list_repo_labels",
      "list_tasks",
      "get_task",
      "list_shopping_items",
      "add_shopping_item",
      "mark_shopping_item_purchased",
      "update_shopping_item",
      "delete_shopping_item",
    ]) {
      assert.ok(NAMES.includes(name), `登録されていない: ${name}`);
    }
  });

  it("畳んでいた頃のツールは残っていない", () => {
    // 名前が残っていると、同じ問いに答えるツールが2セット並ぶ。
    for (const name of [
      "aide_money_summary",
      "aide_ops_status",
      "aide_room_status",
      "aide_daily_briefing",
    ]) {
      assert.ok(!NAMES.includes(name), `分割前のツールが残っている: ${name}`);
    }
  });

  it("ツール名が重複しない", () => {
    assert.equal(new Set(NAMES).size, NAMES.length);
  });

  it("すべてのツールが説明と入力スキーマを持つ", () => {
    for (const entry of TOOLS) {
      // 説明はClaudeのツール選択そのもの。空のまま登録されると、選ばれないか誤って選ばれる。
      assert.ok(entry.description.length > 20, `説明が短すぎる: ${entry.name}`);
      assert.equal(entry.inputSchema["type"], "object", `inputSchema が object でない: ${entry.name}`);
      // 知らない引数を黙って受けると、Claudeの綴り間違いが素通りする。
      assert.equal(entry.inputSchema["additionalProperties"], false, `additionalProperties: ${entry.name}`);
    }
  });

  it("書き込みツールは dryRun を持つ", () => {
    // **どれも取り消せない経路。** 送る前に内容を確かめる口を必ず残す。
    for (const name of [
      "create_issue",
      "upload_issue_image",
      "create_event",
      "update_event",
      "delete_event",
      "append_event_note",
      "replace_event_note",
      "append_travel_note",
      "replace_travel_note",
      "press_room_button",
      "control_aircon",
      "import_utility_bill",
      "import_hourly_power_usage",
      "add_shopping_item",
      "mark_shopping_item_purchased",
      "update_shopping_item",
      "delete_shopping_item",
      "start_activity",
      "stop_activity",
      "update_running_activity",
      "update_activity_record",
      "create_furusato_donation",
    ]) {
      const properties = tool(name).inputSchema["properties"] as Record<string, unknown>;
      assert.ok(properties["dryRun"], `dryRun が無い: ${name}`);
      assert.match(tool(name).description, /dryRun/, `dryRun の案内が説明に無い: ${name}`);
    }
  });

  it("正式タスクの読み取りと書き込みはOAuth scopeでも分離する", () => {
    const registry = buildToolRegistry();
    assert.deepEqual(registry.get("list_tasks")?.requiredScopes, ["tasks:read"]);
    for (const name of ["create_task", "update_task", "complete_task", "reopen_task", "skip_task", "unskip_task"]) {
      assert.deepEqual(registry.get(name)?.requiredScopes, ["tasks:write"], name);
    }
  });

  it("買い物リストの読み取りと書き込みはOAuth scopeでも分離する", () => {
    const registry = buildToolRegistry();
    assert.deepEqual(registry.get("list_shopping_items")?.requiredScopes, ["shopping:read"]);
    for (const name of ["add_shopping_item", "mark_shopping_item_purchased", "update_shopping_item", "delete_shopping_item"]) {
      assert.deepEqual(registry.get(name)?.requiredScopes, ["shopping:write"], name);
    }
  });

  it("移動の読戻しと登録はOAuth scopeでも分離し、登録はdryRunを持つ", () => {
    const registry = buildToolRegistry();
    assert.deepEqual(registry.get("get_travel")?.requiredScopes, ["travel:read"]);
    assert.deepEqual(registry.get("create_travel")?.requiredScopes, ["travel:write"]);
    const properties = tool("create_travel").inputSchema["properties"] as Record<string, unknown>;
    assert.ok(properties["dryRun"]);
  });

  it("活動記録の読み取りと書き込みはOAuth scopeでも分離する（#939）", () => {
    const registry = buildToolRegistry();
    for (const name of ["get_activity_status", "list_activity_records"]) {
      assert.deepEqual(registry.get(name)?.requiredScopes, ["activity:read"], name);
    }
    for (const name of ["start_activity", "stop_activity", "update_running_activity", "update_activity_record"]) {
      assert.deepEqual(registry.get(name)?.requiredScopes, ["activity:write"], name);
    }
  });

  it("未申請の勤務記録は読み取り専用のscope work:read で、書き込みの口を持たない（#1011）", () => {
    const registry = buildToolRegistry();
    assert.deepEqual(registry.get("list_pending_work_records")?.requiredScopes, ["work:read"]);
    assert.equal(registry.list().filter((t) => /work/.test(t.name) && /^(create|update|delete|commit)/.test(t.name)).length, 0);
  });

  it("kurashioの請求の照会と登録はOAuth scopeでも分離する", () => {
    const registry = buildToolRegistry();
    for (const name of ["list_utility_bill_contracts", "get_utility_bill"]) {
      assert.deepEqual(registry.get(name)?.requiredScopes, ["kurashio-bills:read"], name);
    }
    assert.deepEqual(registry.get("import_utility_bill")?.requiredScopes, ["kurashio-bills:write"]);
  });

  it("給与明細の代理登録は専用scopeで、プレビュー・承認状態・読み戻しと保存を分離する（#725・#728）", () => {
    const registry = buildToolRegistry();
    assert.deepEqual(registry.get("preview_salary")?.requiredScopes, ["salary-agent:read"]);
    assert.deepEqual(registry.get("get_salary")?.requiredScopes, ["salary-agent:read"]);
    assert.deepEqual(registry.get("get_salary_approval_status")?.requiredScopes, ["salary-agent:read"]);
    assert.deepEqual(registry.get("commit_salary")?.requiredScopes, ["salary-agent:write"]);
    assert.deepEqual(registry.get("set_worker_assignment")?.requiredScopes, ["worker-assignment:write"]);
    assert.equal(registry.get("get_worker_assignment")?.requiredScopes, undefined);
    // 既存の支出・サブスクのツールには給与の権限を持ち込まない。
    assert.deepEqual(registry.get("import_payment")?.requiredScopes, ["money:write"]);
  });

  it("kurashioの時間別kWhの照会と登録はOAuth scopeでも分離する", () => {
    const registry = buildToolRegistry();
    assert.deepEqual(registry.get("get_hourly_power_usage")?.requiredScopes, ["kurashio-energy:read"]);
    assert.deepEqual(registry.get("import_hourly_power_usage")?.requiredScopes, ["kurashio-energy:write"]);
  });

  it("メールの道具は読み取り専用の2本だけで、専用scope mail:read を要求する（#905）", () => {
    const registry = buildToolRegistry();
    for (const name of ["search_mail", "get_mail"]) {
      assert.deepEqual(registry.get(name)?.requiredScopes, ["mail:read"], name);
      assert.equal(tool(name).annotations?.readOnlyHint, true, name);
    }
    // 送信・下書き・返信・整理・削除の道具は足さない。
    assert.deepEqual(
      NAMES.filter((name) => /mail|gmail/i.test(name)).sort(),
      ["get_mail", "search_mail"],
    );
    const search = tool("search_mail").inputSchema;
    assert.deepEqual(search["required"], ["query"]);
    assert.deepEqual(tool("get_mail").inputSchema["required"], ["ids"]);
  });

  it("書き込み・操作の道具は、すべてOAuth scopeを要求する（#1155）", () => {
    const registry = buildToolRegistry();
    const open = NAMES.filter(
      (name) => TOOL_PROFILES[name]!.access !== "read" && !registry.get(name)!.requiredScopes?.length,
    );
    assert.deepEqual(open, []);
  });

  it("機器の操作・予定・お金・起票・知らせは、用途ごとのscopeに分ける（#1155）", () => {
    const registry = buildToolRegistry();
    const expected: Record<string, string[]> = {
      "home:control": ["control_aircon", "press_room_button"],
      "events:write": ["create_event", "update_event", "delete_event", "append_event_note", "replace_event_note"],
      "money:write": [
        "import_payment",
        "create_subscription",
        "add_subscription_price",
        "update_subscription",
        "record_subscription_cancellation",
        "confirm_card_withdrawal",
        "create_furusato_donation",
      ],
      "notifications:write": ["create_notification", "create_task_candidate", "save_daily_brief"],
      "research:write": ["import_weekly_industry_report"],
      "dev:write": ["create_issue", "upload_issue_image"],
    };
    for (const [scope, names] of Object.entries(expected)) {
      for (const name of names) assert.deepEqual(registry.get(name)?.requiredScopes, [scope], name);
    }
  });

  it("分けた相手を説明文で名指ししている", () => {
    // 名指しが無いと、似た問いでどちらを呼べばよいかをClaudeが決められない。
    const pairs: [string, RegExp][] = [
      ["get_balances", /get_fixed_costs/],
      ["get_fixed_costs", /get_balances/],
      ["get_host_status", /list_uptime_monitors/],
      ["list_uptime_monitors", /get_service_quotas/],
      ["get_service_quotas", /get_host_status/],
      ["get_room_sensors", /get_aircon_status/],
      ["get_aircon_status", /get_room_sensors/],
      ["get_aircon_status", /control_aircon/],
      ["control_aircon", /get_aircon_status/],
      ["list_room_buttons", /control_aircon/],
      ["get_printer_status", /get_room_sensors/],
      ["get_room_sensors", /get_printer_status/],
      ["get_weather", /get_room_sensors/],
      ["get_garbage_collection", /list_events/],
      ["get_dev_status", /get_repo_status/],
      ["get_repo_status", /list_repo_labels/],
      ["list_repo_labels", /create_issue/],
    ];
    for (const [name, pattern] of pairs) {
      assert.match(tool(name).description, pattern, `使い分けが説明に無い: ${name}`);
    }
  });

  it("俯瞰は引数を取らず、1リポジトリ向けは repo が必須", () => {
    assert.deepEqual(tool("get_dev_status").inputSchema["properties"], {});
    for (const name of ["get_repo_status", "list_repo_labels"]) {
      assert.deepEqual(tool(name).inputSchema["required"], ["repo"], name);
    }
  });
});

describe("annotations（#823）", () => {
  it("読み取りの道具は readOnlyHint: true、書き込みの道具には付けない", () => {
    const tools = new Map(buildToolRegistry().list().map((t) => [t.name, t]));
    assert.equal(tools.get("list_events")?.annotations?.readOnlyHint, true);
    assert.equal(tools.get("create_event")?.annotations, undefined);
    assert.equal(tools.get("delete_event")?.annotations?.destructiveHint, true);
    assert.notEqual(tools.get("delete_event")?.annotations?.readOnlyHint, true);
  });
});

describe("分野・区分の宣言と旧名（#927）", () => {
  const registry = buildToolRegistry();

  it("登録したツールにはすべて分野・区分の宣言があり、宣言だけのツールは無い", () => {
    for (const name of NAMES) assert.ok(TOOL_PROFILES[name], `分野・区分の宣言が無い（tool-profiles.ts へ足す）: ${name}`);
    for (const name of Object.keys(TOOL_PROFILES)) assert.ok(NAMES.includes(name), `登録されていないツールの宣言: ${name}`);
    for (const [name, profile] of Object.entries(TOOL_PROFILES)) {
      assert.ok((TOOL_AREAS as readonly string[]).includes(profile.area), `知らない分野: ${name}`);
    }
  });

  it("readOnlyHint は区分が読み取りのツールにだけ付く", () => {
    for (const entry of TOOLS) {
      assert.equal(entry.annotations?.readOnlyHint === true, TOOL_PROFILES[entry.name]?.access === "read", entry.name);
    }
  });

  it("名前は接頭辞を付けず、動詞から始める", () => {
    for (const name of NAMES) {
      assert.doesNotMatch(name, /^(aide|asset_manager|kurashio|issue_deck)_/, `接頭辞が残っている: ${name}`);
      assert.match(name, /^[a-z]+(_[a-z]+)*$/, `名前の形: ${name}`);
    }
  });

  it("旧名は一覧に出さず、呼び出しでは今の道具（scopeも同じ）を返す", () => {
    for (const [oldName, newName] of Object.entries(RENAMED_TOOLS)) {
      assert.ok(!NAMES.includes(oldName), `旧名が一覧に出ている: ${oldName}`);
      assert.equal(registry.get(oldName), registry.get(newName), `${oldName} → ${newName}`);
    }
    assert.equal(registry.get("aide_schedule")?.name, "list_events");
    assert.deepEqual(registry.get("aide_tasks")?.requiredScopes, ["tasks:read"]);
    // 廃止したZaimの道具は旧名でも引けない。
    assert.equal(registry.get("aide_zaim_payment"), undefined);
    assert.equal(registry.get("aide_zaim_master"), undefined);
  });
});
