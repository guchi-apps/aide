import { fetchAccessToken, type GmailCredentials, type TokenOutcome } from "../image-mail/gmail.ts";
import { Slots } from "../mail-slots.ts";
import {
  describeAttachment,
  findAttachmentPart,
  isListedAttachment,
  MAX_ATTACHMENT_BYTES,
  toDetail,
  toSummary,
  type GmailApiMessage,
  type GmailPart,
  type MailAttachmentContent,
  type MailDetail,
  type MailSummary,
} from "./message.ts";

/**
 * Morrow向けメールAPI（`/api/mail/*`。#770・#795）のための Gmail 読み取り・整理。
 *
 * **送信用（`AIDE_GMAIL_REFRESH_TOKEN`・`gmail.send`）とは別のリフレッシュトークンを使う。**
 * README「書き込みをどこまで持つか」の条件2（読み取りとは別の資格情報）に合わせ、送信の資格情報へ
 * 読み取り・整理の力を足さない。OAuthクライアント（`AIDE_GMAIL_CLIENT_ID`・`AIDE_GMAIL_CLIENT_SECRET`）
 * だけを共用する。トークンのスコープは `gmail.modify`（restricted）を想定している。
 *
 * **持つ操作はGmail上で元に戻せるものだけ**（ラベルの付け外し＝既読/未読・アーカイブ・スター、
 * ゴミ箱への移動と戻し）。完全削除（`messages.delete`）・送信・下書きは持たない。
 *
 * **メール本文は保存しない。** 開くたびにGmail APIを叩き、`data/`・キャッシュ・ログには書かない。
 * localhost並みとはいかないが数百ミリ秒のHTTPで、README「どこまでを重い取得とみなすか」の
 * 「都度叩く」側にあたる。
 *
 * `googleapis` 等のSDKは入れず、`fetch` だけで実装する（依存ゼロの方針）。
 */

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const REQUEST_TIMEOUT_MS = 15_000;
/** 一覧の1ページの件数。1件ごとにメタデータを取りに行くため、多くしすぎない。 */
export const PAGE_SIZE = 25;
/** 一覧のメタデータ取得を同時に何本まで走らせるか。Gmail APIのユーザー単位の上限に当てないため。 */
const METADATA_CONCURRENCY = 8;
/** 一括操作で受け付ける件数の上限。`batchModify` の上限（1000）よりずっと小さく、画面の1ページ分で足りる。 */
export const MAX_BATCH = 100;

export function loadGmailInboxCredentials(): GmailCredentials | null {
  const clientId = (process.env["AIDE_GMAIL_CLIENT_ID"] ?? "").trim();
  const clientSecret = (process.env["AIDE_GMAIL_CLIENT_SECRET"] ?? "").trim();
  const refreshToken = (process.env["AIDE_GMAIL_INBOX_REFRESH_TOKEN"] ?? "").trim();
  if (!clientId || !clientSecret || !refreshToken) return null;
  return { clientId, clientSecret, refreshToken };
}

export type GmailFailureKind = "unconfigured" | "unauthorized" | "not_found" | "too_large" | "failed";

export type GmailResult<T> = { ok: true; value: T } | { ok: false; kind: GmailFailureKind; reason: string };

export interface GmailLabel {
  id: string;
  name: string;
  type: "system" | "user";
}

export interface ListQuery {
  labelIds: string[];
  q: string;
  pageToken: string | null;
  includeSpamTrash: boolean;
  /** 複数アカウントのときに、読むアカウントの鍵を絞る（#794）。省略は全アカウント。 */
  account?: string | null;
}

export interface MailPage {
  messages: MailSummary[];
  /** 複数アカウントのとき、読めなかったアカウントの名前（#794）。 */
  failedAccounts?: string[];
  /** 複数アカウントのとき、全アカウント（メイン含む）の鍵・名前と、今回の取得で読めなかったか（#821）。 */
  accounts?: { key: string; name: string; failed: boolean }[];
  nextPageToken: string | null;
  /** Gmailの推定件数。正確ではない。 */
  resultSizeEstimate: number;
}

/** 差出人で絞って、本文まで全件を集める条件（注文確認メールの口。#1213）。 */
export interface CollectQuery {
  senders: readonly string[];
  /** これ以降に受信したもの（エポックミリ秒）。 */
  sinceMs: number;
  /** 調べる候補の上限。超えた分は調べず `partial` にする。 */
  max: number;
  /** 返すメールの条件。本文を読む前と後の両方で使う。 */
  accept: (message: { from: string; subject: string }) => boolean;
}

export interface CollectResult {
  messages: MailDetail[];
  /** 上限で打ち切った・一部のアカウントや本文を読めなかったとき。 */
  partial: boolean;
}

export type MailAction =
  | "read"
  | "unread"
  | "archive"
  | "inbox"
  | "star"
  | "unstar"
  | "trash"
  | "untrash"
  | "label-add"
  | "label-remove";

export const MAIL_ACTIONS: readonly MailAction[] = [
  "read",
  "unread",
  "archive",
  "inbox",
  "star",
  "unstar",
  "trash",
  "untrash",
  "label-add",
  "label-remove",
];

/** ラベルの付け外しで表せる操作を、追加・削除するラベルIDへ写す。ゴミ箱の出し入れは専用APIなので null。 */
export function labelChangeFor(
  action: MailAction,
  labelId: string | null,
): { addLabelIds: string[]; removeLabelIds: string[] } | null {
  switch (action) {
    case "read":
      return { addLabelIds: [], removeLabelIds: ["UNREAD"] };
    case "unread":
      return { addLabelIds: ["UNREAD"], removeLabelIds: [] };
    case "archive":
      return { addLabelIds: [], removeLabelIds: ["INBOX"] };
    case "inbox":
      return { addLabelIds: ["INBOX"], removeLabelIds: [] };
    case "star":
      return { addLabelIds: ["STARRED"], removeLabelIds: [] };
    case "unstar":
      return { addLabelIds: [], removeLabelIds: ["STARRED"] };
    case "label-add":
      return labelId ? { addLabelIds: [labelId], removeLabelIds: [] } : null;
    case "label-remove":
      return labelId ? { addLabelIds: [], removeLabelIds: [labelId] } : null;
    case "trash":
    case "untrash":
      return null;
  }
}

/**
 * メールAPI（`src/api/mail.ts`）が使う取得元の共通の形。Gmail API（`GmailInbox`）とIMAP
 * （`imap-inbox/client.ts`の`ImapInbox`。#782）が実装する。APIはどちらか1つだけを使う。
 */
export interface MailInbox {
  readonly kind: "gmail" | "imap";
  /** ラベルの付け外しを持つか。IMAPには無いので、画面はラベルの操作を出さない。 */
  readonly supportsLabels: boolean;
  /** 複数アカウントを束ねているときの一覧（#794）。1アカウントなら無い。 */
  readonly accounts?: readonly { key: string; name: string }[];
  profileEmail(): Promise<GmailResult<string>>;
  labels(): Promise<GmailResult<GmailLabel[]>>;
  list(query: ListQuery): Promise<GmailResult<MailPage>>;
  /** ゴミ箱と迷惑メールを除く全体（アーカイブ済みも）から、条件に合うメールを本文つきで集める（#1213）。 */
  collect(query: CollectQuery): Promise<GmailResult<CollectResult>>;
  /**
   * 本文1件。`rfcMessageId`（`Message-ID`）を渡すと、`id` で引けないときに同じアカウントのフォルダを
   * 探し直し、見つかれば今のIDで返す（#967）。GmailのIDは移しても変わらないので、Gmail版は使わない。
   */
  get(id: string, rfcMessageId?: string): Promise<GmailResult<MailDetail>>;
  /** 添付1件の中身（#867）。`attachmentId` は `get` が返した部品の識別子。25MBを超えるときは `too_large`。 */
  getAttachment(id: string, attachmentId: string): Promise<GmailResult<MailAttachmentContent>>;
  apply(ids: string[], action: MailAction, labelId: string | null): Promise<GmailResult<void>>;
  /**
   * 1件をアーカイブする（YoteiFlow向けの口。#942）。**冪等**で、すでに受信トレイに無いメールも成功にする。
   * そのメールを指せないIDは `not_found`。
   */
  archive(id: string): Promise<GmailResult<void>>;
}

/** 混雑で断られたときの待ち（ミリ秒）。要素の数だけやり直す（#1127）。 */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
/** つないでからこの時間を過ぎたら、もうやり直さない。Morrowの待ち時間（25秒）に収めるため。 */
const RETRY_WINDOW_MS = 10_000;
/** Gmail APIへ同時に出す数の上限（要求をまたいで数える）と、空きを待つ上限。 */
const MAX_CONCURRENT_REQUESTS = 10;
const SLOT_WAIT_MS = 12_000;
/** アクセストークンは、期限のこの時間前に取り直す。 */
const TOKEN_MARGIN_MS = 5 * 60_000;

/**
 * リフレッシュトークン1つぶんの、使い回すログイン情報（#1127）。**メモリにだけ持つ**（`data/`・ログには書かない）。
 * 操作のたびにトークンと持ち主を取り直すと、続けてアーカイブしたときにGmailの呼び出しが膨らむため。
 */
export interface GmailSession {
  accessToken: string | null;
  expiresAt: number;
  /** 持ち主のメールアドレス。トークンを取り直したら確かめ直す。 */
  owner: string | null;
  /** 取得中のトークン。同時に来た呼び出しは相乗りする。 */
  pending: Promise<TokenOutcome> | null;
  slots: Slots;
}

const sharedSessions = new Map<string, GmailSession>();

export interface GmailInboxDeps {
  fetchImpl?: typeof fetch;
  credentials?: GmailCredentials | null;
  /** 使い回すログイン情報の置き場（テスト用）。`fetchImpl` を差し替えたときは、省略すると使い回さない。 */
  sessions?: Map<string, GmailSession>;
  /** やり直しまでの待ち（テスト用）。 */
  sleep?: (ms: number) => Promise<void>;
}

function sessionFor(sessions: Map<string, GmailSession>, credentials: GmailCredentials): GmailSession {
  const key = `${credentials.clientId}\n${credentials.refreshToken}`;
  let session = sessions.get(key);
  if (!session) {
    session = { accessToken: null, expiresAt: 0, owner: null, pending: null, slots: new Slots(MAX_CONCURRENT_REQUESTS) };
    sessions.set(key, session);
  }
  return session;
}

/** 使えるトークンがあればそれを、無ければ取り直して返す。 */
async function accessTokenFor(
  session: GmailSession,
  credentials: GmailCredentials,
  fetchImpl: typeof fetch,
): Promise<TokenOutcome> {
  if (session.accessToken && Date.now() < session.expiresAt) {
    return { ok: true, accessToken: session.accessToken, expiresInSec: (session.expiresAt - Date.now()) / 1000 };
  }
  session.pending ??= fetchAccessToken(credentials, fetchImpl)
    .then((token) => {
      session.owner = null;
      session.accessToken = token.ok ? token.accessToken : null;
      session.expiresAt = token.ok ? Date.now() + token.expiresInSec * 1000 - TOKEN_MARGIN_MS : 0;
      return token;
    })
    .finally(() => {
      session.pending = null;
    });
  return session.pending;
}

/** Gmailのエラー応答。`reason` は機械向けの短い語（`rateLimitExceeded` など）で、ログに出してよい。 */
interface GmailApiError {
  message: string;
  reason: string;
}

async function readApiError(response: Response): Promise<GmailApiError> {
  try {
    const parsed = JSON.parse(await response.text()) as {
      error?: { message?: unknown; status?: unknown; errors?: { reason?: unknown }[] };
    };
    const message = parsed.error?.message;
    const reason = parsed.error?.errors?.[0]?.reason ?? parsed.error?.status;
    return {
      message: typeof message === "string" ? message.slice(0, 200) : "",
      reason: typeof reason === "string" && /^[A-Za-z_]{1,40}$/.test(reason) ? reason : "",
    };
  } catch {
    return { message: "", reason: "" };
  }
}

/** 混雑による断りか。Gmailは権限不足と同じ403でも返すので、理由で見分ける（#1127）。 */
function isRateLimited(status: number, reason: string): boolean {
  if (status === 429) return true;
  return status === 403 && ["rateLimitExceeded", "userRateLimitExceeded", "RESOURCE_EXHAUSTED"].includes(reason);
}

/** 1リクエスト（画面の1回の表示・1回の操作）の間だけ使うクライアント。ログイン情報は `GmailSession` で使い回す。 */
export class GmailInbox implements MailInbox {
  readonly kind = "gmail" as const;
  readonly supportsLabels = true;
  private readonly fetchImpl: typeof fetch;
  private readonly credentials: GmailCredentials;
  private readonly session: GmailSession;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retryUntil = Date.now() + RETRY_WINDOW_MS;
  private accessToken: string;

  private constructor(
    fetchImpl: typeof fetch,
    credentials: GmailCredentials,
    session: GmailSession,
    sleep: (ms: number) => Promise<void>,
    accessToken: string,
  ) {
    this.fetchImpl = fetchImpl;
    this.credentials = credentials;
    this.session = session;
    this.sleep = sleep;
    this.accessToken = accessToken;
  }

  static async connect(deps: GmailInboxDeps = {}): Promise<GmailResult<GmailInbox>> {
    const credentials = deps.credentials === undefined ? loadGmailInboxCredentials() : deps.credentials;
    if (!credentials) {
      return { ok: false, kind: "unconfigured", reason: "Gmailの読み取り用の資格情報が設定されていません" };
    }
    const fetchImpl = deps.fetchImpl ?? fetch;
    const session = sessionFor(deps.sessions ?? (deps.fetchImpl ? new Map() : sharedSessions), credentials);
    const token = await accessTokenFor(session, credentials, fetchImpl);
    if (!token.ok) return { ok: false, kind: token.kind, reason: token.reason };
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    return { ok: true, value: new GmailInbox(fetchImpl, credentials, session, sleep, token.accessToken) };
  }

  /** 1回呼ぶ。混雑の断りは待ってから、期限前に無効になったトークンは取り直してから、やり直す（#1127）。 */
  private async request<T>(
    path: string,
    init: { method?: string; body?: unknown; withDetail?: boolean } = {},
  ): Promise<GmailResult<T>> {
    let renewed = false;
    for (let attempt = 0; ; ) {
      const used = this.accessToken;
      const release = await this.session.slots.acquire(SLOT_WAIT_MS);
      if (!release) return { ok: false, kind: "failed", reason: "Gmail APIの空きを待ちきれませんでした" };
      // やり直しを待つ間は枠を空けておく。
      const { result, rateLimited, tokenRejected } = await this.requestOnce<T>(path, init, used).finally(release);
      if (tokenRejected && !renewed) {
        renewed = true;
        // 並んで走る別の呼び出しが先に取り直していれば、捨てずにそれを使う。
        if (this.session.accessToken === used) this.session.accessToken = null;
        const token = await accessTokenFor(this.session, this.credentials, this.fetchImpl);
        if (!token.ok) return { ok: false, kind: token.kind, reason: token.reason };
        this.accessToken = token.accessToken;
        continue;
      }
      const delay = RETRY_DELAYS_MS[attempt];
      if (!rateLimited || delay === undefined || Date.now() + delay > this.retryUntil) return result;
      attempt++;
      // 同時に断られた呼び出しが、また同時に送り直さないようにずらす。
      await this.sleep(delay * (0.75 + Math.random() * 0.5));
    }
  }

  private async requestOnce<T>(
    path: string,
    init: { method?: string; body?: unknown; withDetail?: boolean },
    accessToken: string,
  ): Promise<{ result: GmailResult<T>; rateLimited?: boolean; tokenRejected?: boolean }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(`${API}${path}`, {
        method: init.method ?? "GET",
        headers: {
          authorization: `Bearer ${accessToken}`,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const error = await readApiError(response);
        const rateLimited = isRateLimited(response.status, error.reason);
        const kind: GmailFailureKind = rateLimited
          ? "failed"
          : response.status === 401 || response.status === 403
            ? "unauthorized"
            : response.status === 404
              ? "not_found"
              : "failed";
        // 失敗の理由（Pub/Subの権限不足など）が要る呼び出しだけ、Googleが返したメッセージを添える。
        // 本文はメールの内容を含まないエラー応答なので、ログに残してよい。
        const detail = init.withDetail && error.message ? `: ${error.message}` : "";
        const code = error.reason ? `${response.status} ${error.reason}` : String(response.status);
        return {
          result: { ok: false, kind, reason: `Gmail APIがエラーを返しました（${code}）${detail}` },
          rateLimited,
          tokenRejected: response.status === 401,
        };
      }
      // batchModify は本文の無い 204 を返す。
      if (response.status === 204) return { result: { ok: true, value: undefined as T } };
      const text = await response.text();
      return { result: { ok: true, value: (text ? JSON.parse(text) : undefined) as T } };
    } catch (cause) {
      const aborted = cause instanceof Error && cause.name === "AbortError";
      return {
        result: {
          ok: false,
          kind: "failed",
          reason: aborted ? "Gmail APIがタイムアウトしました" : "Gmail APIへ接続できませんでした",
        },
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  /** 認可したGmailアカウントのメールアドレス。持ち主のメールアドレスとして応答に載せ、Morrow側で本人かを照合するのに使う。 */
  async profileEmail(): Promise<GmailResult<string>> {
    if (this.session.owner && this.session.accessToken === this.accessToken) return { ok: true, value: this.session.owner };
    const result = await this.request<{ emailAddress?: string }>("/profile");
    if (!result.ok) return result;
    const email = result.value?.emailAddress;
    if (typeof email !== "string" || !email) {
      return { ok: false, kind: "failed", reason: "Gmailのプロフィール応答が不正です" };
    }
    if (this.session.accessToken === this.accessToken) this.session.owner = email;
    return { ok: true, value: email };
  }

  /**
   * 受信トレイの変更をPub/Subのトピックへ通知させる（`users.watch`。#829）。
   * 期限は7日（応答の `expiration`＝ミリ秒のエポック）なので、呼び出し側が毎日かけ直す。
   * 同じ内容でかけ直しても上書きされるだけで害はない。
   */
  async watch(topicName: string): Promise<GmailResult<{ historyId: string; expiration: string }>> {
    const result = await this.request<{ historyId?: string; expiration?: string }>("/watch", {
      method: "POST",
      body: { labelIds: ["INBOX"], labelFilterBehavior: "INCLUDE", topicName },
      withDetail: true,
    });
    if (!result.ok) return result;
    const { historyId, expiration } = result.value ?? {};
    if (typeof historyId !== "string" || typeof expiration !== "string") {
      return { ok: false, kind: "failed", reason: "Gmailのwatch応答が不正です" };
    }
    return { ok: true, value: { historyId, expiration } };
  }

  async labels(): Promise<GmailResult<GmailLabel[]>> {
    const result = await this.request<{ labels?: { id: string; name: string; type?: string }[] }>("/labels");
    if (!result.ok) return result;
    const labels = (result.value?.labels ?? []).map((label) => ({
      id: label.id,
      name: label.name,
      type: label.type === "user" ? ("user" as const) : ("system" as const),
    }));
    return { ok: true, value: labels };
  }

  async list(query: ListQuery): Promise<GmailResult<MailPage>> {
    const params = new URLSearchParams({ maxResults: String(PAGE_SIZE) });
    for (const id of query.labelIds) params.append("labelIds", id);
    if (query.q) params.set("q", query.q);
    if (query.pageToken) params.set("pageToken", query.pageToken);
    if (query.includeSpamTrash) params.set("includeSpamTrash", "true");

    const listed = await this.request<{
      messages?: { id: string }[];
      nextPageToken?: string;
      resultSizeEstimate?: number;
    }>(`/messages?${params}`);
    if (!listed.ok) return listed;

    const ids = (listed.value?.messages ?? []).map((m) => m.id);
    const summaries: (MailSummary | null)[] = new Array(ids.length).fill(null);
    let failure: GmailResult<never> | null = null;
    let next = 0;
    const worker = async () => {
      while (next < ids.length && !failure) {
        const index = next++;
        const result = await this.request<GmailApiMessage>(
          `/messages/${encodeURIComponent(ids[index]!)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`,
        );
        if (result.ok) summaries[index] = toSummary(result.value);
        // 一覧を取ってからメタデータを取るまでに消えたメールは、黙って飛ばす。
        else if (result.kind !== "not_found") failure = result;
      }
    };
    await Promise.all(Array.from({ length: Math.min(METADATA_CONCURRENCY, ids.length) }, worker));
    if (failure) return failure;

    return {
      ok: true,
      value: {
        messages: summaries.filter((s): s is MailSummary => s !== null),
        nextPageToken: listed.value?.nextPageToken ?? null,
        resultSizeEstimate: listed.value?.resultSizeEstimate ?? 0,
      },
    };
  }

  async collect(query: CollectQuery): Promise<GmailResult<CollectResult>> {
    // `{}` はGmail検索のOR。`after:` は秒より後なので1秒手前から引き、受信日時で絞り直す。
    const q = `{${query.senders.map((s) => `from:${s}`).join(" ")}} after:${Math.floor(query.sinceMs / 1000) - 1}`;
    const ids: string[] = [];
    let partial = false;
    let pageToken: string | null = null;
    do {
      const params: URLSearchParams = new URLSearchParams({ maxResults: "100", q });
      if (pageToken) params.set("pageToken", pageToken);
      const listed: GmailResult<{ messages?: { id: string }[]; nextPageToken?: string }> = await this.request(
        `/messages?${params}`,
      );
      if (!listed.ok) {
        if (ids.length === 0) return listed;
        partial = true;
        break;
      }
      ids.push(...(listed.value?.messages ?? []).map((m) => m.id));
      pageToken = listed.value?.nextPageToken ?? null;
    } while (pageToken && ids.length < query.max);
    if (pageToken || ids.length > query.max) partial = true;

    const targets = ids.slice(0, query.max);
    const messages: MailDetail[] = [];
    let failure: (GmailResult<never> & { ok: false }) | null = null;
    let read = 0;
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const id = targets[next++]!;
        const result = await this.request<GmailApiMessage>(`/messages/${encodeURIComponent(id)}?format=full`);
        if (!result.ok) {
          // 一覧を取ってから読むまでに消えたメールは、欠落に数えない。
          if (result.kind !== "not_found") failure ??= result;
          continue;
        }
        read++;
        const summary = toSummary(result.value);
        if (summary.receivedAt === null || summary.receivedAt < query.sinceMs || !query.accept(summary)) continue;
        if (!(await this.loadBodyParts(id, result.value.payload))) {
          partial = true;
          continue;
        }
        messages.push(toDetail(result.value));
      }
    };
    await Promise.all(Array.from({ length: Math.min(METADATA_CONCURRENCY, targets.length) }, worker));
    if (failure) {
      if (read === 0) return failure;
      partial = true;
    }
    messages.sort((a, b) => (b.receivedAt ?? 0) - (a.receivedAt ?? 0));
    return { ok: true, value: { messages, partial } };
  }

  /** 大きい本文は `data` でなく `attachmentId` で返るので、取りに行って埋める。読めなければ false。 */
  private async loadBodyParts(id: string, part: GmailPart | undefined): Promise<boolean> {
    if (!part) return true;
    if (part.parts?.length) {
      for (const child of part.parts) if (!(await this.loadBodyParts(id, child))) return false;
      return true;
    }
    const body = part.body;
    if (!body?.attachmentId || body.data !== undefined) return true;
    if (!/^text\/(plain|html)$/i.test(part.mimeType ?? "") || isListedAttachment(part)) return true;
    const fetched = await this.request<{ data?: string }>(
      `/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(body.attachmentId)}`,
    );
    if (!fetched.ok || typeof fetched.value?.data !== "string") return false;
    body.data = fetched.value.data;
    return true;
  }

  async get(id: string): Promise<GmailResult<MailDetail>> {
    const result = await this.request<GmailApiMessage>(`/messages/${encodeURIComponent(id)}?format=full`);
    if (!result.ok) return result;
    return { ok: true, value: toDetail(result.value) };
  }

  async getAttachment(id: string, attachmentId: string): Promise<GmailResult<MailAttachmentContent>> {
    // Gmailの `body.attachmentId` は取得のたびに変わりうるので、安定した `partId` で部品を探し直す。
    const message = await this.request<GmailApiMessage>(`/messages/${encodeURIComponent(id)}?format=full`);
    if (!message.ok) return message;
    const part = findAttachmentPart(message.value.payload, attachmentId);
    if (!part) return { ok: false, kind: "not_found", reason: "添付が見つかりません" };
    const described = describeAttachment(part);
    if (described.size > MAX_ATTACHMENT_BYTES) return { ok: false, kind: "too_large", reason: "添付が大きすぎます" };
    let encoded = part.body?.data;
    if (encoded === undefined && part.body?.attachmentId) {
      const fetched = await this.request<{ data?: string }>(
        `/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(part.body.attachmentId)}`,
      );
      if (!fetched.ok) return fetched;
      encoded = fetched.value?.data;
    }
    const data = Buffer.from((encoded ?? "").replaceAll("-", "+").replaceAll("_", "/"), "base64");
    if (data.length > MAX_ATTACHMENT_BYTES) return { ok: false, kind: "too_large", reason: "添付が大きすぎます" };
    return {
      ok: true,
      value: { filename: part.filename || "(名前なし)", mimeType: described.mimeType, size: data.length, data },
    };
  }

  /** GmailのIDはアーカイブ後も変わらない。`batchModify` は無いIDでも成功しうるので、先に実在を確かめる。 */
  async archive(id: string): Promise<GmailResult<void>> {
    const found = await this.request<unknown>(`/messages/${encodeURIComponent(id)}?format=minimal`);
    if (!found.ok) return found;
    return this.apply([id], "archive", null);
  }

  /** 操作を適用する。ゴミ箱の出し入れは1件ずつ、それ以外は `batchModify` 1回で済ませる。 */
  async apply(ids: string[], action: MailAction, labelId: string | null): Promise<GmailResult<void>> {
    if (ids.length === 0) return { ok: true, value: undefined };
    if (action === "trash" || action === "untrash") {
      for (const id of ids) {
        const result = await this.request<unknown>(`/messages/${encodeURIComponent(id)}/${action}`, {
          method: "POST",
        });
        if (!result.ok) return result;
      }
      return { ok: true, value: undefined };
    }
    const change = labelChangeFor(action, labelId);
    if (!change) return { ok: false, kind: "failed", reason: "ラベルが指定されていません" };
    const result = await this.request<unknown>("/messages/batchModify", {
      method: "POST",
      body: { ids, ...change },
    });
    return result.ok ? { ok: true, value: undefined } : result;
  }
}
