import type { MfRawAccount, MfRawCashflow, MfRawTable } from "../types.ts";

export function extractTables(selector: string): MfRawTable[];
export function extractAccounts(): MfRawAccount[] | null;
export function extractAssetBreakdown(): string[];
export function hasLiabilitySection(): boolean;
export function extractCashflow(): MfRawCashflow | null;
