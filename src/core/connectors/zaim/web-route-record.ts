import { resolve } from "node:path";
import { DATA_DIR } from "../../paths.ts";
import { createRecordFile, type RecordFile } from "../../record-file.ts";

/**
 * Zaim Web版の操作を**どのホストの受け口へ送ったか**の記録（#1037）。中継する側（VPS）が持つ。
 *
 * 二重実行を止める記録（`web-idempotency.ts`・`web-genre-edit-idempotency.ts`）は画面を操作した
 * ホストのローカルファイルにしか無い。担当ホストが切り替わったあとの再送を別のホストへ送ると、
 * 相手の記録は空なので**もう一度登録される**。そこで再送は前回と同じホストへ送る。
 *
 * **持つのは「どこへ送ったか」だけで、登録できたかどうかは持たない**（それは受け口の記録が正）。
 * 中身は経路・`requestId`・ホスト名・再送の有無・時刻で、中継先のURLや支出の中身は書かない。
 */

/** `payment` は新規登録、`edit` は既存明細の変更（受け口側の記録ファイルの分け方と同じ）。 */
export type ZaimWebRouteScope = "payment" | "edit";

interface RouteRecord {
  scope: ZaimWebRouteScope;
  requestId: string;
  host: string;
  /** 一度でも再送を受けたか。立っていたら記録を消さない。 */
  resent: boolean;
  at: string;
}

/** 受け口側の記録（経路ごとに500件）を両方まかなえる件数。 */
const MAX_RECORDS = 1000;

let opened: { path: string; file: RecordFile<RouteRecord> } | null = null;

/** テストが本番の記録を汚さないよう、置き場は呼ぶたびに環境変数から決める。 */
function routeFile(): RecordFile<RouteRecord> {
  const override = process.env["AIDE_ZAIM_WEB_ROUTE_LOG_PATH"];
  const path = override ? resolve(override) : resolve(DATA_DIR, "zaim-web-routes.json");
  if (opened?.path !== path) opened = { path, file: createRecordFile<RouteRecord>(path, MAX_RECORDS) };
  return opened.file;
}

const matches = (scope: ZaimWebRouteScope, requestId: string) => (record: RouteRecord) =>
  record.scope === scope && record.requestId === requestId;

/**
 * 送り先を決める。初めての `requestId` は `host` を記録して返し（`first: true`）、
 * 2回目以降は**前回のホスト**を返す。
 *
 * **送る前に記録する。** 送信中にサーバーが落ちても、次の再送が同じホストへ向かうように。
 */
export function pinZaimWebRoute(
  scope: ZaimWebRouteScope,
  requestId: string,
  host: string,
  now: Date = new Date(),
): Promise<{ host: string; first: boolean }> {
  return routeFile().update<{ host: string; first: boolean }>((records) => {
    const existing = records.find(matches(scope, requestId));
    if (existing) {
      const write = !existing.resent;
      existing.resent = true;
      return { result: { host: existing.host, first: false }, write };
    }
    records.push({ scope, requestId, host, resent: false, at: now.toISOString() });
    return { result: { host, first: true }, write: true };
  });
}

/**
 * **初回の送信で何も実行されていないと言い切れる**場合に記録を消す。残すと、落ちている
 * ホストへ固定されたままになり、切り替わった先へ送り直せない。
 *
 * 途中で同じ `requestId` の再送を受けていたら消さない（そちらの結果が分からないため）。
 */
export function unpinZaimWebRoute(scope: ZaimWebRouteScope, requestId: string): Promise<void> {
  return routeFile().update((records) => {
    const index = records.findIndex(matches(scope, requestId));
    if (index < 0 || records[index]!.resent) return { result: undefined, write: false };
    records.splice(index, 1);
    return { result: undefined, write: true };
  });
}
