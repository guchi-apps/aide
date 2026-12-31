import { ImapFlow } from "imapflow";
import type {
  CollectQuery,
  CollectResult,
  GmailFailureKind,
  GmailLabel,
  GmailResult,
  ListQuery,
  MailAction,
  MailInbox,
  MailPage,
} from "../gmail-inbox/client.ts";
import {
  describeAttachment,
  findAttachmentPart,
  isRfcMessageId,
  MAX_ATTACHMENT_BYTES,
  toDetail,
  toSummary,
  type GmailApiMessage,
  type MailAttachmentContent,
  type MailDetail,
} from "../gmail-inbox/message.ts";
import { Slots } from "../mail-slots.ts";
import { parseMime } from "./mime.ts";

/**
 * Morrow向けメールAPI（`/api/mail/*`）のIMAP版の取得元（#782）。Gmail以外のメールアドレスを読む。
 *
 * **接続は1操作ごとに開いて閉じる。** 画面の1回の表示・1回の操作の間だけ持ち、常駐させない
 * （`GmailInbox` がアクセストークンをその間だけ持つのと同じ）。TLS（暗号化接続）が前提で、平文は使わない。
 *
 * **IDの表し方。** IMAPのUIDはフォルダごとに採番されるため、メッセージIDは
 * `<フォルダ名(base64url)>.<UIDVALIDITY>.<UID>` とする。UIDVALIDITY が変わった（サーバー側で
 * フォルダが作り直された）IDは別のメールを指しうるので `not_found` にする。
 * 移したメールは元のIDで引けないので、呼び出し元が `Message-ID` を渡したときだけ探し直す（#967）。
 * ラベルIDはフォルダの `F<フォルダ名(base64url)>`。
 *
 * **持つ操作は元に戻せるものだけ。** 既読/未読・スター・フォルダ間の移動（ゴミ箱への移動と戻し）。
 * 完全削除（`EXPUNGE`）は持たない。IMAPにラベルは無いので付け外しは受けない。
 * **メール本文は保存しない。**
 */

const CONNECT_TIMEOUT_MS = 15_000;
/** 1アカウントへ同時に開く接続の上限（#1127）。サーバー側の同時接続の上限（Gmailは15本）に当てないため。 */
const MAX_CONNECTIONS = 4;
/** 接続の空きを待つ上限。呼び出し元（Morrowは25秒）が諦めた後まで並び続けないため。 */
const SLOT_WAIT_MS = 12_000;
/** 混雑でログインを断られたときの、やり直しまでの待ち。 */
const LOGIN_RETRY_MS = 1_000;
export const IMAP_PAGE_SIZE = 25;
const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
/** 添付を取り出すときに読むメール全体の上限。25MBの部品をbase64にした大きさ（約33.6MB）を含められる値。 */
const MAX_ATTACHMENT_SOURCE_BYTES = 40 * 1024 * 1024;

export interface ImapCredentials {
  host: string;
  port: number;
  user: string;
  password: string;
  /** ユーザー名がメールアドレスの形でないサービス向けに、持ち主のメールアドレスを別に指定する。 */
  ownerEmail: string | null;
}

export function loadImapCredentials(): ImapCredentials | null {
  const host = (process.env["AIDE_IMAP_HOST"] ?? "").trim();
  const user = (process.env["AIDE_IMAP_USER"] ?? "").trim();
  const password = process.env["AIDE_IMAP_PASSWORD"] ?? "";
  if (!host || !user || !password) return null;
  const port = Number.parseInt((process.env["AIDE_IMAP_PORT"] ?? "").trim(), 10);
  const ownerEmail = (process.env["AIDE_IMAP_OWNER_EMAIL"] ?? "").trim();
  return {
    host,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 993,
    user,
    password,
    ownerEmail: ownerEmail || null,
  };
}

/** imapflow のうち使う部分だけ。テストではここを差し替える。 */
export interface ImapSession {
  connect(): Promise<void>;
  logout(): Promise<void>;
  close(): void;
  list(): Promise<{ path: string; specialUse?: string | undefined; flags?: Set<string> }[]>;
  getMailboxLock(path: string): Promise<{ release(): void }>;
  readonly mailbox: { uidValidity: bigint | number } | false;
  search(query: Record<string, unknown>, options: { uid: true }): Promise<number[] | false | undefined>;
  fetch(
    range: string,
    query: Record<string, unknown>,
    options: { uid: true },
  ): AsyncIterable<{
    uid: number;
    flags?: Set<string> | undefined;
    envelope?:
      | {
          subject?: string | undefined;
          from?: { name?: string | undefined; address?: string | undefined }[] | undefined;
          messageId?: string | undefined;
        }
      | undefined;
    internalDate?: Date | string | undefined;
  }>;
  fetchOne(
    range: string,
    query: Record<string, unknown>,
    options: { uid: true },
  ): Promise<
    false | { uid: number; flags?: Set<string> | undefined; size?: number | undefined; source?: Buffer | undefined; internalDate?: Date | string | undefined }
  >;
  messageFlagsAdd(range: string, flags: string[], options: { uid: true }): Promise<boolean>;
  messageFlagsRemove(range: string, flags: string[], options: { uid: true }): Promise<boolean>;
  messageMove(range: string, destination: string, options: { uid: true }): Promise<unknown>;
}

export interface ImapInboxDeps {
  credentials?: ImapCredentials | null;
  createSession?: (credentials: ImapCredentials) => ImapSession;
  /** 待ちの差し替え（テスト用）。 */
  timing?: Partial<ImapTiming>;
}

interface ImapTiming {
  slotWaitMs: number;
  loginRetryMs: number;
}

// ---- 同時接続の上限（アカウントごと・プロセス内） ----

const slotsByAccount = new Map<string, Slots>();

function slotsFor(credentials: ImapCredentials): Slots {
  const key = `${credentials.host}:${credentials.port}\n${credentials.user}`;
  let slots = slotsByAccount.get(key);
  if (!slots) {
    slots = new Slots(MAX_CONNECTIONS);
    slotsByAccount.set(key, slots);
  }
  return slots;
}

function defaultSession(credentials: ImapCredentials): ImapSession {
  return new ImapFlow({
    host: credentials.host,
    port: credentials.port,
    secure: true,
    auth: { user: credentials.user, pass: credentials.password },
    logger: false,
    greetingTimeout: CONNECT_TIMEOUT_MS,
    connectionTimeout: CONNECT_TIMEOUT_MS,
  }) as unknown as ImapSession;
}

// ---- ID ----

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const unb64 = (text: string) => Buffer.from(text, "base64url").toString("utf8");

export function encodeMessageId(folder: string, uidValidity: bigint | number, uid: number): string {
  return `${b64(folder)}.${uidValidity}.${uid}`;
}

export function decodeMessageId(id: string): { folder: string; uidValidity: string; uid: number } | null {
  const match = /^([A-Za-z0-9_-]+)\.(\d+)\.(\d+)$/.exec(id);
  if (!match) return null;
  const folder = unb64(match[1]!);
  const uid = Number(match[3]);
  if (!folder || !Number.isSafeInteger(uid) || uid <= 0) return null;
  return { folder, uidValidity: match[2]!, uid };
}

export function encodeLabelId(folder: string): string {
  return `F${b64(folder)}`;
}

export function decodeLabelId(label: string): string | null {
  if (!/^F[A-Za-z0-9_-]+$/.test(label)) return null;
  return unb64(label.slice(1)) || null;
}

// ---- 画面のタブ（Gmailの labelIds）をIMAPの検索へ写す ----

interface Target {
  /** 開くフォルダ。`null` は特殊フォルダ（種別）を引いて決める。 */
  folder: string | null;
  special: "\\Trash" | "\\All" | null;
  unseenOnly: boolean;
  flaggedOnly: boolean;
}

export function targetFor(labelIds: string[]): Target {
  const fromLabel = labelIds.map(decodeLabelId).find((f): f is string => f !== null);
  if (fromLabel) return { folder: fromLabel, special: null, unseenOnly: false, flaggedOnly: false };
  if (labelIds.includes("TRASH")) return { folder: null, special: "\\Trash", unseenOnly: false, flaggedOnly: false };
  const inbox = labelIds.includes("INBOX");
  return {
    folder: inbox || labelIds.includes("STARRED") ? "INBOX" : null,
    special: inbox || labelIds.includes("STARRED") ? null : "\\All",
    unseenOnly: labelIds.includes("UNREAD"),
    flaggedOnly: labelIds.includes("STARRED"),
  };
}

function toIso(date: Date | string | undefined): string {
  const time = date instanceof Date ? date.getTime() : date ? Date.parse(date) : NaN;
  return Number.isFinite(time) ? String(time) : "";
}

function formatAddress(a: { name?: string | undefined; address?: string | undefined }): string {
  if (a.name && a.address) return `"${a.name.replaceAll('"', "")}" <${a.address}>`;
  return a.address ?? a.name ?? "";
}

type Special = { path: string; specialUse?: string | undefined; flags?: Set<string> | undefined };

/**
 * `Message-ID` で探し直すときのフォルダの順（#967）。同じ `Message-ID` が複数あれば先に見つかった方を返すので、
 * 受信トレイ → アーカイブ（`\Archive`、無ければ `\All`） → その他 → 迷惑メール・ゴミ箱の順に並べる。
 */
export function searchOrder(boxes: Special[]): string[] {
  const selectable = boxes.filter((b) => !b.flags?.has("\\Noselect") && !b.flags?.has("\\NonExistent"));
  const archive =
    selectable.find((b) => b.specialUse === "\\Archive") ?? selectable.find((b) => b.specialUse === "\\All");
  const rank = (b: Special) => {
    if (b.path.toUpperCase() === "INBOX") return 0;
    if (b === archive) return 1;
    return b.specialUse === "\\Junk" || b.specialUse === "\\Trash" ? 3 : 2;
  };
  return [...selectable].sort((a, b) => rank(a) - rank(b)).map((b) => b.path);
}

/** そのフォルダを開けなかっただけ（消えた・サーバーが断った）か。接続の失敗とは分ける。 */
function isFolderRefusal(cause: unknown): boolean {
  const e = cause as { mailboxMissing?: boolean; responseStatus?: string } | null;
  return e?.mailboxMissing === true || e?.responseStatus === "NO";
}

const NOT_FOUND_REASON = "メールが見つかりません";

function failure<T>(kind: GmailFailureKind, reason: string): GmailResult<T> {
  return { ok: false, kind, reason };
}

/**
 * ログインの断りが、資格情報ではなく混雑によるものか（#1127）。imapflow はどちらも `authenticationFailed` にする。
 * `ALERT` はパスワードの問題でも付くので、コードだけでは決めずに文面も見る。
 */
function isCongested(cause: unknown): boolean {
  const e = cause as { code?: string; serverResponseCode?: string; response?: unknown } | null;
  if (e?.code === "ETHROTTLE") return true;
  if (e?.serverResponseCode === "AUTHENTICATIONFAILED") return false;
  if (["UNAVAILABLE", "LIMIT", "INUSE"].includes(e?.serverResponseCode ?? "")) return true;
  return typeof e?.response === "string" && /too many|temporar/i.test(e.response);
}

function classify(cause: unknown): { kind: GmailFailureKind; reason: string } {
  const e = cause as { authenticationFailed?: boolean; code?: string; responseStatus?: string } | null;
  if (isCongested(cause)) return { kind: "failed", reason: "IMAPサーバーが混雑を理由に断りました" };
  if (e?.authenticationFailed || e?.responseStatus === "NO" && e.code === "AUTHENTICATIONFAILED") {
    return { kind: "unauthorized", reason: "IMAPの認証に失敗しました" };
  }
  // 接続先・メール内容を含みうるメッセージは出さない。
  return { kind: "failed", reason: `IMAPの処理に失敗しました（${typeof e?.code === "string" ? e.code : "error"}）` };
}

export class ImapInbox implements MailInbox {
  readonly kind = "imap" as const;
  readonly supportsLabels = false;
  private readonly credentials: ImapCredentials;
  private readonly createSession: (credentials: ImapCredentials) => ImapSession;
  private readonly timing: ImapTiming;

  private constructor(credentials: ImapCredentials, createSession: (c: ImapCredentials) => ImapSession, timing: ImapTiming) {
    this.credentials = credentials;
    this.createSession = createSession;
    this.timing = timing;
  }

  static async connect(deps: ImapInboxDeps = {}): Promise<GmailResult<ImapInbox>> {
    const credentials = deps.credentials === undefined ? loadImapCredentials() : deps.credentials;
    if (!credentials) return failure("unconfigured", "IMAPの接続情報が設定されていません");
    const timing = { slotWaitMs: SLOT_WAIT_MS, loginRetryMs: LOGIN_RETRY_MS, ...deps.timing };
    return { ok: true, value: new ImapInbox(credentials, deps.createSession ?? defaultSession, timing) };
  }

  /** ログインする。混雑で断られたときだけ、間をあけて1回やり直す（パスワードの誤りでは繰り返さない）。 */
  private async open(): Promise<ImapSession> {
    for (let attempt = 0; ; attempt++) {
      // imapflow の接続は使い捨てなので、やり直すたびに作る。
      const session = this.createSession(this.credentials);
      try {
        await session.connect();
        return session;
      } catch (cause) {
        session.close();
        if (attempt > 0 || !isCongested(cause)) throw cause;
      }
      await new Promise((resolve) => setTimeout(resolve, this.timing.loginRetryMs));
    }
  }

  /**
   * 枠を取って1操作ぶんの接続を開き、`fn` を実行して必ず閉じる。`fn` の中で別の接続を開かない（枠を待ち合って止まる）。
   * 本文は一度に大量に来るので `bulk` で後ろに並べ、一覧と操作を先に通す。
   */
  private async withSession<T>(
    fn: (session: ImapSession) => Promise<GmailResult<T>>,
    options: { bulk?: boolean } = {},
  ): Promise<GmailResult<T>> {
    const release = await slotsFor(this.credentials).acquire(this.timing.slotWaitMs, !options.bulk);
    if (!release) return failure("failed", "IMAPの接続の空きを待ちきれませんでした");
    try {
      return await this.runSession(fn);
    } finally {
      release();
    }
  }

  private async runSession<T>(fn: (session: ImapSession) => Promise<GmailResult<T>>): Promise<GmailResult<T>> {
    let session: ImapSession;
    try {
      session = await this.open();
    } catch (cause) {
      const c = classify(cause);
      return failure(c.kind, c.reason);
    }
    try {
      return await fn(session);
    } catch (cause) {
      const c = classify(cause);
      return failure(c.kind, c.reason);
    } finally {
      try {
        await session.logout();
      } catch {
        session.close();
      }
    }
  }

  private async folderOf(session: ImapSession, special: string): Promise<string | null> {
    const boxes: Special[] = await session.list();
    return boxes.find((b) => b.specialUse === special)?.path ?? null;
  }

  /** メールボックスの持ち主のメールアドレス。ユーザー名がアドレスならそれ、でなければ `AIDE_IMAP_OWNER_EMAIL`。 */
  async profileEmail(): Promise<GmailResult<string>> {
    const candidate = this.credentials.ownerEmail ?? this.credentials.user;
    if (!candidate.includes("@")) {
      return failure("unauthorized", "IMAPのユーザー名がメールアドレスではありません（AIDE_IMAP_OWNER_EMAIL を設定してください）");
    }
    return { ok: true, value: candidate };
  }

  async labels(): Promise<GmailResult<GmailLabel[]>> {
    return this.withSession(async (session) => {
      const boxes: Special[] = await session.list();
      const labels = boxes
        .filter((b) => b.path.toUpperCase() !== "INBOX" && !b.specialUse)
        .map((b) => ({ id: encodeLabelId(b.path), name: b.path, type: "user" as const }));
      return { ok: true, value: labels };
    });
  }

  async list(query: ListQuery): Promise<GmailResult<MailPage>> {
    const target = targetFor(query.labelIds);
    const offset = /^\d{1,7}$/.test(query.pageToken ?? "") ? Number(query.pageToken) : 0;
    return this.withSession(async (session) => {
      const folder = target.folder ?? (await this.folderOf(session, target.special ?? "\\All")) ?? "INBOX";
      const lock = await session.getMailboxLock(folder);
      try {
        const uidValidity = session.mailbox ? session.mailbox.uidValidity : 0;
        const criteria: Record<string, unknown> = {};
        if (target.unseenOnly) criteria["seen"] = false;
        if (target.flaggedOnly) criteria["flagged"] = true;
        if (query.q) criteria["text"] = query.q;
        const found = (await session.search(Object.keys(criteria).length ? criteria : { all: true }, { uid: true })) || [];
        const uids = [...found].sort((a, b) => b - a);
        const slice = uids.slice(offset, offset + IMAP_PAGE_SIZE);
        const summaries = [];
        if (slice.length > 0) {
          const byUid = new Map<number, ReturnType<typeof toSummary>>();
          for await (const m of session.fetch(slice.join(","), { uid: true, flags: true, envelope: true, internalDate: true }, { uid: true })) {
            byUid.set(m.uid, toSummary(this.toApiMessage(folder, uidValidity, m.uid, m.flags, m.internalDate, m.envelope)));
          }
          for (const uid of slice) {
            const summary = byUid.get(uid);
            if (summary) summaries.push(summary);
          }
        }
        const next = offset + IMAP_PAGE_SIZE;
        return {
          ok: true,
          value: {
            messages: summaries,
            nextPageToken: next < uids.length ? String(next) : null,
            resultSizeEstimate: uids.length,
          },
        };
      } finally {
        lock.release();
      }
    });
  }

  private toApiMessage(
    folder: string,
    uidValidity: bigint | number,
    uid: number,
    flags: Set<string> | undefined,
    internalDate: Date | string | undefined,
    envelope?: { subject?: string | undefined; from?: { name?: string | undefined; address?: string | undefined }[] | undefined },
  ): GmailApiMessage {
    const labelIds: string[] = [];
    if (folder.toUpperCase() === "INBOX") labelIds.push("INBOX");
    if (!flags?.has("\\Seen")) labelIds.push("UNREAD");
    if (flags?.has("\\Flagged")) labelIds.push("STARRED");
    const id = encodeMessageId(folder, uidValidity, uid);
    return {
      id,
      labelIds,
      internalDate: toIso(internalDate),
      payload: {
        headers: [
          { name: "From", value: (envelope?.from ?? []).map(formatAddress).join(", ") },
          { name: "Subject", value: envelope?.subject ?? "" },
        ],
      },
    };
  }

  /**
   * 差出人で絞って本文まで集める（#1213）。`\All`（アーカイブを含む全体）があればそこだけ、無ければ
   * 迷惑メール・ゴミ箱・下書き・送信済みを除く全フォルダを、1つの接続で読む。
   */
  async collect(query: CollectQuery): Promise<GmailResult<CollectResult>> {
    const from = query.senders.map((sender) => ({ from: sender }));
    // IMAPの `SINCE` は日付単位でサーバーの時刻帯に依るので、1日手前から引いて受信日時で絞り直す。
    const criteria: Record<string, unknown> = {
      since: new Date(query.sinceMs - 24 * 60 * 60 * 1000),
      ...(from.length > 1 ? { or: from } : from[0]),
    };
    return this.withSession(async (session) => {
      const boxes: Special[] = await session.list();
      const all = boxes.find((b) => b.specialUse === "\\All");
      const excluded = new Set(["\\Junk", "\\Trash", "\\Drafts", "\\Sent"]);
      const folders = all
        ? [all.path]
        : searchOrder(boxes.filter((b) => !excluded.has(b.specialUse ?? "")));
      const messages: MailDetail[] = [];
      const seen = new Set<string>();
      let partial = false;
      let examined = 0;
      for (const folder of folders.length ? folders : ["INBOX"]) {
        let lock: { release(): void };
        try {
          lock = await session.getMailboxLock(folder);
        } catch (cause) {
          if (!isFolderRefusal(cause)) throw cause;
          partial = true;
          continue;
        }
        try {
          const uidValidity = session.mailbox ? session.mailbox.uidValidity : 0;
          const found = await session.search(criteria, { uid: true });
          if (!found) {
            partial = true;
            continue;
          }
          const uids = [...found].sort((a, b) => b - a);
          const slice = uids.slice(0, query.max - examined);
          if (slice.length < uids.length) partial = true;
          examined += slice.length;
          if (slice.length === 0) continue;
          // fetchの繰り返しの中では別の取得を打てないので、候補を先に選ぶ。
          const candidates: number[] = [];
          for await (const m of session.fetch(slice.join(","), { uid: true, envelope: true, internalDate: true }, { uid: true })) {
            const summary = toSummary(this.toApiMessage(folder, uidValidity, m.uid, m.flags, m.internalDate, m.envelope));
            if (summary.receivedAt !== null && summary.receivedAt >= query.sinceMs && query.accept(summary)) {
              candidates.push(m.uid);
            }
          }
          for (const uid of candidates) {
            const m = await session.fetchOne(
              String(uid),
              { uid: true, flags: true, size: true, internalDate: true, source: { maxLength: MAX_SOURCE_BYTES } },
              { uid: true },
            );
            // 本文は切り詰めて返さない。読み切れないメールは欠落にする。
            if (!m || !m.source || (m.size ?? m.source.length) > MAX_SOURCE_BYTES) {
              partial = true;
              continue;
            }
            const api = this.toApiMessage(folder, uidValidity, uid, m.flags, m.internalDate);
            api.payload = parseMime(m.source);
            const detail = toDetail(api);
            if (detail.rfcMessageId) {
              if (seen.has(detail.rfcMessageId)) continue;
              seen.add(detail.rfcMessageId);
            }
            messages.push(detail);
          }
        } finally {
          lock.release();
        }
      }
      messages.sort((a, b) => (b.receivedAt ?? 0) - (a.receivedAt ?? 0));
      return { ok: true, value: { messages, partial } };
    }, { bulk: true });
  }

  /**
   * 本文1件。`id` で引けず（`not_found`）、`rfcMessageId` があれば全フォルダを `Message-ID` で探し直す（#967）。
   */
  async get(id: string, rfcMessageId?: string): Promise<GmailResult<MailDetail>> {
    const ref = decodeMessageId(id);
    const wanted = isRfcMessageId(rfcMessageId) ? rfcMessageId : null;
    if (!ref && !wanted) return failure("not_found", NOT_FOUND_REASON);
    return this.withSession(async (session) => {
      if (ref) {
        try {
          const direct = await this.read(session, ref.folder, ref.uid, ref.uidValidity);
          if (direct.ok || direct.kind !== "not_found" || !wanted) return direct;
        } catch (cause) {
          // 元のフォルダごと消えたときも探し直す。指定が無ければ従来どおり失敗にする。
          if (!wanted || (cause as { mailboxMissing?: boolean } | null)?.mailboxMissing !== true) throw cause;
        }
      }
      return wanted ? this.findByMessageId(session, wanted) : failure("not_found", NOT_FOUND_REASON);
    }, { bulk: true });
  }

  /** フォルダを開いて1通読む。`uidValidity` を渡したときは、違えば `not_found`。 */
  private async read(
    session: ImapSession,
    folder: string,
    uid: number,
    uidValidity: string | null,
  ): Promise<GmailResult<MailDetail>> {
    const lock = await session.getMailboxLock(folder);
    try {
      const current = session.mailbox ? session.mailbox.uidValidity : 0;
      if (uidValidity !== null && String(current) !== uidValidity) return failure("not_found", NOT_FOUND_REASON);
      const m = await session.fetchOne(
        String(uid),
        { uid: true, flags: true, internalDate: true, source: { maxLength: MAX_SOURCE_BYTES } },
        { uid: true },
      );
      if (!m || !m.source) return failure("not_found", NOT_FOUND_REASON);
      const api = this.toApiMessage(folder, current, uid, m.flags, m.internalDate);
      api.payload = parseMime(m.source);
      return { ok: true, value: toDetail(api) };
    } finally {
      lock.release();
    }
  }

  private async findByMessageId(session: ImapSession, rfcMessageId: string): Promise<GmailResult<MailDetail>> {
    for (const folder of searchOrder(await session.list())) {
      let uid: number | null;
      try {
        uid = await this.searchFolder(session, folder, rfcMessageId);
      } catch (cause) {
        if (isFolderRefusal(cause)) continue;
        throw cause;
      }
      if (uid === null) continue;
      const found = await this.read(session, folder, uid, null);
      if (found.ok || found.kind !== "not_found") return found;
    }
    return failure("not_found", NOT_FOUND_REASON);
  }

  /** フォルダ内で `Message-ID` が一致するメールのUID（複数なら新しい方）。無ければ null。 */
  private async searchFolder(session: ImapSession, folder: string, rfcMessageId: string): Promise<number | null> {
    const lock = await session.getMailboxLock(folder);
    try {
      const found = (await session.search({ header: { "message-id": rfcMessageId } }, { uid: true })) || [];
      if (found.length === 0) return null;
      // IMAPのHEADER検索は部分一致なので、envelopeの値が完全に一致するものだけを採る。
      let match: number | null = null;
      for await (const m of session.fetch(found.join(","), { uid: true, envelope: true }, { uid: true })) {
        if (m.envelope?.messageId?.trim() === rfcMessageId && (match === null || m.uid > match)) match = m.uid;
      }
      return match;
    } finally {
      lock.release();
    }
  }

  async getAttachment(id: string, attachmentId: string): Promise<GmailResult<MailAttachmentContent>> {
    const ref = decodeMessageId(id);
    if (!ref) return failure("not_found", "メールが見つかりません");
    return this.withSession(async (session) => {
      const lock = await session.getMailboxLock(ref.folder);
      try {
        const uidValidity = session.mailbox ? session.mailbox.uidValidity : 0;
        if (String(uidValidity) !== ref.uidValidity) return failure<MailAttachmentContent>("not_found", "メールが見つかりません");
        const m = await session.fetchOne(
          String(ref.uid),
          { uid: true, size: true, source: { maxLength: MAX_ATTACHMENT_SOURCE_BYTES } },
          { uid: true },
        );
        if (!m || !m.source) return failure<MailAttachmentContent>("not_found", "メールが見つかりません");
        // 途中で切れたソースから部品を読むと壊れた中身を返すので、読み切れないメールは大きすぎるとして断る。
        if ((m.size ?? m.source.length) > MAX_ATTACHMENT_SOURCE_BYTES) {
          return failure<MailAttachmentContent>("too_large", "添付が大きすぎます");
        }
        const part = findAttachmentPart(parseMime(m.source), attachmentId);
        if (!part) return failure<MailAttachmentContent>("not_found", "添付が見つかりません");
        const data = Buffer.from((part.body?.data ?? "").replaceAll("-", "+").replaceAll("_", "/"), "base64");
        if (data.length > MAX_ATTACHMENT_BYTES) return failure<MailAttachmentContent>("too_large", "添付が大きすぎます");
        return {
          ok: true,
          value: { filename: part.filename || "(名前なし)", mimeType: describeAttachment(part).mimeType, size: data.length, data },
        };
      } finally {
        lock.release();
      }
    });
  }

  /**
   * IMAPのIDはフォルダ内の位置なので、移した後は元のIDで引けない。`get` で実在を確かめると
   * アーカイブ済みが「見つからない」になるため、そのまま移動する（移動元に無ければ何も起きず成功）。
   * 形の違うID・UIDVALIDITYの変わったIDは `apply` が `not_found` にする（#942）。
   */
  async archive(id: string): Promise<GmailResult<void>> {
    return this.apply([id], "archive", null);
  }

  async apply(ids: string[], action: MailAction, _labelId: string | null): Promise<GmailResult<void>> {
    if (ids.length === 0) return { ok: true, value: undefined };
    if (action === "label-add" || action === "label-remove") {
      return failure("failed", "IMAPではラベルを使えません");
    }
    const refs = ids.map(decodeMessageId);
    if (refs.some((r) => r === null)) return failure("not_found", "メールが見つかりません");
    const byFolder = new Map<string, { uidValidity: string; uids: number[] }>();
    for (const r of refs) {
      const entry = byFolder.get(r!.folder) ?? { uidValidity: r!.uidValidity, uids: [] };
      entry.uids.push(r!.uid);
      byFolder.set(r!.folder, entry);
    }
    return this.withSession(async (session) => {
      for (const [folder, { uidValidity, uids }] of byFolder) {
        const lock = await session.getMailboxLock(folder);
        try {
          const current = session.mailbox ? session.mailbox.uidValidity : 0;
          if (String(current) !== uidValidity) return failure<void>("not_found", "メールが見つかりません");
          const range = uids.join(",");
          switch (action) {
            case "read":
              await session.messageFlagsAdd(range, ["\\Seen"], { uid: true });
              break;
            case "unread":
              await session.messageFlagsRemove(range, ["\\Seen"], { uid: true });
              break;
            case "star":
              await session.messageFlagsAdd(range, ["\\Flagged"], { uid: true });
              break;
            case "unstar":
              await session.messageFlagsRemove(range, ["\\Flagged"], { uid: true });
              break;
            case "trash": {
              const trash = await this.folderOf(session, "\\Trash");
              if (!trash) return failure<void>("failed", "ゴミ箱フォルダが見つかりません");
              await session.messageMove(range, trash, { uid: true });
              break;
            }
            case "archive": {
              // GmailのIMAPには \Archive が無く、All Mail（\All）へ移すと受信トレイのラベルが外れる＝アーカイブになる（#828）。
              const archive = (await this.folderOf(session, "\\Archive")) ?? (await this.folderOf(session, "\\All"));
              if (!archive) return failure<void>("failed", "アーカイブフォルダが見つかりません");
              // すでにそのフォルダにあるメールは移す先が無い（All Mail内のメール）。
              // messageMove はサーバーが断ると例外ではなく false を返す。成功扱いにしない（#942）。
              if (archive !== folder && (await session.messageMove(range, archive, { uid: true })) === false) {
                return failure<void>("failed", "アーカイブフォルダへ移動できませんでした");
              }
              break;
            }
            case "inbox":
            case "untrash":
              await session.messageMove(range, "INBOX", { uid: true });
              break;
          }
        } finally {
          lock.release();
        }
      }
      return { ok: true, value: undefined };
    });
  }
}
