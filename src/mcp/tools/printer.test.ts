import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";

import { resetSharedTokenCacheForTest } from "../../core/connectors/issue-deck/shared-tokens.ts";
import { printerStatusTool } from "./printer.ts";

/**
 * sekiso の内部APIを模したローカルサーバーへ実際にHTTPで叩きに行き、ツールの応答を確かめる。
 * ビューの判定そのもの（鮮度・遷移）は `core/views/printer.test.ts` が持つ。ここは
 * 「通信して、認証を付けて、応答を崩さず返す」ことと、失敗を状態として返すことを見る。
 */

const TOKEN = "test-token-not-a-real-secret";

let server: Server;
let respond: (req: IncomingMessage) => { status: number; body?: unknown };
let seen: { url?: string; authorization?: string } = {};
/** 共有トークンAPIが返す値。null なら未登録（404）。 */
let sharedToken: string | null = TOKEN;

function freshPrinter(): Record<string, unknown> {
  return {
    state: "printing",
    rawState: "RUNNING",
    job: { name: "benchy.3mf", progressPercent: 42, remainingMinutes: 35 },
    errors: { printError: null, hms: [] },
    serial: "01P00A000000000",
    accessCode: "12345678",
  };
}

/** sekiso `buildReadResponse()` の online の形。 */
function onlineBody(): Record<string, unknown> {
  const minuteAgo = new Date(Date.now() - 60_000).toISOString();
  return {
    fetchedAt: new Date().toISOString(),
    staleThresholdSeconds: 180,
    configured: true,
    connection: "online",
    online: true,
    stale: false,
    lastUpdateAt: minuteAgo,
    ageSeconds: 60,
    lastMessageAt: minuteAgo,
    messageAgeSeconds: 60,
    printer: freshPrinter(),
    lastKnown: null,
  };
}

before(async () => {
  server = createServer((req, res) => {
    let answer: { status: number; body?: unknown };
    if (req.url?.startsWith("/api/shared-tokens")) {
      answer = sharedToken === null ? { status: 404 } : { status: 200, body: { value: sharedToken } };
    } else {
      seen = { url: req.url, authorization: req.headers.authorization };
      answer = respond(req);
    }
    const { status, body } = answer;
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(body === undefined ? "" : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  process.env["AIDE_SEKISO_URL"] = `http://127.0.0.1:${address.port}`;
  process.env["AIDE_ISSUE_DECK_URL"] = `http://127.0.0.1:${address.port}`;
  process.env["SHARED_TOKEN_API_SECRET"] = "test-shared-secret-not-real";
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env["AIDE_SEKISO_URL"];
  delete process.env["AIDE_ISSUE_DECK_URL"];
  delete process.env["SHARED_TOKEN_API_SECRET"];
  resetSharedTokenCacheForTest();
});

beforeEach(() => {
  seen = {};
  sharedToken = TOKEN;
  resetSharedTokenCacheForTest();
  respond = () => ({ status: 200, body: onlineBody() });
});

async function call(): Promise<Record<string, any>> {
  const result = await printerStatusTool.handler({}, {} as never);
  assert.equal(result.isError, false);
  return JSON.parse(result.content[0]?.text ?? "{}");
}

describe("get_printer_status", () => {
  it("内部APIへ Bearer で問い合わせ、現在の状態と鮮度を返す", async () => {
    const payload = await call();

    assert.equal(seen.url, "/api/internal/printer");
    assert.equal(seen.authorization, `Bearer ${TOKEN}`);
    assert.equal(payload["freshness"], "fresh");
    assert.equal(payload["fresh"], true);
    assert.equal(payload["printer"].state, "printing");
    assert.equal(payload["printer"].progressPercent, 42);
    assert.equal(payload["printer"].remainingMinutes, 35);
  });

  it("応答にトークンも接続情報も含めない", async () => {
    const text = JSON.stringify(await call());

    for (const secret of [TOKEN, "01P00A000000000", "12345678"]) {
      assert.ok(!text.includes(secret), `応答に ${secret} が含まれている`);
    }
  });

  it("収集が止まっていれば、現在の状態を返さず stale と最後の値を分けて返す", async () => {
    const longAgo = new Date(Date.now() - 45 * 60_000).toISOString();
    respond = () => ({
      status: 200,
      body: {
        ...onlineBody(),
        connection: "collector_stale",
        online: false,
        stale: true,
        lastUpdateAt: longAgo,
        lastMessageAt: longAgo,
        printer: null,
        lastKnown: freshPrinter(),
      },
    });

    const payload = await call();

    assert.equal(payload["freshness"], "stale");
    assert.equal(payload["fresh"], false);
    assert.equal(payload["printer"], null);
    assert.equal(payload["lastKnown"].state, "printing");
    assert.equal(payload["lastKnown"].remainingMinutes, undefined);
  });

  it("sekiso が未対応（404）でも例外にせず、取得できなかった状態として返す", async () => {
    respond = () => ({ status: 404 });

    const payload = await call();

    assert.equal(payload["complete"], false);
    assert.equal(payload["fresh"], false);
    assert.equal(payload["printer"], null);
    assert.equal(payload["unavailable"][0].reason, "HTTP 404（内部APIが未実装のバージョン）");
  });

  it("トークンが不一致（401）なら理由を添えて返す。トークンそのものは出さない", async () => {
    respond = () => ({ status: 401 });

    const payload = await call();

    assert.equal(payload["unavailable"][0].reason, "HTTP 401（トークンが一致しない）");
    assert.ok(!JSON.stringify(payload).includes(TOKEN));
  });

  it("トークンが取れなければ、sekiso へ問い合わせずに未設定を返す", async () => {
    sharedToken = null;

    const payload = await call();

    assert.equal(payload["configured"], false);
    assert.equal(payload["complete"], false);
    assert.equal(payload["printer"], null);
    assert.equal(seen.url, undefined);
  });

  it("収集が一度も届いていなければ never を返す", async () => {
    respond = () => ({
      status: 200,
      body: { configured: false, connection: "no_data", online: false, stale: true, printer: null, lastKnown: null },
    });

    const payload = await call();

    assert.equal(payload["freshness"], "never");
    assert.equal(payload["complete"], true);
    assert.equal(payload["printer"], null);
  });
});
