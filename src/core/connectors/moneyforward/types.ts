import type { ZaimFailedMonth, ZaimMoneyEntry, ZaimOnlineAccount } from "../zaim/types.ts";

export interface MfRawCell {
  text: string;
  /** 有料会員向けに伏せられた欄。 */
  restricted: boolean;
}

export interface MfRawTable {
  headers: string[];
  rows: MfRawCell[][];
}

export interface MfRawAccount {
  name: string;
  /** 「登録日（最終取得日）」欄の行。`2026/01/02` と `(1/2 3:04)` の2行。 */
  updated: string[];
  status: string;
}

export interface MfRawBalances {
  accounts: MfRawAccount[] | null;
  portfolio: {
    breakdown: string[];
    deposits: MfRawTable[];
    stocks: MfRawTable[];
    funds: MfRawTable[];
    pensions: MfRawTable[];
    points: MfRawTable[];
  };
  liability: { found: boolean; tables: MfRawTable[] };
}

export interface MfRawCashflowRow {
  id: string;
  excluded: boolean;
  date: string;
  content: string;
  amount: string;
  account: string;
  transferAccount: string | null;
  /** 口座のセルの補足表示。**口座番号を含むので、そのまま保存・応答しない。** 無い行は空。 */
  accountTitle: string;
  category: string;
  genre: string;
  memo: string;
}

export interface MfRawCashflow {
  /** 表示している期間（`2026/12/1 - 2026/12/31`）。 */
  range: string;
  rows: MfRawCashflowRow[];
}

export interface MfRawScrapeResult {
  balances: MfRawBalances;
  /** 当月、前月の順。前月を読めなければ当月だけ、当月を表示できなければ空。 */
  months: MfRawCashflow[];
  currentError: string | null;
  previousError: string | null;
}

export interface MfBalance {
  name: string;
  /** 保有金融機関。 */
  account: string;
  /** 円。**負債はマイナス。** */
  amount: number;
  kind: "deposit" | "liability";
  lastUpdatedAt: string | null;
}

export interface MfHolding {
  account: string;
  name: string;
  /** 評価額（円）。 */
  amount: number;
  occurrence: number;
  occurrenceCount: number;
  lastUpdatedAt: string | null;
  quantity: number | null;
  unitCost: number | null;
  price: number | null;
  profit: number | null;
  /** 取得日。画面の表示のまま（空なら null）。 */
  acquiredOn: string | null;
}

export interface MfPoint {
  name: string;
  account: string;
  /** 数量。円ではない。 */
  amount: number;
  unit: "point" | "mile";
  /** 現在の価値（円）。 */
  value: number;
  lastUpdatedAt: string | null;
}

export interface MfSnapshot {
  balances: MfBalance[];
  holdings: MfHolding[];
  points: MfPoint[];
  onlineAccounts: ZaimOnlineAccount[];
  /** 画面で伏せられていて読めなかった区分。空なら全部読めた。 */
  unavailable: "liabilities"[];
}

export type MfMoneyEntry = Omit<ZaimMoneyEntry, "id"> & {
  /** MEの明細ID。19桁あり数値では桁落ちするため文字列。 */
  id: string;
  /** `account`（収入の行は入金先）の口座の内訳。番号は含まない。読めなければ空。 */
  accountDetail: string;
  /** 振替の行の `toAccount` の内訳。振替でない行と読めない行は空。 */
  toAccountDetail: string;
  /** MEで「計算対象」から外れている行だけに付く。 */
  excluded?: true;
};

export interface MfMoneyList {
  entries: MfMoneyEntry[];
  months: string[];
  requestedMonths: string[];
  failedMonths: ZaimFailedMonth[];
}

/** 取得を停止している状態。 */
export interface MfStop {
  /** 停止を検知した時刻（`+09:00`）。分からなければ null。 */
  since: string | null;
  /** 画面にそのまま出せる日本語の1行。口座名・金額を含めない。 */
  reason: string;
}

/** キャッシュ `mf-stop` の中身。 */
export interface MfStopState {
  stopped: MfStop | null;
}
