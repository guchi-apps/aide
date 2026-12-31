/**
 * Asset Manager の金融情報の読み取りAPI（`/api/finance/*`。asset-manager#1960）をMCPの道具にする（#1020）。
 *
 * **聞かれた内容に必要なものだけを渡せるよう、種類ごとに4本に分ける。** 応答の形・値の意味の正本は
 * asset-manager の `docs/finance-api.md`。AIDEは値を作り直さず、そのまま返す。
 */
import type { Tool, ToolResult } from "../types.ts";
import { callAssetManager } from "./asset-manager.ts";

/** Asset Manager の `AccountPurpose` と同じ値。 */
const ACCOUNT_PURPOSES = ["INVESTMENT", "SAVINGS", "LIVING", "EMERGENCY", "CREDIT_CARD", "LIABILITY"] as const;
/** Asset Manager の `limit`（既定10）の上限と同じ値。 */
const MAX_BREAKDOWN_LIMIT = 50;
/** Asset Manager の `days`（既定30。今日を含む）の上限と同じ値。 */
const MAX_CARD_SPENDING_DAYS = 366;

function failure(reason: string, isError: boolean): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ status: "error", reason }, null, 2) }], isError };
}

/**
 * GETして、JSONのオブジェクトでない2xxを失敗にする。
 *
 * `/api/finance/*` が無い版の Asset Manager は、未知のパスをログイン画面へ転送するため、
 * fetchが追いかけた先のHTMLが200で返る。そのまま返すと画面のHTMLがチャットへ流れるうえ、
 * 失敗として記録もされない。
 */
async function readFinance(path: string): Promise<ToolResult> {
  const response = await callAssetManager(path, { method: "GET" });
  if (response.isError) return response;
  const text = response.content[0]?.type === "text" ? response.content[0].text : "";
  const body = JSON.parse(text) as unknown;
  if (body !== null && typeof body === "object" && !Array.isArray(body)) return response;
  return failure("Asset Managerから想定外の応答が返りました（この読み取りに未対応の版の可能性があります）", true);
}

/** 省略できる正の整数の引数。範囲外は呼ばずに返す。 */
function optionalCount(args: Record<string, unknown>, name: string, max: number): { query: string } | ToolResult {
  const value = args[name];
  if (value === undefined) return { query: "" };
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    return failure(`${name} は1〜${max}の整数で指定してください`, false);
  }
  return { query: `?${name}=${value}` };
}

export const assetManagerAccountBalancesTool: Tool = {
  name: "get_ledger_balances",
  description:
    "Asset Managerの家計簿にある口座ごとの現在の金額と、用途ごとの合計を返す。読み取り専用。" +
    "「口座の残高は」「いくら持っているか」「貯蓄はいくら」に答えるときに呼ぶ。get_balances（金融機関から取得した残高）とは取得元も値も別物で、混ぜて足さない。" +
    "amountJpy は口座に出す金額（証券・投資の口座で中身の資産を結び付けていればその評価額、それ以外は家計簿の残高。カードの口座はマイナス）。" +
    "ledgerBalanceJpy は家計簿の残高、valuationRecordedOn は評価額の記録日、asOf は集計した日。非表示の口座は含まない。",
  inputSchema: {
    type: "object",
    properties: {
      purpose: {
        type: "string",
        enum: [...ACCOUNT_PURPOSES],
        description:
          "用途で絞る。INVESTMENT=投資、SAVINGS=貯蓄、LIVING=生活、EMERGENCY=緊急予備、CREDIT_CARD=クレジットカード、LIABILITY=負債。省略時は全口座。",
      },
    },
    additionalProperties: false,
  },
  handler: async (args) => {
    const purpose = args["purpose"];
    if (purpose === undefined) return readFinance("/api/finance/accounts");
    if (typeof purpose !== "string" || !(ACCOUNT_PURPOSES as readonly string[]).includes(purpose)) {
      return failure(`purpose は ${ACCOUNT_PURPOSES.join(" / ")} のいずれかで指定してください`, false);
    }
    return readFinance(`/api/finance/accounts?purpose=${purpose}`);
  },
};

export const assetManagerInvestmentsTool: Tool = {
  name: "get_investment_performance",
  description:
    "Asset Managerの投資資産の評価額・取得原価・評価損益と、損益額の増減を全体・アセット別に返す。読み取り専用。" +
    "「投資資産はどれくらい増えた」に答えるときに呼ぶ。" +
    "changes は評価額ではなく損益額の差で、sincePreviousRecordJpy は直前の記録との差（記録は日次で揃わないため前日とは限らない）、" +
    "sevenDaysJpy・thirtyDaysJpy は7日前・30日前との差。比べる記録が無い期間は null で、0ではない。asOf は最新の記録日。",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => readFinance("/api/finance/investments"),
};

export const assetManagerSubscriptionBreakdownTool: Tool = {
  name: "get_subscription_breakdown",
  description:
    "Asset Managerの定期払い（解約済みを除く）の月額合計と、支払い方法別・ラベル別・契約別の月額と割合（%）を返す。読み取り専用。" +
    "「サブスクの支払い割合は」「どれに一番払っているか」に答えるときに呼ぶ。契約ごとの詳細（更新日・プランなど）は list_subscriptions。" +
    "ラベルは1契約に複数付くので byLabel の割合は足すと100%を超えることがある。" +
    "unconvertedNames はドル建てでレートが取れず合計に入っていない契約。",
  inputSchema: {
    type: "object",
    properties: {
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_BREAKDOWN_LIMIT,
        description: "契約別（top）の件数。省略時は10件。",
      },
    },
    additionalProperties: false,
  },
  handler: async (args) => {
    const limit = optionalCount(args, "limit", MAX_BREAKDOWN_LIMIT);
    return "query" in limit ? readFinance(`/api/finance/subscriptions/breakdown${limit.query}`) : limit;
  },
};

export const assetManagerCreditCardsTool: Tool = {
  name: "list_credit_cards",
  description:
    "Asset Managerが持つクレジットカードと基本還元率、直近の利用額とその割合を返す。読み取り専用。" +
    "「どのカードを使っていて還元率は」に答えるときに呼ぶ。引き落とし予定は list_card_withdrawals。" +
    "カード番号は下4桁だけ。estimatedRewardJpy は利用額×基本還元率の目安で、実際の付与ポイントではない。" +
    "sharedAccount が true のカードは同じ口座を共有していて利用額を分けられないため、同じ額が入る（カードごとの額を足し合わせない。合計は totalSpendingJpy）。" +
    "weightedRewardRatePercent は利用額で重み付けした平均の還元率。",
  inputSchema: {
    type: "object",
    properties: {
      days: {
        type: "integer",
        minimum: 1,
        maximum: MAX_CARD_SPENDING_DAYS,
        description: "利用額を数える日数（今日を含む）。省略時は30日。",
      },
    },
    additionalProperties: false,
  },
  handler: async (args) => {
    const days = optionalCount(args, "days", MAX_CARD_SPENDING_DAYS);
    return "query" in days ? readFinance(`/api/finance/credit-cards${days.query}`) : days;
  },
};
