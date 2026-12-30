import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMfMoneyList } from "../../../worker/jobs/mf-sync.ts";
import { buildMfEntries, buildMfSnapshot, coveredMonths, parseMfAccountDetail, parseMfLastUpdatedAt, parseMfTransferDetails } from "./parse.ts";
import { jstToday, moveToCurrentPeriod } from "./scripts/period.mjs";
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
      pensions: [],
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
  accountTitle: "",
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
      ["1", "2026-12-05", 1200, "payment", "架空銀行", ""],
      ["2", "2026-12-05", 5000, "income", "", "架空銀行"],
      ["3", "2026-12-05", 1200, "transfer", "架空銀行", "架空カード"],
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

const scraped = (months: MfRawCashflow[], previousError: string | null = null) => ({
  balances: balances(),
  months,
  currentError: null,
  previousError,
});

test("当月でない表示と、隣り合わない前月は当月・前月として扱わない", () => {
  const november = month("2026/11/1 - 2026/11/30");
  const october = month("2026/10/1 - 2026/10/31");
  const december = month("2026/12/1 - 2026/12/31");
  // JSTでは 12/1 になった直後
  const now = new Date("2026-11-30T15:30:00Z");
  assert.throws(() => buildMfMoneyList(scraped([november, october]), now), /当月/);
  assert.deepEqual(buildMfMoneyList(scraped([december, november]), now).months, ["202611", "202612"]);
  assert.deepEqual(buildMfMoneyList(scraped([december, october]), now).months, ["202612"]);
  assert.throws(() => buildMfMoneyList({ ...scraped([]), currentError: "表示できない" }, now), /表示できない/);
});

test("前月・翌々月が表示された状態からでも当月まで動かし、動かなければ例外にする", async () => {
  const ranges = ["2026/10/1 - 2026/10/31", "2026/11/1 - 2026/11/30", "2026/12/1 - 2026/12/31", "2027/1/1 - 2027/1/31"];
  const moves: string[] = [];
  const step = async (direction: "prev" | "next", before: MfRawCashflow) => {
    moves.push(direction);
    return month(ranges[ranges.indexOf(before.range) + (direction === "next" ? 1 : -1)]!);
  };
  for (const [start, expected] of [[0, ["next", "next"]], [1, ["next"]], [2, []], [3, ["prev"]]] as const) {
    moves.length = 0;
    const current = await moveToCurrentPeriod(month(ranges[start]!), "2026-12-29", step);
    assert.equal(current.range, ranges[2]);
    assert.deepEqual(moves, expected);
  }
  await assert.rejects(moveToCurrentPeriod(month(ranges[1]!), "2026-12-29", async (_, before) => before), /当月/);
  assert.equal(jstToday(new Date("2026-12-31T15:00:00Z")), "2027-01-01");
});

test("明細のIDは19桁でも桁を落とさない", () => {
  const [entry] = buildMfEntries(month("2026/12/1 - 2026/12/31", row({ id: "js-transaction-1234567890123456789" })));
  assert.equal(entry!.id, "1234567890123456789");
});

test("口座の補足表示から内訳を取り込み、番号は取り除く", () => {
  const cases: [string, string, string][] = [
    ["架空銀行 000 目的別口座A - 円普通 0000000", "架空銀行", "目的別口座A - 円普通"],
    ["架空銀行 ０００ 架空預金 ００００００００", "架空銀行", "架空預金"],
    ["架空カード 本人/代表口座 架空ゴールド", "架空カード", "架空ゴールド"],
    ["架空カード 家族 架空ゴールド", "架空カード", "家族 架空ゴールド"],
    ["架空カード 架空ゴールド XXXX-XXXX-XXXX-0000", "架空カード", "架空ゴールド"],
    ["", "架空カード", ""],
    ["架空カード", "架空カード", ""],
    ["別の連携 架空ゴールド", "架空カード", ""],
    ["架空カード 別の口座からの振替", "架空カード", ""],
  ];
  for (const [title, account, expected] of cases) assert.equal(parseMfAccountDetail(title, account), expected, title);
});

test("振替は account を出金元、toAccount を入金先として、両側の内訳を同じ文字列で返す", () => {
  const bank = "架空銀行 000 代表口座 - 円普通 0000000";
  const transfer = (id: string, account: string, transferAccount: string, accountTitle: string) =>
    row({ id: `js-transaction-${id}`, account, transferAccount, accountTitle });
  const entries = buildMfEntries(
    month(
      "2026/12/1 - 2026/12/31",
      transfer("1", "架空銀行", "架空銀行", `${bank}から架空銀行 000 目的別口座A - 円普通 0000001への振替`),
      transfer("2", "架空銀行", "架空カード", `${bank}から架空カード 架空ゴールド ****-****-****-0000への振替`),
      transfer("3", "架空カード", "架空証券", "架空カード 本人/代表口座 架空ゴールドからの振替"),
      transfer("4", "架空カード", "架空マネー", "架空カード 架空ゴールドから架空マネーへの振替"),
      transfer("5", "架空銀行", "架空カード", "想定外の形"),
      row({ id: "js-transaction-6", account: "架空カード", accountTitle: "架空カード 本人/代表口座 架空ゴールド" }),
    ),
  );
  assert.deepEqual(
    entries.map((e) => [e.accountDetail, e.toAccountDetail]),
    [
      ["代表口座 - 円普通", "目的別口座A - 円普通"],
      ["代表口座 - 円普通", "架空ゴールド"],
      ["架空ゴールド", ""],
      ["架空ゴールド", ""],
      ["", ""],
      ["架空ゴールド", ""],
    ],
  );
});

test("残高の名称にも番号を残さない", () => {
  const raw = balances();
  raw.portfolio.deposits[0]!.rows[0]![0] = { text: "架空口座 - 円普通 0000000", restricted: false };
  assert.equal(buildMfSnapshot(raw, new Date()).balances[0]!.name, "架空口座 - 円普通");
});

test("名称が番号だけの残高の行は、失敗させずに区分の名前にする", () => {
  const raw = balances();
  raw.portfolio.deposits[0]!.rows[0]![0] = { text: "0000000", restricted: false };
  const liability = raw.liability.tables[0]!.rows[0]!;
  liability[1] = { text: "XXXX-XXXX-XXXX-0000", restricted: false };
  const names = () => buildMfSnapshot(raw, new Date()).balances.map((b) => b.name);
  assert.deepEqual(names(), ["預金", "カード"]);
  liability[0] = { text: "0000", restricted: false };
  assert.deepEqual(names(), ["預金", "負債"]);
  raw.portfolio.deposits[0]!.rows[0]![0] = { text: "", restricted: false };
  assert.throws(() => buildMfSnapshot(raw, new Date()), /預金の1行目/);
});

test("番号の無い出金元は、名称の x や1〜2桁の数字の位置で切らない", () => {
  const detail = (from: string) =>
    parseMfTransferDetails(`架空銀行 ${from}から架空マネーへの振替`, "架空銀行", "架空マネー")[0];
  for (const name of ["Box口座", "第2口座 - 円普通", "000 Box口座"]) {
    assert.equal(detail(name), name.replace("000 ", ""), name);
  }
});

test("前月を読めなければ failedMonths に残し、当月だけを返す", () => {
  const list = buildMfMoneyList(
    scraped([month("2027/1/1 - 2027/1/31")], "切り替わらない"),
    new Date("2027-01-10T00:00:00Z"),
  );
  assert.deepEqual(list.months, ["202701"]);
  assert.deepEqual(list.failedMonths, [{ month: "202612", reason: "切り替わらない" }]);
});

test("他グループの目印は、付いていても同じ内訳になる", () => {
  assert.equal(parseMfAccountDetail("架空銀行 架空口座A 0000000(他グループ)", "架空銀行"), "架空口座A");
  assert.deepEqual(
    parseMfTransferDetails("架空銀行 架空口座A 0000000から架空カード 架空ゴールド(他グループ)への振替", "架空銀行", "架空カード"),
    ["架空口座A", "架空ゴールド"],
  );
  assert.deepEqual(
    parseMfTransferDetails("架空銀行 架空口座A (他グループ)からの振替", "架空銀行", "架空マネー"),
    ["架空口座A", ""],
  );
});

test("年金は口座を空にした銘柄として足し、資産の内訳の照合に含める", () => {
  const raw = balances();
  raw.portfolio.breakdown.push("700円");
  raw.portfolio.pensions = [table(["名称", "取得価額", "現在価値", "評価損益"], ["架空年金", "600円", "700円", "100円"])];
  const pension = buildMfSnapshot(raw, new Date("2026-12-29T00:00:00Z")).holdings.at(-1)!;
  assert.deepEqual(
    [pension.account, pension.name, pension.amount, pension.profit, pension.lastUpdatedAt],
    ["", "架空年金", 700, 100, null],
  );
});
