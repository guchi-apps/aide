import type { IncomingMessage, ServerResponse } from "node:http";
import { isZaimReceiptDetailCacheKey } from "../core/connectors/zaim/receipt-refresh.ts";
import { writeCacheWithHistory } from "../worker/job-history.ts";
import { ETC_CACHE_KEY } from "../worker/jobs/etc-sync.ts";
import { MF_CACHE_KEY, MF_MONEY_CACHE_KEY, MF_STOP_CACHE_KEY } from "../worker/jobs/mf-sync.ts";
import { JOB_CATALOG } from "../worker/jobs/catalog.ts";
import { CLAUDE_SESSIONS_CACHE_KEY } from "../worker/jobs/claude-sessions-sync.ts";
import { WEATHER_CACHE_KEY } from "../worker/jobs/weather-sync.ts";
import { ZAIM_MONEY_CACHE_KEY } from "../worker/jobs/zaim-money-sync.ts";
import { ZAIM_CACHE_KEY } from "../worker/jobs/zaim-sync.ts";
import { jobRecordKey } from "../worker/record.ts";
import { bearerToken, secretMatches } from "./secret.ts";

/**
 * worker からの取得結果の受け口。
 *
 * worker（重いPlaywright巡回）は常時起動のサブPCで動き、MCPサーバーはVPSで動く。
 * 別マシンなのでキャッシュファイルを共有できないため、workerがHTTPで送る。
 *
 * 認証は共有シークレット1本。呼び出し元が自分のworkerに限られるので、
 * OAuthを通すのは過剰。issue-deck の dispatch と同じ方式に揃えている。
 */

const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * キーは参照側と揃える必要があるため、受け入れるものを明示的に限定する。
 *
 * 巡回結果（`zaim-snapshot`）・天気予報（`weather-forecast`）だけでなく、
 * **ジョブの実行記録（`job-<ジョブ名>`）も受け入れる。**
 * 記録は worker（サブPC）が巡回結果と同じ経路で送るため、ここで弾くと本番では届かず、
 * 動作状況（`/api/status`）のジョブ欄が永久に「記録なし」のままになる（#89）。
 * 記録側は失敗しても例外を投げない作りなので、404で弾いてもログ1行しか残らず気づけない。
 *
 * **データのキーは定義元から import する。** リテラルで再掲すると、ジョブを追加したときに
 * ここへの追加が漏れ、送信のたびに404になる（天気予報で実際に起きた。#108。家計簿明細一覧
 * でも同じ形で起きた。#272）。
 * Zaimの巡回結果（`zaim-snapshot`・`zaim-money-snapshot`）も例外ではない。参照側
 * （`core/views/money.ts`・`core/views/money-transactions.ts`）がworker側の定義元
 * （`worker/jobs/zaim-sync.ts`・`worker/jobs/zaim-money-sync.ts`）を既にimportしており、
 * サーバー起動時にはどのみち読み込まれる。Playwright本体は `.mjs` スクリプト側でのみ
 * importされる（`core/connectors/zaim/scripts/playwright-loader.mjs`）ため、
 * TypeScript側のimportチェーンに乗らない（#272の計画レビューで指摘）。
 * 実行記録のキーはカタログから作り、ジョブを増やしたときの取りこぼしを防ぐ。
 */
const ALLOWED_KEYS = new Set<string>([
  ZAIM_CACHE_KEY,
  ZAIM_MONEY_CACHE_KEY,
  MF_CACHE_KEY,
  MF_MONEY_CACHE_KEY,
  MF_STOP_CACHE_KEY,
  ETC_CACHE_KEY,
  WEATHER_CACHE_KEY,
  CLAUDE_SESSIONS_CACHE_KEY,
  ...JOB_CATALOG.map((job) => jobRecordKey(job.name)),
]);

export function ingestSecret(): string | null {
  return process.env["AIDE_INGEST_SECRET"] || null;
}

export async function handleIngest(
  req: IncomingMessage,
  res: ServerResponse,
  key: string,
): Promise<void> {
  const expected = ingestSecret();
  if (!expected) {
    res.writeHead(503, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error: "AIDE_INGEST_SECRET が未設定のため受け付けられません" }));
    return;
  }

  const presented = bearerToken(req);
  if (!presented || !secretMatches(presented, expected)) {
    console.warn(`[ingest] 認証失敗: key=${key}`);
    res.writeHead(401, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  // 商品内訳の手動再取得結果（#600）は取引idごとのキー。固定の集合に列挙できないので形で判定する。
  if (!ALLOWED_KEYS.has(key) && !isZaimReceiptDetailCacheKey(key)) {
    res.writeHead(404, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error: `未知のキー: ${key}` }));
    return;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // 巡回結果は数KB程度。想定を大きく超えるものは読み切らずに切る。
    if (size > MAX_BODY_BYTES) {
      res.writeHead(413, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: "payload too large" }));
      return;
    }
    chunks.push(chunk as Buffer);
  }

  let payload: { source?: string; data?: unknown };
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error: "invalid json" }));
    return;
  }
  // `null` や配列・文字列も JSON としては正しいが、`payload.data` を引くと TypeError で500になる。
  if (typeof payload !== "object" || payload === null || Array.isArray(payload) || payload.data === undefined) {
    res.writeHead(400, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error: "data が必要です" }));
    return;
  }

  await writeCacheWithHistory(key, payload.source ?? "worker", payload.data);
  console.log(`[ingest] 受信: key=${key} source=${payload.source ?? "worker"}`);
  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
}
