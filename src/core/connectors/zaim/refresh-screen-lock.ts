import { readFile } from "node:fs/promises";
import {
  type ZaimScreenFileLock,
  acquireZaimScreenFileLockWaiting,
  withZaimScreenFileLock,
} from "./screen-file-lock.ts";

/**
 * 連携口座の一括更新（`scripts/refresh.mjs`）が画面ロック（`screen.lock`）を持つ区間（#1053）。
 *
 * 更新は押してから最大45分待つ。その間ずっと画面ロックを持つと、登録・編集・巡回・セッション延長が
 * 同じ時間だけ止まる。そこで**ログイン状態（storage state）を読む・押す区間**と**書き戻す区間**の
 * 2か所だけ持ち、反映を待つ間（連携口座一覧を読み直すだけ）は手放す。
 *
 * 反映待ちの間も同じCookieでZaimへアクセスし続けるが、ファイルは触らない。ほかの処理が同じ時間に
 * Zaimを開くこと自体は問題にならず、壊れるのはファイルを同時に書いたときだけのため。
 *
 * このモジュールはスクリプト（`.mjs`）から直接importされる。Node 24 の型ストリッピングで動くよう、
 * 実行時に別のコードを生む構文は使わない。
 */

/**
 * 押下の区間を始めるまでに、画面ロックが空くのを待つ上限。
 *
 * 押下は `aide-zaim-keep-alive`（*:00,30）と同じ分に起きるため、その終了を待てる長さにする。
 * 長く取ると、反映待ち（最大45分）と合わせて `refresh.ts` の上限（`REFRESH_TIMEOUT_MS`）に掛かる。
 */
export const REFRESH_PRESS_LOCK_WAIT_MS = 2 * 60_000;

/**
 * 書き戻しの区間で、画面ロックが空くのを待つ上限。
 *
 * 取れなければ**書き戻しを諦める**（押下はもう済んでいるので失敗にしない）。ログイン状態は、
 * 画面ロックを持っているほかの処理が書いた新しいもので足りる。
 */
export const REFRESH_SAVE_LOCK_WAIT_MS = 60_000;

/** 押下の区間。画面ロックが空くまで待ち、取れなければ投げる（押していないので、やり直してよい）。 */
export function withRefreshPressLock<T>(run: () => Promise<T>): Promise<T> {
  return withZaimScreenFileLock(run, { timeoutMs: REFRESH_PRESS_LOCK_WAIT_MS });
}

/**
 * ログイン状態のファイルを文字列のまま読む。書き戻すときに、ほかの処理が書き換えたかを比べるために
 * 中身を覚えておく。**中身はログへ出さない**（Cookieそのもの）。
 */
export function readStorageStateText(path: string): Promise<string> {
  return readFile(path, "utf8");
}

export type StorageStateWriteBack =
  /** 書き戻した。 */
  | "saved"
  /** 読んだあとにほかの処理が書き換えていたので、上書きしなかった。 */
  | "changed_by_others"
  /** 画面ロックが空かなかったので、書き戻さなかった。 */
  | "busy";

export interface StorageStateWriteBackOptions {
  path: string;
  /** 起動時に読んだファイルの中身（`readStorageStateText`）。 */
  loadedText: string;
  /** 実際に保存する。スクリプトでは `context.storageState({ path })`。 */
  save(path: string): Promise<unknown>;
  /** テスト用の差し替え。既定は `REFRESH_SAVE_LOCK_WAIT_MS` まで待つ画面ロック。 */
  acquireLock?: () => Promise<ZaimScreenFileLock | null>;
  /** テスト用の差し替え。既定はファイルを読む。 */
  readCurrent?: (path: string) => Promise<string | null>;
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
}

/**
 * 画面ロックを取り、ほかの処理が書き換えていなければログイン状態を書き戻す。
 *
 * **書き換えられていたら上書きしない。** こちらは長く開いていたコンテキストのCookieで、待っている間に
 * セッション延長・巡回・登録・再ログインが書いた内容を古い値で潰しうる。書き換えた側は画面ロックの
 * 中で、その時点で有効だった状態を書いているので、そちらを残せば足りる。
 */
export async function writeBackStorageState(options: StorageStateWriteBackOptions): Promise<StorageStateWriteBack> {
  const acquireLock =
    options.acquireLock ?? (() => acquireZaimScreenFileLockWaiting({ timeoutMs: REFRESH_SAVE_LOCK_WAIT_MS }));
  const readCurrent = options.readCurrent ?? readIfExists;

  const lock = await acquireLock();
  if (!lock) return "busy";
  try {
    const current = await readCurrent(options.path);
    if (current !== options.loadedText) return "changed_by_others";
    await options.save(options.path);
    return "saved";
  } finally {
    await lock.release().catch(() => undefined);
  }
}
