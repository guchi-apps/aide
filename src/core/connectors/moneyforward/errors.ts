/**
 * 取得を止めている状態を表すマーカー。通知（`worker/notify.ts`）はこれで「停止は1回だけ知らせる」
 * を判断する。止めた回と、その後アクセスせずに見送る回の両方の例外に付く。
 */
export const MF_STOPPED = "MF_STOPPED";

export function isMfStopped(message: string): boolean {
  return message.includes(MF_STOPPED);
}
