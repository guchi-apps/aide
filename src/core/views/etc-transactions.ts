import type { ZaimMoneyEntry } from "../connectors/zaim/index.ts";
import { buildMoneyTransactions, type MoneyTransactionsRange } from "./money-transactions.ts";

/**
 * ETC利用照会の口座の利用明細だけを取り出すビュー（aide#1068。car-care向け）。
 *
 * 元データは `GET /api/money/transactions` と同じ `zaim-money-snapshot` キャッシュで、取得は行わない。
 * **呼び出し側へ家計簿全体を渡さないための口なので、項目は下の4つに絞り、口座名・お店・品目などは返さない。**
 */

/** 口座名にこの文字列を含む口座を、ETC利用照会の口座とみなす。`AIDE_ETC_ACCOUNT_NAME` で差し替えられる。 */
export const DEFAULT_ETC_ACCOUNT_NAME = "ETC利用照会";

export interface EtcTransaction {
  /** Zaimの明細id。取れなかった行は null。 */
  id: number | null;
  /** `YYYY-MM-DD`。 */
  date: string;
  amount: number;
  /** 利用区間。Zaimの**メモ欄**（`comment`）の文字列そのまま。空のことがある。 */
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

export async function buildEtcTransactions(
  options: { range?: MoneyTransactionsRange } = {},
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
