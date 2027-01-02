import { readCache } from "../cache/store.ts";
import {
  describeFailure,
  fetchSubscriptions,
  readAssetManagerConfig,
} from "../connectors/asset-manager/index.ts";
import type {
  AssetManagerSubscription,
  AssetManagerSubscriptionsSnapshot,
  SubscriptionAccountLink,
  SubscriptionContractStatus,
  SubscriptionCurrency,
} from "../connectors/asset-manager/types.ts";
import { findStaleZaimAccounts } from "../connectors/zaim/parse.ts";
import type { ZaimOnlineAccount, ZaimSnapshot } from "../connectors/zaim/types.ts";
import { ZAIM_CACHE_KEY } from "../../worker/jobs/zaim-sync.ts";

/**
 * これを超えたら鮮度が怪しいとみなす。動作状況（`/api/status`）も同じ基準で判定する。
 *
 * 巡回（`zaim-sync`）は12時間ごとに1日2回なので、**1回飛んだ時点で怪しいと言える**
 * 12時間＋実行のずれと再試行のぶんを見て18時間にしている（#165。日次だった頃は24時間）。
 */
export const STALE_AFTER_MINUTES = 60 * 18;

/** 「次の支払予定」として返す期間。1ヶ月ぶんの支払を必ず1周ぶん含められる長さにしてある。 */
const UPCOMING_DAYS = 31;

export interface FixedCostTotal {
  currency: SubscriptionCurrency;
  amount: number;
}

/** 支払方法ごとの月額合計。**通貨別に分ける**ため、支払方法1件につき通貨のぶんだけ行が出る。 */
export interface FixedCostPaymentMethodTotal {
  /** 支払方法の名称（例 `"楽天カード"`）。 */
  paymentMethod: string;
  currency: SubscriptionCurrency;
  amount: number;
}

/**
 * 家計簿の口座ごとの月額合計（asset-manager#878）。通貨別。
 * 口座を持たない支払方法・未設定のものは `ledgerAccountName` が null で、`accountLink` で区別する。
 */
export interface FixedCostLedgerAccountTotal {
  accountLink: SubscriptionAccountLink;
  ledgerAccountId: number | null;
  ledgerAccountName: string | null;
  currency: SubscriptionCurrency;
  amount: number;
}

export interface FixedCostItem {
  name: string;
  /** 月額換算。年払い等も月あたりへ均してある。 */
  monthlyAmount: number;
  currency: SubscriptionCurrency;
  /**
   * 契約状況。`SCHEDULED_TO_END` は解約予定（期限まで使えるが自動更新しない）。
   * 解約済み（`ENDED`）は既定でAPIから返らないため、実質2値になる。
   */
  contractStatus: SubscriptionContractStatus;
  /** 引き落とし元（例 `"楽天カード"`）。 */
  paymentMethod: string;
  /** 引き落とし先の家計簿の口座との紐づき。 */
  accountLink: SubscriptionAccountLink;
  /** 引き落とし先の家計簿の口座名。`accountLink` が `LINKED` でなければ null。 */
  ledgerAccountName: string | null;
  /** 次回の支払日（`YYYY-MM-DD`）。見つからなければ null。 */
  nextPaymentDate: string | null;
}

export interface UpcomingPayment {
  name: string;
  date: string;
  amount: number;
  currency: SubscriptionCurrency;
}

/**
 * 月額固定費（サブスク・保険・税金・分割払いなど、毎月決まって出ていく額）。
 *
 * **残高・保有銘柄とは性質が違う。** あちらは「いま持っている額」（ストック）で、
 * こちらは「毎月出ていく額」（フロー）。同じ合計に混ぜると意味が壊れるため、
 * `MoneySummary.totals` には入れず、この器に分けている。
 */
export interface FixedCostsView {
  /** Asset Manager への接続が設定されているか。false なら以下はすべて空。 */
  configured: boolean;
  /** 月額合計。**通貨別。通貨をまたいで加算しない。** */
  monthlyByCurrency: FixedCostTotal[];
  /**
   * 支払方法別の月額合計。**通貨別に分けてあり、通貨をまたいで加算しない。**
   * 並びは通貨ごとにまとめたうえで金額の大きい順（同額なら支払方法名の昇順）。
   */
  monthlyByPaymentMethod: FixedCostPaymentMethodTotal[];
  /** 引き落とし先の家計簿の口座別の月額合計。通貨別で、並びは支払方法別と同じ。 */
  monthlyByLedgerAccount: FixedCostLedgerAccountTotal[];
  /** 円換算した月額合計の参考値。換算できないものがあれば null。 */
  monthlyJpy: number | null;
  /** 円換算に使ったレート。取得できていなければ null。 */
  usdJpyRate: number | null;
  /** 集計対象の契約数。 */
  count: number;
  items: FixedCostItem[];
  /** 基準日から31日以内の支払予定。日付の昇順。 */
  upcoming: UpcomingPayment[];
  /** 取得できなかった理由。取得できていれば null。 */
  unavailable: { source: string; reason: string } | null;
  note: string;
}

export interface MoneySummary {
  /** キャッシュが空（まだ一度も巡回していない）なら true。**固定費とは無関係。** */
  empty: boolean;
  fetchedAt: string | null;
  ageMinutes: number | null;
  stale: boolean;
  /**
   * 残高と保有銘柄の合計は**足してはいけない**。
   * Zaimの残高一覧には証券口座の合計が含まれ、保有銘柄はその内訳にあたるため、
   * 単純に加算すると証券分を二重に数える。
   */
  totals: { balances: number; holdings: number } | null;
  balances: ZaimSnapshot["balances"];
  holdings: ZaimSnapshot["holdings"];
  /**
   * Zaimのポイント・マイルの残高。**数量であって円ではない**ため `balances`・`totals` には含めない。
   * 残高が無い（`-`）ものは載せない。
   */
  points: NonNullable<ZaimSnapshot["points"]>;
  /**
   * 連携口座とZaim側の「最終更新」。**`fetchedAt`（AIDEが巡回した時刻）とは別物。**
   * Zaimは更新ボタンを押すまで各金融機関から再取得しないため、巡回が新しくても
   * 中身が何日も前のことがある。
   */
  onlineAccounts: ZaimOnlineAccount[];
  /**
   * そのうち最終更新が当日（JST）でないもの。**当日の資産額として記録するかどうかは
   * 呼び出し側が決める**（AIDEは取得した事実だけを持つ）。
   */
  staleAccounts: ZaimOnlineAccount[];
  /** 月額固定費。ストックである残高とは別建てで返す。 */
  fixedCosts: FixedCostsView;
  note: string;
}

const sum = (items: { amount: number }[]): number =>
  items.reduce((total, item) => total + item.amount, 0);

/** 取得できなかったときの空の中身。呼び出しごとに別の配列を返す。 */
const emptyFixedCosts = (): Omit<FixedCostsView, "configured" | "unavailable" | "note"> => ({
  monthlyByCurrency: [],
  monthlyByPaymentMethod: [],
  monthlyByLedgerAccount: [],
  monthlyJpy: null,
  usdJpyRate: null,
  count: 0,
  items: [],
  upcoming: [],
});

/** 固定費の取得元。動作状況（`/api/status`）や `unavailable.source` に出る名前。 */
const FIXED_COSTS_SOURCE = "asset-manager";

/** Asset Manager への接続が設定されていないときの答え。 */
function fixedCostsNotConfigured(): FixedCostsView {
  return {
    ...emptyFixedCosts(),
    configured: false,
    unavailable: { source: FIXED_COSTS_SOURCE, reason: "接続が設定されていない" },
    note:
      "共有トークン ASSET_MANAGER_AIDE_READ_SECRET を取得できないため、月額固定費を取得できない。" +
      "固定費が無いという意味ではない。",
  };
}

/** 設定はされているが取得できなかったときの答え。 */
function fixedCostsUnavailable(reason: string): FixedCostsView {
  return {
    ...emptyFixedCosts(),
    configured: true,
    unavailable: { source: FIXED_COSTS_SOURCE, reason },
    note:
      "月額固定費を取得できなかったため、以下の残高・保有銘柄だけで判断すること。" +
      "固定費が無いという意味ではない。",
  };
}

/** 通知やnoteに口座名を並べるときの上限。全部並べるとnoteが読めなくなる。 */
const LISTED_STALE_ACCOUNTS_MAX = 5;

/**
 * 連携口座の鮮度を畳む。**純粋関数。**
 *
 * 「当日でない口座がある」ことは伝えるが、その残高を使うか捨てるかは決めない。
 * 評価は asset-manager 側のドメインロジックにあたる（README「asset-manager との境界」）。
 */
export function summarizeAccountFreshness(
  onlineAccounts: readonly ZaimOnlineAccount[],
  now: Date,
): { staleAccounts: ZaimOnlineAccount[]; note: string | null } {
  if (onlineAccounts.length === 0) {
    // 古いキャッシュ（この項目を持たない巡回結果）でもここへ来る。
    return {
      staleAccounts: [],
      note: "連携口座の最終更新は取得できていないため、balances・holdings の lastUpdatedAt はすべて null になっている。",
    };
  }

  const staleAccounts = findStaleZaimAccounts(onlineAccounts, now);
  if (staleAccounts.length === 0) return { staleAccounts, note: null };

  const listed = staleAccounts.slice(0, LISTED_STALE_ACCOUNTS_MAX).map((account) => account.name);
  if (staleAccounts.length > listed.length) {
    listed.push(`ほか${staleAccounts.length - listed.length}件`);
  }
  return {
    staleAccounts,
    note:
      `Zaim側の最終更新が当日でない連携口座が ${staleAccounts.length} 件ある（${listed.join("・")}）。` +
      "これらの残高は当日の値ではないため、当日の資産額として記録するかは呼び出し側で判断すること。",
  };
}

/**
 * 浮動小数の誤差を落とす。`25.98 + 0` の類で `25.980000000000004` になるのを避けるだけで、
 * 丸めそのものが目的ではない（月額は小数2桁より細かくならない）。
 */
const roundAmount = (amount: number): number => Math.round(amount * 100) / 100;

/**
 * 通貨別の月額合計。**通貨をまたいで加算しない。**
 *
 * 相手（Asset Manager）の合計は円換算した1本（`fixedCostMonthlyTotalJpy`）しか無く、通貨別の内訳が
 * 無いので、ここで明細（相手が計算済みの `monthlyAmount`）から積み上げる。
 * 並びは通貨コードの昇順。
 */
function summarizeByCurrency(
  subscriptions: readonly AssetManagerSubscription[],
): FixedCostTotal[] {
  const totals = new Map<SubscriptionCurrency, number>();
  for (const subscription of subscriptions) {
    totals.set(
      subscription.currency,
      (totals.get(subscription.currency) ?? 0) + subscription.monthlyAmount,
    );
  }
  return [...totals.entries()]
    .map(([currency, amount]) => ({ currency, amount: roundAmount(amount) }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

/**
 * 支払方法別の月額合計。**通貨をまたいで加算しない**ため、支払方法と通貨の組で束ねる。
 *
 * 相手の集計にはこの内訳が無いので、ここで明細から積み上げる。
 * 並びは通貨ごとにまとめたうえで金額の大きい順。**通貨をまたいで大小を比べない**ため、
 * 額の小さいUSDが下へ流れて「少ない」ように見えることを避けている。
 */
function summarizeByPaymentMethod(
  subscriptions: readonly AssetManagerSubscription[],
): FixedCostPaymentMethodTotal[] {
  const totals = new Map<string, FixedCostPaymentMethodTotal>();
  for (const subscription of subscriptions) {
    const currency = subscription.currency;
    const key = `${subscription.paymentMethod}\u0000${currency}`;
    const found = totals.get(key);
    if (found) {
      found.amount += subscription.monthlyAmount;
    } else {
      totals.set(key, {
        paymentMethod: subscription.paymentMethod,
        currency,
        amount: subscription.monthlyAmount,
      });
    }
  }

  return [...totals.values()]
    .map((total) => ({ ...total, amount: roundAmount(total.amount) }))
    .sort(
      (a, b) =>
        a.currency.localeCompare(b.currency) ||
        b.amount - a.amount ||
        a.paymentMethod.localeCompare(b.paymentMethod),
    );
}

/**
 * 引き落とし先の家計簿の口座別の月額合計（asset-manager#878）。支払方法別と同様に通貨別に分ける。
 * 口座が無い（`NO_ACCOUNT`）・未設定（`UNSET`）は口座名が null の行にまとまる。
 */
function summarizeByLedgerAccount(
  subscriptions: readonly AssetManagerSubscription[],
): FixedCostLedgerAccountTotal[] {
  const totals = new Map<string, FixedCostLedgerAccountTotal>();
  for (const subscription of subscriptions) {
    const accountLink = subscription.accountLink ?? "UNSET";
    const ledgerAccountId = accountLink === "LINKED" ? (subscription.ledgerAccountId ?? null) : null;
    const ledgerAccountName = accountLink === "LINKED" ? (subscription.ledgerAccountName ?? null) : null;
    const currency = subscription.currency;
    const key = `${accountLink}\u0000${ledgerAccountId ?? ""}\u0000${ledgerAccountName ?? ""}\u0000${currency}`;
    const found = totals.get(key);
    if (found) {
      found.amount += subscription.monthlyAmount;
    } else {
      totals.set(key, {
        accountLink,
        ledgerAccountId,
        ledgerAccountName,
        currency,
        amount: subscription.monthlyAmount,
      });
    }
  }

  return [...totals.values()]
    .map((total) => ({ ...total, amount: roundAmount(total.amount) }))
    .sort(
      (a, b) =>
        a.currency.localeCompare(b.currency) ||
        b.amount - a.amount ||
        (a.ledgerAccountName ?? "").localeCompare(b.ledgerAccountName ?? "") ||
        a.accountLink.localeCompare(b.accountLink),
    );
}

/** `YYYY-MM-DD` に日数を足す。ISO形式なので文字列のまま大小比較できる。 */
function addDays(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/**
 * 取得結果を横断ビューの粒度へ畳む。**純粋関数。テストはここに集中する。**
 *
 * 月額換算・次回請求日・円換算は Asset Manager が計算済みで返すため、ここでは計算し直さない
 * （向こうの `lib/subscription-billing.ts` にある月末クランプ・料金改定の切り替えを再実装すると
 * 必ずズレる）。ここで足し合わせるのは、相手が集計を持たない通貨別・支払方法別の合計だけ。
 */
export function summarizeFixedCosts(snapshot: AssetManagerSubscriptionsSnapshot): FixedCostsView {
  // 既定では解約済みが返らないが、返ってきても「いま払っているもの」には含めない。
  const living = snapshot.subscriptions.filter((subscription) => subscription.status !== "ENDED");

  const items: FixedCostItem[] = living.map((subscription) => ({
    name: subscription.name,
    monthlyAmount: subscription.monthlyAmount,
    currency: subscription.currency,
    contractStatus: subscription.status,
    paymentMethod: subscription.paymentMethod,
    accountLink: subscription.accountLink ?? "UNSET",
    ledgerAccountName: subscription.ledgerAccountName ?? null,
    nextPaymentDate: subscription.nextBillingDay,
  }));

  const referenceDate = snapshot.asOf;
  const until = addDays(referenceDate, UPCOMING_DAYS);
  const upcoming: UpcomingPayment[] = living
    .flatMap((subscription) => {
      const date = subscription.nextBillingDay;
      // 基準日より前の請求日は返らない想定だが、返ってきても「予定」には含めない。
      if (!date || date < referenceDate || date > until) return [];
      return [
        { name: subscription.name, date, amount: subscription.amount, currency: subscription.currency },
      ];
    })
    .sort((a, b) => a.date.localeCompare(b.date));

  const monthlyByCurrency = summarizeByCurrency(living);
  const monthlyByPaymentMethod = summarizeByPaymentMethod(living);
  const monthlyByLedgerAccount = summarizeByLedgerAccount(living);

  // 円換算できない契約が1件でもあれば、合計は「全件ぶん」ではなくなる。部分的な合計を返すと
  // 実際より少ない額が「固定費」として読まれるため、null にして理由を note に残す。
  const monthlyJpy =
    snapshot.summary.excludedFromTotal.length === 0
      ? snapshot.summary.fixedCostMonthlyTotalJpy
      : null;

  const notes = [
    `${referenceDate} 時点の月額固定費。年払い等も月あたりへ均してある。`,
    "サブスクだけでなく保険・税金・分割払いなども含む。",
    "残高・保有銘柄（ストック）とは性質が違うため、totals には足していない。",
  ];
  if (monthlyByCurrency.length > 1) {
    notes.push("通貨別に分けてある。為替が絡むため、通貨をまたいで加算しないこと。");
  }
  if (items.length > 0) {
    notes.push(
      "items の contractStatus が SCHEDULED_TO_END のものは解約予定。解約済み（ENDED）は取得対象から外れているため、ここには現れない。",
    );
    notes.push(
      "monthlyByCurrency・monthlyByPaymentMethod は明細から積み上げた月額で、通貨別に分けてある。",
    );
  }
  if (monthlyJpy !== null) {
    notes.push("monthlyJpy は為替レートによる概算で、参考値にすぎない。");
  } else {
    notes.push(
      "為替レートを取得できなかったため、円換算値は出せていない" +
        `（円換算できなかった契約: ${snapshot.summary.excludedFromTotal.join("・")}）。`,
    );
  }

  return {
    configured: true,
    monthlyByCurrency,
    monthlyByPaymentMethod,
    monthlyByLedgerAccount,
    monthlyJpy,
    usdJpyRate: snapshot.summary.usdJpyRate,
    count: items.length,
    items,
    upcoming,
    unavailable: null,
    note: notes.join(" "),
  };
}

/**
 * 固定費を取得して畳む。**失敗しても例外を投げない。**
 *
 * Asset Manager が落ちていても残高・保有銘柄は返せるため、
 * ここで throw すると答えられたはずの問いまで答えられなくなる。
 *
 * **`get_fixed_costs` からも直接呼ぶ。** 「毎月の固定費は」にだけ答えるとき、
 * `buildMoneySummary()` を通すとZaimのキャッシュまで読むことになり、問いと関係ない。
 */
export async function loadFixedCosts(): Promise<FixedCostsView> {
  const config = await readAssetManagerConfig("read");
  if (!config) return fixedCostsNotConfigured();

  try {
    // 基準日は相手が決めて `asOf` で返す（日本時間）。こちらからは渡さない。
    return summarizeFixedCosts(await fetchSubscriptions(config));
  } catch (cause) {
    return fixedCostsUnavailable(describeFailure(cause));
  }
}

/**
 * 残高・保有銘柄だけの区画。`MoneySummary` から固定費（フロー）を除いたもの。
 *
 * 「いくら持っているか」と「毎月いくら出ていくか」は別の問いなので、MCP層では
 * `get_balances` と `get_fixed_costs` に分けて出している。
 */
export type BalancesView = Omit<MoneySummary, "fixedCosts">;

/**
 * Zaimの残高・保有銘柄を返す（`get_balances` は `money-mf.ts` の `buildCurrentBalances` を通す）。**Zaimの巡回結果はキャッシュを読むだけで、取得は行わない**
 * （Playwrightで十数秒かかるため）。
 */
export async function buildBalances(now: Date = new Date()): Promise<BalancesView> {
  const cached = await readCache<ZaimSnapshot>(ZAIM_CACHE_KEY);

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
      note: "Zaimの残高・保有銘柄のキャッシュが無い。Zaimの定期巡回は廃止したため自動では取得されない。マネーフォワード MEの値は GET /api/money/mf/summary で読める。",
    };
  }

  const stale = cached.ageMinutes > STALE_AFTER_MINUTES;
  const notes = [
    "balances（残高一覧）には証券口座の合計が含まれ、holdings（保有銘柄）はその内訳にあたる。両者を足すと証券分を二重に数えるため、合算しないこと。",
  ];
  if (stale) {
    notes.push(
      `このデータは ${Math.round(cached.ageMinutes / 60)} 時間前のもので、現在の残高とは異なる可能性がある。Zaimの定期巡回は廃止したため自動では更新されない。`,
    );
  }

  // この項目を持たない時期のキャッシュが残っていることがある（キャッシュはデプロイをまたぐ）。
  const onlineAccounts = cached.data.onlineAccounts ?? [];
  const freshness = summarizeAccountFreshness(onlineAccounts, now);
  if (freshness.note) notes.push(freshness.note);

  return {
    empty: false,
    fetchedAt: cached.fetchedAt,
    ageMinutes: cached.ageMinutes,
    stale,
    totals: { balances: sum(cached.data.balances), holdings: sum(cached.data.holdings) },
    balances: cached.data.balances,
    holdings: cached.data.holdings,
    // この項目を持たない時期のキャッシュでは無い。
    points: cached.data.points ?? [],
    onlineAccounts,
    staleAccounts: freshness.staleAccounts,
    note: notes.join(" "),
  };
}

/**
 * お金まわりの横断ビュー。
 *
 * 情報源は Zaim（残高・保有銘柄）と Asset Manager（月額固定費）。
 * 将来 meisai-lab（給与）を足す場所もここになる。
 *
 * **読み取りAPI（`GET /api/money`・`/status`）はこの形のまま。** MCP層だけが
 * `get_balances` / `get_fixed_costs` の2本へ分かれている。
 *
 * 固定費は Asset Manager へのHTTP GET（数十ミリ秒。5秒で打ち切る）のため都度取得する。
 * README「どこまでを『重い取得』とみなすか」の判断に従っている。
 */
export async function buildMoneySummary(now: Date = new Date()): Promise<MoneySummary> {
  // 固定費の取得（失敗しても投げない）とキャッシュの読み出しは互いに独立。
  const [balances, fixedCosts] = await Promise.all([buildBalances(now), loadFixedCosts()]);
  return { ...balances, fixedCosts };
}
