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
        name: required(row["種類・名称"]!.text, "預金", i),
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
      name: required(row["名称・説明"]!.text || row["種類"]!.text, "負債", i),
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

/**
 * 補足表示（「連携名 名義の区分 カード名」）から、連携名より後ろを取り出す。想定外の形は空。
 * **口座番号を取り込まないため、数字が3つ以上ある表示は使わない。**
 */
export function parseMfAccountDetail(title: string, account: string): string {
  const squash = (text: string) => text.replace(/\s+/g, " ").trim();
  const [full, name] = [squash(title), squash(account)];
  if (name === "" || !full.startsWith(`${name} `) || full.endsWith("振替")) return "";
  const detail = full.slice(name.length + 1);
  const digits = detail.normalize("NFKC").match(/\d/g)?.length ?? 0;
  return detail.includes(" ") && digits < 3 ? detail : "";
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
    return {
      id,
      date,
      // Zaimと同じく金額は正の数で、向きは mode と口座で表す
      amount: Math.abs(signed),
      category: row.category,
      genre: row.genre,
      account: income ? "" : row.account,
      toAccount: transfer ? row.transferAccount! : income ? row.account : "",
      accountDetail: transfer ? "" : parseMfAccountDetail(row.accountTitle, row.account),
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
