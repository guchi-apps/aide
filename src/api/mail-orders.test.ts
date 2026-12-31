import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, it } from "node:test";
import { resetRateLimits } from "../auth/ratelimit.ts";
import type { ImapSession } from "../core/connectors/imap-inbox/client.ts";
import { isOrderMail, senderAddress } from "../core/connectors/order-mail/index.ts";
import { handleMailApiList, handleMailOrders, type MailApiDeps } from "./mail.ts";

/** Asset Manager向けの注文確認メールの口（#1213）。メールはすべて架空。 */

const TOKEN = "test-order-mail-token";
const auth = { authorization: `Bearer ${TOKEN}` };
const SINCE = "2026-01-01";
const AT = Date.parse("2026-01-01T12:00:00+09:00");

interface Captured {
  status: number;
  body: any;
}

async function call(
  deps: MailApiDeps & { max?: number },
  url = `/api/mail/orders?since=${SINCE}`,
  headers: Record<string, string> = auth,
  handler = handleMailOrders,
): Promise<Captured> {
  const captured: Captured = { status: 0, body: null };
  const res = {
    writeHead(status: number) {
      captured.status = status;
      return this;
    },
    end(payload?: string) {
      captured.body = payload ? JSON.parse(payload) : null;
    },
  } as unknown as ServerResponse;
  const req = { url, method: "GET", headers, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  await handler(req, res, { token: async () => TOKEN, failureDelayMs: 0, extraAccounts: [], ...deps });
  return captured;
}

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");

interface Fake {
  from: string;
  subject: string;
  at?: number;
  /** 本文を `attachmentId` で返す。 */
  largeBody?: boolean;
  status?: number;
}

function gmail(mails: Record<string, Fake>, opts: { listStatus?: number } = {}) {
  const urls: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") return json({ access_token: "a", expires_in: 3600 });
    urls.push(url.pathname + url.search);
    const path = url.pathname.replace("/gmail/v1/users/me", "");
    if (path === "/messages") {
      if (opts.listStatus) return json({}, opts.listStatus);
      return json({ messages: Object.keys(mails).map((id) => ({ id })) });
    }
    if (path.includes("/attachments/")) return json({ data: b64("大きい本文") });
    const id = path.split("/")[2]!;
    const mail = mails[id]!;
    if (mail.status) return json({}, mail.status);
    return json({
      id,
      threadId: `t-${id}`,
      internalDate: String(mail.at ?? AT),
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "From", value: mail.from },
          { name: "Subject", value: mail.subject },
        ],
        body: mail.largeBody ? { attachmentId: "big" } : { data: b64("本文") },
      },
    });
  }) as typeof fetch;
  const deps: MailApiDeps = {
    source: "gmail",
    fetchImpl,
    credentials: { clientId: "c", clientSecret: "s", refreshToken: "r" },
    sleep: async () => {},
  };
  return { deps, urls };
}

const AMAZON = "Amazon.co.jp <auto-confirm@amazon.co.jp>";
const RAKUTEN = '"楽天市場" <order@rakuten.co.jp>';

describe("注文確認メールの見分け方（#1213）", () => {
  it("差出人のアドレスと件名の両方が合うものだけ", () => {
    assert.ok(isOrderMail({ from: AMAZON, subject: "注文済み: テスト商品" }));
    assert.ok(isOrderMail({ from: RAKUTEN, subject: "【楽天市場】注文内容ご確認（自動配信メール）" }));
    assert.ok(!isOrderMail({ from: AMAZON, subject: "Re: 注文済み" }));
    assert.ok(!isOrderMail({ from: AMAZON, subject: "注文内容ご確認" }));
    assert.ok(!isOrderMail({ from: RAKUTEN, subject: "発送のお知らせ" }));
    assert.ok(!isOrderMail({ from: "x@example.com", subject: "注文済み" }));
  });

  it("表示名に紛れ込ませたアドレスは採らない", () => {
    assert.equal(senderAddress('"<auto-confirm@amazon.co.jp>" <x@example.com>'), "x@example.com");
    assert.equal(senderAddress("<auto-confirm@amazon.co.jp> <x@example.com>"), null);
    assert.equal(senderAddress("auto-confirm@amazon.co.jp <x@example.com>"), null);
    assert.equal(senderAddress("a@example.com, order@rakuten.co.jp"), null);
    assert.equal(senderAddress("auto-confirm@amazon.co.jp.example.com"), "auto-confirm@amazon.co.jp.example.com");
  });
});

describe("GET /api/mail/orders（#1213）", () => {
  beforeEach(() => resetRateLimits());

  it("該当するメールだけを本文つきで返す", async () => {
    const { deps, urls } = gmail({
      a: { from: AMAZON, subject: "注文済み: テスト商品" },
      b: { from: RAKUTEN, subject: "注文内容ご確認", largeBody: true, at: AT + 1 },
      c: { from: AMAZON, subject: "発送しました" },
      d: { from: "x@example.com", subject: "注文済み" },
      e: { from: AMAZON, subject: "注文済み", at: Date.parse("2025-12-31T23:59:59+09:00") },
    });
    const res = await call(deps);
    assert.equal(res.status, 200);
    assert.equal(res.body.partial, false);
    assert.deepEqual(res.body.messages, [
      { id: "b", threadId: "t-b", from: RAKUTEN, subject: "注文内容ご確認", receivedAt: AT + 1, text: "大きい本文", html: null },
      { id: "a", threadId: "t-a", from: AMAZON, subject: "注文済み: テスト商品", receivedAt: AT, text: "本文", html: null },
    ]);
    const list = new URL(urls[0]!, "http://x");
    assert.equal(list.searchParams.get("includeSpamTrash"), null);
    assert.equal(list.searchParams.getAll("labelIds").length, 0);
  });

  it("上限で打ち切る・一部が読めないときは partial", async () => {
    const mails = { a: { from: AMAZON, subject: "注文済み" }, b: { from: AMAZON, subject: "注文済み" } };
    const capped = await call({ ...gmail(mails).deps, max: 1 });
    assert.equal(capped.body.partial, true);
    assert.equal(capped.body.messages.length, 1);

    const broken = await call(gmail({ ...mails, b: { ...mails.b, status: 500 } }).deps);
    assert.equal(broken.body.partial, true);
    assert.equal(broken.body.messages.length, 1);
  });

  it("取得元が読めなければ502（未設定も）", async () => {
    assert.equal((await call(gmail({}, { listStatus: 500 }).deps)).status, 502);
    assert.equal((await call(gmail({ a: { from: AMAZON, subject: "注文済み", status: 500 } }).deps)).status, 502);
    assert.equal((await call({ source: "gmail", credentials: null })).status, 502);
  });

  it("鍵が無い・違うと401、未設定は503、since が不正なら400", async () => {
    const { deps } = gmail({});
    assert.equal((await call(deps, undefined, {})).status, 401);
    assert.equal((await call(deps, undefined, { authorization: "Bearer other" })).status, 401);
    assert.equal((await call({ ...deps, token: async () => null })).status, 503);
    for (const since of ["", "2026-1-1", "2026-02-30", "1767225600000"]) {
      assert.equal((await call(deps, `/api/mail/orders?since=${since}`)).status, 400, since);
    }
  });

  it("この鍵ではほかの口が通らず、ほかの口の鍵ではこの口が通らない", async () => {
    const saved = [process.env["AIDE_ORDER_MAIL_TOKEN"], process.env["AIDE_MAIL_API_TOKEN"]];
    process.env["AIDE_ORDER_MAIL_TOKEN"] = TOKEN;
    process.env["AIDE_MAIL_API_TOKEN"] = "mail-api-token-for-test";
    try {
      const env = { ...gmail({}).deps, token: undefined } as unknown as MailApiDeps;
      assert.equal((await call(env, undefined, { authorization: "Bearer mail-api-token-for-test" })).status, 401);
      assert.equal((await call(env, "/api/mail/messages", auth, handleMailApiList)).status, 401);
    } finally {
      for (const [i, name] of ["AIDE_ORDER_MAIL_TOKEN", "AIDE_MAIL_API_TOKEN"].entries()) {
        if (saved[i] === undefined) delete process.env[name];
        else process.env[name] = saved[i];
      }
    }
  });

  it("IMAPはアーカイブを含むフォルダを読み、ゴミ箱と迷惑メールは開かない", async () => {
    const locked: string[] = [];
    let folder = "";
    const source = (subject: string) =>
      Buffer.from(`Subject: ${subject}\r\nFrom: ${AMAZON}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nhello`);
    const session = {
      async connect() {},
      async logout() {},
      close() {},
      mailbox: { uidValidity: 7 },
      async list() {
        return [
          { path: "INBOX" },
          { path: "Junk", specialUse: "\\Junk" },
          { path: "Trash", specialUse: "\\Trash" },
          { path: "Archive", specialUse: "\\Archive" },
        ];
      },
      async getMailboxLock(path: string) {
        folder = path;
        locked.push(path);
        return { release() {} };
      },
      async search() {
        return folder === "INBOX" ? [1, 2] : [3];
      },
      async *fetch(range: string) {
        for (const uid of range.split(",").map(Number)) {
          yield {
            uid,
            envelope: { subject: uid === 2 ? "発送しました" : "注文済み", from: [{ address: "auto-confirm@amazon.co.jp" }] },
            internalDate: new Date(AT + uid),
          };
        }
      },
      async fetchOne(uid: string) {
        return { uid: Number(uid), size: uid === "3" ? 10 * 1024 * 1024 : 100, source: source("=?UTF-8?B?5rOo5paH5riI44G/?="), internalDate: new Date(AT + Number(uid)) };
      },
    } as unknown as ImapSession;
    const res = await call({
      source: "imap",
      imap: {
        credentials: { host: "imap.example.com", port: 993, user: "me@example.com", password: "pw", ownerEmail: null },
        createSession: () => session,
      },
    });
    assert.deepEqual(locked, ["INBOX", "Archive"]);
    assert.equal(res.status, 200);
    // 大きすぎて読み切れないメール（UID 3）は返さず、欠落を知らせる。
    assert.equal(res.body.partial, true);
    assert.deepEqual(res.body.messages.map((m: any) => [m.subject, m.text]), [["注文済み", "hello"]]);
  });
});
