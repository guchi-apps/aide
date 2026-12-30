import {
  getTravel,
  normalizeTravelNoteInput,
  writeTravelNote,
  type TravelApiResult,
  type TravelFailureKind,
} from "../../core/connectors/dayspan/travels.ts";
import {
  getDaySpanEventNote,
  normalizeEventNoteInput,
  readDaySpanWriteConfig,
  writeDaySpanEventNote,
} from "../../core/connectors/dayspan/write.ts";
import { EVENTS_WRITE_SCOPE } from "../../auth/oauth.ts";
import type { Tool, ToolResult } from "../types.ts";

/**
 * 予定・移動のメモの読み書き（aide#974）。座席番号などの予約情報を残すための口。
 *
 * **追記と置き換えを別の道具にしている。** 利用側（Morrowのチャット）は道具の名前で
 * 「自動で実行する」か「確認を挟む」かを分けるため、1本の引数では分けられない。
 * 置き換え・消去は打ち直しの難しい内容を消すので、確認を挟む側に置く。
 *
 * 移動のメモを読むのは `get_travel`。メモは予約番号などを含むためログへ出さない。
 */
type Mode = "append" | "replace";

function json(payload: unknown): ToolResult {
  // 状態は isError にしない（同じ内容の再試行で追記が二重になるのを避ける）。
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false };
}

const EVENT_UNCONFIGURED = {
  ok: false,
  reason: "未設定（AIDE_DAYSPAN_WRITE_TOKEN が無いため、DaySpanへは何も送っていません）",
};

const TRAVEL_UNCONFIGURED = {
  ok: false,
  reason: "未設定（YoteiFlowの鍵または AIDE_DAYSPAN_TARGET_EMAIL が無いため、何も送っていません）",
};

const RESULT_UNKNOWN_EVENT =
  "**保存されたか不明です。** そのまま呼び直さず、get_event_note で今のメモを読んで、入っていないときだけ呼び直してください。";
const RESULT_UNKNOWN_TRAVEL =
  "**保存されたか不明です。** そのまま呼び直さず、get_travel で今のメモを読んで、入っていないときだけ呼び直してください。";

const TRAVEL_NEXT: Partial<Record<TravelFailureKind, string>> = {
  unauthorized: "認証が拒否されました。何も変えていません。鍵の設定を確認してください。",
  invalid: "入力が拒否されました（何も変えていません）。note_too_long なら内容を短くしてください。",
  not_found: "該当の移動がありません。list_events の travels の id を確かめてください。",
  conflict: "同時の書き換えがありました（何も変えていません）。get_travel で読み直してから呼び直してください。",
  result_unknown: RESULT_UNKNOWN_TRAVEL,
};

const EVENT_TARGET = {
  eventId: { type: "string", description: "予定の id（list_events の events[].id）。" },
  calendarId: { type: "string", description: "その予定のあるカレンダーID（list_events の events[].calendarId）。" },
};
const TRAVEL_ID = { type: "string", description: "移動の id（list_events の travels[].id）。" };
const DRY_RUN = { type: "boolean", description: "**変更せずに、何を送るかだけを返す。**" };

const COMMON =
  "**書き込みを伴うツール。** 利用者に頼まれたときだけ呼ぶ。対象は list_events が返した値で指す（推測しない）。" +
  "予約番号などを含むので、応答の内容を必要以上に再掲しない。内容があやふやなときは dryRun: true。";

const APPEND_NOTE =
  "今のメモは残り、末尾へ改行して足す。**再送すると2回足される**ので、結果が分からないときは読み直してから。" +
  "応答の previousNote が直前の内容（戻すときは置き換えの道具を使う）。";

const REPLACE_NOTE =
  "**メモ全体が置き換わり、空文字なら消える。呼ぶ前に今の内容を読み、消える行を利用者へ示して確認を取ること。**" +
  "書き足すだけなら追記の道具を使う。応答の previousNote が直前の内容。";

function eventWriteTool(mode: Mode): Tool {
  const name = `${mode}_event_note`;
  return {
    name,
    requiredScopes: [EVENTS_WRITE_SCOPE],
    description:
      (mode === "append" ? "予定のメモ（説明欄）へ追記する。" : "予定のメモ（説明欄）を置き換える・消す。") +
      COMMON +
      (mode === "append" ? APPEND_NOTE : REPLACE_NOTE + "今の内容は get_event_note で全文を読む（list_events は300字で切れる）。") +
      "繰り返しの元の予定と、複数日の終日予定は変更できない。",
    inputSchema: {
      type: "object",
      properties: {
        ...EVENT_TARGET,
        text: {
          type: "string",
          description: mode === "append" ? "追記する内容。" : "置き換え後のメモ全体。空文字で消す。",
        },
        dryRun: DRY_RUN,
      },
      required: ["eventId", "calendarId", "text"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const config = await readDaySpanWriteConfig();
      if (!config) return json(EVENT_UNCONFIGURED);
      const normalized = normalizeEventNoteInput(args, mode);
      if ("error" in normalized) return json({ ok: false, kind: "invalid", reason: normalized.error });
      if (args["dryRun"] === true) return json({ ok: true, dryRun: true, mode, wouldWrite: normalized.input });

      const outcome = await writeDaySpanEventNote(config, { ...normalized.input, mode });
      if (!outcome.ok) {
        return json({
          ok: false,
          kind: outcome.kind,
          reason: outcome.reason,
          ...(outcome.outcomeUnknown ? { executed: "unknown", next: RESULT_UNKNOWN_EVENT } : {}),
        });
      }
      return json({ ok: true, id: outcome.id, note: outcome.description, previousNote: outcome.previousDescription });
    },
  };
}

function travelWriteTool(mode: Mode): Tool {
  return {
    name: `${mode}_travel_note`,
    requiredScopes: ["travel:write"],
    description:
      (mode === "append" ? "YoteiFlowの移動のメモへ追記する。" : "YoteiFlowの移動のメモを置き換える・消す。") +
      COMMON +
      (mode === "append" ? APPEND_NOTE : REPLACE_NOTE + "今の内容は get_travel で読む。") +
      "座席番号・便名などを残すのに使う。上限は2000字。日時や区間など、メモ以外は変えない。",
    inputSchema: {
      type: "object",
      properties: {
        travelId: TRAVEL_ID,
        text: {
          type: "string",
          description: mode === "append" ? "追記する内容。" : "置き換え後のメモ全体。空文字で消す。",
        },
        dryRun: DRY_RUN,
      },
      required: ["travelId", "text"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const normalized = normalizeTravelNoteInput(args, mode);
      if ("error" in normalized) return json({ ok: false, kind: "invalid", reason: normalized.error });
      if (args["dryRun"] === true) return json({ ok: true, dryRun: true, mode, wouldWrite: normalized.input });

      const outcome = await writeTravelNote({ ...normalized.input, mode });
      if (outcome === "unconfigured") return json(TRAVEL_UNCONFIGURED);
      if (!outcome.ok) return travelFailure(outcome);
      return json({ ok: true, ...outcome.body });
    },
  };
}

function travelFailure(result: Extract<TravelApiResult, { ok: false }>): ToolResult {
  const error = result.body?.["error"];
  return json({
    ok: false,
    kind: result.kind,
    reason: result.reason,
    ...(typeof error === "string" ? { error } : {}),
    ...(result.kind === "result_unknown" ? { executed: "unknown" } : {}),
    ...(TRAVEL_NEXT[result.kind] ? { next: TRAVEL_NEXT[result.kind] } : {}),
  });
}

export const getEventNoteTool: Tool = {
  name: "get_event_note",
  description:
    "予定1件のメモ（説明欄）を**切り詰めずに**読む読み取りツール。list_events の説明は300字で切れるため、" +
    "全文が要るときや、置き換える前に使う。対象は list_events の events[].id と calendarId で指す。変更はしない。",
  inputSchema: {
    type: "object",
    properties: EVENT_TARGET,
    required: ["eventId", "calendarId"],
    additionalProperties: false,
  },
  handler: async (args) => {
    const config = await readDaySpanWriteConfig();
    if (!config) return json(EVENT_UNCONFIGURED);
    // 対象の指定の検査だけを借りる（本文は無いので空の置き換えとして通す）。
    const normalized = normalizeEventNoteInput({ ...args, text: "" }, "replace");
    if ("error" in normalized) return json({ ok: false, kind: "invalid", reason: normalized.error });

    const outcome = await getDaySpanEventNote(config, normalized.input);
    if (!outcome.ok) return json({ ok: false, kind: outcome.kind, reason: outcome.reason });
    return json({ ok: true, id: outcome.id, title: outcome.title, note: outcome.description });
  },
};

export const appendEventNoteTool = eventWriteTool("append");
export const replaceEventNoteTool = eventWriteTool("replace");
export const appendTravelNoteTool = travelWriteTool("append");
export const replaceTravelNoteTool = travelWriteTool("replace");

export const noteTools: readonly Tool[] = [
  getEventNoteTool,
  appendEventNoteTool,
  replaceEventNoteTool,
  appendTravelNoteTool,
  replaceTravelNoteTool,
];
