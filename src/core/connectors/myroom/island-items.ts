import { getSharedToken } from "../issue-deck/shared-tokens.ts";
import { classifyThrown, readDetail } from "./bills.ts";
import { DEFAULT_BASE_URL, type MyRoomConfig } from "./index.ts";

/**
 * kurashio（旧myroom）のホームの島へ、趣味の飾りを1件足す（aide#1154・kurashio#956）。
 *
 * **正本・検証・重複判定・置き場所はkurashio側に置く。** AIDEは内部API
 * `POST /api/internal/island-items` を呼んで結果を分類するだけ。追加は `idempotency_key` で1回だけなので、
 * 同じキーの再送で飾りは増えない。飾りを「しまう・消す」のは kurashio の画面で、AIDE には口が無い。
 *
 * **書込トークンは共有トークン `MYROOM_INTERNAL_ISLAND_WRITE_API_KEY` だけから読み、環境変数へ
 * フォールバックしない**（kurashio側も同じ）。読み取り用・操作用・ほかの書込用のトークンでは通らない。
 */

export const ISLAND_WRITE_TOKEN_NAME = "MYROOM_INTERNAL_ISLAND_WRITE_API_KEY";

export const ISLAND_WRITE_TIMEOUT_MS = 10_000;

/** 絵の大きさの上限と使える色番号。**kurashio の `backend/island_items.py` の写し**で、判定するのは kurashio。 */
export const MAX_ART_WIDTH = 14;
export const MAX_ART_HEIGHT = 10;
export const ART_COLORS = "KdmglsbnoyfweDScuWaBprRqPGOVi";

export type IslandConfig = MyRoomConfig;
type FetchImpl = typeof fetch;

/** 書込専用。共有トークンが取れなければ null（＝足しに行かない）。 */
export async function readIslandWriteConfig(): Promise<IslandConfig | null> {
  const token = await getSharedToken(ISLAND_WRITE_TOKEN_NAME, "aide");
  if (!token) return null;
  const baseUrl = process.env["AIDE_MYROOM_URL"] ?? DEFAULT_BASE_URL;
  return { baseUrl: baseUrl.replace(/\/+$/, ""), token };
}

/** 内部APIへ送る1件。kurashio の `InternalIslandItem` と同じ形（snake_case・余計な項目は422）。 */
export interface IslandItemPayload {
  idempotency_key: string;
  kind: string;
  name: string;
  date?: string;
  art: string[];
  afloat: boolean;
}

export type IslandFailureKind =
  | "unauthorized"
  /** kurashio が内部APIを持たないバージョン（kurashio#956 が未リリース） */
  | "unsupported"
  /** kurashio 側でトークンが未設定（503） */
  | "not_configured"
  /** kurashio の検証で弾かれた（422） */
  | "invalid"
  | "failed"
  /** 足せたかどうか分からない。同じキーで送り直せば二重にはならない */
  | "unknown";

export type IslandFailure = { ok: false; kind: IslandFailureKind; reason: string };

/** `filled` は絵の無い飾り（立て札）に絵を埋めた結果。`id` が null の duplicate は、消した飾りのキー。 */
export type IslandOutcome = { ok: true; status: "created" | "duplicate" | "filled"; id: string | null };

/** pydantic の422（配列）は、項目名と理由だけを拾う。入力値は返さない。 */
function describeInvalid(detail: unknown): string {
  if (typeof detail === "string") return detail;
  const lines: string[] = [];
  for (const raw of Array.isArray(detail) ? detail : []) {
    const item = (raw ?? {}) as { loc?: unknown; msg?: unknown };
    const loc = Array.isArray(item.loc) ? item.loc.filter((part) => part !== "body").join(".") : "";
    if (typeof item.msg === "string") lines.push(loc ? `${loc}: ${item.msg}` : item.msg);
  }
  return lines.length ? lines.join(" / ") : "入力が kurashio の検証で弾かれました";
}

async function classifyResponse(res: Response): Promise<IslandFailure> {
  if (res.status === 401) return { ok: false, kind: "unauthorized", reason: "HTTP 401（トークンが kurashio 側と一致しない）" };
  if (res.status === 503) return { ok: false, kind: "not_configured", reason: "HTTP 503（kurashio 側でトークンが未設定）" };
  if (res.status === 404) {
    return { ok: false, kind: "unsupported", reason: "HTTP 404（kurashio が飾りの内部APIを持たないバージョン。guchi-apps/kurashio#956）" };
  }
  if (res.status === 422) return { ok: false, kind: "invalid", reason: describeInvalid(await readDetail(res)) };
  if (res.status >= 500) return { ok: false, kind: "unknown", reason: `HTTP ${res.status}。足せたかどうかは分かりません` };
  return { ok: false, kind: "failed", reason: `HTTP ${res.status}` };
}

export async function addIslandItem(
  config: IslandConfig,
  payload: IslandItemPayload,
  fetchImpl: FetchImpl = fetch,
): Promise<IslandOutcome | IslandFailure> {
  try {
    const res = await fetchImpl(`${config.baseUrl}/api/internal/island-items`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.token}`, accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(ISLAND_WRITE_TIMEOUT_MS),
    });
    if (!res.ok) return classifyResponse(res);
    const body = (await res.json()) as { status?: unknown; id?: unknown };
    const { status } = body;
    if (status !== "created" && status !== "duplicate" && status !== "filled") {
      return { ok: false, kind: "unknown", reason: "kurashio が想定外の結果を返しました。足せたかどうかは分かりません" };
    }
    return { ok: true, status, id: typeof body.id === "string" ? body.id : null };
  } catch (cause) {
    // 通信の失敗の分類は月次請求の登録と同じ（`failed` か `unknown` しか返さない）。
    const failure = classifyThrown(cause, ISLAND_WRITE_TIMEOUT_MS, true);
    return { ok: false, kind: failure.kind === "unknown" ? "unknown" : "failed", reason: failure.reason };
  }
}
