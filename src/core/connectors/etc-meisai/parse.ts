import { createHash } from "node:crypto";

/** ETC利用照会サービスを取得元にする最初の月（`YYYYMM`）。これより前の月はZaimの明細を使う。 */
export const ETC_FIRST_MONTH = "202612";

/** ETC利用照会の取得がこれより古ければ古いとみなす。1日1回の取得に、1回分の遅れを見込む。 */
export const ETC_STALE_AFTER_MINUTES = 36 * 60;

export interface EtcUsage {
  id: number;
  /** 出口を通った日（`YYYY-MM-DD`）。 */
  date: string;
  /** 還元額を差し引いた、実際に請求される額（円）。 */
  amount: number;
  section: string;
}

export interface EtcUsageList {
  entries: EtcUsage[];
  /** 明細を漏れなく読めた暦月（`YYYYMM`）。`entries` はこの月の分だけ。 */
  months: string[];
  /** 金額がまだ入っていないため、渡さなかった明細の数。 */
  pending: number;
}

/** `26/12/01` を `2026-12-01` にする。 */
function parseDate(value: string): string {
  const match = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(value.normalize("NFKC"));
  const date = match ? `20${match[1]}-${match[2]}-${match[3]}` : "";
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error("明細の日付を読めません");
  }
  return date;
}

function parseTime(value: string): string {
  const time = value.normalize("NFKC");
  if (!/^\d{2}:\d{2}$/.test(time)) throw new Error("明細の時刻を読めません");
  return time;
}

/** 金額。まだ入っていない（`-`）なら null。 */
function parseAmount(value: string): number | null {
  const text = value.normalize("NFKC").replaceAll(",", "");
  if (text === "-") return null;
  if (!/^-?\d+$/.test(text)) throw new Error("明細の金額を読めません");
  return Number(text);
}

/**
 * 日時と区間から明細idを作る。**金額は含めない**（あとから確定しても同じ明細として扱うため）。
 *
 * car-care は数値の安全な整数しか保存できないので48ビットに収め、2^48 を足して Zaim の明細id
 * （10桁台）と重ならない範囲に置く。
 */
function usageId(parts: string[]): number {
  return createHash("sha256").update(JSON.stringify(parts)).digest().readUIntBE(0, 6) + 2 ** 48;
}

const monthOf = (date: string): string => date.slice(0, 7).replace("-", "");

/** `from` の翌月から `to` まで（`YYYYMM`）。 */
function monthsAfter(from: string, to: string): string[] {
  const months: string[] = [];
  const cursor = new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(4)), 1));
  for (;;) {
    const month = monthOf(cursor.toISOString());
    if (month > to) return months;
    months.push(month);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
}

/**
 * CSVから取り出した行（`scripts/csv.mjs` の `pickUsageRows`）を明細にする。1行でも読めなければ例外。
 *
 * **読めた月は、明細のある最も古い月の翌月から最も新しい月までとする。** CSVには検索の期間が
 * 載っておらず、最も古い月は途中から始まっているかもしれない。car-care はここに載った月から
 * 消えた明細を削除するので、確かな月だけを載せ、載せない月の明細も返さない。
 */
export function buildEtcUsageList(rows: string[][]): EtcUsageList {
  const seen = new Map<string, number>();
  const usages = rows.map((row) => {
    const [fromDate = "", fromTime = "", toDate = "", toTime = "", entrance = "", exit = "", amount = ""] = row;
    const ics = [entrance, exit].map((name) => name.normalize("NFKC").replace(/\s+/g, ""));
    const key = [parseDate(fromDate), parseTime(fromTime), parseDate(toDate), parseTime(toTime), ...ics];
    // 日時と区間が全部同じ行は、何件目かで分ける
    const occurrence = (seen.get(key.join()) ?? 0) + 1;
    seen.set(key.join(), occurrence);
    return {
      id: usageId([...key, String(occurrence)]),
      date: key[2]!,
      amount: parseAmount(amount),
      // 入口の無い均一料金の区間は、出口だけになる
      section: [entrance, exit].filter((name) => name !== "").join("－"),
    };
  });
  if (usages.length === 0) throw new Error("明細が1件もありません");

  const used = usages.map((usage) => monthOf(usage.date)).sort();
  const months = monthsAfter(used[0]!, used.at(-1)!).filter((month) => month >= ETC_FIRST_MONTH);
  const covered = usages.filter((usage) => months.includes(monthOf(usage.date)));
  const entries = covered.filter((usage): usage is EtcUsage => usage.amount !== null);
  entries.sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  return { entries, months, pending: covered.length - entries.length };
}
