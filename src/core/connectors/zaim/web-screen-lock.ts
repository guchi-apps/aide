/**
 * Zaim Web版の画面操作（新規登録・既存明細の編集）を1件ずつに絞る排他ロック。
 *
 * ログイン状態（storage state）はファイル1つで、2つのChromiumが同時に開くと更新が競合し、
 * 巡回まで巻き込んでセッションを失う（#215）。新規登録（`web-payment.ts`）と既存明細の
 * カテゴリ変更（`web-genre-edit.ts`）・メモの書き換え（`web-memo-edit.ts`）はいずれもこの画面を操作するため、**同じロックを
 * 取り合う**——別々に持つと、片方が画面を開いている間にもう片方が同時に開けてしまう。
 *
 * 待たせずに断るのは、待たせると呼び出し元のタイムアウトに掛かって「登録・変更されたか
 * 分からない」状態を自分で作ることになるため。**画面を開く前に断れば `rejected` と言い切れる。**
 *
 * `acquireZaimWebScreenLock()` はプロセス内でしか見ないので、呼び出し元は1プロセス（受け口）に
 * 限る。定期のジョブは別プロセスのため、画面を開く側は**ファイルロック（`screen-file-lock.ts`）も
 * 併せて取る**（#1038）。登録・編集は両方をまとめて取る `acquireZaimWebScreen()` を使う。
 */
import { type ZaimScreenFileLock, tryAcquireZaimScreenFileLock } from "./screen-file-lock.ts";

let inFlight = false;

/** 取得できたら true。既に誰かが画面を触っていれば false（待たせない）。 */
export function acquireZaimWebScreenLock(): boolean {
  if (inFlight) return false;
  inFlight = true;
  return true;
}

export function releaseZaimWebScreenLock(): void {
  inFlight = false;
}

export type ZaimWebScreen =
  | { ok: true; release(): Promise<void> }
  | { ok: false; busy: string };

/**
 * 受け口のロックとファイルロックを**両方**取る。どちらかが塞がっていれば待たずに
 * `ok: false` と理由を返す（このときは何も握らない）。
 */
export async function acquireZaimWebScreen(
  acquireFileLock: () => Promise<ZaimScreenFileLock | null> = () => tryAcquireZaimScreenFileLock(),
): Promise<ZaimWebScreen> {
  if (!acquireZaimWebScreenLock()) return { ok: false, busy: "別のZaim Web版の操作を処理中です。" };

  let fileLock: ZaimScreenFileLock | null = null;
  try {
    fileLock = await acquireFileLock();
  } catch (cause) {
    // 画面を開く前なので、ここで断れば「何もしていない」と言い切れる。
    console.warn(`[zaim] 画面ロックを取れませんでした: ${cause instanceof Error ? cause.message : String(cause)}`);
    releaseZaimWebScreenLock();
    return { ok: false, busy: "Zaimの画面ロックを取れませんでした。" };
  }
  if (!fileLock) {
    releaseZaimWebScreenLock();
    return { ok: false, busy: "Zaimの定期巡回など別の処理が画面を使っています。" };
  }

  const held = fileLock;
  return {
    ok: true,
    async release() {
      try {
        // 登録・編集の結果は出ているので、解放の失敗で上書きしない。
        await held.release().catch(() => undefined);
      } finally {
        releaseZaimWebScreenLock();
      }
    },
  };
}
