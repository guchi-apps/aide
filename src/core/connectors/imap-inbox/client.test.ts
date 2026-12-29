import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  decodeLabelId,
  decodeMessageId,
  encodeLabelId,
  encodeMessageId,
  ImapInbox,
  loadImapCredentials,
  targetFor,
  type ImapCredentials,
  type ImapSession,
} from "./client.ts";
import { decodeMimeWords, parseMime } from "./mime.ts";
import { toDetail } from "../gmail-inbox/message.ts";
import { MultiMailInbox } from "../mail-accounts.ts";

const credentials: ImapCredentials = { host: "imap.example.com", port: 993, user: "me@example.com", password: "pw", ownerEmail: null };

interface Recorded {
  locked: string[];
  searched: Record<string, unknown>[];
  flagsAdded: [string, string[]][];
  flagsRemoved: [string, string[]][];
  moved: [string, string][];
  loggedOut: number;
}

function fakeSession(opts: { connectError?: unknown; uidValidity?: number; source?: string } = {}) {
  const rec: Recorded = { locked: [], searched: [], flagsAdded: [], flagsRemoved: [], moved: [], loggedOut: 0 };
  const uidValidity = opts.uidValidity ?? 7;
  const session: ImapSession = {
    async connect() {
      if (opts.connectError) throw opts.connectError;
    },
    async logout() {
      rec.loggedOut++;
    },
    close() {},
    async list() {
      return [
        { path: "INBOX" },
        { path: "Sent", specialUse: "\\Sent" },
        { path: "Trash", specialUse: "\\Trash" },
        { path: "Archive", specialUse: "\\Archive" },
        { path: "仕事" },
      ];
    },
    async getMailboxLock(path) {
      rec.locked.push(path);
      return { release() {} };
    },
    mailbox: { uidValidity },
    async search(query) {
      rec.searched.push(query);
      return [3, 10, 5];
    },
    async *fetch() {
      yield { uid: 10, flags: new Set<string>(), envelope: { subject: "新着", from: [{ name: "山田", address: "y@example.com" }] }, internalDate: new Date(1_700_000_000_000) };
      yield { uid: 5, flags: new Set(["\\Seen", "\\Flagged"]), envelope: { subject: "既読", from: [{ address: "a@example.com" }] }, internalDate: new Date(1_600_000_000_000) };
      yield { uid: 3, flags: new Set(["\\Seen"]), envelope: { subject: "古い", from: [] }, internalDate: new Date(1_500_000_000_000) };
    },
    async fetchOne() {
      return {
        uid: 10,
        flags: new Set<string>(),
        internalDate: new Date(1_700_000_000_000),
        source: Buffer.from(opts.source ?? "Subject: =?UTF-8?B?44GT44KT44Gr44Gh44Gv?=\r\nFrom: Y <y@example.com>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nhello"),
      };
    },
    async messageFlagsAdd(range, flags) {
      rec.flagsAdded.push([range, flags]);
      return true;
    },
    async messageFlagsRemove(range, flags) {
      rec.flagsRemoved.push([range, flags]);
      return true;
    },
    async messageMove(range, destination) {
      rec.moved.push([range, destination]);
      return {};
    },
  };
  return { session, rec };
}

async function inboxWith(session: ImapSession, creds: ImapCredentials | null = credentials) {
  const result = await ImapInbox.connect({ credentials: creds, createSession: () => session });
  assert.equal(result.ok, true);
  return (result as { ok: true; value: ImapInbox }).value;
}

describe("loadImapCredentials", () => {
  const names = ["AIDE_IMAP_HOST", "AIDE_IMAP_PORT", "AIDE_IMAP_USER", "AIDE_IMAP_PASSWORD", "AIDE_IMAP_OWNER_EMAIL"];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  afterEach(() => {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  });

  it("host・user・passwordが揃わなければ null、ポートの既定は993", () => {
    for (const n of names) delete process.env[n];
    assert.equal(loadImapCredentials(), null);
    process.env["AIDE_IMAP_HOST"] = "imap.example.com";
    process.env["AIDE_IMAP_USER"] = "me@example.com";
    assert.equal(loadImapCredentials(), null);
    process.env["AIDE_IMAP_PASSWORD"] = "pw";
    assert.equal(loadImapCredentials()?.port, 993);
    process.env["AIDE_IMAP_PORT"] = "abc";
    assert.equal(loadImapCredentials()?.port, 993);
    process.env["AIDE_IMAP_PORT"] = "143";
    assert.equal(loadImapCredentials()?.port, 143);
  });
});

describe("IDの符号化", () => {
  it("メッセージIDは往復でき、不正な形は null", () => {
    const id = encodeMessageId("仕事/2024", 7, 42);
    assert.deepEqual(decodeMessageId(id), { folder: "仕事/2024", uidValidity: "7", uid: 42 });
    assert.equal(decodeMessageId("abc"), null);
    assert.equal(decodeMessageId("a.b.c"), null);
    assert.equal(decodeMessageId(`${encodeMessageId("INBOX", 1, 1).split(".")[0]}.1.0`), null);
  });

  it("ラベルID（フォルダ）は往復でき、Gmailのラベルは対象外", () => {
    assert.equal(decodeLabelId(encodeLabelId("仕事")), "仕事");
    assert.equal(decodeLabelId("INBOX"), null);
    assert.equal(decodeLabelId("Label_12"), null);
  });
});

describe("targetFor（タブ→フォルダ・条件）", () => {
  it("受信トレイ・未読・スター・ゴミ箱・すべて・フォルダ", () => {
    assert.deepEqual(targetFor(["INBOX"]), { folder: "INBOX", special: null, unseenOnly: false, flaggedOnly: false });
    assert.deepEqual(targetFor(["INBOX", "UNREAD"]), { folder: "INBOX", special: null, unseenOnly: true, flaggedOnly: false });
    assert.deepEqual(targetFor(["STARRED"]), { folder: "INBOX", special: null, unseenOnly: false, flaggedOnly: true });
    assert.deepEqual(targetFor(["TRASH"]), { folder: null, special: "\\Trash", unseenOnly: false, flaggedOnly: false });
    assert.deepEqual(targetFor([]), { folder: null, special: "\\All", unseenOnly: false, flaggedOnly: false });
    assert.equal(targetFor([encodeLabelId("仕事")]).folder, "仕事");
  });
});

describe("ImapInbox", () => {
  it("接続情報が無ければ unconfigured", async () => {
    const result = await ImapInbox.connect({ credentials: null });
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.kind, "unconfigured");
  });

  it("持ち主のメールアドレスはユーザー名、アドレスでなければ AIDE_IMAP_OWNER_EMAIL、どちらも無ければ断る", async () => {
    const { session } = fakeSession();
    const plain = await inboxWith(session);
    assert.deepEqual(await plain.profileEmail(), { ok: true, value: "me@example.com" });
    const user = await inboxWith(session, { ...credentials, user: "mailuser" });
    const refused = await user.profileEmail();
    assert.equal(refused.ok, false);
    const owner = await inboxWith(session, { ...credentials, user: "mailuser", ownerEmail: "me@example.com" });
    assert.deepEqual(await owner.profileEmail(), { ok: true, value: "me@example.com" });
  });

  it("認証失敗は unauthorized、その他の接続失敗は failed（理由に接続先や資格情報を含めない）", async () => {
    const bad = fakeSession({ connectError: Object.assign(new Error("secret pw"), { authenticationFailed: true }) });
    const a = await (await inboxWith(bad.session)).list({ labelIds: ["INBOX"], q: "", pageToken: null, includeSpamTrash: false });
    assert.equal(!a.ok && a.kind, "unauthorized");
    const down = fakeSession({ connectError: Object.assign(new Error("imap.example.com pw"), { code: "ECONNREFUSED" }) });
    const b = await (await inboxWith(down.session)).list({ labelIds: ["INBOX"], q: "", pageToken: null, includeSpamTrash: false });
    assert.equal(!b.ok && b.kind, "failed");
    assert.ok(!b.ok && !b.reason.includes("example.com") && !b.reason.includes("pw"));
  });

  it("フォルダの一覧は特殊フォルダ・INBOXを除いてラベルとして返す", async () => {
    const { session } = fakeSession();
    const labels = await (await inboxWith(session)).labels();
    assert.deepEqual(labels.ok && labels.value.map((l) => l.name), ["仕事"]);
  });

  it("一覧は新しいUID順で、未読・スターを写し、接続を閉じる", async () => {
    const { session, rec } = fakeSession();
    const page = await (await inboxWith(session)).list({ labelIds: ["INBOX", "UNREAD"], q: "請求", pageToken: null, includeSpamTrash: false });
    assert.equal(page.ok, true);
    if (!page.ok) return;
    assert.deepEqual(rec.locked, ["INBOX"]);
    assert.deepEqual(rec.searched[0], { seen: false, text: "請求" });
    assert.deepEqual(page.value.messages.map((m) => m.subject), ["新着", "既読", "古い"]);
    assert.deepEqual(page.value.messages.map((m) => m.unread), [true, false, false]);
    assert.deepEqual(page.value.messages.map((m) => m.starred), [false, true, false]);
    assert.equal(page.value.messages[0]!.from, '"山田" <y@example.com>');
    assert.equal(page.value.nextPageToken, null);
    assert.equal(rec.loggedOut, 1);
  });

  it("ゴミ箱タブは \\Trash のフォルダを開く", async () => {
    const { session, rec } = fakeSession();
    await (await inboxWith(session)).list({ labelIds: ["TRASH"], q: "", pageToken: null, includeSpamTrash: true });
    assert.deepEqual(rec.locked, ["Trash"]);
  });

  it("本文は MIME を解いて返し、UIDVALIDITY が違えば not_found", async () => {
    const { session } = fakeSession();
    const id = encodeMessageId("INBOX", 7, 10);
    const ok = await (await inboxWith(session)).get(id);
    assert.equal(ok.ok && ok.value.subject, "こんにちは");
    assert.equal(ok.ok && ok.value.text, "hello");
    const changed = fakeSession({ uidValidity: 8 });
    const stale = await (await inboxWith(changed.session)).get(id);
    assert.equal(!stale.ok && stale.kind, "not_found");
    const bad = await (await inboxWith(session)).get("zzz");
    assert.equal(!bad.ok && bad.kind, "not_found");
  });

  it("操作: 既読/スターはフラグ、ゴミ箱・アーカイブ・戻しは移動、完全削除とラベルは持たない", async () => {
    const { session, rec } = fakeSession();
    const inbox = await inboxWith(session);
    const a = encodeMessageId("INBOX", 7, 10);
    const b = encodeMessageId("INBOX", 7, 11);
    assert.equal((await inbox.apply([a, b], "read", null)).ok, true);
    assert.equal((await inbox.apply([a], "unread", null)).ok, true);
    assert.equal((await inbox.apply([a], "star", null)).ok, true);
    assert.equal((await inbox.apply([a], "unstar", null)).ok, true);
    assert.equal((await inbox.apply([a], "trash", null)).ok, true);
    assert.equal((await inbox.apply([a], "archive", null)).ok, true);
    assert.equal((await inbox.apply([a], "untrash", null)).ok, true);
    assert.deepEqual(rec.flagsAdded, [["10,11", ["\\Seen"]], ["10", ["\\Flagged"]]]);
    assert.deepEqual(rec.flagsRemoved, [["10", ["\\Seen"]], ["10", ["\\Flagged"]]]);
    assert.deepEqual(rec.moved, [["10", "Trash"], ["10", "Archive"], ["10", "INBOX"]]);
    const label = await inbox.apply([a], "label-add", "Fxx");
    assert.equal(label.ok, false);
  });

  it("操作: \\Archive が無く \\All だけ（Gmail）なら、アーカイブは \\All へ移動し、戻しは INBOX へ移動する", async () => {
    const { session, rec } = fakeSession();
    session.list = async () => [
      { path: "INBOX" },
      { path: "[Gmail]/All Mail", specialUse: "\\All" },
      { path: "[Gmail]/Trash", specialUse: "\\Trash" },
    ];
    const inbox = await inboxWith(session);
    assert.equal((await inbox.apply([encodeMessageId("INBOX", 7, 10)], "archive", null)).ok, true);
    assert.equal((await inbox.apply([encodeMessageId("[Gmail]/All Mail", 7, 20)], "inbox", null)).ok, true);
    assert.deepEqual(rec.moved, [["10", "[Gmail]/All Mail"], ["20", "INBOX"]]);
  });

  it("操作: \\Archive も \\All も無ければアーカイブは失敗する", async () => {
    const { session, rec } = fakeSession();
    session.list = async () => [{ path: "INBOX" }];
    const result = await (await inboxWith(session)).apply([encodeMessageId("INBOX", 7, 10)], "archive", null);
    assert.equal(!result.ok && result.kind, "failed");
    assert.deepEqual(rec.moved, []);
  });

  it("archive: 移動が断られたら失敗し、UIDVALIDITY違い・形の違うIDは not_found（#942）", async () => {
    const { session, rec } = fakeSession();
    const inbox = await inboxWith(session);
    assert.equal((await inbox.archive(encodeMessageId("INBOX", 7, 10))).ok, true);
    assert.deepEqual(rec.moved, [["10", "Archive"]]);
    for (const id of [encodeMessageId("INBOX", 8, 10), "abc"]) {
      const result = await inbox.archive(id);
      assert.equal(!result.ok && result.kind, "not_found");
    }
    session.messageMove = async () => false;
    const refused = await inbox.archive(encodeMessageId("INBOX", 7, 10));
    assert.equal(!refused.ok && refused.kind, "failed");
  });

  it("操作: UIDVALIDITY が変わっていれば何も変えない", async () => {
    const { session, rec } = fakeSession({ uidValidity: 9 });
    const result = await (await inboxWith(session)).apply([encodeMessageId("INBOX", 7, 10)], "trash", null);
    assert.equal(!result.ok && result.kind, "not_found");
    assert.deepEqual(rec.moved, []);
  });
});

describe("Message-ID での探し直し（#967）", () => {
  const MESSAGE_ID = "<abc+1@example.com>";
  type Stored = { uid: number; messageId: string | null };

  /** フォルダごとにメールを持つ偽のサーバー。HEADER検索は実サーバーと同じ部分一致。 */
  function folderSession(folders: Record<string, Stored[]>, specialUse: Record<string, string> = {}) {
    const { session, rec } = fakeSession();
    let open = "";
    session.list = async () => Object.keys(folders).map((path) => ({ path, specialUse: specialUse[path] }));
    session.getMailboxLock = async (path) => {
      if (!folders[path]) throw Object.assign(new Error("no mailbox"), { mailboxMissing: true, responseStatus: "NO" });
      open = path;
      rec.locked.push(path);
      return { release() {} };
    };
    session.search = async (query) => {
      rec.searched.push(query);
      const wanted = (query["header"] as Record<string, string>)["message-id"]!;
      return folders[open]!.filter((m) => m.messageId?.includes(wanted)).map((m) => m.uid);
    };
    session.fetch = async function* (range: string) {
      const uids = range.split(",").map(Number);
      for (const m of folders[open]!.filter((x) => uids.includes(x.uid))) {
        yield { uid: m.uid, envelope: { messageId: m.messageId ?? undefined } };
      }
    };
    session.fetchOne = async (range) => {
      const m = folders[open]!.find((x) => x.uid === Number(range));
      if (!m) return false;
      const head = m.messageId ? `Message-ID:\r\n ${m.messageId}\r\n` : "";
      return { uid: m.uid, source: Buffer.from(`${head}Subject: s\r\n\r\nbody`) };
    };
    return { session, rec };
  }

  const oldId = encodeMessageId("INBOX", 7, 10);

  it("本文は rfcMessageId を返し、ヘッダーが無ければ null", async () => {
    const { session } = folderSession({ INBOX: [{ uid: 10, messageId: MESSAGE_ID }, { uid: 11, messageId: null }] });
    const inbox = await inboxWith(session);
    const withHeader = await inbox.get(oldId);
    assert.equal(withHeader.ok && withHeader.value.rfcMessageId, MESSAGE_ID);
    const without = await inbox.get(encodeMessageId("INBOX", 7, 11));
    assert.equal(without.ok && without.value.rfcMessageId, null);
  });

  it("移したメールを元のID＋rfcMessageIdで引け、返ったIDで以後も引ける。指定が無ければ not_found", async () => {
    const { session, rec } = folderSession(
      { INBOX: [], Archive: [{ uid: 3, messageId: MESSAGE_ID }] },
      { Archive: "\\Archive" },
    );
    const inbox = await inboxWith(session);
    const plain = await inbox.get(oldId);
    assert.equal(!plain.ok && plain.kind, "not_found");
    assert.deepEqual(rec.searched, []);

    const found = await inbox.get(oldId, MESSAGE_ID);
    assert.ok(found.ok);
    assert.equal(found.value.id, encodeMessageId("Archive", 7, 3));
    assert.equal(found.value.rfcMessageId, MESSAGE_ID);
    const again = await inbox.get(found.value.id);
    assert.equal(again.ok && again.value.id, found.value.id);
  });

  it("元のフォルダが消えていても、ゴミ箱まで探す", async () => {
    const { session } = folderSession({ INBOX: [], Trash: [{ uid: 4, messageId: MESSAGE_ID }] }, { Trash: "\\Trash" });
    const found = await (await inboxWith(session)).get(encodeMessageId("消えた", 7, 1), MESSAGE_ID);
    assert.equal(found.ok && found.value.id, encodeMessageId("Trash", 7, 4));
  });

  it("複数あれば受信トレイ → アーカイブの順。部分一致だけのメールは採らない", async () => {
    const folders = {
      仕事: [{ uid: 1, messageId: MESSAGE_ID }],
      "All Mail": [{ uid: 2, messageId: MESSAGE_ID }],
      INBOX: [{ uid: 5, messageId: `${MESSAGE_ID}.other` }],
    };
    const { session, rec } = folderSession(folders, { "All Mail": "\\All" });
    const inbox = await inboxWith(session);
    const found = await inbox.get(encodeMessageId("仕事", 6, 1), MESSAGE_ID);
    assert.equal(found.ok && found.value.id, encodeMessageId("All Mail", 7, 2));
    // 元のID → INBOXを検索 → All Mail を検索して読む。
    assert.deepEqual(rec.locked, ["仕事", "INBOX", "All Mail", "All Mail"]);
    folders.INBOX.push({ uid: 6, messageId: MESSAGE_ID });
    const inInbox = await inbox.get(encodeMessageId("仕事", 6, 1), MESSAGE_ID);
    assert.equal(inInbox.ok && inInbox.value.id, encodeMessageId("INBOX", 7, 6));
  });

  it("どこにも無ければ not_found。改行を含む値は検索に使わない", async () => {
    const { session, rec } = folderSession({ INBOX: [] });
    const inbox = await inboxWith(session);
    const missing = await inbox.get(oldId, MESSAGE_ID);
    assert.equal(!missing.ok && missing.kind, "not_found");
    rec.searched.length = 0;
    const bad = await inbox.get(oldId, "<a>\r\nA1 LOGOUT");
    assert.equal(!bad.ok && bad.kind, "not_found");
    assert.deepEqual(rec.searched, []);
  });

  it("複数アカウントでは、接頭辞のアカウントを探して接頭辞付きの今のIDを返す", async () => {
    const main = folderSession({ INBOX: [] });
    const sub = folderSession({ INBOX: [], Archive: [{ uid: 3, messageId: MESSAGE_ID }] });
    const multi = await MultiMailInbox.connect(
      await inboxWith(main.session),
      [{ key: "sub", name: "サブ", credentials }],
      { createSession: () => sub.session },
    );
    assert.ok(multi.ok);
    const found = await multi.value.get(`sub~${oldId}`, MESSAGE_ID);
    assert.equal(found.ok && found.value.id, `sub~${encodeMessageId("Archive", 7, 3)}`);
    assert.deepEqual(main.rec.locked, []);
  });
});

describe("parseMime", () => {
  it("multipart/alternative のHTMLとテキスト、quoted-printable・base64、添付を畳む", () => {
    const raw = [
      "Subject: =?ISO-2022-JP?B?GyRCJTUlcyVXJWsbKEI=?=",
      "To: a@example.com",
      'Content-Type: multipart/mixed; boundary="outer"',
      "",
      "--outer",
      'Content-Type: multipart/alternative; boundary="inner"',
      "",
      "--inner",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "=E3=81=82=E3=81=84",
      "--inner",
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("<p>HTML</p>").toString("base64"),
      "--inner--",
      "--outer",
      'Content-Type: application/pdf; name="請求.pdf"',
      'Content-Disposition: attachment; filename="invoice.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("PDFDATA").toString("base64"),
      "--outer--",
      "",
    ].join("\r\n");
    const detail = toDetail({ id: "x", payload: parseMime(Buffer.from(raw)) });
    assert.equal(detail.subject, "サンプル");
    assert.equal(detail.text, "あい");
    assert.equal(detail.html, "<p>HTML</p>");
    assert.deepEqual(detail.attachments.map((a) => a.filename), ["invoice.pdf"]);
    assert.equal(detail.to, "a@example.com");
  });

  it("charset の無いISO-2022-JP本文を読める（#771）", () => {
    const body = Buffer.from([0x1b, 0x24, 0x42, 0x24, 0x22, 0x1b, 0x28, 0x42]);
    const raw = Buffer.concat([Buffer.from("Content-Type: text/plain\r\n\r\n"), body]);
    assert.equal(toDetail({ id: "x", payload: parseMime(raw) }).text, "あ");
  });

  it("IMAPの添付・埋め込み画像は部品番号で開き直しても同じIDで取り出せ、25MB超は too_large（#867）", async () => {
    const raw = [
      "Subject: x",
      'Content-Type: multipart/related; boundary="o"',
      "",
      "--o",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<img src="cid:logo@x">',
      "--o",
      "Content-Type: image/png",
      "Content-ID: <logo@x>",
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("PNG").toString("base64"),
      "--o",
      'Content-Type: application/pdf; name="a.pdf"',
      'Content-Disposition: attachment; filename="a.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("PDFDATA").toString("base64"),
      "--o--",
      "",
    ].join("\r\n");
    const { session } = fakeSession({ source: raw });
    const inbox = await inboxWith(session);
    const id = encodeMessageId("INBOX", 7, 10);
    const first = await inbox.get(id);
    const second = await inbox.get(id);
    assert.ok(first.ok && second.ok);
    assert.deepEqual(first.value.attachments, second.value.attachments);
    assert.deepEqual(
      first.value.attachments.map((a) => [a.attachmentId, a.contentId, a.inline, a.filename]),
      [["2", "logo@x", true, "(名前なし)"], ["3", null, false, "a.pdf"]],
    );
    const img = await inbox.getAttachment(id, "2");
    assert.ok(img.ok);
    assert.equal(img.value.data.toString(), "PNG");
    assert.equal(img.value.mimeType, "image/png");
    const pdf = await inbox.getAttachment(id, "3");
    assert.ok(pdf.ok);
    assert.equal(pdf.value.data.toString(), "PDFDATA");
    const missing = await inbox.getAttachment(id, "1");
    assert.ok(!missing.ok && missing.kind === "not_found");

    const bigRaw = raw.replace(Buffer.from("PDFDATA").toString("base64"), Buffer.alloc(26_214_401).toString("base64"));
    const big = await (await inboxWith(fakeSession({ source: bigRaw }).session)).getAttachment(id, "3");
    assert.ok(!big.ok && big.kind === "too_large");
  });

  it("RFC 2047 の連続する語を連結して解く", () => {
    assert.equal(decodeMimeWords("=?UTF-8?Q?a_b?= =?UTF-8?Q?c?="), "a bc");
  });
});

describe("同時接続の上限とログインのやり直し（#1127）", () => {
  const id = encodeMessageId("INBOX", 7, 10);
  const timing = { slotWaitMs: 1_000, loginRetryMs: 0 };
  // 枠はアカウントごとにプロセスで共有するので、テストごとに別のアカウントにする。
  const account = (user: string): ImapCredentials => ({ ...credentials, user });

  async function open(user: string, createSession: () => ImapSession, over: Partial<typeof timing> = {}) {
    const inbox = await ImapInbox.connect({ credentials: account(user), createSession, timing: { ...timing, ...over } });
    assert.ok(inbox.ok);
    return inbox.value;
  }

  it("何件も同時にアーカイブしても、開く接続は4本まで。すべて成功する", async () => {
    let now = 0;
    let max = 0;
    const inbox = await open("many@example.com", () => {
      const { session } = fakeSession();
      return {
        ...session,
        async connect() {
          max = Math.max(max, ++now);
          await new Promise((resolve) => setTimeout(resolve, 2));
        },
        async logout() {
          now--;
        },
      };
    });
    const results = await Promise.all(Array.from({ length: 50 }, () => inbox.archive(id)));
    assert.ok(results.every((r) => r.ok));
    assert.equal(max, 4);
    assert.equal(now, 0);
  });

  it("空きを待ちきれなければ failed。空いた後はまた使える", async () => {
    let finish = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const inbox = await open("slow@example.com", () => ({ ...fakeSession().session, connect: () => gate }), { slotWaitMs: 5 });
    const running = Array.from({ length: 4 }, () => inbox.archive(id));
    const refused = await inbox.archive(id);
    assert.equal(!refused.ok && refused.kind, "failed");
    finish();
    assert.ok((await Promise.all(running)).every((r) => r.ok));
    assert.ok((await inbox.archive(id)).ok);
  });

  it("本文の取得が並んでいても、一覧と操作を先に通す", async () => {
    const order: string[] = [];
    const inbox = await open("order@example.com", () => fakeSession().session);
    const gets = Array.from({ length: 20 }, () => inbox.get(id).then(() => order.push("get")));
    await Promise.all([...gets, inbox.archive(id).then(() => order.push("archive"))]);
    assert.ok(order.indexOf("archive") < 10, `archive は ${order.indexOf("archive")} 番目`);
  });

  it("混雑の断りは1回だけやり直し、続けば failed", async () => {
    const busy = { authenticationFailed: true, serverResponseCode: "ALERT", response: "Too many simultaneous connections." };
    let n = 0;
    const once = await open("busy1@example.com", () => fakeSession(n++ === 0 ? { connectError: busy } : {}).session);
    assert.ok((await once.archive(id)).ok);
    assert.equal(n, 2);

    n = 0;
    const always = await open("busy2@example.com", () => (n++, fakeSession({ connectError: busy }).session));
    const result = await always.archive(id);
    assert.equal(!result.ok && result.kind, "failed");
    assert.equal(n, 2);
  });

  it("パスワードの誤りは繰り返さず unauthorized", async () => {
    for (const error of [
      { authenticationFailed: true, serverResponseCode: "AUTHENTICATIONFAILED", response: "Invalid credentials" },
      { authenticationFailed: true, serverResponseCode: "ALERT", response: "Application-specific password required" },
    ]) {
      let n = 0;
      const inbox = await open("wrong@example.com", () => (n++, fakeSession({ connectError: error }).session));
      const result = await inbox.archive(id);
      assert.equal(!result.ok && result.kind, "unauthorized");
      assert.equal(n, 1);
    }
  });
});
