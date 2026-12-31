import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type EtcFetchDeps, defaultEtcFetchDeps, fetchEtcUsages } from "../../core/connectors/etc-meisai/fetch.ts";
import { ETC_STALE_AFTER_MINUTES } from "../../core/connectors/etc-meisai/parse.ts";
import { workerStatePath } from "../notify.ts";
import { publish } from "../sink.ts";

/** キャッシュのキー。参照側（ビュー）と受け口（`api/ingest.ts`）と共有する。 */
export const ETC_CACHE_KEY = "etc-usages";

/** 最後に公開した時刻の置き場。worker はサーバー側のキャッシュを読めないので、手元に持つ。 */
const lastPublishPath = (): string => workerStatePath("etc-last-publish.json");

/** 最後に公開した時刻（ミリ秒）。一度も公開していなければ null。 */
async function readLastPublishedAt(): Promise<number | null> {
  try {
    const { publishedAt } = JSON.parse(await readFile(lastPublishPath(), "utf8")) as { publishedAt: string };
    const at = Date.parse(publishedAt);
    return Number.isNaN(at) ? null : at;
  } catch {
    return null;
  }
}

async function recordPublished(now: Date): Promise<void> {
  await mkdir(dirname(lastPublishPath()), { recursive: true });
  await writeFile(lastPublishPath(), JSON.stringify({ publishedAt: now.toISOString() }), "utf8");
}

/** ETC利用照会サービスの明細を取得してキャッシュへ送る（#1206）。取れなければ前回分を残す。 */
export async function runEtcSync(deps: EtcFetchDeps = defaultEtcFetchDeps(), now = new Date()): Promise<string> {
  const list = await fetchEtcUsages(deps);
  if (list === null) return "ETC利用照会サービスの認証情報が無いため見送り（アクセスしていません）";
  // 明細のある月が1つだけ・2026年12月以降の利用が無い、などで起きる。
  // 送ると、読めていない月までZaimの明細から切り替わってしまうので、前回分を残す
  if (list.months.length === 0) {
    // 一度も公開していない間は正常。公開した後に続くと、参照側はETCの明細を返さなくなるので失敗にして知らせる（#1226）
    const publishedAt = await readLastPublishedAt();
    if (publishedAt !== null && now.getTime() - publishedAt > ETC_STALE_AFTER_MINUTES * 60_000) {
      // 通知の抑制はこの文面を署名にするので、日時などの揺れる値を入れない
      throw new Error("ETC利用照会サービスの明細に漏れなく読めた月が無い状態が続き、公開中の明細が古くなっています");
    }
    return "ETC利用照会サービスの明細に、漏れなく読めた月がまだ無いため見送り（前回分を残します）";
  }
  await publish(ETC_CACHE_KEY, "etc-meisai", list);
  await recordPublished(now);
  return (
    `ETCの明細 ${list.entries.length} 件（${list.months[0]}〜${list.months.at(-1)}）を取得した` +
    (list.pending > 0 ? `（金額が未確定の ${list.pending} 件は含まない）` : "")
  );
}
