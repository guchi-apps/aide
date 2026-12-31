import { ETC_CACHE_KEY } from "../../worker/jobs/etc-sync.ts";
import { type CachedValue, readCache } from "../cache/store.ts";
import { ETC_FIRST_MONTH, type EtcUsageList } from "../connectors/etc-meisai/parse.ts";
import type { ZaimMoneyEntry } from "../connectors/zaim/index.ts";
import {
  buildMoneyTransactions,
  inRange,
  monthWithinRange,
  type MoneyTransactionsRange,
} from "./money-transactions.ts";

/**
 * ETCの利用明細だけを返すビュー（aide#1068。car-care向け）。
 *
 * 元データは、2026年12月以降の月がETC利用照会サービス（worker の `etc-sync`。#1206）、それより前の月が
 * Zaim（`GET /api/money/transactions` と同じキャッシュ）。取得は行わない。
 * **呼び出し側へ家計簿全体を渡さないための口なので、項目は下の4つに絞り、口座名・お店・品目などは返さない。**
 */

/** ETC利用照会の取得がこれより古ければ古いとみなす。1日1回の取得に、1回分の遅れを見込む。 */
const ETC_STALE_AFTER_MINUTES = 36 * 60;

/** 口座名にこの文字列を含む口座を、ETC利用照会の口座とみなす。`AIDE_ETC_ACCOUNT_NAME` で差し替えられる。 */
export const DEFAULT_ETC_ACCOUNT_NAME = "ETC利用照会";

export interface EtcTransaction {
  /** 明細id（2026年12月以降は日時と区間から作った値、それより前はZaimの明細id）。取れなかった行は null。 */
  id: number | null;
  /** `YYYY-MM-DD`。 */
  date: string;
  amount: number;
  /** 利用区間（`入口－出口`）。Zaimの行は**メモ欄**（`comment`）の文字列そのまま。空のことがある。 */
  section: string;
}

export interface EtcTransactionsView {
  /** キャッシュが空（まだ一度も巡回していない）なら true。 */
  empty: boolean;
  fetchedAt: string | null;
  ageMinutes: number | null;
  stale: boolean;
  /** 明細を漏れなく読めた暦月（`YYYYMM`）。期間指定時は、期間に月まるごと入る月だけ。 */
  months?: string[];
  /** 期間指定（`?from=&to=`）で呼ばれたときだけ付く。 */
  range?: MoneyTransactionsRange;
  entries: EtcTransaction[];
  note: string;
}

/** 全角英字（ＥＴＣ）や空白の有無で取りこぼさないようにそろえる。 */
function normalizeAccountName(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, "").toUpperCase();
}

function etcAccountKey(): string {
  // 空文字はすべての口座に一致してしまうので、必ず既定値へ倒す。
  return (
    normalizeAccountName(process.env["AIDE_ETC_ACCOUNT_NAME"] ?? "") ||
    normalizeAccountName(DEFAULT_ETC_ACCOUNT_NAME)
  );
}

/**
 * ETC口座からの支払い（＝利用実績）か。
 *
 * カードからETC口座への振替（請求の引き落とし）と入金は利用ではないので除く。
 * `mode` が無い旧キャッシュは、入金先の口座名が無いことで支払いとみなす。
 */
function isEtcUsage(entry: ZaimMoneyEntry, accountKey: string): boolean {
  if (entry.mode !== undefined && entry.mode !== "payment") return false;
  if (entry.toAccount !== "") return false;
  return normalizeAccountName(entry.account).includes(accountKey);
}

const monthOf = (date: string): string => date.slice(0, 7).replace("-", "");

/**
 * Zaimの明細のうち、切り替え前の月の分に、ETC利用照会の明細をつなぐ。
 *
 * car-care は明細をidで見分け、応答の `stale` が false のときだけ、`months` の月から消えた明細を削除する。
 * 追加は `stale` でも行うので、**新しい明細は `stale: false` のときにだけ返す**（古い応答で返すと、
 * 切り替わる月にZaimの明細と並んで二重計上になる）。idの無い行があっても削除が止まるため、
 * その行は月ごと外す。
 */
function joinEtcUsages(
  zaim: EtcTransactionsView,
  etc: CachedValue<EtcUsageList>,
  range: MoneyTransactionsRange | undefined,
): EtcTransactionsView {
  const stale = etc.ageMinutes > ETC_STALE_AFTER_MINUTES;
  const unidentified = new Set(zaim.entries.filter((e) => e.id === null).map((e) => monthOf(e.date)));
  const isZaimMonth = (month: string): boolean => month < ETC_FIRST_MONTH && !unidentified.has(month);

  return {
    empty: false,
    fetchedAt: etc.fetchedAt,
    ageMinutes: etc.ageMinutes,
    stale,
    months: [
      // Zaim側が古いときは、古い内容をもとに car-care が削除しないよう月を載せない（明細は返す）
      ...(zaim.stale ? [] : (zaim.months ?? []).filter(isZaimMonth)),
      ...(stale ? [] : etc.data.months.filter((month) => !range || monthWithinRange(month, range))),
    ],
    ...(range ? { range } : {}),
    entries: [
      ...zaim.entries.filter((entry) => isZaimMonth(monthOf(entry.date))),
      ...(stale ? [] : etc.data.entries)
        .filter((entry) => !range || inRange(entry.date, range))
        .map(({ id, date, amount, section }) => ({ id, date, amount, section })),
    ],
    note:
      "2026年12月以降の月はETC利用照会サービスの明細（date は出口の日、amount は還元額を差し引いた請求額）、" +
      "それより前の月はZaimの明細。" +
      (stale ? "ETC利用照会サービスの取得が止まっているため、2026年12月以降の明細は含まない。" : ""),
  };
}

export async function buildEtcTransactions(
  options: { range?: MoneyTransactionsRange } = {},
): Promise<EtcTransactionsView> {
  const zaim = await buildZaimEtcTransactions(options);
  const etc = await readCache<EtcUsageList>(ETC_CACHE_KEY);
  return etc ? joinEtcUsages(zaim, etc, options.range) : zaim;
}

/** Zaimの明細だけで組み立てる。ETC利用照会をまだ一度も取得していない間は、これをそのまま返す。 */
async function buildZaimEtcTransactions(
  options: { range?: MoneyTransactionsRange },
): Promise<EtcTransactionsView> {
  const view = await buildMoneyTransactions(options);
  const accountKey = etcAccountKey();
  // 列挙して組み立てる。元の行を展開すると、項目が増えたときにこの口から漏れる。
  const entries = view.entries
    .filter((entry) => isEtcUsage(entry, accountKey))
    .map((entry) => ({ id: entry.id, date: entry.date, amount: entry.amount, section: entry.comment }));

  return {
    empty: view.empty,
    fetchedAt: view.fetchedAt,
    ageMinutes: view.ageMinutes,
    stale: view.stale,
    ...(view.months ? { months: view.months } : {}),
    ...(view.range ? { range: view.range } : {}),
    entries,
    note: view.empty
      ? "まだ一度も取得していない。"
      : "ETC利用照会の口座からの支払いだけを返す。section はZaimのメモ欄。",
  };
}
