export const STOP_MARKER: string;
export const WARN_MARKER: string;
export function detectStop(input: {
  status: number | undefined;
  path: string;
  expectedPath: string;
  captcha: boolean;
}): string | null;
