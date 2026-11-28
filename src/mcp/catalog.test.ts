import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildToolRegistry } from "./catalog.ts";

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
      "aide_balances",
      "aide_fixed_costs",
      "aide_host_status",
      "aide_uptime_monitors",
      "aide_service_quotas",
      "aide_room_sensors",
      "aide_aircon_status",
      "aide_printer_status",
      "aide_weather",
      "aide_garbage_collection",
      "aide_dev_status",
      "aide_repo_status",
      "aide_repo_labels",
      "aide_tasks",
      "aide_get_task",
      "aide_shopping_list",
      "aide_shopping_add",
      "aide_shopping_purchased",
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
      "aide_create_issue",
      "issue_deck_upload_image",
      "aide_create_event",
      "aide_update_event",
      "aide_delete_event",
      "aide_room_press",
      "aide_aircon_control",
      "kurashio_import_utility_bill",
      "kurashio_import_kepco_hourly",
      "aide_shopping_add",
      "aide_shopping_purchased",
    ]) {
      const properties = tool(name).inputSchema["properties"] as Record<string, unknown>;
      assert.ok(properties["dryRun"], `dryRun が無い: ${name}`);
      assert.match(tool(name).description, /dryRun/, `dryRun の案内が説明に無い: ${name}`);
    }
  });

  it("正式タスクの読み取りと書き込みはOAuth scopeでも分離する", () => {
    const registry = buildToolRegistry();
    assert.deepEqual(registry.get("aide_tasks")?.requiredScopes, ["tasks:read"]);
    for (const name of ["aide_create_task", "aide_update_task", "aide_complete_task", "aide_reopen_task", "aide_skip_task", "aide_unskip_task"]) {
      assert.deepEqual(registry.get(name)?.requiredScopes, ["tasks:write"], name);
    }
  });

  it("買い物リストの読み取りと書き込みはOAuth scopeでも分離する", () => {
    const registry = buildToolRegistry();
    assert.deepEqual(registry.get("aide_shopping_list")?.requiredScopes, ["shopping:read"]);
    for (const name of ["aide_shopping_add", "aide_shopping_purchased"]) {
      assert.deepEqual(registry.get(name)?.requiredScopes, ["shopping:write"], name);
    }
  });

  it("移動の読戻しと登録はOAuth scopeでも分離し、登録はdryRunを持つ", () => {
    const registry = buildToolRegistry();
    assert.deepEqual(registry.get("aide_get_travel")?.requiredScopes, ["travel:read"]);
    assert.deepEqual(registry.get("aide_create_travel")?.requiredScopes, ["travel:write"]);
    const properties = tool("aide_create_travel").inputSchema["properties"] as Record<string, unknown>;
    assert.ok(properties["dryRun"]);
  });

  it("kurashioの請求の照会と登録はOAuth scopeでも分離する", () => {
    const registry = buildToolRegistry();
    for (const name of ["kurashio_utility_bill_contracts", "kurashio_get_utility_bill"]) {
      assert.deepEqual(registry.get(name)?.requiredScopes, ["kurashio-bills:read"], name);
    }
    assert.deepEqual(registry.get("kurashio_import_utility_bill")?.requiredScopes, ["kurashio-bills:write"]);
  });

  it("給与明細の代理登録は専用scopeで、プレビュー・承認状態・読み戻しと保存を分離する（#725・#728）", () => {
    const registry = buildToolRegistry();
    assert.deepEqual(registry.get("asset_manager_salary_preview")?.requiredScopes, ["salary-agent:read"]);
    assert.deepEqual(registry.get("asset_manager_salary_lookup")?.requiredScopes, ["salary-agent:read"]);
    assert.deepEqual(registry.get("asset_manager_salary_approval_status")?.requiredScopes, ["salary-agent:read"]);
    assert.deepEqual(registry.get("asset_manager_salary_commit")?.requiredScopes, ["salary-agent:write"]);
    assert.deepEqual(registry.get("aide_set_worker_assignment")?.requiredScopes, ["worker-assignment:write"]);
    assert.equal(registry.get("aide_worker_assignment")?.requiredScopes, undefined);
    // 既存の支出・サブスクのツールには給与の権限を持ち込まない。
    assert.equal(registry.get("asset_manager_import_payment")?.requiredScopes, undefined);
  });

  it("kurashioの時間別kWhの照会と登録はOAuth scopeでも分離する", () => {
    const registry = buildToolRegistry();
    assert.deepEqual(registry.get("kurashio_get_kepco_hourly")?.requiredScopes, ["kurashio-energy:read"]);
    assert.deepEqual(registry.get("kurashio_import_kepco_hourly")?.requiredScopes, ["kurashio-energy:write"]);
  });

  it("メールの道具は読み取り専用の2本だけで、専用scope mail:read を要求する（#905）", () => {
    const registry = buildToolRegistry();
    for (const name of ["aide_mail_search", "aide_mail_get"]) {
      assert.deepEqual(registry.get(name)?.requiredScopes, ["mail:read"], name);
      assert.equal(tool(name).annotations?.readOnlyHint, true, name);
    }
    // 送信・下書き・返信・整理・削除の道具は足さない。
    assert.deepEqual(
      NAMES.filter((name) => /mail|gmail/i.test(name)).sort(),
      ["aide_mail_get", "aide_mail_search"],
    );
    const search = tool("aide_mail_search").inputSchema;
    assert.deepEqual(search["required"], ["query"]);
    assert.deepEqual(tool("aide_mail_get").inputSchema["required"], ["ids"]);
  });

  it("分けた相手を説明文で名指ししている", () => {
    // 名指しが無いと、似た問いでどちらを呼べばよいかをClaudeが決められない。
    const pairs: [string, RegExp][] = [
      ["aide_balances", /aide_fixed_costs/],
      ["aide_fixed_costs", /aide_balances/],
      ["aide_host_status", /aide_uptime_monitors/],
      ["aide_uptime_monitors", /aide_service_quotas/],
      ["aide_service_quotas", /aide_host_status/],
      ["aide_room_sensors", /aide_aircon_status/],
      ["aide_aircon_status", /aide_room_sensors/],
      ["aide_aircon_status", /aide_aircon_control/],
      ["aide_aircon_control", /aide_aircon_status/],
      ["aide_room_buttons", /aide_aircon_control/],
      ["aide_printer_status", /aide_room_sensors/],
      ["aide_room_sensors", /aide_printer_status/],
      ["aide_weather", /aide_room_sensors/],
      ["aide_garbage_collection", /aide_schedule/],
      ["aide_dev_status", /aide_repo_status/],
      ["aide_repo_status", /aide_repo_labels/],
      ["aide_repo_labels", /aide_create_issue/],
    ];
    for (const [name, pattern] of pairs) {
      assert.match(tool(name).description, pattern, `使い分けが説明に無い: ${name}`);
    }
  });

  it("俯瞰は引数を取らず、1リポジトリ向けは repo が必須", () => {
    assert.deepEqual(tool("aide_dev_status").inputSchema["properties"], {});
    for (const name of ["aide_repo_status", "aide_repo_labels"]) {
      assert.deepEqual(tool(name).inputSchema["required"], ["repo"], name);
    }
  });
});

describe("annotations（#823）", () => {
  it("読み取りの道具は readOnlyHint: true、書き込みの道具には付けない", () => {
    const tools = new Map(buildToolRegistry().list().map((t) => [t.name, t]));
    assert.equal(tools.get("aide_schedule")?.annotations?.readOnlyHint, true);
    assert.equal(tools.get("aide_create_event")?.annotations, undefined);
    assert.equal(tools.get("aide_delete_event")?.annotations?.destructiveHint, true);
    assert.notEqual(tools.get("aide_delete_event")?.annotations?.readOnlyHint, true);
  });
});
