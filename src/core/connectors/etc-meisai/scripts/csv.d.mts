export function decodeCsv(bytes: Uint8Array): { encoding: "utf-8" | "shift_jis"; text: string };
export function parseCsv(text: string): string[][];
/** `[年月日(自), 時分(自), 年月日(至), 時分(至), IC(自), IC(至), 後納料金]` の行。 */
export function pickUsageRows(rows: string[][]): string[][];
