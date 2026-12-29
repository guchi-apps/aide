import { readCache } from "../cache/store.ts";
import type { MfMoneyEntry, MfMoneyList, MfSnapshot, MfStop, MfStopState } from "../connectors/moneyforward/types.ts";
import { findStaleZaimAccounts } from "../connectors/zaim/parse.ts";
import { MF_CACHE_KEY, MF_MONEY_CACHE_KEY, MF_STOP_CACHE_KEY } from "../../worker/jobs/mf-sync.ts";
import { loadFixedCosts, type MoneySummary } from "./money.ts";
import { inRange, monthWithinRange, type MoneyTransactionsRange, type MoneyTransactionsView } from "./money-transactions.ts";

/** 巡回は1日2回（12時間おき）。1回飛んだら怪しいとみなす。 */
const STALE_AFTER_MINUTES = 60 * 18;

/** `GET /api/money/summary` と同じ形。項目が多いのは ME だけが持つもの。 */
export type MfMoneySummary = Omit<MoneySummary, "balances" | "holdings" | "points"> & {
  balances: MfSnapshot["balances"];
  holdings: MfSnapshot["holdings"];
  points: MfSnapshot["points"];
  /** 画面で読めず、この応答に含まれていない区分。 */
  unavailable: MfSnapshot["unavailable"];
  /** 取得を停止している（再ログインが必要）あいだの状態。停止していなければ null。 */
  stopped: MfStop | null;
};

const total = (items: { amount: number }[]): number => items.reduce((sum, item) => sum + item.amount, 0);

export async function buildMfSummary(now: Date = new Date()): Promise<MfMoneySummary> {
  const [cached, fixedCosts, stopState] = await Promise.all([
    readCache<MfSnapshot>(MF_CACHE_KEY),
    loadFixedCosts(),
    readCache<MfStopState>(MF_STOP_CACHE_KEY),
  ]);
  const stopped = stopState?.data.stopped ?? null;
  if (!cached) {
    return {
      empty: true,
      fetchedAt: null,
      ageMinutes: null,
      stale: true,
      totals: null,
      balances: [],
      holdings: [],
      points: [],
      onlineAccounts: [],
      staleAccounts: [],
      unavailable: [],
      stopped,
      fixedCosts,
      note: "マネーフォワード MEはまだ一度も取得していない。worker の mf-sync ジョブを実行する必要がある。",
    };
  }

  const stale = cached.ageMinutes > STALE_AFTER_MINUTES;
  const { balances, holdings, points, onlineAccounts, unavailable } = cached.data;
  const staleAccounts = findStaleZaimAccounts(onlineAccounts, now);
  const notes = [
    "balances は預金・電子マネー（kind: deposit）と負債（kind: liability。マイナス）で、**Zaim版と違い証券口座の合計を含まない**。証券は holdings にある。totals.balances は負債を差し引いた額で、points は totals に含まない（円の価値は各行の value）。",
  ];
  if (unavailable.includes("liabilities")) {
    notes.push("負債の残高はMEの画面で伏せられていて読めないため、balances と totals に含まれていない。負債が無いという意味ではない。");
  }
  if (staleAccounts.length > 0) {
    notes.push(`ME側の最終取得が当日でない口座が ${staleAccounts.length} 件ある。`);
  }
  if (stale) {
    notes.push(`このデータは ${Math.round(cached.ageMinutes / 60)} 時間前のもので、現在の残高とは異なる可能性がある。`);
  }

  return {
    empty: false,
    fetchedAt: cached.fetchedAt,
    ageMinutes: cached.ageMinutes,
    stale,
    totals: { balances: total(balances), holdings: total(holdings) },
    balances,
    holdings,
    points,
    onlineAccounts,
    staleAccounts,
    unavailable,
    stopped,
    fixedCosts,
    note: notes.join(" "),
  };
}

/** `GET /api/money/transactions` と同じ形（`?from=&to=` の扱いも同じ）。 */
export async function buildMfTransactions(
  options: { range?: MoneyTransactionsRange } = {},
): Promise<MoneyTransactionsView<MfMoneyEntry>> {
  const range = options.range;
  const cached = await readCache<MfMoneyList>(MF_MONEY_CACHE_KEY);
  if (!cached) {
    return {
      empty: true,
      fetchedAt: null,
      ageMinutes: null,
      stale: true,
      ...(range ? { range } : {}),
      entries: [],
      note: "まだ一度も取得していない。worker の mf-sync ジョブを実行する必要がある。",
    };
  }

  const stale = cached.ageMinutes > STALE_AFTER_MINUTES;
  const { entries, months, requestedMonths, failedMonths } = cached.data;
  const notes = [
    "振替（mode: transfer）は account が出金元、toAccount が入金先。",
    "excluded が true の行は、MEで計算対象から外れている。",
    "id は文字列。accountDetail は account（収入の行は入金先）の口座の内訳（口座の名称、または名義の区分とカード名）、toAccountDetail は振替の toAccount の内訳。番号は含まず、読めなければ空。",
  ];
  if (failedMonths.length > 0) notes.push("前月は読めなかった（months に含まれない）。");
  if (stale) {
    notes.push(`このデータは ${Math.round(cached.ageMinutes / 60)} 時間前のもので、最新の明細を反映していない可能性がある。`);
  }
  if (range) notes.push("期間指定のため、entries は range の日付だけ、months は range に月まるごと入る月だけに絞ってある。");

  return {
    empty: false,
    fetchedAt: cached.fetchedAt,
    ageMinutes: cached.ageMinutes,
    stale,
    months: range ? months.filter((m) => monthWithinRange(m, range)) : months,
    requestedMonths,
    failedMonths,
    ...(range ? { range } : {}),
    entries: range ? entries.filter((e) => inRange(e.date, range)) : entries,
    note: notes.join(" "),
  };
}
