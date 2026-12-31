/** 取得を止めている状態のマーカー。通知（`worker/notify.ts`）が「停止は1回だけ知らせる」の判断に使う。 */
export const ETC_STOPPED = "ETC_STOPPED";

export function isEtcStopped(message: string): boolean {
  return message.includes(ETC_STOPPED);
}

/** **今回の取得で**停止を見つけた回の例外。解除したあとの再停止も、これで知らせ直す。 */
export class EtcStopDetectedError extends Error {
  constructor(reason: string) {
    super(`${ETC_STOPPED}: ${reason}`);
  }
}
