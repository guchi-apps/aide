import { readDaySpanConfig, TIMEOUT_MS, type DaySpanConfig } from "./index.ts";
import { isRealDate, readDaySpanWriteConfig } from "./write.ts";

/**
 * YoteiFlow（DaySpan）の活動記録の確認・開始・停止・修正（aide#939、起点: yoteiflow#1792）。
 *
 * 正本は dayspan の docs/internal-api.md「`/api/internal/activities/*`」。
 *
 * - 読み取りは `DAYSPAN_INTERNAL_API_KEY`、書き込みは予定の書込鍵
 *   `DAYSPAN_INTERNAL_EVENTS_API_KEY`（YoteiFlowの契約。新しい秘密値は無い）。
 *   MCP側の権限分離はOAuth scope `activity:read` / `activity:write` が担う
 * - 入力の時刻はYoteiFlowの設定タイムゾーンの壁時計 `YYYY-MM-DDTHH:mm`。**ここで変換しない**
 * - 対象ユーザーは `AIDE_DAYSPAN_TARGET_EMAIL` 固定。引数には持たない
 * - 項目名は利用者の行動そのものなので**ログに出さない**。ここでは何もログへ出力しない
 */

const LOCAL_DATE_TIME = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d$/;
const RECORD_ID = /^[A-Za-z0-9_-]+$/;
/** YoteiFlow側は印字可能ASCII 1〜191文字。短いキーは別の操作と衝突するので下限は移動と同じ8にする。 */
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{8,191}$/;

export type ActivityFailureKind =
  | "unauthorized"
  | "invalid"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "in_progress"
  | "unavailable"
  | "failed"
  | "result_unknown";

export type ActivityApiResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; kind: ActivityFailureKind; reason: string; body?: Record<string, unknown> };

export type ActivityOutcome = ActivityApiResult | "unconfigured";

type Normalized<T> = { input: T } | { error: string };

export interface ListRecordsInput {
  from?: string;
  to?: string;
}

export interface StartActivityInput {
  title?: string;
  presetId?: string;
  startedAt?: string;
  /** 直前の確認で得た記録中の状態。何も記録していなければ両方 null（省略は不可）。 */
  expectedTitle: string | null;
  expectedStartedAt: string | null;
  /** 本文ではなく `Idempotency-Key` ヘッダーで送る。 */
  idempotencyKey: string;
}

/** 直前の確認で得た記録中の項目。食い違えばYoteiFlowが何も変えず409にする。 */
interface ExpectedRunning {
  expectedTitle: string;
  expectedStartedAt: string;
}

export interface StopActivityInput extends ExpectedRunning {
  endedAt?: string;
}

export interface UpdateRunningInput extends ExpectedRunning {
  startedAt: string;
}

export interface UpdateRecordInput {
  recordId: string;
  calendarId: string;
  expectedTitle: string;
  title?: string;
  start?: string;
  end?: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 省略なら undefined。指定されていて形が違えばエラー。 */
function localTime(raw: Record<string, unknown>, name: string): { value?: string } | { error: string } {
  const value = raw[name];
  if (value === undefined) return {};
  const match = typeof value === "string" ? LOCAL_DATE_TIME.exec(value) : null;
  if (!match || !isRealDate(match[1]!)) {
    return {
      error: `${name} は YYYY-MM-DDTHH:mm（YoteiFlowの設定タイムゾーンの時刻。秒・オフセットは付けない）で指定してください`,
    };
  }
  return { value: value as string };
}

function expectedRunning(raw: Record<string, unknown>): Normalized<ExpectedRunning> {
  const expectedTitle = text(raw["expectedTitle"]);
  // `get_activity_status` が返した `running.startedAt` をそのまま返す。形を作り直さない。
  const expectedStartedAt = text(raw["expectedStartedAt"]);
  if (!expectedTitle || !expectedStartedAt || Number.isNaN(Date.parse(expectedStartedAt))) {
    return {
      error:
        "expectedTitle と expectedStartedAt が必要です（直前の get_activity_status が返した running.title と running.startedAt をそのまま指定してください）",
    };
  }
  return { input: { expectedTitle, expectedStartedAt } };
}

export function normalizeListRecordsInput(raw: Record<string, unknown>): Normalized<ListRecordsInput> {
  const input: ListRecordsInput = {};
  for (const name of ["from", "to"] as const) {
    const value = raw[name];
    if (value === undefined) continue;
    if (typeof value !== "string" || !isRealDate(value)) {
      return { error: `${name} は YYYY-MM-DD 形式の実在する日付で指定してください` };
    }
    input[name] = value;
  }
  if (input.from && input.to && input.to < input.from) return { error: "to は from 以降の日付にしてください" };
  return { input };
}

export function normalizeStartInput(raw: Record<string, unknown>): Normalized<StartActivityInput> {
  const title = text(raw["title"]);
  const presetId = text(raw["presetId"]);
  if (!title === !presetId) return { error: "title と presetId のどちらか一方を指定してください" };
  const startedAt = localTime(raw, "startedAt");
  if ("error" in startedAt) return startedAt;

  // 前提の状態とキーは**AIDEで補わない**。再送のたびに読み直す・作り直すと、停止後に届いた再送で記録が再開する。
  const idle = raw["expectedTitle"] === null && raw["expectedStartedAt"] === null;
  let expected: Pick<StartActivityInput, "expectedTitle" | "expectedStartedAt"> = {
    expectedTitle: null,
    expectedStartedAt: null,
  };
  if (!idle) {
    const running = expectedRunning(raw);
    if ("error" in running) {
      return { error: `${running.error}。何も記録していなければ両方に null を指定してください` };
    }
    expected = running.input;
  }
  const idempotencyKey = raw["idempotencyKey"];
  if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
    return { error: "idempotencyKey が必要です（空白を含まない印字可能ASCIIの8〜191文字。同じ操作の再試行では同じ値を使う）" };
  }
  return {
    input: {
      ...(title ? { title } : { presetId }),
      ...(startedAt.value ? { startedAt: startedAt.value } : {}),
      ...expected,
      idempotencyKey,
    },
  };
}

export function normalizeStopInput(raw: Record<string, unknown>): Normalized<StopActivityInput> {
  const expected = expectedRunning(raw);
  if ("error" in expected) return expected;
  const endedAt = localTime(raw, "endedAt");
  if ("error" in endedAt) return endedAt;
  return { input: { ...expected.input, ...(endedAt.value ? { endedAt: endedAt.value } : {}) } };
}

export function normalizeUpdateRunningInput(raw: Record<string, unknown>): Normalized<UpdateRunningInput> {
  const expected = expectedRunning(raw);
  if ("error" in expected) return expected;
  const startedAt = localTime(raw, "startedAt");
  if ("error" in startedAt) return startedAt;
  if (!startedAt.value) return { error: "startedAt（新しい開始時刻）が必要です" };
  return { input: { ...expected.input, startedAt: startedAt.value } };
}

export function normalizeUpdateRecordInput(raw: Record<string, unknown>): Normalized<UpdateRecordInput> {
  const recordId = text(raw["recordId"]);
  if (!recordId || !RECORD_ID.test(recordId)) {
    return { error: "recordId が必要です（list_activity_records が返した記録の id をそのまま指定してください）" };
  }
  const calendarId = text(raw["calendarId"]);
  if (!calendarId) {
    return { error: "calendarId が必要です（list_activity_records が返した記録の calendarId をそのまま指定してください）" };
  }
  // 項目名が空の記録もありうるので、空文字は受ける。
  if (typeof raw["expectedTitle"] !== "string") {
    return { error: "expectedTitle が必要です（直す記録の現在の項目名をそのまま指定してください）" };
  }

  const input: UpdateRecordInput = { recordId, calendarId, expectedTitle: raw["expectedTitle"].trim() };
  if (raw["title"] !== undefined) {
    const title = text(raw["title"]);
    if (!title) return { error: "title は空にできません（変えないなら省いてください）" };
    input.title = title;
  }
  for (const name of ["start", "end"] as const) {
    const time = localTime(raw, name);
    if ("error" in time) return time;
    if (time.value) input[name] = time.value;
  }
  if (input.title === undefined && input.start === undefined && input.end === undefined) {
    return { error: "変える項目（title・start・end）を1つ以上指定してください" };
  }
  return { input };
}

function classify(status: number, body: Record<string, unknown> | null, write: boolean): ActivityFailureKind {
  if (status === 401) return "unauthorized";
  if (status === 503) return "unavailable";
  if (status === 400) return "invalid";
  if (status === 403) return "forbidden";
  // 本文の無い404は、内部APIがまだ無い版のYoteiFlow。
  if (status === 404) return body ? "not_found" : "unavailable";
  // 同じキーの要求がまだ実行中。変わったかもしれないので conflict と分ける。
  if (status === 409) return body?.["error"] === "operation_in_progress" ? "in_progress" : "conflict";
  // 5xx・想定外は、書き込みなら保存されたか分からない。
  return write ? "result_unknown" : "failed";
}

async function call(
  config: DaySpanConfig,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: object,
  headers?: Record<string, string>,
): Promise<ActivityApiResult> {
  const write = method !== "GET";
  try {
    const res = await fetch(`${config.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.token}`,
        "x-target-email": config.targetEmail,
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const parsed: unknown = await res.json().catch(() => null);
    const payload = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    if (res.ok) {
      return payload
        ? { ok: true, body: payload }
        : { ok: false, kind: write ? "result_unknown" : "failed", reason: "応答を読み取れなかった" };
    }
    return {
      ok: false,
      kind: classify(res.status, payload, write),
      reason: `HTTP ${res.status}`,
      ...(payload ? { body: payload } : {}),
    };
  } catch (cause) {
    const reason =
      cause instanceof Error && cause.name === "TimeoutError"
        ? `${TIMEOUT_MS}ms 以内に応答しなかった`
        : "接続できなかった";
    return { ok: false, kind: write ? "result_unknown" : "failed", reason };
  }
}

async function read(path: string): Promise<ActivityOutcome> {
  const config = await readDaySpanConfig();
  return config ? call(config, "GET", path) : "unconfigured";
}

async function write(
  method: "POST" | "PATCH",
  path: string,
  body: object,
  headers?: Record<string, string>,
): Promise<ActivityOutcome> {
  const config = await readDaySpanWriteConfig();
  return config ? call(config, method, path, body, headers) : "unconfigured";
}

export function getActivityState(): Promise<ActivityOutcome> {
  return read("/api/internal/activities");
}

export function listActivityRecords(input: ListRecordsInput): Promise<ActivityOutcome> {
  const query = new URLSearchParams({ ...input }).toString();
  return read(`/api/internal/activities/records${query ? `?${query}` : ""}`);
}

export function startActivity(input: StartActivityInput): Promise<ActivityOutcome> {
  const { idempotencyKey, ...body } = input;
  return write("POST", "/api/internal/activities/start", body, { "idempotency-key": idempotencyKey });
}

export function stopActivity(input: StopActivityInput): Promise<ActivityOutcome> {
  return write("POST", "/api/internal/activities/stop", input);
}

export function updateRunningActivity(input: UpdateRunningInput): Promise<ActivityOutcome> {
  return write("PATCH", "/api/internal/activities/running", input);
}

export function updateActivityRecord(input: UpdateRecordInput): Promise<ActivityOutcome> {
  const { recordId, ...body } = input;
  return write("PATCH", `/api/internal/activities/records/${encodeURIComponent(recordId)}`, body);
}
