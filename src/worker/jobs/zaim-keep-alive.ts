import { withZaimScreenFileLock } from "../../core/connectors/zaim/screen-file-lock.ts";
import { keepZaimSessionAlive } from "../../core/connectors/zaim/session.ts";

/**
 * Zaimのセッションを延長するだけのジョブ。
 * Cookieの有効期間（約2時間）より短い間隔で回す。巡回は行わない。
 *
 * ログイン状態のファイルを書くため、画面ロックが空くのを待ってから開く（#1038）。
 */
export async function runZaimKeepAlive(): Promise<string> {
  await withZaimScreenFileLock(() => keepZaimSessionAlive());
  return "Zaimのセッションを延長した";
}
