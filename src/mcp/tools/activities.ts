import {
  getActivityState,
  listActivityRecords,
  normalizeListRecordsInput,
  normalizeStartInput,
  normalizeStopInput,
  normalizeUpdateRecordInput,
  normalizeUpdateRunningInput,
  startActivity,
  stopActivity,
  updateActivityRecord,
  updateRunningActivity,
  type ActivityFailureKind,
  type ActivityOutcome,
} from "../../core/connectors/dayspan/activities.ts";
import type { Tool, ToolResult } from "../types.ts";

/**
 * YoteiFlowの活動記録の確認・開始・停止・修正（aide#939）。
 *
 * 読み取り（`activity:read`）と書き込み（`activity:write`）はツールもOAuth scopeも別。
 * 取消（予定にせず捨てる）・過去の記録の手入力追加の口は持たない。削除は `delete_event`。
 * 契約の正本は dayspan の docs/internal-api.md。
 */
const ACTIVITY_READ = ["activity:read"] as const;
const ACTIVITY_WRITE = ["activity:write"] as const;

function json(payload: unknown): ToolResult {
  // 状態は isError にしない（同じ内容で作り直す再試行を避ける。他の書込ツールと同じ）。
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false };
}

const NOT_CONFIGURED = {
  ok: false,
  reason: "未設定（YoteiFlowの鍵または AIDE_DAYSPAN_TARGET_EMAIL が無いため、何も送っていません）",
};

const NEXT: Record<ActivityFailureKind, string> = {
  unauthorized: "認証が拒否されました。何も変えていません。鍵の設定を確認してください（再送しても同じです）。",
  invalid: "入力が拒否されました。何も変えていません。内容を直して呼び直してください。",
  forbidden: "対象は変更できません（活動記録の保存先の予定ではない等）。何も変えていません。",
  not_found:
    "対象がありません（記録中でない・指定の項目や記録が無い）。何も変えていません。get_activity_status か list_activity_records で確かめてください。",
  conflict:
    "現在の状態が指定と違うため、何も変えていません。get_activity_status か list_activity_records で読み直し、利用者に確認してから呼び直してください。",
  in_progress:
    "**同じ idempotencyKey の要求が実行中です。記録が変わる可能性があります。** 数秒待ってから、同じ idempotencyKey・同じ内容で呼び直してください（新しいキーは使わない）。",
  unavailable: "YoteiFlow側が活動記録APIを受け付けていません。何も変えていません。時間を置いて再試行してください。",
  failed: "取得できませんでした。時間を置いて再試行してください。",
  result_unknown:
    "**反映されたか不明です。** すぐに再送せず、get_activity_status と list_activity_records で現在の状態を確かめてください。",
};

/** 開始だけは冪等キーを持つので、再試行の案内が他の書き込みと違う。 */
function startFailureNext(kind: ActivityFailureKind, body: Record<string, unknown>): string | undefined {
  // 途中で止まった開始の再送。YoteiFlowは実行し直さないので、同じキーは何度送っても同じ応答になる（#949）。
  if (kind === "result_unknown" && body["reconciliationRequired"] === true) {
    return "**反映されたか不明で、YoteiFlowは実行し直していません。同じ idempotencyKey で呼び直さないでください**（何度送っても同じ結果です）。get_activity_status で記録中の状態を確かめて利用者に伝え、改めて始める場合は利用者に確認してから、**新しい idempotencyKey** と、そのとき読んだ running.title・running.startedAt を expectedTitle・expectedStartedAt に渡して呼んでください（running が null なら両方 null）。";
  }
  if (kind === "result_unknown") {
    return "**反映されたか不明です。** get_activity_status と list_activity_records で現在の状態を確かめてください。再試行するときは、**同じ idempotencyKey と、最初と同じ引数（expectedTitle・expectedStartedAt も読み直した値に差し替えない）**で呼びます。新しいキーで呼び直さないでください。";
  }
  if (body["error"] === "idempotency_key_reused") {
    return "同じ idempotencyKey が違う内容で使われたため、この呼び出しでは何も変えていません。同じ操作の再試行なら最初と同じ引数で、別の操作なら get_activity_status で確かめてから新しいキーで呼んでください。";
  }
  if (body["error"] === "record_changed") {
    const saved = body["saved"]
      ? "**前の記録は予定として保存されました（saved がその時間帯）が、新しい記録は開始していません。** 保存されたことを利用者に伝えてください。"
      : "記録中の状態が指定と違うため、開始していません。";
    return `${saved}get_activity_status で読み直し、利用者に確認してから、始めるなら新しい idempotencyKey で呼んでください（同じキーは同じ結果を返すだけです）。`;
  }
  return undefined;
}

function respond(
  outcome: ActivityOutcome,
  next?: string,
  failureNext?: typeof startFailureNext,
): ToolResult {
  if (outcome === "unconfigured") return json(NOT_CONFIGURED);
  if (outcome.ok) return json({ ok: true, ...outcome.body, ...(next ? { next } : {}) });
  const body = outcome.body ?? {};
  const pick = [
    "error",
    "message",
    "currentTitle",
    "running",
    "saved",
    "replayed",
    "retryAfterSeconds",
    "retryWithSameKey",
    "reconciliationRequired",
  ];
  return json({
    ok: false,
    kind: outcome.kind,
    reason: outcome.reason,
    ...Object.fromEntries(pick.filter((k) => k in body).map((k) => [k, body[k]])),
    ...(outcome.kind === "result_unknown" || outcome.kind === "in_progress" ? { executed: "unknown" } : {}),
    next: failureNext?.(outcome.kind, body) ?? NEXT[outcome.kind],
  });
}

const AFTER_WRITE = "変更後の状態は get_activity_status か list_activity_records で確かめられます。";
const REPLAYED =
  "replayed: true は、同じ idempotencyKey の最初の実行結果を返したもので、今回は何も実行していません。running はその時点のものなので、今の状態は get_activity_status で確かめてください。";

/** 検査 → dryRun → 実行の順は書き込み4本で共通。 */
async function runWrite<T>(
  args: Record<string, unknown>,
  normalized: { input: T } | { error: string },
  send: (input: T) => Promise<ActivityOutcome>,
  failureNext?: typeof startFailureNext,
): Promise<ToolResult> {
  if ("error" in normalized) return json({ ok: false, kind: "invalid", reason: normalized.error });
  if (args["dryRun"] === true) {
    return json({
      ok: true,
      dryRun: true,
      wouldSend: normalized.input,
      note: "何も変えていません（形式検査のみ。現在の記録との照合は実行時に行います）。",
    });
  }
  const outcome = await send(normalized.input);
  const replayed = outcome !== "unconfigured" && outcome.ok && outcome.body["replayed"] === true;
  return respond(outcome, replayed ? REPLAYED : AFTER_WRITE, failureNext);
}

const TIME_NOTE = "YoteiFlowの設定タイムゾーンの時刻 YYYY-MM-DDTHH:mm（秒・オフセットは付けない）";
const DRY_RUN = { type: "boolean", description: "**変更せず**、検査して送る内容だけ返す。" };
const EXPECTED_PROPERTIES = {
  expectedTitle: { type: "string", description: "直前の get_activity_status の running.title。" },
  expectedStartedAt: { type: "string", description: "直前の get_activity_status の running.startedAt をそのまま。" },
};

export const activityStatusTool: Tool = {
  name: "get_activity_status",
  requiredScopes: ACTIVITY_READ,
  description:
    "YoteiFlowの活動記録の「いま」を返す読み取りツール。記録中の項目（running: title・startedAt・startedAtLocal。無ければ null）、" +
    "登録済みの項目（presets: id・name）、過去の記録を扱えるか（recordsAvailable）。「いま何を記録している？」に使う。" +
    "stop_activity・update_running_activity の前には必ずこれで読み直す。過去の記録は list_activity_records。",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => respond(await getActivityState()),
};

export const activityRecordsTool: Tool = {
  name: "list_activity_records",
  requiredScopes: ACTIVITY_READ,
  description:
    "YoteiFlowの過去の活動記録（実際にした行動の記録）を期間で一覧する読み取りツール。" +
    "各記録の id・calendarId・title・startLocal・endLocal・minutes を返す。省略時は今日までの7日、最大31日。" +
    "記録中の項目は含まない（get_activity_status）。これから先の予定は list_events。" +
    "記録を直すときは、ここで得た id・calendarId・title を update_activity_record に渡す。",
  inputSchema: {
    type: "object",
    properties: {
      from: { type: "string", description: "開始日 YYYY-MM-DD（含む）。省略可。" },
      to: { type: "string", description: "終了日 YYYY-MM-DD（含む）。省略時は今日。" },
    },
    additionalProperties: false,
  },
  handler: async (args) => {
    const normalized = normalizeListRecordsInput(args);
    if ("error" in normalized) return json({ ok: false, kind: "invalid", reason: normalized.error });
    return respond(await listActivityRecords(normalized.input));
  },
};

export const startActivityTool: Tool = {
  name: "start_activity",
  requiredScopes: ACTIVITY_WRITE,
  description:
    "YoteiFlowの活動記録を始める。**書き込みを伴うツール。** 利用者が記録の開始・切り替えを明示的に頼んだときだけ呼ぶ。" +
    "**別の項目を記録中なら、そこまでを予定として保存して切り替える**（saved がその時間帯）ので、先に get_activity_status で確かめて伝える。" +
    "**直前の get_activity_status の running.title と running.startedAt をそのまま expectedTitle・expectedStartedAt に渡す（running が null なら両方 null）**。" +
    "idempotencyKey は開始の操作ごとに新しく作り、**同じ操作の再試行では同じキーと同じ引数を使う**。" +
    "同じ項目を記録中なら何もせず status: already_running。項目は title（自由な名前）か presetId（登録済みの項目）の一方。" +
    "dryRun: true なら送らずに内容だけ返す。",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "項目名。presetId とは同時に指定しない。" },
      presetId: { type: "string", description: "get_activity_status の presets[].id。" },
      startedAt: { type: "string", description: `開始時刻。省略時は今。${TIME_NOTE}。` },
      expectedTitle: {
        type: ["string", "null"],
        description: "直前の get_activity_status の running.title。何も記録していなければ null。",
      },
      expectedStartedAt: {
        type: ["string", "null"],
        description: "直前の get_activity_status の running.startedAt をそのまま。何も記録していなければ null。",
      },
      idempotencyKey: {
        type: "string",
        description: "この開始操作を表す一意な値（UUIDなど。8〜191文字、空白なし）。再試行では同じ値を使う。",
      },
      dryRun: DRY_RUN,
    },
    required: ["expectedTitle", "expectedStartedAt", "idempotencyKey"],
    additionalProperties: false,
  },
  handler: (args) => runWrite(args, normalizeStartInput(args), startActivity, startFailureNext),
};

export const stopActivityTool: Tool = {
  name: "stop_activity",
  requiredScopes: ACTIVITY_WRITE,
  description:
    "YoteiFlowの記録中の活動を止め、予定として保存する。**書き込みを伴うツール。** 利用者が停止を明示的に頼んだときだけ呼ぶ。" +
    "**直前に get_activity_status を呼び、running の title と startedAt をそのまま expectedTitle・expectedStartedAt に渡す**" +
    "（食い違えば conflict で何も変えない）。dryRun: true なら送らずに内容だけ返す。",
  inputSchema: {
    type: "object",
    properties: {
      ...EXPECTED_PROPERTIES,
      endedAt: { type: "string", description: `終了時刻。省略時は今。${TIME_NOTE}。` },
      dryRun: DRY_RUN,
    },
    required: ["expectedTitle", "expectedStartedAt"],
    additionalProperties: false,
  },
  handler: (args) => runWrite(args, normalizeStopInput(args), stopActivity),
};

export const updateRunningActivityTool: Tool = {
  name: "update_running_activity",
  requiredScopes: ACTIVITY_WRITE,
  description:
    "YoteiFlowの**記録中**の活動の開始時刻を直す。**書き込みを伴うツール。** 利用者が明示的に頼み、新しい時刻を復唱で確認してから呼ぶ。" +
    "**直前に get_activity_status を呼び、running の title と startedAt をそのまま expectedTitle・expectedStartedAt に渡す**。" +
    "終了済みの記録は update_activity_record。dryRun: true なら送らずに内容だけ返す。",
  inputSchema: {
    type: "object",
    properties: {
      startedAt: { type: "string", description: `新しい開始時刻。${TIME_NOTE}。` },
      ...EXPECTED_PROPERTIES,
      dryRun: DRY_RUN,
    },
    required: ["startedAt", "expectedTitle", "expectedStartedAt"],
    additionalProperties: false,
  },
  handler: (args) => runWrite(args, normalizeUpdateRunningInput(args), updateRunningActivity),
};

export const updateActivityRecordTool: Tool = {
  name: "update_activity_record",
  requiredScopes: ACTIVITY_WRITE,
  description:
    "YoteiFlowの過去の活動記録1件の項目名・開始・終了を直す。**書き込みを伴うツール。** 送った項目だけが変わる。" +
    "list_activity_records で対象を確かめ、変更内容を復唱して利用者の確認を取ってから呼ぶ。" +
    "recordId・calendarId・expectedTitle（現在の項目名）は一覧の値をそのまま渡す（項目名が違えば何も変えない）。" +
    "記録中の開始時刻は update_running_activity、記録の削除は delete_event。dryRun: true なら送らずに内容だけ返す。",
  inputSchema: {
    type: "object",
    properties: {
      recordId: { type: "string", description: "list_activity_records の records[].id。" },
      calendarId: { type: "string", description: "同じ記録の calendarId。" },
      expectedTitle: { type: "string", description: "同じ記録の現在の title。" },
      title: { type: "string", description: "新しい項目名。" },
      start: { type: "string", description: `新しい開始時刻。${TIME_NOTE}。` },
      end: { type: "string", description: `新しい終了時刻。${TIME_NOTE}。` },
      dryRun: DRY_RUN,
    },
    required: ["recordId", "calendarId", "expectedTitle"],
    additionalProperties: false,
  },
  handler: (args) => runWrite(args, normalizeUpdateRecordInput(args), updateActivityRecord),
};

export const activityTools: readonly Tool[] = [
  activityStatusTool,
  activityRecordsTool,
  startActivityTool,
  stopActivityTool,
  updateRunningActivityTool,
  updateActivityRecordTool,
];
