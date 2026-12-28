import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DATA_DIR } from "../paths.ts";
import { tokyoDate } from "../tokyo-date.ts";

/**
 * kakitori（サーバーを持たないiOSアプリ）のAI使用量（#1094）。端末がその日の累計を送り、
 * ステータスハブ向けに24時間・7日の合計を返す。契約は docs/kakitori-ai-usage.md。
 *
 * **持つのは日付・モデルID・回数・入出力トークンだけ。** 文や識別情報を入れる欄を作らない。
 */

export const KAKITORI_USAGE_PATH = process.env["AIDE_KAKITORI_USAGE_PATH"]
  ? resolve(process.env["AIDE_KAKITORI_USAGE_PATH"])
  : resolve(DATA_DIR, "kakitori-ai-usage.json");

/** ステータスハブの「アプリ別のAI利用」に出る機能名。kakitori のAI利用はこの1つだけ。 */
export const FEATURE_LABEL = "文の整形";

/** 残す日数。端末が持つ記録（60日）に合わせる。 */
export const RETENTION_DAYS = 60;

export const LIMITS = { bodyBytes: 64 * 1024, records: 500 } as const;

export interface UsageRecord {
  /** 端末の現地日付 `yyyy-MM-dd` */
  date: string;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface FeatureUsage {
  label: string;
  model: string;
  last24h: UsageTotals;
  last7d: UsageTotals;
}

const RECORD_KEYS = ["date", "model", "calls", "inputTokens", "outputTokens"];
/** 空白や日本語を通さない（モデルIDの欄に文が入らないようにする）。 */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export type ParseResult = { ok: true; records: UsageRecord[] } | { ok: false; reason: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `days` 日ずらした `yyyy-MM-dd`。 */
function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  // 2月30日のような実在しない日付は、往復させると別の日になる。
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * `{ "records": [...] }` を検証する。決めた項目以外があれば、本文全体を受け付けない。
 * 理由の文言には送られてきた値を含めない。
 */
export function parseUsageBody(body: unknown, now: Date): ParseResult {
  if (!isObject(body) || Object.keys(body).some((key) => key !== "records") || !Array.isArray(body["records"])) {
    return { ok: false, reason: "本文は { \"records\": [...] } の形にしてください" };
  }
  if (body["records"].length > LIMITS.records) {
    return { ok: false, reason: `records は ${LIMITS.records} 件までです` };
  }
  // 端末の現地日付は、時差で日本より1日先になりうる。それより先は時計の狂いとして断る。
  const newest = shiftDate(tokyoDate(now), 1);
  const records: UsageRecord[] = [];
  for (const value of body["records"]) {
    if (!isObject(value) || Object.keys(value).some((key) => !RECORD_KEYS.includes(key))) {
      return { ok: false, reason: `各要素の項目は ${RECORD_KEYS.join("・")} だけです` };
    }
    const { date, model, calls, inputTokens, outputTokens } = value;
    if (!isDate(date) || date > newest) return { ok: false, reason: "date が不正です（yyyy-MM-dd・未来は不可）" };
    if (typeof model !== "string" || !MODEL_ID.test(model)) return { ok: false, reason: "model が不正です" };
    if (!isCount(calls) || !isCount(inputTokens) || !isCount(outputTokens)) {
      return { ok: false, reason: "calls・inputTokens・outputTokens は0以上の整数にしてください" };
    }
    records.push({ date, model, calls, inputTokens, outputTokens });
  }
  return { ok: true, records };
}

function sum(records: UsageRecord[]): UsageTotals {
  const totals = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const record of records) {
    totals.calls += record.calls;
    totals.inputTokens += record.inputTokens;
    totals.outputTokens += record.outputTokens;
  }
  return totals;
}

/**
 * モデルごとの集計。記録が日単位なので、`last24h` は当日分で近似する。
 * 「当日」は日本時間。端末の日付が先に進んでいる場合の分も含める。
 */
export function summarizeUsage(records: UsageRecord[], now: Date): FeatureUsage[] {
  const today = tokyoDate(now);
  const weekStart = shiftDate(today, -6);
  const recent = records.filter((record) => record.date >= weekStart);
  return [...new Set(recent.map((record) => record.model))].sort().map((model) => {
    const own = recent.filter((record) => record.model === model);
    return {
      label: FEATURE_LABEL,
      model,
      last24h: sum(own.filter((record) => record.date >= today)),
      last7d: sum(own),
    };
  });
}

export interface KakitoriUsageStore {
  /** 同じ日付・モデルは上書きする（端末は累計を送るので、再送しても二重に数えない）。 */
  save(records: UsageRecord[], now?: Date): Promise<void>;
  list(): Promise<UsageRecord[]>;
}

export function createKakitoriUsageStore(path: string = KAKITORI_USAGE_PATH): KakitoriUsageStore {
  let queue: Promise<unknown> = Promise.resolve();
  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }

  async function read(): Promise<UsageRecord[]> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("使用量の保存ファイルを読めません");
    }
    // 壊れていたら上書きせず止める（空として扱うと、過去の記録が黙って消える）。
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) throw new Error("使用量の保存ファイルが壊れています");
    return parsed as UsageRecord[];
  }

  return {
    save: (records, now = new Date()) =>
      serialize(async () => {
        const byKey = new Map<string, UsageRecord>();
        for (const record of [...(await read()), ...records]) byKey.set(`${record.date} ${record.model}`, record);
        const oldest = shiftDate(tokyoDate(now), -RETENTION_DAYS);
        const kept = [...byKey.values()].filter((record) => record.date >= oldest);
        await mkdir(dirname(path), { recursive: true });
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(kept), { encoding: "utf8", mode: 0o600 });
        await chmod(tmp, 0o600);
        await rename(tmp, path);
      }),
    list: () => serialize(read),
  };
}

let shared: KakitoriUsageStore | undefined;
export function kakitoriUsageStore(): KakitoriUsageStore {
  return (shared ??= createKakitoriUsageStore());
}
