import { toMatchKey } from "../zaim/parse.ts";
import type { ZaimOnlineAccount } from "../zaim/types.ts";
import type {
  MfBalance,
  MfHolding,
  MfMoneyEntry,
  MfPoint,
  MfRawAccount,
  MfRawBalances,
  MfRawCashflow,
  MfRawCell,
  MfRawTable,
  MfSnapshot,
} from "./types.ts";

/**
 * **1行でも読めなければ例外にする。** 読めた行だけを返すと、欠けた一覧が正常な残高として
 * 記録されてしまう。例外の文面には画面の値（口座名・金額）を入れない（ログと通知に出るため）。
 */

export function parseMfYen(text: string): number | null {
  const normalized = text.replace(/[,\s]/g, "").replace(/円$/, "");
  return /^-?\d+$/.test(normalized) ? Number(normalized) : null;
}

/** `12,345.6 pt` のような数量。単位の文字は落とす。 */
function parseQuantity(text: string): number | null {
  const matched = /^(-?[\d,]+(?:\.\d+)?)[^\d]*$/.exec(text.trim());
  return matched ? Number(matched[1]!.replace(/,/g, "")) : null;
}

/** 表の各行を、見出し名で引ける形にする。必要な見出しが無ければ例外。 */
function records(tables: MfRawTable[], label: string, required: string[]): Record<string, MfRawCell>[] {
  return tables.flatMap((table) => {
    const missing = required.filter((header) => !table.headers.includes(header));
    if (missing.length > 0) throw new Error(`${label}の表に列がありません: ${missing.join("・")}`);
    return table.rows.map((cells) =>
      Object.fromEntries(table.headers.map((header, i) => [header, cells[i] ?? { text: "", restricted: false }])),
    );
  });
}

function required<T>(value: T | null, label: string, index: number): T {
  if (value === null || value === "") throw new Error(`${label}の${index + 1}行目を読めません`);
  return value;
}

/**
 * 「登録日（最終取得日）」の `(M/D H:MM)` をISO8601（JST）にする。年は表示されないため、
 * 未来にならない直近の年を当てる。
 */
export function parseMfLastUpdatedAt(lines: readonly string[], now: Date): string | null {
  const matched = lines.map((line) => /\((\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})\)/.exec(line)).find(Boolean);
  if (!matched) return null;
  const [, month, day, hour, minute] = matched.map((part) => String(part).padStart(2, "0"));
  const thisYear = Number(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric" }).format(now));
  for (const year of [thisYear, thisYear - 1]) {
    const iso = `${year}-${month}-${day}T${hour}:${minute}:00+09:00`;
    const at = Date.parse(iso);
    // 時計のずれを見て1日ぶんは未来を許す
    if (!Number.isNaN(at) && at <= now.getTime() + 24 * 60 * 60 * 1000) return iso;
  }
  return null;
}

function parseAccounts(raw: MfRawAccount[] | null, now: Date): ZaimOnlineAccount[] {
  if (raw === null) throw new Error("口座一覧の表がありません");
  return raw.map((account, i) => ({
    name: required(account.name, "口座一覧", i),
    lastUpdatedAt: parseMfLastUpdatedAt(account.updated, now),
  }));
}

/** 保有金融機関の表示に対応する口座の最終更新。前方一致は最も長いものを採る。 */
function lastUpdatedOf(accounts: readonly ZaimOnlineAccount[], institution: string): string | null {
  const key = toMatchKey(institution);
  const matched = accounts
    .map((account) => ({ account, name: toMatchKey(account.name) }))
    .filter(({ name }) => name !== "" && key !== "" && (key.startsWith(name) || name.startsWith(key)))
    .sort((a, b) => b.name.length - a.name.length)[0];
  return matched?.account.lastUpdatedAt ?? null;
}

export function buildMfSnapshot(raw: MfRawBalances, now: Date): MfSnapshot {
  const onlineAccounts = parseAccounts(raw.accounts, now);
  const { portfolio, liability } = raw;

  const balances: MfBalance[] = records(portfolio.deposits, "預金", ["種類・名称", "残高", "保有金融機関"]).map(
    (row, i) => {
      const account = row["保有金融機関"]!.text;
      return {
        name: balanceName("預金", i, row["種類・名称"]!.text),
        account,
        amount: required(parseMfYen(row["残高"]!.text), "預金", i),
        kind: "deposit",
        lastUpdatedAt: lastUpdatedOf(onlineAccounts, account),
      };
    },
  );

  const holdings: MfHolding[] = [
    { tables: portfolio.stocks, label: "株式", price: "現在値" },
    { tables: portfolio.funds, label: "投資信託", price: "基準価額" },
  ].flatMap(({ tables, label, price }) =>
    records(tables, label, ["銘柄名", "評価額", "保有金融機関"]).map((row, i) => {
      const account = row["保有金融機関"]!.text;
      const optional = (header: string) => parseQuantity((row[header]?.text ?? "").replace(/円/g, ""));
      return {
        account,
        name: required(row["銘柄名"]!.text, label, i),
        amount: required(parseMfYen(row["評価額"]!.text), label, i),
        occurrence: 0,
        occurrenceCount: 0,
        lastUpdatedAt: lastUpdatedOf(onlineAccounts, account),
        quantity: optional("保有数"),
        unitCost: optional("平均取得単価"),
        price: optional(price),
        profit: optional("評価損益"),
        acquiredOn: row["取得日"]?.text || null,
      };
    }),
  );
  // 年金には保有金融機関の列が無いので、口座は空にする。暗号資産は預金と同じ形の表で、預金に入る
  records(portfolio.pensions, "年金", ["名称", "現在価値"]).forEach((row, i) => {
    holdings.push({
      account: "",
      name: balanceName("年金", i, row["名称"]!.text),
      amount: required(parseMfYen(row["現在価値"]!.text), "年金", i),
      occurrence: 0,
      occurrenceCount: 0,
      lastUpdatedAt: null,
      quantity: null,
      unitCost: null,
      price: null,
      profit: parseQuantity((row["評価損益"]?.text ?? "").replace(/円/g, "")),
      acquiredOn: row["取得日"]?.text || null,
    });
  });
  // 同じ口座の同名の銘柄は、表示順の番号で区別する（Zaimと同じ）
  const counts = new Map<string, number>();
  const holdingKey = (h: MfHolding) => `${toMatchKey(h.account)} ${toMatchKey(h.name)}`;
  for (const holding of holdings) {
    holding.occurrence = (counts.get(holdingKey(holding)) ?? 0) + 1;
    counts.set(holdingKey(holding), holding.occurrence);
  }
  for (const holding of holdings) holding.occurrenceCount = counts.get(holdingKey(holding))!;

  const points: MfPoint[] = records(portfolio.points, "ポイント", [
    "名称",
    "ポイント・マイル数",
    "現在の価値",
    "保有金融機関",
  ]).map((row, i) => {
    const name = required(row["名称"]!.text, "ポイント", i);
    const account = row["保有金融機関"]!.text;
    const count = row["ポイント・マイル数"]!.text;
    return {
      name,
      account,
      amount: required(parseQuantity(count), "ポイント", i),
      unit: /マイル|マイレージ/.test(`${name}${count}`) ? "mile" : "point",
      value: required(parseMfYen(row["現在の価値"]!.text), "ポイント", i),
      lastUpdatedAt: lastUpdatedOf(onlineAccounts, account),
    };
  });

  // 資産の内訳（分類ごとの金額）と突き合わせる。表が丸ごと欠けても、知らない分類の資産が
  // 増えても、ここで合わなくなる
  if (portfolio.breakdown.length === 0) throw new Error("資産の内訳の表がありません");
  const expected = portfolio.breakdown.reduce((total, text, i) => total + required(parseMfYen(text), "資産の内訳", i), 0);
  const amounts = [...balances.map((b) => b.amount), ...holdings.map((h) => h.amount), ...points.map((p) => p.value)];
  const actual = amounts.reduce((total, amount) => total + amount, 0);
  // 行ごとの端数の丸めぶんは許す
  if (Math.abs(expected - actual) > amounts.length) {
    throw new Error("読めた資産の合計が、画面の資産の内訳と合いません");
  }

  if (!liability.found) throw new Error("負債の区画がありません");
  const unavailable: MfSnapshot["unavailable"] = [];
  const liabilityRows = records(liability.tables, "負債", ["種類", "名称・説明", "残高", "保有金融機関"]);
  const liabilities: MfBalance[] = [];
  for (const [i, row] of liabilityRows.entries()) {
    const cell = row["残高"]!;
    const amount = parseMfYen(cell.text);
    if (amount === null && cell.restricted) {
      // 有料会員向けに伏せられている。**一部だけ返さず、負債ごと「含まれていない」にする**
      unavailable.push("liabilities");
      liabilities.length = 0;
      break;
    }
    const account = row["保有金融機関"]!.text;
    liabilities.push({
      name: balanceName("負債", i, row["名称・説明"]!.text, row["種類"]!.text),
      account,
      // 既存の応答に合わせて負債はマイナス
      amount: -Math.abs(required(amount, "負債", i)),
      kind: "liability",
      lastUpdatedAt: lastUpdatedOf(onlineAccounts, account),
    });
  }

  return { balances: [...balances, ...liabilities], holdings, points, onlineAccounts, unavailable };
}

/** 期間の見出し（`2026/12/1 - 2026/12/31`）を `YYYY-MM-DD` の組にする。 */
export function parseMfRange(text: string): { from: string; to: string } {
  const dates = [...text.matchAll(/(\d{4})\/(\d{1,2})\/(\d{1,2})/g)].map(
    ([, y, m, d]) => `${y}-${m!.padStart(2, "0")}-${d!.padStart(2, "0")}`,
  );
  if (dates.length !== 2 || dates[0]! > dates[1]!) throw new Error("明細の期間を読めません");
  return { from: dates[0]!, to: dates[1]! };
}

const NUMBER_GROUP = /[0-9０-９*＊•●xXｘＸ]+(?:\s*[-‐‑–—−－]\s*[0-9０-９*＊•●xXｘＸ]+)*/g;

/** 番号（支店番号・口座番号・カード番号）とみなす長さか。名称の中の `x` や1〜2桁の数字は当たらない。 */
const isNumber = (group: string): boolean => group.replace(/[^0-9０-９*＊•●xXｘＸ]/g, "").length >= 3;

/**
 * 残高の名称。番号を除いて残る最初の候補を使い、どれも番号だけなら区分の名前にする
 * （1行のために残高全体の取得を失敗させない）。画面の欄が空の行は読めていないので例外。
 */
function balanceName(label: string, index: number, ...texts: string[]): string {
  required(texts.find((text) => text !== "") ?? null, label, index);
  return texts.map(stripMfNumbers).find((name) => name !== "") ?? label;
}

/**
 * 支店番号・口座番号・カード番号（伏せ字を含む）を取り除く。3文字以上の数字の並びが対象で、
 * 名称の中の1〜2桁は残す。**MEの画面の文字列は、応答へ出す前に必ずここを通す。**
 */
export function stripMfNumbers(text: string): string {
  return text
    .replace(NUMBER_GROUP, (group) => (isNumber(group) ? " " : group))
    .replace(/[(（]\s*[)）]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-‐－]+|[\s\-‐－]+$/g, "");
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * 内訳の文字列。本人の名義の区分は落とす（支払いの行には付くが、振替の入金先には付かないため、
 * 残すと同じカードが別の文字列になる）。家族などの区分は、本人のカードと区別するために残す。
 */
const toDetail = (text: string): string => stripMfNumbers(text).replace(/^\S*本人\S*(\s+|$)/, "");

/**
 * グループを選んでいる間、MEはグループ外の口座の補足表示へ「(他グループ)」を付ける。
 * 全口座の表示で読むが、付いていても同じ口座が同じ文字列になるように落とす。
 */
const fromTitle = (title: string): string => squash(title.replace(/\s*[(（]\s*他グループ\s*[)）]/g, ""));

/** `title` の先頭の連携名を落とした残り。連携名で始まらなければ空。 */
function afterName(title: string, name: string): string {
  return name !== "" && title.startsWith(`${name} `) ? title.slice(name.length + 1) : "";
}

/** 補足表示（「連携名 口座の名称や名義の区分・カード名 番号」）から、口座の内訳を取り出す。想定外の形は空。 */
export function parseMfAccountDetail(title: string, account: string): string {
  const full = fromTitle(title);
  return full.endsWith("振替") ? "" : toDetail(afterName(full, squash(account)));
}

/**
 * 振替の行の補足表示から、両側の内訳を `[出金元, 入金先]` で取り出す。
 * 形は「出金元の補足表示から入金先の補足表示への振替」で、相手に補足表示が無ければ
 * 「出金元の補足表示からの振替」。読めない側は空。
 */
export function parseMfTransferDetails(title: string, account: string, toAccount: string): [string, string] {
  const matched = /^(.*?)(への|からの)振替$/.exec(fromTitle(title));
  if (!matched) return ["", ""];
  const rest = afterName(matched[1]!, squash(account));
  if (matched[2] === "からの") return [toDetail(rest), ""];

  const to = squash(toAccount);
  // 入金先の補足表示は連携名で始まる。連携名だけのこともある
  const at = to === "" ? -1 : `${rest} `.indexOf(`${to} `, 1);
  if (at < 0) return ["", ""];
  // 2つの補足表示の間に区切りの文字が挟まるため、出金元は区切りの手前（番号があれば番号まで）で切る
  const head = rest.slice(0, at).replace(/\s*から$/, "");
  // 先頭の番号は支店番号で、後ろに口座の名称が続くので切る位置にしない
  const last = [...head.matchAll(NUMBER_GROUP)].filter((m) => m.index > 0 && isNumber(m[0])).at(-1);
  const source = last ? head.slice(0, last.index + last[0].length) : head;
  return [toDetail(source), toDetail(rest.slice(at + to.length + 1))];
}

export function buildMfEntries(raw: MfRawCashflow): MfMoneyEntry[] {
  const range = parseMfRange(raw.range);
  return raw.rows.map((row, i) => {
    const id = /^js-transaction-(\d+)$/.exec(row.id)?.[1];
    const day = /^(\d{1,2})\/(\d{1,2})/.exec(row.date);
    // 年は表示されないので、期間に入る方を採る。期間外になる行は、別の月の行が残っている
    const date = day
      ? [range.from, range.to]
          .map((d) => `${d.slice(0, 4)}-${day[1]!.padStart(2, "0")}-${day[2]!.padStart(2, "0")}`)
          .find((d) => d >= range.from && d <= range.to)
      : undefined;
    const signed = parseMfYen(row.amount);
    if (!id || !date || signed === null || !row.account) throw new Error(`明細の${i + 1}行目を読めません`);

    const transfer = row.transferAccount !== null;
    const income = !transfer && signed > 0;
    const [accountDetail, toAccountDetail] = transfer
      ? parseMfTransferDetails(row.accountTitle, row.account, row.transferAccount!)
      : [parseMfAccountDetail(row.accountTitle, row.account), ""];
    return {
      id,
      date,
      // Zaimと同じく金額は正の数で、向きは mode と口座で表す
      amount: Math.abs(signed),
      category: row.category,
      genre: row.genre,
      account: income ? "" : row.account,
      toAccount: transfer ? row.transferAccount! : income ? row.account : "",
      accountDetail,
      toAccountDetail,
      place: "",
      name: row.content,
      comment: row.memo,
      mode: transfer ? "transfer" : income ? "income" : "payment",
      ...(row.excluded ? { excluded: true as const } : {}),
    };
  });
}

/** 期間の組のいずれかに全日が入る暦月（`YYYYMM`）。 */
export function coveredMonths(ranges: readonly { from: string; to: string }[]): string[] {
  const days = new Set<string>();
  const months = new Set<string>();
  for (const { from, to } of ranges) {
    for (let at = Date.parse(`${from}T00:00:00Z`); at <= Date.parse(`${to}T00:00:00Z`); at += 24 * 60 * 60 * 1000) {
      const day = new Date(at).toISOString().slice(0, 10);
      days.add(day);
      months.add(day.slice(0, 7));
    }
  }
  return [...months]
    .filter((month) => {
      const [year, mon] = month.split("-").map(Number) as [number, number];
      const last = new Date(Date.UTC(year, mon, 0)).getUTCDate();
      return Array.from({ length: last }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`).every((d) =>
        days.has(d),
      );
    })
    .map((month) => month.replace("-", ""))
    .sort();
}
