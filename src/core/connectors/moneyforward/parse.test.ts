import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMfMoneyList } from "../../../worker/jobs/mf-sync.ts";
import { buildMfEntries, buildMfSnapshot, coveredMonths, parseMfLastUpdatedAt } from "./parse.ts";
import type { MfRawBalances, MfRawCashflow, MfRawCashflowRow, MfRawTable } from "./types.ts";

// すべて架空の値
const table = (headers: string[], ...rows: string[][]): MfRawTable => ({
  headers,
  rows: rows.map((cells) => cells.map((text) => ({ text, restricted: false }))),
});

function balances(): MfRawBalances {
  return {
    accounts: [{ name: "架空銀行", updated: ["2026/01/02", "(12/28 7:05)"], status: "正常" }],
    portfolio: {
      breakdown: ["1,000円", "600円", "50円"],
      deposits: [table(["種類・名称", "残高", "保有金融機関"], ["普通預金", "1,000円", "架空銀行"])],
      stocks: [],
      funds: [
        table(
          ["銘柄名", "保有数", "評価額", "保有金融機関"],
          ["架空ファンド", "10", "200円", "架空証券"],
          ["架空ファンド", "20", "400円", "架空証券"],
        ),
      ],
      points: [
        table(["名称", "ポイント・マイル数", "現在の価値", "保有金融機関"], ["架空ポイント", "50pt", "50円", "架空カード"]),
      ],
    },
    liability: {
      found: true,
      tables: [table(["種類", "名称・説明", "残高", "保有金融機関"], ["カード", "利用残高", "300円", "架空カード"])],
    },
  };
}

test("残高・銘柄・ポイント・負債を組み立て、負債はマイナス、同名の銘柄に番号を付ける", () => {
  const snapshot = buildMfSnapshot(balances(), new Date("2026-12-29T00:00:00Z"));
  assert.deepEqual(
    snapshot.balances.map((b) => [b.kind, b.amount, b.lastUpdatedAt]),
    [
      ["deposit", 1000, "2026-12-28T07:05:00+09:00"],
      ["liability", -300, null],
    ],
  );
  assert.deepEqual(snapshot.holdings.map((h) => [h.occurrence, h.occurrenceCount, h.quantity]), [[1, 2, 10], [2, 2, 20]]);
  assert.equal(snapshot.points[0]!.amount, 50);
  assert.deepEqual(snapshot.unavailable, []);
});

test("負債の残高が伏せられていれば、含まれていないと示す", () => {
  const raw = balances();
  raw.liability.tables[0]!.rows[0]![2] = { text: "プレミアムで表示", restricted: true };
  const snapshot = buildMfSnapshot(raw, new Date("2026-12-29T00:00:00Z"));
  assert.deepEqual(snapshot.unavailable, ["liabilities"]);
  assert.equal(snapshot.balances.length, 1);
});

test("読めない行・欠けた表は例外にし、文面に画面の値を入れない", () => {
  const broken = balances();
  broken.portfolio.funds[0]!.rows[1]![2] = { text: "---", restricted: false };
  const missing = balances();
  missing.portfolio.points = [];
  for (const raw of [broken, missing]) {
    assert.throws(
      () => buildMfSnapshot(raw, new Date()),
      (error: Error) => !error.message.includes("架空"),
    );
  }
});

test("年の表示が無い最終取得日は、未来にならない年を当てる", () => {
  assert.equal(parseMfLastUpdatedAt(["(12/31 23:00)"], new Date("2027-01-01T03:00:00Z")), "2026-12-31T23:00:00+09:00");
});

const row = (over: Partial<MfRawCashflowRow>): MfRawCashflowRow => ({
  id: "js-transaction-1",
  excluded: false,
  date: "12/5(土)",
  content: "架空商店",
  amount: "-1,200",
  account: "架空銀行",
  transferAccount: null,
  category: "食費",
  genre: "食料品",
  memo: "",
  ...over,
});
const month = (range: string, ...rows: MfRawCashflowRow[]): MfRawCashflow => ({ range, rows });

test("支出・収入・振替を mode と口座で表し、金額は正の数にする", () => {
  const entries = buildMfEntries(
    month(
      "2026/12/1 - 2026/12/31",
      row({}),
      row({ id: "js-transaction-2", amount: "5,000" }),
      row({ id: "js-transaction-3", transferAccount: "架空カード", excluded: true }),
    ),
  );
  assert.deepEqual(
    entries.map((e) => [e.id, e.date, e.amount, e.mode, e.account, e.toAccount]),
    [
      [1, "2026-12-05", 1200, "payment", "架空銀行", ""],
      [2, "2026-12-05", 5000, "income", "", "架空銀行"],
      [3, "2026-12-05", 1200, "transfer", "架空銀行", "架空カード"],
    ],
  );
  assert.equal(entries[2]!.excluded, true);
});

test("期間の外になる行は、別の月が残っているとみなして例外にする", () => {
  assert.throws(() => buildMfEntries(month("2026/11/1 - 2026/11/30", row({}))));
});

test("暦月は全日を読めたものだけを数える", () => {
  assert.deepEqual(coveredMonths([{ from: "2026-10-25", to: "2026-11-24" }, { from: "2026-11-25", to: "2026-12-24" }]), ["202611"]);
});

test("前月を読めなければ failedMonths に残し、当月だけを返す", () => {
  const list = buildMfMoneyList({
    balances: balances(),
    months: [month("2027/1/1 - 2027/1/31")],
    previousError: "切り替わらない",
  });
  assert.deepEqual(list.months, ["202701"]);
  assert.deepEqual(list.failedMonths, [{ month: "202612", reason: "切り替わらない" }]);
});
