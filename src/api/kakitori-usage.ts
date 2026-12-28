import type { IncomingMessage, ServerResponse } from "node:http";
import { clientKey, FAILURE_DELAY_MS, lockedFor, recordFailure, recordSuccess } from "../auth/ratelimit.ts";
import {
  kakitoriUsageStore,
  LIMITS,
  parseUsageBody,
  summarizeUsage,
  type KakitoriUsageStore,
} from "../core/ai-usage/kakitori.ts";
import { getSharedToken } from "../core/connectors/issue-deck/shared-tokens.ts";
import { bearerToken, secretMatches } from "./secret.ts";

/**
 * `/api/ai-usage/kakitori`（#1094）。契約は docs/kakitori-ai-usage.md。
 *
 * - `POST` — kakitori（iOS）がその日の累計を送る。**送信専用の `AIDE_KAKITORI_USAGE_TOKEN`** だけで認証する。
 *   端末に置く値なので、読み取りや他の用途のキーとは共用しない
 * - `GET` — ステータスハブが読む。`OPS_API_TOKEN`（issue-deckの共有トークン。取れなければ同じ値の
 *   `AIDE_OPS_DASHBOARD_TOKEN`）で認証する
 *
 * どちらも未設定なら503で閉じる。本文とトークンはログに出さない。
 */

export interface KakitoriUsageApiDeps {
  store?: KakitoriUsageStore;
  now?: () => Date;
  /** テスト用。失敗時に待つ時間。 */
  failureDelayMs?: number;
}

async function readToken(): Promise<string | null> {
  return (await getSharedToken("OPS_API_TOKEN", "aide")) ?? (process.env["AIDE_OPS_DASHBOARD_TOKEN"] || null);
}

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res
    .writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra })
    .end(JSON.stringify(body));
}

class BodyTooLarge extends Error {}

async function readBody(req: IncomingMessage): Promise<string> {
  if (Number(req.headers["content-length"]) > LIMITS.bodyBytes) throw new BodyTooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > LIMITS.bodyBytes) throw new BodyTooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function handleRead(req: IncomingMessage, res: ServerResponse, store: KakitoriUsageStore, now: Date): Promise<void> {
  const expected = await readToken();
  if (!expected) {
    json(res, 503, { error: "読み取り用のトークン（OPS_API_TOKEN）が未設定のため利用できません" });
    return;
  }
  const presented = bearerToken(req);
  if (!presented || !secretMatches(presented, expected)) {
    console.warn("[kakitori-usage] 認証失敗: GET");
    json(res, 401, { error: "unauthorized" });
    return;
  }
  json(res, 200, { features: summarizeUsage(await store.list(), now) });
}

async function handleSubmit(
  req: IncomingMessage,
  res: ServerResponse,
  store: KakitoriUsageStore,
  now: Date,
  failureDelayMs: number,
): Promise<void> {
  const expected = process.env["AIDE_KAKITORI_USAGE_TOKEN"];
  if (!expected) {
    json(res, 503, { error: "送信用のトークン（AIDE_KAKITORI_USAGE_TOKEN）が未設定のため利用できません" });
    return;
  }
  const key = `kakitori-usage:${clientKey(req)}`;
  const locked = lockedFor(key);
  if (locked !== null) {
    json(res, 429, { error: "too many attempts" }, { "Retry-After": String(locked) });
    return;
  }
  const presented = bearerToken(req);
  if (!presented || !secretMatches(presented, expected)) {
    recordFailure(key);
    await new Promise((r) => setTimeout(r, failureDelayMs));
    console.warn("[kakitori-usage] 認証失敗: POST");
    json(res, 401, { error: "unauthorized" });
    return;
  }
  recordSuccess(key);

  if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
    json(res, 415, { error: "Content-Type は application/json にしてください" });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req)) as unknown;
  } catch (cause) {
    if (cause instanceof BodyTooLarge) {
      json(res, 413, { error: `本文が大きすぎます（上限 ${LIMITS.bodyBytes} バイト）` }, { Connection: "close" });
    } else {
      json(res, 400, { error: "本文をJSONとして読めません" });
    }
    return;
  }
  const parsed = parseUsageBody(body, now);
  if (!parsed.ok) {
    json(res, 400, { error: "invalid", reason: parsed.reason });
    return;
  }
  await store.save(parsed.records, now);
  json(res, 200, { ok: true, received: parsed.records.length });
}

export async function handleKakitoriUsage(
  req: IncomingMessage,
  res: ServerResponse,
  deps: KakitoriUsageApiDeps = {},
): Promise<void> {
  const store = deps.store ?? kakitoriUsageStore();
  const now = (deps.now ?? (() => new Date()))();
  try {
    if (req.method === "GET") {
      await handleRead(req, res, store, now);
    } else if (req.method === "POST") {
      await handleSubmit(req, res, store, now, deps.failureDelayMs ?? FAILURE_DELAY_MS);
    } else {
      json(res, 405, { error: "method not allowed" }, { Allow: "GET, POST" });
    }
  } catch {
    console.error("[kakitori-usage] 処理に失敗");
    if (!res.headersSent) json(res, 503, { error: "storage_error" });
  }
}
