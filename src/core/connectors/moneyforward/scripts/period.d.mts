import type { MfRawCashflow } from "../types.ts";

export function jstToday(now?: Date): string;
export function moveToCurrentPeriod(
  shown: MfRawCashflow,
  today: string,
  step: (direction: "prev" | "next", before: MfRawCashflow) => Promise<MfRawCashflow | null>,
): Promise<MfRawCashflow>;
