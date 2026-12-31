import type { IncomingMessage, ServerResponse } from "node:http";
import { clientKey, FAILURE_DELAY_MS, lockedFor, recordFailure, recordSuccess } from "../auth/ratelimit.ts";
import {
  GmailInbox,
  loadGmailInboxCredentials,
  MAIL_ACTIONS,
  MAX_BATCH,
  type GmailFailureKind,
  type GmailInboxDeps,
  type GmailResult,
  type ListQuery,
  type MailAction,
  type MailInbox,
} from "../core/connectors/gmail-inbox/client.ts";
import { ImapInbox, loadImapCredentials, type ImapInboxDeps } from "../core/connectors/imap-inbox/client.ts";
import { isAttachmentId, isRfcMessageId } from "../core/connectors/gmail-inbox/message.ts";
import { getSharedToken } from "../core/connectors/issue-deck/shared-tokens.ts";
import { CROSS_ACCOUNT_REASON, loadExtraMailAccounts, MultiMailInbox, type ExtraMailAccount } from "../core/connectors/mail-accounts.ts";
import { isOrderMail, ORDER_MAIL_SENDERS } from "../core/connectors/order-mail/index.ts";
import { bearerToken, secretMatches } from "./secret.ts";

/**
 * Morrow（`guchi-apps/morrow`）向けのメール読み取り・整理API（#795）。
 *
 * メール画面と「必要なメールのお知らせ」はMorrowへ移すが、**Gmail/IMAPの資格情報と取得処理は
 * AIDEに残す**（資格情報を1か所に閉じ込めるため。画像メール #230 と同じ考え方）。Morrowの**サーバー**が
 * ここを叩き、画面の描画・通知の要否判定はMorrow側で行う。取得元（Gmail / IMAP）は
 * `selectMailSource()`・`connectMailbox()` を通す。
 *
 * - `GET  /api/mail/messages?view=&label=&q=&page=&since=` — 一覧（1ページ分）。`since`（UNIX時刻・ミリ秒）を
 *   付けると、そのページのうち受信がそれ以降のものだけを返す（新着の確認用。ページをまたいでは探さない）
 * - `GET  /api/mail/messages/<id>` — 本文1件。`?rfcMessageId=<Message-ID>` を付けると、`<id>` で引けない
 *   （フォルダを移した）ときに同じアカウントを探し直し、今のIDで返す（#967。値はログに出さない）
 * - `GET  /api/mail/messages/<id>/attachments/<attachmentId>` — 添付1件の中身（base64。25MB超は413 `too_large`。#867）
 * - `POST /api/mail/actions` — `{ "action": "...", "ids": ["..."], "labelId": "..." }`。持つ操作は
 *   **元に戻せるものだけ**（既読/未読・アーカイブ・受信トレイへ戻す・スター・ラベル・ゴミ箱の出し入れ）
 * - `POST /api/mail/archive` — `{ "messageId": "...", "owner": "..." }`。**YoteiFlow専用**（#942）。持つ操作は
 *   アーカイブだけで、認証は別の共有トークン `YOTEIFLOW_MAIL_ARCHIVE_TOKEN`。`owner` が持ち主と違えば403
 * - `GET  /api/mail/orders?since=YYYY-MM-DD` — **Asset Manager向け**（#1213）。Amazon・楽天市場の注文確認メール
 *   だけを本文つきで返す読み取り専用の口。認証は別の共有トークン `AIDE_ORDER_MAIL_TOKEN`
 *
 * **一覧は一部のアカウントが読めなくても200で返すが、`partial: true` と `failedAccounts`（アカウント名）を載せる。**
 * `partial` のとき `messages` には欠落がある。Morrowは巡回の成功記録（既読位置など）を進めず、次回に再取得する。
 * 複数アカウントの構成では `accounts: [{ key, name, failed }]`（メインを含む全件）も載せる（#821）。
 *
 * **応答には持ち主のメールアドレス（`owner`）を載せる。** トークンが表すのは「Morrowのサーバー」で利用者ではない
 * ため、ログイン中の人がメールボックスの持ち主本人かどうかの照合はMorrow側が `owner` で行う。
 *
 * 認証は専用の共有シークレット `AIDE_MAIL_API_TOKEN`（issue-deckの共有トークン。取れなければ環境変数）。
 * 他の口のトークンとは共用しない。未設定なら503で閉じる。**本文・件名・差出人はログに出さない。**
 * MCPには読み取り専用の2本（`search_mail`・`get_mail`。#905）だけを出し、整理・送信は出さない
 * （README「Gmailを載せていない理由」。同じ `connectMailbox()` を使う）。
 */

// ---- 取得元・一覧の条件（旧メール画面 `src/web/mail.ts` から移した。画面は #798 で廃止） ----

/** 取得元の種類（#782）。 */
export type MailSource = "gmail" | "imap";

/** 取得元の失敗の種類。 */
export type MailFailure = GmailFailureKind;

/** 一覧のビュー。`labelIds` はGmail APIの `labelIds`（AND条件）にそのまま渡す。 */
interface MailView {
  key: string;
  label: string;
  labelIds: string[];
  includeSpamTrash?: boolean;
}

export const MAIL_VIEWS: readonly MailView[] = [
  { key: "inbox", label: "受信トレイ", labelIds: ["INBOX"] },
  { key: "unread", label: "未読", labelIds: ["INBOX", "UNREAD"] },
  { key: "starred", label: "スター", labelIds: ["STARRED"] },
  { key: "all", label: "すべて", labelIds: [] },
  { key: "trash", label: "ゴミ箱", labelIds: ["TRASH"], includeSpamTrash: true },
];

const DEFAULT_VIEW = MAIL_VIEWS[0]!;

/**
 * メッセージ ID。Gmailは16進、IMAPは `<フォルダ(base64url)>.<UIDVALIDITY>.<UID>`（#782）なので、
 * 英数字・`_`・`-`・`.` の範囲で受ける。
 */
export function isMessageId(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.~-]{1,320}$/.test(value);
}

/** ラベルID（Gmailの `INBOX`・`Label_12` など。IMAPはフォルダを表す `F<base64url>`）。 */
export function isLabelId(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_~-]{1,220}$/.test(value);
}

function isPageToken(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,700}$/.test(value);
}

export interface ListState {
  view: MailView;
  /** ユーザーラベルで絞っているときのラベルID。 */
  labelId: string | null;
  /** 複数アカウントのときに絞っているアカウントの鍵（#794）。null は全アカウント。 */
  account: string | null;
  q: string;
  pageToken: string | null;
}

export function parseListState(params: URLSearchParams): ListState {
  const view = MAIL_VIEWS.find((v) => v.key === params.get("view")) ?? DEFAULT_VIEW;
  const label = params.get("label");
  const q = (params.get("q") ?? "").trim().slice(0, 200);
  const page = params.get("page");
  const acct = params.get("acct");
  return {
    view,
    labelId: isLabelId(label) ? label : null,
    account: acct && /^[a-z0-9]{1,12}$/.test(acct) ? acct : null,
    q,
    pageToken: isPageToken(page) ? page : null,
  };
}

export function toListQuery(state: ListState): ListQuery {
  return {
    labelIds: state.labelId ? [state.labelId] : state.view.labelIds,
    q: state.q,
    pageToken: state.pageToken,
    account: state.account,
    includeSpamTrash: state.labelId ? false : (state.view.includeSpamTrash ?? false),
  };
}

export interface MailDeps extends GmailInboxDeps {
  connect?: (deps: GmailInboxDeps) => Promise<GmailResult<MailInbox>>;
  /** IMAPの取得元の差し替え（テスト用）。 */
  imap?: ImapInboxDeps;
  /** 取得元の指定（テスト用）。省略時は環境変数から決める。 */
  source?: MailSource;
  /** 追加アカウントの指定（テスト用）。省略時は `AIDE_MAIL_ACCOUNTS` から読む（#794）。 */
  extraAccounts?: ExtraMailAccount[];
}

/**
 * 読む取得元を決める（#782）。**1つの環境では1つだけ**。
 * `AIDE_MAIL_SOURCE`（`gmail` / `imap`）で明示でき、省略時はGmailの読み取り用トークンがあればGmail、
 * 無くてIMAPの接続情報があればIMAP、どちらも無ければGmail（未設定として扱う）。
 */
export function selectMailSource(): MailSource {
  const explicit = (process.env["AIDE_MAIL_SOURCE"] ?? "").trim().toLowerCase();
  if (explicit === "gmail" || explicit === "imap") return explicit;
  if (loadGmailInboxCredentials()) return "gmail";
  return loadImapCredentials() ? "imap" : "gmail";
}

async function connectMain(deps: MailDeps): Promise<GmailResult<MailInbox>> {
  if (deps.connect) return deps.connect(deps);
  if ((deps.source ?? selectMailSource()) === "imap") return ImapInbox.connect(deps.imap ?? {});
  return GmailInbox.connect(deps);
}

/** メインの取得元に、追加アカウントがあれば束ねる（#794）。無ければメインだけ。 */
async function connect(deps: MailDeps): Promise<GmailResult<MailInbox>> {
  const main = await connectMain(deps);
  if (!main.ok) return main;
  const extras = deps.extraAccounts ?? loadExtraMailAccounts();
  if (extras.length === 0) return main;
  return MultiMailInbox.connect(main.value, extras, deps.imap ?? {});
}

export function logMailFailure(where: string, kind: MailFailure, reason: string): void {
  // 件名・差出人・本文・IDは出さない。失敗の種類と理由（ステータスコード程度）だけ。
  if (kind !== "unconfigured") console.warn(`[mail] ${where}: ${kind} ${reason}`);
}

/**
 * 取得元へつなぎ、メールボックスの持ち主のメールアドレス（Gmailは `users.getProfile`、IMAPは
 * `AIDE_IMAP_OWNER_EMAIL` など。複数のアカウントを束ねるときはメインのアカウント）を引く。
 * 持ち主との照合は呼び出し元（Morrow）が応答の `owner` で行う。
 */
export async function connectMailbox(
  deps: MailDeps,
): Promise<{ ok: true; inbox: MailInbox; owner: string } | { ok: false; kind: MailFailure }> {
  const inbox = await connect(deps);
  if (!inbox.ok) {
    logMailFailure("connect", inbox.kind, inbox.reason);
    return { ok: false, kind: inbox.kind };
  }
  const profile = await inbox.value.profileEmail();
  if (!profile.ok) {
    logMailFailure("profile", profile.kind, profile.reason);
    return { ok: false, kind: profile.kind };
  }
  return { ok: true, inbox: inbox.value, owner: profile.value.trim().toLowerCase() };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res
    .writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
    .end(JSON.stringify(body));
}

export async function mailApiToken(): Promise<string | null> {
  const shared = await getSharedToken("AIDE_MAIL_API_TOKEN", "aide");
  if (shared) return shared;
  return process.env["AIDE_MAIL_API_TOKEN"] || null;
}

export interface MailApiDeps extends MailDeps {
  token?: () => Promise<string | null>;
  /** 認証失敗時の遅延（テストでは0にする）。 */
  failureDelayMs?: number;
}

/** YoteiFlow専用の口のトークン（#942）。Morrow向けの `AIDE_MAIL_API_TOKEN` とは共用しない。 */
export async function mailArchiveToken(): Promise<string | null> {
  const shared = await getSharedToken("YOTEIFLOW_MAIL_ARCHIVE_TOKEN", "aide");
  if (shared) return shared;
  return process.env["YOTEIFLOW_MAIL_ARCHIVE_TOKEN"] || null;
}

interface MailAuth {
  /** 未設定のときの案内に出すトークン名。 */
  name: string;
  /** 認証失敗の回数を数える単位。口ごとに分ける。 */
  scope: string;
  token: () => Promise<string | null>;
}

const MORROW_AUTH: MailAuth = { name: "AIDE_MAIL_API_TOKEN", scope: "mail-api", token: mailApiToken };
const ARCHIVE_AUTH: MailAuth = { name: "YOTEIFLOW_MAIL_ARCHIVE_TOKEN", scope: "mail-archive", token: mailArchiveToken };

/** Asset Manager向けの注文確認メールの口のトークン（#1213）。ほかの口の鍵とは共用しない。 */
export async function orderMailToken(): Promise<string | null> {
  const shared = await getSharedToken("AIDE_ORDER_MAIL_TOKEN", "aide");
  if (shared) return shared;
  return process.env["AIDE_ORDER_MAIL_TOKEN"] || null;
}

const ORDER_AUTH: MailAuth = { name: "AIDE_ORDER_MAIL_TOKEN", scope: "mail-orders", token: orderMailToken };

async function authorize(
  req: IncomingMessage,
  res: ServerResponse,
  deps: MailApiDeps,
  auth: MailAuth = MORROW_AUTH,
): Promise<boolean> {
  const expected = await (deps.token ?? auth.token)();
  if (!expected) {
    json(res, 503, { ok: false, error: "unconfigured", message: `${auth.name} が未設定のため利用できません` });
    return false;
  }
  const key = `${auth.scope}:${clientKey(req)}`;
  const locked = lockedFor(key);
  if (locked !== null) {
    json(res, 429, { ok: false, error: "locked", message: `試行回数の上限に達しています。${locked}秒後に再試行してください` });
    return false;
  }
  const presented = bearerToken(req);
  if (!presented || !secretMatches(presented, expected)) {
    recordFailure(key);
    console.warn(`[${auth.scope}] 認証失敗: ${req.method} from=${key}`);
    await new Promise((resolve) => setTimeout(resolve, deps.failureDelayMs ?? FAILURE_DELAY_MS));
    json(res, 401, { ok: false, error: "unauthorized", message: "unauthorized" });
    return false;
  }
  recordSuccess(key);
  return true;
}

/** 取得元の失敗を応答へ写す。`not_found` 以外は呼び出し元の誤りではないので5xx。 */
function failure(res: ServerResponse, kind: MailFailure): void {
  const status = kind === "not_found" ? 404 : kind === "unconfigured" ? 503 : kind === "too_large" ? 413 : 502;
  json(res, status, { ok: false, error: kind });
}

/** `/api/mail/messages/<id>` のIDを取り出す。形が違えば null。 */
export function messageIdFromPath(path: string): string | null {
  const match = /^\/api\/mail\/messages\/([^/]+)$/.exec(path);
  if (!match) return null;
  let id: string;
  try {
    id = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  return isMessageId(id) ? id : null;
}

/** `/api/mail/messages/<id>/attachments/<attachmentId>` の2つのIDを取り出す。形が違えば null（#867）。 */
export function attachmentRefFromPath(path: string): { id: string; attachmentId: string } | null {
  const match = /^\/api\/mail\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(path);
  if (!match) return null;
  let id: string;
  let attachmentId: string;
  try {
    id = decodeURIComponent(match[1]!);
    attachmentId = decodeURIComponent(match[2]!);
  } catch {
    return null;
  }
  return isMessageId(id) && isAttachmentId(attachmentId) ? { id, attachmentId } : null;
}

export async function handleMailApiList(req: IncomingMessage, res: ServerResponse, deps: MailApiDeps = {}): Promise<void> {
  if (!(await authorize(req, res, deps))) return;
  const params = new URL(req.url ?? "/", "http://localhost").searchParams;
  const state = parseListState(params);
  const sinceRaw = params.get("since");
  const since = sinceRaw && /^\d{1,15}$/.test(sinceRaw) ? Number(sinceRaw) : null;

  const mailbox = await connectMailbox(deps);
  if (!mailbox.ok) return failure(res, mailbox.kind);
  const [labels, page] = await Promise.all([mailbox.inbox.labels(), mailbox.inbox.list(toListQuery(state))]);
  if (!page.ok) {
    logMailFailure("api:list", page.kind, page.reason);
    return failure(res, page.kind);
  }
  const messages =
    since === null ? page.value.messages : page.value.messages.filter((m) => m.receivedAt !== null && m.receivedAt >= since);
  const failedAccounts = page.value.failedAccounts ?? [];
  json(res, 200, {
    ok: true,
    source: deps.source ?? selectMailSource(),
    owner: mailbox.owner,
    supportsLabels: mailbox.inbox.supportsLabels,
    // 一部のアカウントが読めなかったときは partial: true。欠落があるので、Morrowは巡回の成功記録を進めず再試行する（#801）。
    partial: failedAccounts.length > 0,
    failedAccounts,
    // 複数アカウントの構成のみ。タブの元にできるよう、鍵・名前・今回読めなかったかを返す（#821）。
    ...(page.value.accounts ? { accounts: page.value.accounts } : {}),
    view: state.view.key,
    labels: labels.ok ? labels.value : [],
    messages,
    nextPageToken: page.value.nextPageToken,
    resultSizeEstimate: page.value.resultSizeEstimate,
  });
}

export async function handleMailApiMessage(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: MailApiDeps = {},
): Promise<void> {
  if (!(await authorize(req, res, deps))) return;
  const id = messageIdFromPath(path);
  if (!id) return json(res, 404, { ok: false, error: "not_found" });
  const mailbox = await connectMailbox(deps);
  if (!mailbox.ok) return failure(res, mailbox.kind);
  // 形の違う値は検索に使わず、指定が無いのと同じに扱う（`id` で引けるメールまで失敗させない）。
  const rfcMessageId = new URL(req.url ?? "/", "http://localhost").searchParams.get("rfcMessageId")?.trim();
  const message = await mailbox.inbox.get(id, isRfcMessageId(rfcMessageId) ? rfcMessageId : undefined);
  if (!message.ok) {
    logMailFailure("api:get", message.kind, message.reason);
    return failure(res, message.kind);
  }
  json(res, 200, {
    ok: true,
    source: deps.source ?? selectMailSource(),
    owner: mailbox.owner,
    supportsLabels: mailbox.inbox.supportsLabels,
    message: message.value,
  });
}

/** 添付1件の取り出し（#867）。中身・ファイル名はログに出さない。 */
export async function handleMailApiAttachment(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: MailApiDeps = {},
): Promise<void> {
  if (!(await authorize(req, res, deps))) return;
  const ref = attachmentRefFromPath(path);
  if (!ref) return json(res, 404, { ok: false, error: "not_found" });
  const mailbox = await connectMailbox(deps);
  if (!mailbox.ok) return failure(res, mailbox.kind);
  const attachment = await mailbox.inbox.getAttachment(ref.id, ref.attachmentId);
  if (!attachment.ok) {
    logMailFailure("api:attachment", attachment.kind, attachment.reason);
    return failure(res, attachment.kind);
  }
  const { filename, mimeType, size, data } = attachment.value;
  json(res, 200, {
    ok: true,
    owner: mailbox.owner,
    source: deps.source ?? selectMailSource(),
    filename,
    mimeType,
    size,
    data: data.toString("base64"),
  });
}

/** 操作のリクエスト本文の上限。IDを `MAX_BATCH` 件並べても収まる大きさ。 */
const MAX_ACTION_BYTES = 64 * 1024;

export type ParsedAction = { action: MailAction; ids: string[]; labelId: string | null } | { error: string };

export function parseActionBody(body: unknown): ParsedAction {
  if (typeof body !== "object" || body === null) return { error: "リクエストボディが不正です" };
  const record = body as Record<string, unknown>;
  const action = MAIL_ACTIONS.find((a) => a === record["action"]);
  if (!action) return { error: "action が不正です" };
  const rawIds = record["ids"];
  if (!Array.isArray(rawIds) || rawIds.length === 0) return { error: "ids は1件以上の配列で指定してください" };
  if (rawIds.length > MAX_BATCH) return { error: `ids は ${MAX_BATCH} 件以内で指定してください` };
  if (!rawIds.every((id) => isMessageId(id as string))) return { error: "ids に不正なIDが含まれています" };
  const ids = [...new Set(rawIds as string[])];
  const rawLabel = record["labelId"];
  const labelId = isLabelId(rawLabel as string) ? (rawLabel as string) : null;
  if ((action === "label-add" || action === "label-remove") && !labelId) return { error: "labelId が必要です" };
  return { action, ids, labelId };
}

/** JSON本文を読む。大きすぎる・JSONでないときは応答を返して null。 */
async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<{ body: unknown } | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_ACTION_BYTES) {
      json(res, 413, { ok: false, error: "too_large" });
      return null;
    }
    chunks.push(chunk as Buffer);
  }
  try {
    return { body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
  } catch {
    json(res, 400, { ok: false, error: "invalid_json" });
    return null;
  }
}

export async function handleMailApiAction(req: IncomingMessage, res: ServerResponse, deps: MailApiDeps = {}): Promise<void> {
  if (!(await authorize(req, res, deps))) {
    req.resume();
    return;
  }
  const read = await readJsonBody(req, res);
  if (!read) return;
  const parsed = parseActionBody(read.body);
  if ("error" in parsed) return json(res, 400, { ok: false, error: "invalid_request", message: parsed.error });
  const mailbox = await connectMailbox(deps);
  if (!mailbox.ok) return failure(res, mailbox.kind);
  if (!mailbox.inbox.supportsLabels && (parsed.action === "label-add" || parsed.action === "label-remove")) {
    return json(res, 400, { ok: false, error: "invalid_request", message: "この取得元はラベルを扱えません" });
  }
  const result = await mailbox.inbox.apply(parsed.ids, parsed.action, parsed.labelId);
  if (!result.ok) {
    if (result.reason === CROSS_ACCOUNT_REASON) {
      return json(res, 400, { ok: false, error: "invalid_request", message: result.reason });
    }
    logMailFailure(`api:action:${parsed.action}`, result.kind, result.reason);
    // reason は固定文言（本文・件名を含まない）。Morrowが原因を表示できるよう message として返す（#828）。
    const status = result.kind === "not_found" ? 404 : result.kind === "unconfigured" ? 503 : 502;
    return json(res, status, { ok: false, error: result.kind, message: result.reason });
  }
  json(res, 200, { ok: true, owner: mailbox.owner, action: parsed.action, count: parsed.ids.length });
}

/**
 * YoteiFlow専用のアーカイブ口（#942）。タスクを完了したときに元メールを受信トレイから外す。
 * `owner`（YoteiFlowの利用者）がメールボックスの持ち主と違えば、何も変えずに403で断る。
 */
export async function handleMailArchive(req: IncomingMessage, res: ServerResponse, deps: MailApiDeps = {}): Promise<void> {
  if (!(await authorize(req, res, deps, ARCHIVE_AUTH))) {
    req.resume();
    return;
  }
  const read = await readJsonBody(req, res);
  if (!read) return;
  const record = (typeof read.body === "object" && read.body !== null ? read.body : {}) as Record<string, unknown>;
  const messageId = record["messageId"] as string;
  const owner = typeof record["owner"] === "string" ? record["owner"].trim().toLowerCase() : "";
  if (!isMessageId(messageId) || !owner) {
    return json(res, 400, { ok: false, error: "invalid_request", message: "messageId と owner を指定してください" });
  }
  const mailbox = await connectMailbox(deps);
  if (!mailbox.ok) return failure(res, mailbox.kind);
  if (owner !== mailbox.owner) return json(res, 403, { ok: false, error: "not_owner" });
  const result = await mailbox.inbox.archive(messageId);
  if (!result.ok) {
    logMailFailure("archive", result.kind, result.reason);
    return failure(res, result.kind);
  }
  json(res, 200, { ok: true });
}

/** 1回の読み取りで調べるメールの上限（#1213）。超えた分は `partial: true` で知らせる。 */
export const MAX_ORDER_MAILS = 500;

/** 日本時間の日付 `YYYY-MM-DD` の0時（エポックミリ秒）。形が違う・実在しない日付は null。 */
export function parseSinceDate(value: string | null): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const utc = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== value) return null;
  return Date.parse(`${value}T00:00:00+09:00`);
}

/**
 * Asset Manager向けの注文確認メール（#1213）。返すのは `isOrderMail` に当てはまるものだけで、
 * 取得元の検索結果に頼らず応答の前にも確かめる。失敗は（取得元が未設定でも）502。
 */
export async function handleMailOrders(
  req: IncomingMessage,
  res: ServerResponse,
  deps: MailApiDeps & { max?: number } = {},
): Promise<void> {
  if (!(await authorize(req, res, deps, ORDER_AUTH))) return;
  const sinceMs = parseSinceDate(new URL(req.url ?? "/", "http://localhost").searchParams.get("since"));
  if (sinceMs === null) {
    return json(res, 400, { ok: false, error: "invalid_request", message: "since は YYYY-MM-DD で指定してください" });
  }
  const inbox = await connect(deps);
  if (!inbox.ok) {
    logMailFailure("orders:connect", inbox.kind, inbox.reason);
    return json(res, 502, { ok: false, error: inbox.kind });
  }
  const result = await inbox.value.collect({
    senders: ORDER_MAIL_SENDERS,
    sinceMs,
    max: deps.max ?? MAX_ORDER_MAILS,
    accept: isOrderMail,
  });
  if (!result.ok) {
    logMailFailure("orders:collect", result.kind, result.reason);
    return json(res, 502, { ok: false, error: result.kind });
  }
  json(res, 200, {
    ok: true,
    partial: result.value.partial,
    messages: result.value.messages
      .filter((m) => isOrderMail(m) && m.receivedAt !== null && m.receivedAt >= sinceMs)
      .map((m) => ({
        id: m.id,
        threadId: m.threadId,
        from: m.from,
        subject: m.subject,
        receivedAt: m.receivedAt,
        text: m.text,
        html: m.html,
      })),
  });
}
