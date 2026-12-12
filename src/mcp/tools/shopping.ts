import {
  addItem,
  listCategories,
  listUnpurchased,
  PRIORITIES,
  readShoppingConfig,
  setPurchased,
  trashItem,
  updateItem,
  type Priority,
  type ShoppingChanges,
} from "../../core/connectors/notion/shopping.ts";
import type { Tool, ToolResult } from "../types.ts";

const SHOPPING_READ = ["shopping:read"] as const;
const SHOPPING_WRITE = ["shopping:write"] as const;
/** Notionの選択肢名の上限。 */
const MAX_CATEGORY = 100;
const MAX_NAME = 200;
/** Notionのrich textの上限。 */
const MAX_MEMO = 2000;

function result(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false };
}

function invalid(reason: string): ToolResult {
  return result({ ok: false, kind: "invalid", reason });
}

function unconfigured(): ToolResult {
  return result({ ok: false, kind: "unavailable", reason: "未設定（AIDE_NOTION_SHOPPING_TOKEN が必要です）" });
}

/** 下見かどうか。真偽値以外は本番の書き込みへ倒さず断る。 */
function flag(value: unknown, name: string, fallback: boolean): boolean | ToolResult {
  if (value === undefined) return fallback;
  return typeof value === "boolean" ? value : invalid(`${name} は true か false で指定してください`);
}

/** 省略できる文字列。空文字は省略と同じ。 */
function optional(value: unknown, name: string, max: number): string | null | ToolResult {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return invalid(`${name} は文字列で指定してください`);
  const trimmed = value.trim();
  if (trimmed.length > max) return invalid(`${name} は${max}文字以内で指定してください`);
  return trimmed || null;
}

export const shoppingListTool: Tool = {
  name: "list_shopping_items",
  requiredScopes: SHOPPING_READ,
  description:
    "固定の「🛒 買い物リスト」の未購入の項目を読む読み取りツール。「買い物リスト見せて」に使う。各項目の id は mark_shopping_item_purchased・update_shopping_item・delete_shopping_item に渡す。" +
    "各項目の wanted が区分で、true は「欲しいもの」、false は「買うもの」。見せるときは区分を分ける。" +
    "categories は今あるカテゴリの選択肢で、追加の前に合うものを選ぶ。hasMore が true なら一部だけの結果。購入済みの項目は返さない。タスク（list_tasks）とは別。",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => {
    const config = readShoppingConfig();
    if (!config) return unconfigured();
    const list = await listUnpurchased(config);
    if (!list.ok) return result(list);
    const categories = await listCategories(config);
    if (!categories.ok) return result(categories);
    return result({ ok: true, items: list.items, hasMore: list.hasMore, categories: categories.categories });
  },
};

export const shoppingAddTool: Tool = {
  name: "add_shopping_item",
  requiredScopes: SHOPPING_WRITE,
  description:
    "固定の「🛒 買い物リスト」へ項目を1件追加する書き込みツール。「買い物リストに入れて」に使う（タスクの作成で代用しない）。" +
    "区分 wanted は必須で、「欲しい」「欲しいものに入れて」は true（欲しいもの）、日用品の買い足しなど「買う」は false（買うもの）。どちらか分からなければ利用者に確かめる。" +
    "同名の未購入があれば区分が違っても作らず、created:false とその項目を返す（どちらにあるかは item.wanted。区分の移動は update_shopping_item）。category は list_shopping_items の categories から選び、合うものが無いときだけ新しい名前にする。" +
    "dryRun: true なら作らずに内容と同名の有無だけを返す。",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "項目名。数量やブランドは memo に入れる。" },
      wanted: { type: "boolean", description: "区分。true は「欲しいもの」、false は「買うもの」。" },
      category: { type: "string", description: "カテゴリ（例: 食品・消耗品・日用品・趣味）。省略可。" },
      priority: { type: "string", enum: [...PRIORITIES], description: "優先度。省略時は 中。" },
      memo: { type: "string", description: "ブランド・数量・買う日などの補足。省略可。" },
      dryRun: { type: "boolean", description: "true なら追加せず下見だけ返す。" },
    },
    required: ["name", "wanted"],
    additionalProperties: false,
  },
  handler: async (args) => {
    const name = optional(args["name"], "name", MAX_NAME);
    if (name === null) return invalid("name は必須です");
    if (typeof name !== "string") return name;
    // 既定値を持たせない。省略を黙って片方の区分へ入れないため（#938）。
    const wanted = args["wanted"];
    if (typeof wanted !== "boolean") return invalid("wanted は必須です。欲しいものは true、買うものは false を指定してください");
    const category = optional(args["category"], "category", MAX_CATEGORY);
    if (category && typeof category !== "string") return category;
    if (category?.includes(",")) return invalid("category にカンマは使えません");
    const memo = optional(args["memo"], "memo", MAX_MEMO);
    if (memo && typeof memo !== "string") return memo;
    const priority = args["priority"] === undefined ? "中" : args["priority"];
    if (!PRIORITIES.includes(priority as Priority)) return invalid(`priority は ${PRIORITIES.join("・")} のいずれかで指定してください`);
    const dryRun = flag(args["dryRun"], "dryRun", false);
    if (typeof dryRun !== "boolean") return dryRun;
    const config = readShoppingConfig();
    if (!config) return unconfigured();
    const added = await addItem(config, { name, category, priority: priority as Priority, memo, wanted }, dryRun);
    if (!added.ok) return result(added);
    const duplicate = "id" in added.item;
    return result({
      ...added,
      ...(dryRun ? { dryRun: true, wouldCreate: !duplicate } : {}),
      ...(!added.created && duplicate ? { reason: "同名の未購入の項目があります" } : {}),
    });
  },
};

export const shoppingPurchasedTool: Tool = {
  name: "mark_shopping_item_purchased",
  requiredScopes: SHOPPING_WRITE,
  description:
    "固定の「🛒 買い物リスト」の1項目を購入済みにする書き込みツール。「〇〇を買った」に使う。purchased: false で取り消す。項目は削除しない（削除は delete_shopping_item）。" +
    "itemId は list_shopping_items か追加の応答の id を使う。名前の合う項目が無い・複数あるときは推測で選ばず利用者に確かめる。" +
    "dryRun: true なら変えずに対象の項目だけを返す。",
  inputSchema: {
    type: "object",
    properties: {
      itemId: { type: "string", description: "対象の項目の id。" },
      purchased: { type: "boolean", description: "省略時は true（購入済みにする）。false で未購入へ戻す。" },
      dryRun: { type: "boolean", description: "true なら変更せず下見だけ返す。" },
    },
    required: ["itemId"],
    additionalProperties: false,
  },
  handler: async (args) => {
    const itemId = args["itemId"];
    if (typeof itemId !== "string" || !itemId.trim()) return invalid("itemId は必須です");
    const purchased = flag(args["purchased"], "purchased", true);
    if (typeof purchased !== "boolean") return purchased;
    const dryRun = flag(args["dryRun"], "dryRun", false);
    if (typeof dryRun !== "boolean") return dryRun;
    const config = readShoppingConfig();
    if (!config) return unconfigured();
    const outcome = await setPurchased(config, itemId.trim(), purchased, dryRun);
    if (!outcome.ok) return result(outcome);
    return result({ ...outcome, ...(dryRun ? { dryRun: true, wouldChange: outcome.item.purchased !== purchased } : {}) });
  },
};

export const shoppingUpdateTool: Tool = {
  name: "update_shopping_item",
  requiredScopes: SHOPPING_WRITE,
  description:
    "固定の「🛒 買い物リスト」の1項目の内容を直す書き込みツール。項目名・カテゴリ・優先度・メモ・区分（wanted）を変えられる。" +
    "渡した項目だけを書き換えるので、変えないものは省く。category と memo は null で消す。購入済みの付け外しは mark_shopping_item_purchased。" +
    "itemId は list_shopping_items か追加の応答の id を使う。名前の合う項目が無い・複数あるときは推測で選ばず利用者に確かめる。" +
    "dryRun: true なら変えずに今の値と、変化があるか（wouldChange）を返す。",
  inputSchema: {
    type: "object",
    properties: {
      itemId: { type: "string", description: "対象の項目の id。" },
      name: { type: "string", description: "新しい項目名。" },
      wanted: { type: "boolean", description: "区分。true は「欲しいもの」、false は「買うもの」。" },
      category: { type: ["string", "null"], description: "カテゴリ。null で解除。" },
      priority: { type: "string", enum: [...PRIORITIES], description: "優先度。" },
      memo: { type: ["string", "null"], description: "メモ（全体を置き換える）。null で消す。" },
      dryRun: { type: "boolean", description: "true なら変更せず下見だけ返す。" },
    },
    required: ["itemId"],
    additionalProperties: false,
  },
  handler: async (args) => {
    const itemId = args["itemId"];
    if (typeof itemId !== "string" || !itemId.trim()) return invalid("itemId は必須です");
    const changes: ShoppingChanges = {};
    if (args["name"] !== undefined) {
      const name = optional(args["name"], "name", MAX_NAME);
      if (name === null) return invalid("name は空にできません");
      if (typeof name !== "string") return name;
      changes.name = name;
    }
    for (const [key, max] of [["category", MAX_CATEGORY], ["memo", MAX_MEMO]] as const) {
      if (args[key] === undefined) continue;
      const value = optional(args[key], key, max);
      if (value !== null && typeof value !== "string") return value;
      // 空文字は「指定なし」のつもりで渡されうるので、消す指定とは扱わない。
      if (value === null && args[key] !== null) return invalid(`${key} を消すときは null を指定してください`);
      changes[key] = value;
    }
    if (changes.category?.includes(",")) return invalid("category にカンマは使えません");
    if (args["priority"] !== undefined) {
      const priority = args["priority"] as Priority;
      if (!PRIORITIES.includes(priority)) return invalid(`priority は ${PRIORITIES.join("・")} のいずれかで指定してください`);
      changes.priority = priority;
    }
    if (args["wanted"] !== undefined) {
      const wanted = args["wanted"];
      if (typeof wanted !== "boolean") return invalid("wanted は true か false で指定してください");
      changes.wanted = wanted;
    }
    if (Object.keys(changes).length === 0) return invalid("変える項目（name・category・priority・memo・wanted）を1つ以上指定してください");
    const dryRun = flag(args["dryRun"], "dryRun", false);
    if (typeof dryRun !== "boolean") return dryRun;
    const config = readShoppingConfig();
    if (!config) return unconfigured();
    const outcome = await updateItem(config, itemId.trim(), changes, dryRun);
    if (!outcome.ok) return result(outcome);
    return result({ ...outcome, ...(dryRun ? { dryRun: true } : {}) });
  },
};

export const shoppingDeleteTool: Tool = {
  name: "delete_shopping_item",
  requiredScopes: SHOPPING_WRITE,
  description:
    "固定の「🛒 買い物リスト」の1項目を削除する書き込みツール（Notionのゴミ箱へ移す）。このツールでは元に戻せない（戻すのはNotionの画面）。" +
    "「買い物リストから消して」に使う。「買った」は削除せず mark_shopping_item_purchased を使う。" +
    "itemId は list_shopping_items か追加の応答の id を使う。名前の合う項目が無い・複数あるときは推測で選ばず利用者に確かめる。" +
    "dryRun: true なら削除せずに対象の項目だけを返す。",
  inputSchema: {
    type: "object",
    properties: {
      itemId: { type: "string", description: "対象の項目の id。" },
      dryRun: { type: "boolean", description: "true なら削除せず下見だけ返す。" },
    },
    required: ["itemId"],
    additionalProperties: false,
  },
  handler: async (args) => {
    const itemId = args["itemId"];
    if (typeof itemId !== "string" || !itemId.trim()) return invalid("itemId は必須です");
    const dryRun = flag(args["dryRun"], "dryRun", false);
    if (typeof dryRun !== "boolean") return dryRun;
    const config = readShoppingConfig();
    if (!config) return unconfigured();
    const outcome = await trashItem(config, itemId.trim(), dryRun);
    if (!outcome.ok) return result(outcome);
    return result({ ...outcome, ...(dryRun ? { dryRun: true } : {}) });
  },
};
