import { loadFixedCosts } from "../../core/views/money.ts";
import { buildCurrentBalances } from "../../core/views/money-mf.ts";
import type { Tool, ToolResult } from "../types.ts";

/**
 * お金まわりの読み取り（#373）。
 *
 * **「いま何を持っているか」と「毎月いくら出ていくか」で2本に分けている。**
 * 以前は `aide_money_summary` 1本で両方を返していたが、残高だけを尋ねられたときにも
 * サブスク契約の全明細まで返っていた。ストック（残高・保有銘柄）とフロー（月額固定費）は
 * 合計に混ぜられない別物で、問いも別々に立つ（`MoneySummary` のコメントも参照）。
 *
 * 分けたことで、残高だけを聞かれたときに Asset Manager を叩かなくなり、
 * 固定費だけを聞かれたときに残高のキャッシュを読まなくなる。
 */

function json(payload: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    // 未取得は「エラー」ではなく状態。isErrorにするとClaudeが再試行を試みて無駄になる。
    isError: false,
  };
}

export const balancesTool: Tool = {
  name: "get_balances",
  description:
    "金融機関から取得した残高を返す。銀行・電子マネー等の残高一覧、証券口座ごとの保有銘柄（評価額つき）、" +
    "連携口座ごとの取得元での最終更新（onlineAccounts）と、そのうち当日でない口座名（staleAccountNames）を含む。" +
    "「保有銘柄は何か」「証券口座の評価額は」「連携口座はいつ更新されたか」を尋ねられたときに呼ぶ。" +
    "「口座の残高は」「いくら持っているか」には、家計簿の値を返す get_ledger_balances を使う。" +
    "source は取得元で、ふだんは zaim、Zaimの巡回が止まっていれば moneyforward。" +
    "**毎月の固定費・サブスクの支払予定は返さない**（それは get_fixed_costs）。" +
    "source が zaim のとき、balances には証券口座の合計が含まれ、holdings はその内訳にあたるため、**両者を足さないこと**。" +
    "moneyforward のとき、balances は証券を含まず、負債をマイナスで含む（詳しくは note）。" +
    "キャッシュを読むだけで、取得時刻（fetchedAt）と経過分数（ageMinutes）を併せて返すので" +
    "鮮度は呼び出し側で判断すること。empty が true ならまだ一度も巡回しておらず、" +
    "**残高がゼロという意味ではない**。",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => {
    // `staleAccounts` は `onlineAccounts` の部分集合で、当日でない口座が多いと同じ口座を2度返す。
    // MCPでは名前だけにする（各口座の最終更新は `onlineAccounts` にある。HTTPの `/api/money/summary` は不変）。
    const { staleAccounts, ...view } = await buildCurrentBalances();
    return json({ ...view, staleAccountNames: staleAccounts.map((account) => account.name) });
  },
};

export const fixedCostsTool: Tool = {
  name: "get_fixed_costs",
  description:
    "毎月出ていく固定費（サブスクリプションに加え、保険・税金・分割払いなど）を返す。通貨別の月額合計・支払方法別の合計・" +
    "契約ごとの明細（区分・契約状況・支払方法つき）・31日以内の支払予定を含む。" +
    "「毎月の固定費はいくらか」「次の支払は何がいつあるか」「解約予定のサブスクはどれか」" +
    "「どのカードから毎月いくら落ちているか」を尋ねられたときに呼ぶ。" +
    "**残高・保有銘柄は返さない**（それは get_balances）。" +
    "月額合計は**通貨別で、通貨をまたいで加算していない**。monthlyJpy は円換算の参考値で、" +
    "換算できないものがあれば null になる。呼び出しのたびに取得するため常に最新。" +
    "configured が false なら接続が未設定で、**固定費が無いという意味ではない**。" +
    "取得元は Asset Manager で、list_subscriptions と同じデータを月額・支払方法別・31日以内の支払予定へ畳んだ要約。" +
    "契約ごとのプラン・ラベル・契約期間・解約予定の終了日などの詳細が要るときは list_subscriptions を呼ぶ（料金改定・支払方法の履歴は includeHistory: true を付けたときだけ返る）。",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => json(await loadFixedCosts()),
};
