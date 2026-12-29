/**
 * 取得を止めている状態を表すマーカー。通知（`worker/notify.ts`）はこれで「停止は1回だけ知らせる」
 * を判断する。止めた回と、その後アクセスせずに見送る回の両方の例外に付く。
 */
export const MF_STOPPED = "MF_STOPPED";

export function isMfStopped(message: string): boolean {
  return message.includes(MF_STOPPED);
}

/**
 * **今回の巡回で**停止を見つけた回の例外。見送る回と違い、ログイン状態を置き直したあとの再停止も
 * ここに来るので、通知済みの停止が残っていても知らせ直す。
 */
export class MfStopDetectedError extends Error {
  constructor(reason: string) {
    super(`${MF_STOPPED}: ${reason}`);
  }
}
