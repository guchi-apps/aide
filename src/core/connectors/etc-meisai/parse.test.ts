import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEtcUsageList } from "./parse.ts";
import { decodeCsv, parseCsv, pickUsageRows } from "./scripts/csv.mjs";
import { maskNumbers, shapeOf } from "./scripts/mask.mjs";

const row = (date: string, over: Partial<Record<"time" | "from" | "to" | "amount" | "start", string>> = {}) => [
  over.start ?? date, "08:00", date, over.time ?? "09:00", over.from ?? "架空Ａ", over.to ?? "架空Ｂ", over.amount ?? "1,230",
];

test("日付・金額・区間を読み、金額の無い行と12月より前の月は渡さない", () => {
  const list = buildEtcUsageList([
    row("26/11/30"),
    row("26/12/02", { from: "", amount: "500" }),
    row("26/12/01", { start: "26/11/30" }),
    row("26/12/03", { amount: "－" }),
    row("27/01/05"),
  ]);
  assert.deepEqual(list.months, ["202612", "202701"]);
  assert.equal(list.pending, 1);
  assert.deepEqual(
    list.entries.map(({ id: _id, ...rest }) => rest),
    [
      { date: "2026-12-01", amount: 1230, section: "架空Ａ－架空Ｂ" },
      { date: "2026-12-02", amount: 500, section: "架空Ｂ" },
      { date: "2027-01-05", amount: 1230, section: "架空Ａ－架空Ｂ" },
    ],
  );
});

test("最も古い月は途中からかもしれないので、読めた月に入れない", () => {
  assert.deepEqual(buildEtcUsageList([row("26/12/10"), row("26/12/20")]).months, []);
  assert.deepEqual(buildEtcUsageList([row("26/12/10"), row("27/02/01")]).months, ["202701", "202702"]);
});

test("idは金額と並び順で変わらず、日時と区間が同じ行は別になる。安全な整数に収まる", () => {
  const ids = (rows: string[][]) => buildEtcUsageList([row("26/11/01"), ...rows]).entries.map((entry) => entry.id);
  const [before] = ids([row("26/12/01")]);
  assert.deepEqual(ids([row("26/12/01", { amount: "900" })]), [before]);
  assert.notDeepEqual(ids([row("26/12/01", { time: "09:01" })]), [before]);
  const twins = ids([row("26/12/01"), row("26/12/01", { amount: "900" })]);
  assert.equal(new Set(twins).size, 2);
  assert.ok(twins.includes(before!));
  for (const id of twins) assert.ok(Number.isSafeInteger(id) && id >= 2 ** 48);
});

test("1行でも読めなければ例外にする", () => {
  assert.throws(() => buildEtcUsageList([]), /1件もありません/);
  assert.throws(() => buildEtcUsageList([row("26/13/01")]), /日付/);
  assert.throws(() => buildEtcUsageList([row("26/12/01", { time: "" })]), /時刻/);
  assert.throws(() => buildEtcUsageList([row("26/12/01", { amount: "" })]), /金額/);
});

test("CSVから使う列だけを取り出す（カード番号と車両番号は残さない）", () => {
  const header = "利用年月日（自）,時分（自）,利用年月日（至）,時分（至）,利用ＩＣ（自）,利用ＩＣ（至）,後納料金,車両番号,ＥＴＣカード番号";
  const rows = parseCsv(`${header}\r\n26/12/01,08:00,26/12/01,09:00,架空Ａ,"架空,""Ｂ""","1,230",9999,****0000\r\n`);
  assert.deepEqual(pickUsageRows(rows), [["26/12/01", "08:00", "26/12/01", "09:00", "架空Ａ", '架空,"Ｂ"', "1,230"]]);
  assert.throws(() => pickUsageRows(parseCsv(header.replace("後納料金", "料金"))), /列/);
  assert.throws(() => pickUsageRows([...rows, ["26/12/01"]]), /列の数/);
  assert.throws(() => parseCsv('"閉じていない'), /引用符/);
});

test("Shift_JISとUTF-8を見分ける", () => {
  assert.deepEqual(decodeCsv(Uint8Array.of(0x97, 0x98, 0x97, 0x70)), { encoding: "shift_jis", text: "利用" });
  assert.deepEqual(decodeCsv(new TextEncoder().encode("利用")), { encoding: "utf-8", text: "利用" });
});

test("確認用の記録では、番号と値を伏せる", () => {
  assert.equal(maskNumbers("カード 0000-1111-2222-3333"), "カード #");
  assert.equal(maskNumbers("2026年12月"), "2026年12月");
  assert.equal(shapeOf("架空ＩＣ 1,230"), "あAA 9,999");
});
