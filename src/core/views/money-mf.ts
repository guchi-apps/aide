import { readCache } from "../cache/store.ts";
import type { MfMoneyEntry, MfMoneyList, MfSnapshot, MfStop, MfStopState } from "../connectors/moneyforward/types.ts";
import { findStaleZaimAccounts } from "../connectors/zaim/parse.ts";
import { MF_CACHE_KEY, MF_MONEY_CACHE_KEY, MF_STOP_CACHE_KEY } from "../../worker/jobs/mf-sync.ts";
import { type BalancesView, buildBalances, loadFixedCosts, type MoneySummary } from "./money.ts";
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
  const [balances, fixedCosts] = await Promise.all([buildMfBalances(now), loadFixedCosts()]);
  return { ...balances, fixedCosts };
}

/** `MfMoneySummary` から固定費を除いたもの。Asset Managerは呼ばない。 */
export type MfBalancesView = Omit<MfMoneySummary, "fixedCosts">;

export async function buildMfBalances(now: Date = new Date()): Promise<MfBalancesView> {
  const [cached, stopState] = await Promise.all([
    readCache<MfSnapshot>(MF_CACHE_KEY),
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
    note: notes.join(" "),
  };
}

/** `get_balances` の応答の中身。どちらの取得元でも、残高の行は `name`・`amount`・`lastUpdatedAt` を持つ。 */
export type CurrentBalancesView =
  | (BalancesView & { source: "zaim" })
  | (MfBalancesView & { source: "moneyforward" });

/** Morrowの残高確認が口座を探すときと同じそろえ方（NFKC・空白なし・小文字）。 */
const toNameKey = (name: string): string => name.normalize("NFKC").replace(/\s+/g, "").toLowerCase();

/**
 * MEの残高の行へ、口座を1つに決められる名前を付ける。
 *
 * MEの行は `name`（預金の種類・名称）だけでは銀行が分からないので、金融機関名を前に付ける。
 * 番号を落とした名称なので同名の行がある。Morrowは**部分一致がちょうど1件**の口座を使うため、同名の行だけでなく
 * 一方が他方を含む行も、**全部に**「（1/2・12,345円）」を付ける（片方だけだと、付けた方の名前がもう片方を含んだままになる）。
 * 金額を入れるのは、Morrowの口座の選択肢が名前だけで、番号では行を見分けられないため（#1211）。
 */
export function nameMfBalances(balances: MfSnapshot["balances"]): MfSnapshot["balances"] {
  const names = balances.map(({ name, account }) =>
    toNameKey(name).includes(toNameKey(account)) ? name : `${account} ${name}`,
  );
  const keys = names.map(toNameKey);
  const groups: number[][] = [];
  keys.forEach((key, i) => {
    const hits = groups.filter((group) => group.some((j) => keys[j]!.includes(key) || key.includes(keys[j]!)));
    const rest = groups.filter((group) => !hits.includes(group));
    groups.splice(0, groups.length, ...rest, [...hits.flat(), i].sort((a, b) => a - b));
  });
  const named = balances.map((balance, i) => ({ ...balance, name: names[i]! }));
  for (const group of groups) {
    if (group.length < 2) continue;
    group.forEach((i, at) => {
      named[i]!.name = `${names[i]!}（${at + 1}/${group.length}・${balances[i]!.amount.toLocaleString("ja-JP")}円）`;
    });
  }
  return named;
}

/**
 * `get_balances` 用。Zaimの巡回が止まっている（空か `stale`）ときだけ、より新しいMEの値を返す（#1203）。
 *
 * `/api/money/summary` には使わない。Asset ManagerはZaimの口座名で対応付けており、MEは別の口で読む。
 */
export async function buildCurrentBalances(now: Date = new Date()): Promise<CurrentBalancesView> {
  const zaim = await buildBalances(now);
  if (!zaim.empty && !zaim.stale) return { ...zaim, source: "zaim" };

  const mf = await buildMfBalances(now);
  const newer =
    mf.fetchedAt !== null && (zaim.fetchedAt === null || Date.parse(mf.fetchedAt) > Date.parse(zaim.fetchedAt));
  if (!newer) return { ...zaim, source: "zaim" };
  return {
    ...mf,
    balances: nameMfBalances(mf.balances),
    source: "moneyforward",
    note: `Zaimの巡回が止まっているため、マネーフォワード MEの値を返している。${mf.note}`,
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
