import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { GmailInbox, labelChangeFor, loadGmailInboxCredentials, type GmailSession } from "./client.ts";

const credentials = { clientId: "id", clientSecret: "secret", refreshToken: "refresh" };

interface Call {
  url: string;
  method: string;
  body: string | undefined;
}

/** トークン取得と Gmail API を差し替える。`routes` は URL の一部に一致した最初の応答を返す。 */
function fakeFetch(routes: [string, () => Response][]): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return Response.json({ access_token: "access" });
    }
    const route = routes.find(([part]) => url.includes(part));
    return route ? route[1]() : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("loadGmailInboxCredentials", () => {
  const names = ["AIDE_GMAIL_CLIENT_ID", "AIDE_GMAIL_CLIENT_SECRET", "AIDE_GMAIL_INBOX_REFRESH_TOKEN", "AIDE_GMAIL_REFRESH_TOKEN"];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  afterEach(() => {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  });

  it("送信用のリフレッシュトークンでは代わりにならない（条件2）", () => {
    process.env["AIDE_GMAIL_CLIENT_ID"] = "id";
    process.env["AIDE_GMAIL_CLIENT_SECRET"] = "secret";
    process.env["AIDE_GMAIL_REFRESH_TOKEN"] = "send-token";
    delete process.env["AIDE_GMAIL_INBOX_REFRESH_TOKEN"];
    assert.equal(loadGmailInboxCredentials(), null);
    process.env["AIDE_GMAIL_INBOX_REFRESH_TOKEN"] = "inbox-token";
    assert.equal(loadGmailInboxCredentials()?.refreshToken, "inbox-token");
  });
});

describe("GmailInbox.archive（#942）", () => {
  it("実在を確かめてから受信トレイを外し、無いIDは何も変えずに not_found", async () => {
    const { fetchImpl, calls } = fakeFetch([
      ["/messages/batchModify", () => new Response(null, { status: 204 })],
      ["/messages/a1?format=minimal", () => Response.json({ id: "a1" })],
    ]);
    const inbox = await GmailInbox.connect({ credentials, fetchImpl });
    assert.ok(inbox.ok);
    const missing = await inbox.value.archive("zz");
    assert.equal(!missing.ok && missing.kind, "not_found");
    assert.ok(!calls.some((c) => c.url.endsWith("/messages/batchModify")));
    assert.ok((await inbox.value.archive("a1")).ok);
    const batch = calls.find((c) => c.url.endsWith("/messages/batchModify"))!;
    assert.deepEqual(JSON.parse(batch.body!), { ids: ["a1"], addLabelIds: [], removeLabelIds: ["INBOX"] });
  });
});

describe("labelChangeFor", () => {
  it("操作をラベルの付け外しへ写す", () => {
    assert.deepEqual(labelChangeFor("read", null), { addLabelIds: [], removeLabelIds: ["UNREAD"] });
    assert.deepEqual(labelChangeFor("archive", null), { addLabelIds: [], removeLabelIds: ["INBOX"] });
    assert.deepEqual(labelChangeFor("label-add", "Label_1"), { addLabelIds: ["Label_1"], removeLabelIds: [] });
    assert.equal(labelChangeFor("label-add", null), null);
    assert.equal(labelChangeFor("trash", null), null);
  });
});

describe("GmailInbox", () => {
  it("資格情報が無ければ unconfigured", async () => {
    const result = await GmailInbox.connect({ credentials: null });
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.kind, "unconfigured");
  });

  it("トークンが失効していれば unauthorized", async () => {
    const fetchImpl = (async () => new Response("bad", { status: 400 })) as typeof fetch;
    const result = await GmailInbox.connect({ credentials, fetchImpl });
    assert.equal(!result.ok && result.kind, "unauthorized");
  });

  it("一覧はIDの順を保ってメタデータを集め、途中で消えたものは飛ばす", async () => {
    const { fetchImpl, calls } = fakeFetch([
      ["/messages?", () => Response.json({ messages: [{ id: "a1" }, { id: "b2" }, { id: "c3" }], nextPageToken: "next" })],
      ["/messages/a1?", () => Response.json({ id: "a1", labelIds: ["INBOX"], payload: { headers: [{ name: "Subject", value: "A" }] } })],
      ["/messages/c3?", () => Response.json({ id: "c3", labelIds: ["INBOX"], payload: { headers: [{ name: "Subject", value: "C" }] } })],
    ]);
    const inbox = await GmailInbox.connect({ credentials, fetchImpl });
    assert.ok(inbox.ok);
    const page = await inbox.value.list({ labelIds: ["INBOX", "UNREAD"], q: "from:x", pageToken: null, includeSpamTrash: false });
    assert.ok(page.ok);
    assert.deepEqual(page.value.messages.map((m) => m.subject), ["A", "C"]);
    assert.equal(page.value.nextPageToken, "next");
    const listUrl = new URL(calls.find((c) => c.url.includes("/messages?"))!.url);
    assert.deepEqual(listUrl.searchParams.getAll("labelIds"), ["INBOX", "UNREAD"]);
    assert.equal(listUrl.searchParams.get("q"), "from:x");
  });

  it("添付は partId で探し直して取り出し、25MB超は取りに行かず too_large（#867）", async () => {
    const payload = (volatile: string) => ({
      id: "m1",
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          { partId: "0", mimeType: "text/plain", body: { data: "aGk" } },
          { partId: "1", mimeType: "application/pdf", filename: "a.pdf", body: { attachmentId: volatile, size: 3 } },
          { partId: "2", mimeType: "application/zip", filename: "big.zip", body: { attachmentId: "big", size: 26_214_401 } },
        ],
      },
    });
    let n = 0;
    const { fetchImpl, calls } = fakeFetch([
      ["/messages/m1?", () => Response.json(payload(`v${++n}`))],
      ["/attachments/v1", () => Response.json({ size: 3, data: "AQL_" })],
      ["/attachments/v2", () => Response.json({ size: 3, data: "AQL_" })],
    ]);
    const inbox = await GmailInbox.connect({ credentials, fetchImpl });
    assert.ok(inbox.ok);
    // body.attachmentId は取得のたびに変わるが、partId の "1" で同じ部品を取れる。
    for (let i = 0; i < 2; i++) {
      const got = await inbox.value.getAttachment("m1", "1");
      assert.ok(got.ok);
      assert.equal(got.value.filename, "a.pdf");
      assert.deepEqual([...got.value.data], [1, 2, 255]);
    }
    const detail = await inbox.value.get("m1");
    assert.ok(detail.ok);
    assert.equal(detail.value.attachments[0]!.attachmentId, "1");
    const big = await inbox.value.getAttachment("m1", "2");
    assert.ok(!big.ok && big.kind === "too_large");
    assert.ok(!calls.some((c) => c.url.includes("/attachments/big")));
    const none = await inbox.value.getAttachment("m1", "0");
    assert.ok(!none.ok && none.kind === "not_found");
  });

  it("ラベル系の操作は batchModify を1回、ゴミ箱は1件ずつ trash を呼ぶ。完全削除は呼ばない", async () => {
    const { fetchImpl, calls } = fakeFetch([
      ["/messages/batchModify", () => new Response(null, { status: 204 })],
      ["/trash", () => Response.json({})],
    ]);
    const inbox = await GmailInbox.connect({ credentials, fetchImpl });
    assert.ok(inbox.ok);

    assert.ok((await inbox.value.apply(["a1", "b2"], "archive", null)).ok);
    const batch = calls.find((c) => c.url.endsWith("/messages/batchModify"))!;
    assert.equal(batch.method, "POST");
    assert.deepEqual(JSON.parse(batch.body!), { ids: ["a1", "b2"], addLabelIds: [], removeLabelIds: ["INBOX"] });

    assert.ok((await inbox.value.apply(["a1", "b2"], "trash", null)).ok);
    assert.deepEqual(
      calls.filter((c) => c.url.endsWith("/trash")).map((c) => c.url.split("/messages/")[1]),
      ["a1/trash", "b2/trash"],
    );
    assert.ok(calls.every((c) => c.method !== "DELETE"));
  });
});

describe("続けて操作したときのGmailの呼び出し（#1127）", () => {
  const rateLimit = () =>
    Response.json({ error: { code: 403, message: "Too many concurrent requests", errors: [{ reason: "rateLimitExceeded" }] } }, { status: 403 });
  const isToken = (url: string) => url.startsWith("https://oauth2.googleapis.com/token");

  /** 呼び出しごとに `api` の応答を返す。トークンは t1, t2, … と変わる。 */
  function setup(api: (url: string, token: string) => Response) {
    const urls: string[] = [];
    const waits: number[] = [];
    let issued = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (isToken(url)) return Response.json({ access_token: `t${++issued}`, expires_in: 3600 });
      return api(url, (init?.headers as Record<string, string>)["authorization"]!.replace("Bearer ", ""));
    }) as typeof fetch;
    const sessions = new Map<string, GmailSession>();
    const deps = { credentials, fetchImpl, sessions, sleep: async (ms: number) => void waits.push(ms) };
    const open = async () => {
      const inbox = await GmailInbox.connect(deps);
      assert.ok(inbox.ok);
      return inbox.value;
    };
    return { open, urls, waits, sessions };
  }

  it("同時・連続の操作でも、トークンと持ち主の取得は1回で済ませる", async () => {
    const { open, urls } = setup((url) =>
      url.endsWith("/profile") ? Response.json({ emailAddress: "me@example.com" }) : new Response(null, { status: 204 }),
    );
    await Promise.all([open(), open(), open()]);
    for (let i = 0; i < 5; i++) {
      const inbox = await open();
      assert.deepEqual(await inbox.profileEmail(), { ok: true, value: "me@example.com" });
      assert.ok((await inbox.apply([`a${i}`], "archive", null)).ok);
    }
    assert.equal(urls.filter(isToken).length, 1);
    assert.equal(urls.filter((u) => u.endsWith("/profile")).length, 1);
    assert.equal(urls.filter((u) => u.endsWith("/batchModify")).length, 5);
  });

  it("期限の近いトークンは使い回さず、持ち主も確かめ直す", async () => {
    const { open, urls, sessions } = setup(() => Response.json({ emailAddress: "me@example.com" }));
    await (await open()).profileEmail();
    for (const session of sessions.values()) session.expiresAt = Date.now() - 1;
    await (await open()).profileEmail();
    assert.equal(urls.filter(isToken).length, 2);
    assert.equal(urls.filter((u) => u.endsWith("/profile")).length, 2);
  });

  it("混雑の403は待ってやり直し、通れば成功にする", async () => {
    let n = 0;
    const { open, waits } = setup(() => (++n <= 2 ? rateLimit() : new Response(null, { status: 204 })));
    assert.ok((await (await open()).apply(["a1"], "archive", null)).ok);
    assert.equal(waits.length, 2);
    assert.ok(waits[1]! > waits[0]!);
  });

  it("混雑が続けば3回で諦め、認証失敗ではなく failed にする", async () => {
    let n = 0;
    const { open } = setup(() => (n++, rateLimit()));
    const result = await (await open()).profileEmail();
    assert.ok(!result.ok);
    assert.equal(result.kind, "failed");
    assert.match(result.reason, /403 rateLimitExceeded/);
    assert.equal(n, 4);
  });

  it("429もやり直し、本文を何十件も並列に取っても同時に出すのは10本まで", async () => {
    let now = 0;
    let max = 0;
    let n = 0;
    const waits: number[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      if (isToken(String(input))) return Response.json({ access_token: "t", expires_in: 3600 });
      max = Math.max(max, ++now);
      await new Promise((resolve) => setTimeout(resolve, 1));
      now--;
      return ++n === 1 ? new Response("", { status: 429 }) : Response.json({ id: "a1" });
    }) as typeof fetch;
    const sessions = new Map<string, GmailSession>();
    const results = await Promise.all(
      Array.from({ length: 99 }, async () => {
        const inbox = await GmailInbox.connect({ credentials, fetchImpl, sessions, sleep: async (ms) => void waits.push(ms) });
        assert.ok(inbox.ok);
        return inbox.value.get("a1");
      }),
    );
    assert.ok(results.every((r) => r.ok));
    assert.equal(max, 10);
    assert.equal(waits.length, 1);
  });

  it("権限不足の403は、やり直さず unauthorized のまま", async () => {
    let n = 0;
    const { open, waits } = setup(() => {
      n++;
      return Response.json({ error: { errors: [{ reason: "insufficientPermissions" }] } }, { status: 403 });
    });
    const result = await (await open()).profileEmail();
    assert.equal(!result.ok && result.kind, "unauthorized");
    assert.deepEqual([n, waits.length], [1, 0]);
  });

  it("使い回したトークンが401なら1回だけ取り直す。それでも401なら unauthorized", async () => {
    const renewed = setup((_url, token) => (token === "t1" ? new Response("", { status: 401 }) : new Response(null, { status: 204 })));
    assert.ok((await (await renewed.open()).apply(["a1"], "archive", null)).ok);
    assert.equal(renewed.urls.filter(isToken).length, 2);

    const rejected = setup(() => new Response("", { status: 401 }));
    const result = await (await rejected.open()).profileEmail();
    assert.equal(!result.ok && result.kind, "unauthorized");
    assert.equal(rejected.urls.filter(isToken).length, 2);
  });
});
