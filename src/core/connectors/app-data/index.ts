import { forgetSharedToken, getSharedToken } from "../issue-deck/shared-tokens.ts";

/**
 * 各アプリの「目録」と「取得」を中継するコネクタ（aide#1023）。
 *
 * アプリは決まった形の目録API（出せる情報の名前・説明・指定できる条件・返る項目）と取得APIを持ち、
 * AIDEは設定（宛先と認証）を見て中継するだけにする。**データの写しは持たず、AIの判断もしない。**
 * 契約の正本は `docs/app-data-contract.md`。
 *
 * - 目録に無い情報・条件はアプリへ問い合わせる前に断る（アプリ側の取り違えに頼らない）
 * - 取得結果は目録に挙げた項目だけへ絞る（アプリが余計な項目を返しても外へ出さない）
 * - 件数と文字数に上限を設ける。取得の失敗と「0件」は区別できる形で返す
 */

/** 接続先アプリ1件の設定。 */
export interface AppDataApp {
  /** 道具の引数で指定する名前（例: `car-care`）。 */
  name: string;
  /** アプリの起点URL（末尾の `/` は除く）。 */
  baseUrl: string;
  /** issue-deck の共有トークンAPIで引く、Bearer トークンの名前。値はリポジトリに置かない。 */
  tokenName: string;
}

export type AppDataParamType = "string" | "number" | "boolean" | "date";

export interface AppDataParam {
  name: string;
  type: AppDataParamType;
  description: string;
  required: boolean;
  enum?: (string | number)[];
}

export interface AppDataField {
  name: string;
  description: string;
}

export interface AppDataSource {
  name: string;
  description: string;
  params: AppDataParam[];
  fields: AppDataField[];
}

export interface AppDataCatalog {
  version: 1;
  sources: AppDataSource[];
}

export type AppDataFailureKind =
  | "not_configured"
  | "unknown_app"
  | "unknown_source"
  | "invalid_params"
  | "unauthorized"
  | "upstream_error"
  | "timeout"
  | "bad_response";

export interface AppDataFailure {
  ok: false;
  kind: AppDataFailureKind;
  reason: string;
}

/** 取得件数の既定と上限。 */
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 50;
/** 取得結果（items をJSONにした長さ）の上限。超えたら末尾の項目から落とす。 */
export const MAX_RESULT_CHARS = 20_000;
const TIMEOUT_MS = 8_000;
/** 目録はアプリの定義そのもので、利用者のデータではない。往復を減らすため短時間だけ覚える。 */
const CATALOG_TTL_MS = 60_000;
const SHARED_TOKEN_CONSUMER = "aide";

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** 条件の名前はアプリのAPIの引数そのものなので、camelCase（`includeArchived` など）も受ける。 */
const PARAM_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PARAM_TYPES: readonly AppDataParamType[] = ["string", "number", "boolean", "date"];
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * `AIDE_DATA_APPS` を読む。書式は `名前|起点URL|共有トークン名` をカンマで並べたもの
 * （例: `car-care|https://car.example.com|CAR_CARE_AIDE_DATA_TOKEN`）。
 * 形の崩れた行は捨てる（1件の書き損じで他のアプリまで止めない）。
 */
export function readAppDataApps(value: string | undefined = process.env["AIDE_DATA_APPS"]): AppDataApp[] {
  const raw = (value ?? "").trim();
  if (!raw) return [];
  const apps: AppDataApp[] = [];
  for (const entry of raw.split(",")) {
    const [name, url, tokenName] = entry.split("|").map((part) => part.trim());
    if (!name || !url || !tokenName || !NAME_PATTERN.test(name)) continue;
    if (!/^https?:\/\//.test(url)) continue;
    if (apps.some((app) => app.name === name)) continue;
    apps.push({ name, baseUrl: url.replace(/\/+$/, ""), tokenName });
  }
  return apps;
}

export interface AppDataDeps {
  fetchImpl?: typeof fetch;
  getToken?: (tokenName: string) => Promise<string | null>;
  forgetToken?: (tokenName: string) => void;
  now?: () => number;
}

function fail(kind: AppDataFailureKind, reason: string): AppDataFailure {
  return { ok: false, kind, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 目録の形を確かめ、契約にある項目だけを拾う。崩れていれば null。 */
export function parseCatalog(body: unknown): AppDataCatalog | null {
  if (!isRecord(body) || body["version"] !== 1 || !Array.isArray(body["sources"])) return null;
  const sources: AppDataSource[] = [];
  for (const raw of body["sources"]) {
    if (!isRecord(raw)) return null;
    const { name, description, params, fields } = raw;
    if (typeof name !== "string" || !NAME_PATTERN.test(name) || typeof description !== "string") return null;
    if (!Array.isArray(params) || !Array.isArray(fields) || fields.length === 0) return null;
    const parsedParams: AppDataParam[] = [];
    for (const p of params) {
      if (!isRecord(p) || typeof p["name"] !== "string" || !PARAM_NAME_PATTERN.test(p["name"])) return null;
      if (!PARAM_TYPES.includes(p["type"] as AppDataParamType)) return null;
      const param: AppDataParam = {
        name: p["name"],
        type: p["type"] as AppDataParamType,
        description: typeof p["description"] === "string" ? p["description"] : "",
        required: p["required"] === true,
      };
      if (p["enum"] !== undefined) {
        if (!Array.isArray(p["enum"]) || !p["enum"].every((v) => typeof v === "string" || typeof v === "number")) return null;
        param.enum = p["enum"] as (string | number)[];
      }
      parsedParams.push(param);
    }
    const parsedFields: AppDataField[] = [];
    for (const f of fields) {
      if (!isRecord(f) || typeof f["name"] !== "string" || !f["name"]) return null;
      parsedFields.push({ name: f["name"], description: typeof f["description"] === "string" ? f["description"] : "" });
    }
    if (sources.some((s) => s.name === name)) return null;
    sources.push({ name, description, params: parsedParams, fields: parsedFields });
  }
  return { version: 1, sources };
}

/** 条件を目録と照らす。目録に無い条件・型違い・必須の欠けは断る。 */
export function validateParams(source: AppDataSource, params: unknown): { ok: true; values: Record<string, unknown> } | AppDataFailure {
  if (params === undefined || params === null) params = {};
  if (!isRecord(params)) return fail("invalid_params", "params はオブジェクトで指定してください");
  const known = new Map(source.params.map((p) => [p.name, p]));
  const unknown = Object.keys(params).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    return fail("invalid_params", `目録に無い条件です: ${unknown.join(", ")}（指定できる条件: ${[...known.keys()].join(", ") || "なし"}）`);
  }
  const out: Record<string, unknown> = {};
  for (const param of source.params) {
    const value = params[param.name];
    if (value === undefined || value === null) {
      if (param.required) return fail("invalid_params", `必須の条件 ${param.name} がありません`);
      continue;
    }
    const typeOk =
      param.type === "string" ? typeof value === "string"
      : param.type === "number" ? typeof value === "number" && Number.isFinite(value)
      : param.type === "boolean" ? typeof value === "boolean"
      : typeof value === "string" && DATE_PATTERN.test(value);
    if (!typeOk) {
      const expected = param.type === "date" ? "YYYY-MM-DD の文字列" : param.type;
      return fail("invalid_params", `条件 ${param.name} は ${expected} で指定してください`);
    }
    if (param.enum && !param.enum.includes(value as string | number)) {
      return fail("invalid_params", `条件 ${param.name} は ${param.enum.join(" / ")} のいずれかで指定してください`);
    }
    out[param.name] = value;
  }
  return { ok: true, values: out };
}

/** 目録に挙げた項目だけを残す。 */
export function pickFields(item: unknown, fields: readonly AppDataField[]): Record<string, unknown> | null {
  if (!isRecord(item)) return null;
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (Object.hasOwn(item, field.name)) out[field.name] = item[field.name];
  }
  return out;
}

/** 文字数の上限に収まる先頭の項目だけを残す。 */
export function capItems(items: Record<string, unknown>[], maxChars = MAX_RESULT_CHARS): { items: Record<string, unknown>[]; capped: boolean } {
  let total = 2;
  const kept: Record<string, unknown>[] = [];
  for (const item of items) {
    const size = JSON.stringify(item).length + 1;
    if (total + size > maxChars) return { items: kept, capped: true };
    total += size;
    kept.push(item);
  }
  return { items: kept, capped: false };
}

function describeFailure(cause: unknown): AppDataFailure {
  if (cause instanceof Response) {
    if (cause.status === 401 || cause.status === 403) return fail("unauthorized", `アプリが認証を拒否した（HTTP ${cause.status}）`);
    return fail("upstream_error", `アプリがエラーを返した（HTTP ${cause.status}）`);
  }
  if (cause instanceof DOMException && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
    return fail("timeout", "アプリが時間内に応答しなかった");
  }
  // 例外の message にはURLが載りうるので、種類だけを出す。
  return fail("upstream_error", "アプリへ接続できなかった");
}

/** 1アプリぶんの呼び出し口。 */
export class AppDataClient {
  readonly #deps: Required<AppDataDeps>;
  readonly #catalogCache = new Map<string, { catalog: AppDataCatalog; fetchedAt: number }>();

  constructor(deps: AppDataDeps = {}) {
    this.#deps = {
      fetchImpl: deps.fetchImpl ?? ((input, init) => fetch(input, init)),
      getToken: deps.getToken ?? ((name) => getSharedToken(name, SHARED_TOKEN_CONSUMER)),
      forgetToken: deps.forgetToken ?? forgetSharedToken,
      now: deps.now ?? Date.now,
    };
  }

  async #request(app: AppDataApp, path: string, init: RequestInit): Promise<{ ok: true; body: unknown } | AppDataFailure> {
    const token = await this.#deps.getToken(app.tokenName);
    if (!token) return fail("not_configured", `${app.name} の認証トークン（${app.tokenName}）を取得できない`);
    try {
      const res = await this.#deps.fetchImpl(`${app.baseUrl}${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 401) this.#deps.forgetToken(app.tokenName);
      if (!res.ok) throw res;
      try {
        return { ok: true, body: (await res.json()) as unknown };
      } catch {
        return fail("bad_response", "アプリの応答がJSONではなかった");
      }
    } catch (cause) {
      return describeFailure(cause);
    }
  }

  async catalog(app: AppDataApp): Promise<AppDataCatalog | AppDataFailure> {
    const cached = this.#catalogCache.get(app.name);
    if (cached && this.#deps.now() - cached.fetchedAt < CATALOG_TTL_MS) return cached.catalog;
    const response = await this.#request(app, "/api/aide-data/catalog", { method: "GET" });
    if (!response.ok) return response;
    const catalog = parseCatalog(response.body);
    if (!catalog) return fail("bad_response", "アプリの目録が契約の形になっていなかった");
    this.#catalogCache.set(app.name, { catalog, fetchedAt: this.#deps.now() });
    return catalog;
  }

  async query(
    app: AppDataApp,
    sourceName: string,
    rawParams: unknown,
    limit: number,
  ): Promise<{ ok: true; source: AppDataSource; items: Record<string, unknown>[]; hasMore: boolean; capped: boolean } | AppDataFailure> {
    const catalog = await this.catalog(app);
    if ("ok" in catalog) return catalog;
    const source = catalog.sources.find((s) => s.name === sourceName);
    if (!source) {
      return fail("unknown_source", `${app.name} の目録に ${sourceName} はありません（あるもの: ${catalog.sources.map((s) => s.name).join(", ") || "なし"}）`);
    }
    const params = validateParams(source, rawParams);
    if (params.ok === false) return params;
    const values = params.values;
    const response = await this.#request(app, "/api/aide-data/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: source.name, params: values, limit }),
    });
    if (!response.ok) return response;
    const body = response.body;
    if (!isRecord(body) || !Array.isArray(body["items"])) return fail("bad_response", "アプリの取得結果が契約の形になっていなかった");
    const picked: Record<string, unknown>[] = [];
    for (const item of body["items"]) {
      const kept = pickFields(item, source.fields);
      if (!kept) return fail("bad_response", "アプリの取得結果に、オブジェクトでない項目があった");
      picked.push(kept);
    }
    const overLimit = picked.length > limit;
    const capped = capItems(picked.slice(0, limit));
    return {
      ok: true,
      source,
      items: capped.items,
      hasMore: body["hasMore"] === true || overLimit || capped.capped,
      capped: capped.capped,
    };
  }
}
