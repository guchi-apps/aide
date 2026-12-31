import { type EtcFetchDeps, defaultEtcFetchDeps, fetchEtcUsages } from "../../core/connectors/etc-meisai/fetch.ts";
import { publish } from "../sink.ts";

/** キャッシュのキー。参照側（ビュー）と受け口（`api/ingest.ts`）と共有する。 */
export const ETC_CACHE_KEY = "etc-usages";

/** ETC利用照会サービスの明細を取得してキャッシュへ送る（#1206）。取れなければ前回分を残す。 */
export async function runEtcSync(deps: EtcFetchDeps = defaultEtcFetchDeps()): Promise<string> {
  const list = await fetchEtcUsages(deps);
  if (list === null) return "ETC利用照会サービスの認証情報が無いため見送り（アクセスしていません）";
  // 明細のある月が1つだけ・2026年12月以降の利用が無い、などで起きる正常な状態なので失敗にしない。
  // 送ると、読めていない月までZaimの明細から切り替わってしまうので、前回分を残す
  if (list.months.length === 0) return "ETC利用照会サービスの明細に、漏れなく読めた月がまだ無いため見送り（前回分を残します）";
  await publish(ETC_CACHE_KEY, "etc-meisai", list);
  return (
    `ETCの明細 ${list.entries.length} 件（${list.months[0]}〜${list.months.at(-1)}）を取得した` +
    (list.pending > 0 ? `（金額が未確定の ${list.pending} 件は含まない）` : "")
  );
}
