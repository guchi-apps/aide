/**
 * Notionの「🛒 買い物リスト」だけを扱う（#926）。
 *
 * AIDEがNotionを直接叩く唯一の経路。**対象のデータソースはここで固定し、呼び出し元からIDを受け取らない。**
 * トークンは運用終了したshopping-listアプリのもので、このデータベース以外（「Task」）にも届く（#931）。
 * 範囲を限るのはこのコードの固定だけ（README「固定の買い物リストは狭い例外（#926）」）。
 * 削除はゴミ箱への移動だけ（#1027）。完全な削除は持たない。
 */
const API = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";
/** 「🛒 買い物リスト」のデータソースID。ID単体では何も読めない（トークンと接続の許可が要る）。 */
export const SHOPPING_DATA_SOURCE_ID = "e011508b-b1b2-47aa-a604-178bf64158b8";
const TIMEOUT_MS = 10_000;
/** 一覧を取り切るための上限（100件 × 10回）。超えたら部分結果であることを返す。 */
const MAX_PAGES = 10;

export const PRIORITIES = ["高", "中", "低"] as const;
export type Priority = (typeof PRIORITIES)[number];

/** Notion側のプロパティ名。画面で改名すると 400 になる。 */
const PROP = { name: "項目", category: "カテゴリ", priority: "優先度", memo: "メモ", purchased: "購入済み", wanted: "ほしい物" } as const;

export interface ShoppingItem {
  id: string;
  name: string;
  category: string | null;
  priority: string | null;
  memo: string | null;
  purchased: boolean;
  /** true＝「欲しいもの」、false＝「買うもの」（#938）。 */
  wanted: boolean;
}

export interface NewShoppingItem {
  name: string;
  category: string | null;
  priority: Priority;
  memo: string | null;
  wanted: boolean;
}

export interface ShoppingConfig {
  token: string;
}

export type ShoppingFailure = {
  ok: false;
  kind: "unauthorized" | "invalid" | "not_found" | "unavailable" | "unknown";
  reason: string;
};
type Outcome<T> = ({ ok: true } & T) | ShoppingFailure;

export function readShoppingConfig(): ShoppingConfig | null {
  const token = process.env["AIDE_NOTION_SHOPPING_TOKEN"];
  return token ? { token } : null;
}

async function call(config: ShoppingConfig, method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<Outcome<{ body: any }>> {
  try {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.token}`,
        "notion-version": NOTION_VERSION,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const parsed: any = await res.json().catch(() => null);
    if (res.ok && parsed) return { ok: true, body: parsed };
    const kind =
      res.status === 400 ? "invalid"
      : res.status === 401 || res.status === 403 ? "unauthorized"
      : res.status === 404 ? "not_found"
      : res.status === 429 || res.status === 503 ? "unavailable"
      : "unknown";
    // Notionのmessageは中継しない（対象外のIDや内部の構成が混ざりうる）。種類を示すcodeだけ添える。
    const code = typeof parsed?.code === "string" ? ` ${parsed.code}` : "";
    return { ok: false, kind, reason: `Notion HTTP ${res.status}${code}` };
  } catch (cause) {
    const reason = cause instanceof Error && cause.name === "TimeoutError" ? `${TIMEOUT_MS}ms 以内に応答しなかった` : "接続できなかった";
    return { ok: false, kind: "unknown", reason };
  }
}

function text(parts: unknown): string {
  return Array.isArray(parts) ? parts.map((part: any) => part?.plain_text ?? "").join("") : "";
}

function toItem(page: any): ShoppingItem {
  const props = page?.properties ?? {};
  return {
    id: String(page?.id ?? ""),
    name: text(props[PROP.name]?.title),
    category: props[PROP.category]?.select?.name ?? null,
    priority: props[PROP.priority]?.select?.name ?? null,
    memo: text(props[PROP.memo]?.rich_text) || null,
    purchased: props[PROP.purchased]?.checkbox === true,
    wanted: props[PROP.wanted]?.checkbox === true,
  };
}

export async function listUnpurchased(config: ShoppingConfig): Promise<Outcome<{ items: ShoppingItem[]; hasMore: boolean }>> {
  const items: ShoppingItem[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await call(config, "POST", `/data_sources/${SHOPPING_DATA_SOURCE_ID}/query`, {
      filter: { property: PROP.purchased, checkbox: { equals: false } },
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    if (!res.ok) return res;
    if (!Array.isArray(res.body.results)) return { ok: false, kind: "unknown", reason: "Notionの応答が想定の形ではありません" };
    items.push(...res.body.results.map(toItem));
    if (!res.body.has_more) return { ok: true, items, hasMore: false };
    cursor = res.body.next_cursor;
  }
  return { ok: true, items, hasMore: true };
}

/** いまデータベースにあるカテゴリの選択肢。 */
export async function listCategories(config: ShoppingConfig): Promise<Outcome<{ categories: string[] }>> {
  const res = await call(config, "GET", `/data_sources/${SHOPPING_DATA_SOURCE_ID}`);
  if (!res.ok) return res;
  const options = res.body.properties?.[PROP.category]?.select?.options;
  return { ok: true, categories: Array.isArray(options) ? options.map((option: any) => String(option.name)) : [] };
}

/** 同名の判定。全角半角・大文字小文字・空白の違いは同じ項目とみなす。 */
export function sameNameKey(name: string): string {
  return name.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}

export type AddOutcome = Outcome<{ created: boolean; item: ShoppingItem | NewShoppingItem }>;

/** 「同名を調べて、無ければ作る」を直列にする。並行した追加が両方とも作るのを防ぐ。 */
let addQueue: Promise<unknown> = Promise.resolve();

export function addItem(config: ShoppingConfig, input: NewShoppingItem, dryRun: boolean): Promise<AddOutcome> {
  const run = addQueue.then(() => addOnce(config, input, dryRun));
  addQueue = run.catch(() => undefined);
  return run;
}

async function addOnce(config: ShoppingConfig, input: NewShoppingItem, dryRun: boolean): Promise<AddOutcome> {
  const current = await listUnpurchased(config);
  if (!current.ok) return current;
  const key = sameNameKey(input.name);
  const existing = current.items.find((item) => sameNameKey(item.name) === key);
  if (existing) return { ok: true, created: false, item: existing };
  // 全件を見られていないと「同名が無い」と言えないので作らない。
  if (current.hasMore) return { ok: false, kind: "unavailable", reason: "未購入の項目が多すぎて、同名の有無を確かめられません" };
  if (dryRun) return { ok: true, created: false, item: input };
  const res = await call(config, "POST", "/pages", {
    parent: { type: "data_source_id", data_source_id: SHOPPING_DATA_SOURCE_ID },
    properties: {
      [PROP.name]: { title: [{ text: { content: input.name } }] },
      ...(input.category ? { [PROP.category]: { select: { name: input.category } } } : {}),
      [PROP.priority]: { select: { name: input.priority } },
      ...(input.memo ? { [PROP.memo]: { rich_text: [{ text: { content: input.memo } }] } } : {}),
      [PROP.purchased]: { checkbox: false },
      [PROP.wanted]: { checkbox: input.wanted },
    },
  });
  if (!res.ok) return res;
  return { ok: true, created: true, item: toItem(res.body) };
}

const bare = (id: unknown): string => (typeof id === "string" ? id.replaceAll("-", "").toLowerCase() : "");

/** NotionのページID（UUID。ハイフンは省略可）だけを通す。URLのパスへ入れるため。 */
export function isItemId(value: string): boolean {
  return /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(value);
}

/**
 * 既存の項目を読む。**書き換え・削除の前に必ずここを通し、固定の買い物リストの行かを確かめる。**
 * ゴミ箱の項目も「無い」として扱う。
 */
async function findItem(config: ShoppingConfig, itemId: string): Promise<Outcome<{ item: ShoppingItem }>> {
  const outside: ShoppingFailure = { ok: false, kind: "not_found", reason: "買い物リストにその項目はありません" };
  if (!isItemId(itemId)) return outside;
  const found = await call(config, "GET", `/pages/${itemId}`);
  if (!found.ok) return found.kind === "not_found" ? outside : found;
  const page = found.body;
  if (bare(page.parent?.data_source_id) !== bare(SHOPPING_DATA_SOURCE_ID) || page.in_trash || page.archived) return outside;
  return { ok: true, item: toItem(page) };
}

export type ChangeOutcome = Outcome<{ changed: boolean; item: ShoppingItem }>;

/** 購入済みの付け外し。書き換えるのは「購入済み」だけ。 */
export async function setPurchased(config: ShoppingConfig, itemId: string, purchased: boolean, dryRun: boolean): Promise<ChangeOutcome> {
  const found = await findItem(config, itemId);
  if (!found.ok) return found;
  const { item } = found;
  if (item.purchased === purchased || dryRun) return { ok: true, changed: false, item };
  const res = await call(config, "PATCH", `/pages/${itemId}`, { properties: { [PROP.purchased]: { checkbox: purchased } } });
  if (!res.ok) return res;
  return { ok: true, changed: true, item: toItem(res.body) };
}

/** 書き換える値。**キーが無いものは触らない。** category・memo の null は消す指定。 */
export type ShoppingChanges = Partial<NewShoppingItem>;

function toProperties(changes: ShoppingChanges): Record<string, unknown> {
  const { name, category, priority, memo, wanted } = changes;
  return {
    ...(name === undefined ? {} : { [PROP.name]: { title: [{ text: { content: name } }] } }),
    ...(category === undefined ? {} : { [PROP.category]: { select: category === null ? null : { name: category } } }),
    ...(priority === undefined ? {} : { [PROP.priority]: { select: { name: priority } } }),
    ...(memo === undefined ? {} : { [PROP.memo]: { rich_text: memo === null ? [] : [{ text: { content: memo } }] } }),
    ...(wanted === undefined ? {} : { [PROP.wanted]: { checkbox: wanted } }),
  };
}

/** 項目の編集（#1027）。渡された項目だけを書き換える。dryRun の `item` は変更前の値。 */
export async function updateItem(config: ShoppingConfig, itemId: string, changes: ShoppingChanges, dryRun: boolean): Promise<ChangeOutcome & { wouldChange?: boolean }> {
  const found = await findItem(config, itemId);
  if (!found.ok) return found;
  const { item } = found;
  const differs = (Object.keys(changes) as (keyof ShoppingChanges)[]).some((key) => changes[key] !== item[key]);
  if (dryRun) return { ok: true, changed: false, item, wouldChange: differs };
  if (!differs) return { ok: true, changed: false, item };
  const res = await call(config, "PATCH", `/pages/${itemId}`, { properties: toProperties(changes) });
  if (!res.ok) return res;
  return { ok: true, changed: true, item: toItem(res.body) };
}

/** 項目の削除（#1027）。Notionのゴミ箱へ移すだけで、Notionの画面から戻せる。`item` は削除前の値。 */
export async function trashItem(config: ShoppingConfig, itemId: string, dryRun: boolean): Promise<Outcome<{ deleted: boolean; item: ShoppingItem }>> {
  const found = await findItem(config, itemId);
  if (!found.ok) return found;
  if (dryRun) return { ok: true, deleted: false, item: found.item };
  const res = await call(config, "PATCH", `/pages/${itemId}`, { in_trash: true });
  if (!res.ok) return res;
  return { ok: true, deleted: true, item: found.item };
}
