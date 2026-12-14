import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, beforeEach, describe, it } from "node:test";
import type { McpAccessEntry } from "./access-log.ts";
import { issueDeckReviewAgentTools } from "./tools/issue-deck-review-agent.ts";
import { kurashioGetKepcoHourlyTool, kurashioImportKepcoHourlyTool } from "./tools/kurashio-kepco-hourly.ts";
import { activityTools } from "./tools/activities.ts";
import { createTravelTool, getTravelTool } from "./tools/travels.ts";
import { kurashioBillContractsTool, kurashioGetBillTool, kurashioImportBillTool } from "./tools/kurashio-bills.ts";
import { parseSupportedScopes } from "../auth/oauth.ts";
import { setWorkerAssignmentTool } from "./tools/worker-assignment.ts";
import { buildToolRegistry } from "./catalog.ts";
import { RpcError } from "./types.ts";

// 記録の置き場を差し替えてから読み込む（access-log.test.ts と同じ理由）。
const dir = await mkdtemp(join(tmpdir(), "aide-mcp-transport-test-"));
process.env["AIDE_MCP_ACCESS_LOG_PATH"] = join(dir, "mcp-access.json");
const { readMcpAccessLog, resetMcpAccessLog } = await import("./access-log.ts");
const { ToolRegistry } = await import("./registry.ts");
const { McpTransport, MAX_BODY_BYTES, MAX_SESSIONS, MAX_BATCH_MESSAGES, compactToolResult } = await import("./transport.ts");

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  resetMcpAccessLog();
});

/**
 * 応答を捨てる受け口。transport が使うのは `writeHead().end()` だけなので、
 * 本物のHTTPサーバーを立てずに済ませる。
 */
function response(): ServerResponse & {
  status: number;
  body: string;
  headers: Record<string, string>;
} {
  const res = {
    status: 0,
    body: "",
    headers: {} as Record<string, string>,
    writeHead(status: number, headers: Record<string, string> = {}) {
      res.status = status;
      res.headers = headers;
      return res;
    },
    end(body?: string) {
      res.body = body ?? "";
      return res;
    },
  };
  return res as unknown as ServerResponse & {
    status: number;
    body: string;
    headers: Record<string, string>;
  };
}

function request(body: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const stream = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as unknown as {
    method: string;
    headers: Record<string, string>;
  };
  stream.method = "POST";
  stream.headers = { "content-type": "application/json", ...headers };
  return stream as unknown as IncomingMessage;
}

/** テストから見たAIDEの公開URL。本番では `resolveBaseUrl()` が返すものが入る。 */
const BASE_URL = "https://aide.example";

function transport(): InstanceType<typeof McpTransport> {
  const registry = new ToolRegistry();
  registry.register({
    name: "aide_ok",
    description: "成功するツール",
    inputSchema: { type: "object" },
    handler: () => ({ content: [{ type: "text" as const, text: "ok" }] }),
  });
  registry.register({
    name: "aide_write",
    description: "認可が要る書き込みツール",
    inputSchema: { type: "object" },
    requiredScopes: ["tasks:write"],
    handler: () => ({ content: [{ type: "text" as const, text: "written" }] }),
  });
  registry.register({
    name: "aide_boom",
    description: "失敗するツール",
    inputSchema: { type: "object" },
    handler: () => {
      throw new Error("外部サービスが落ちている");
    },
  });
  return new McpTransport(registry, { name: "aide", version: "test" });
}

/** 記録は応答を待たせないよう投げっぱなしにしてあるので、揃うまで待つ。 */
async function waitForEntries(count: number): Promise<McpAccessEntry[]> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const entries = await readMcpAccessLog();
    if (entries.length >= count) return entries;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`記録が ${count} 件に届かなかった`);
}

describe("MCPのやり取りの記録", () => {
  it("担当切替は専用の書き込みscopeが無い接続（scopeなし・読み取りのみ）では実行されない（#897）", async () => {
    assert.deepEqual(parseSupportedScopes("worker-assignment:write worker-assignment:admin"), ["worker-assignment:write"]);
    let calls = 0;
    const registry = new ToolRegistry();
    registry.register({ ...setWorkerAssignmentTool, handler: () => { calls++; return { content: [{ type: "text", text: "called" }] }; } });
    const instance = new McpTransport(registry, { name: "aide", version: "test" });
    const params = { name: setWorkerAssignmentTool.name, arguments: { mode: "macmini" } };
    for (const scopes of [[], ["tasks:read", "work-reports:read", "salary-agent:read"], ["tasks:write"]]) {
      const res = response();
      await instance.handle(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params }), res, BASE_URL, scopes);
      assert.match(res.body, /"isError":true/);
    }
    assert.equal(calls, 0);
    await instance.handle(request({ jsonrpc: "2.0", id: 2, method: "tools/call", params }), response(), BASE_URL, ["worker-assignment:write"]);
    assert.equal(calls, 1);
  });

  it("メールの道具は mail:read が無ければ呼べず、あれば本人（subject）をhandlerへ渡す（#905）", async () => {
    assert.deepEqual(parseSupportedScopes("mail:read mail:send"), ["mail:read"]);
    for (const name of ["search_mail", "get_mail"]) {
      const real = buildToolRegistry().get(name)!;
      let seen: unknown = null;
      let calls = 0;
      const registry = new ToolRegistry();
      registry.register({ ...real, handler: (_args, ctx) => { calls++; seen = ctx.subject; return { content: [{ type: "text", text: "called" }] }; } });
      const instance = new McpTransport(registry, { name: "aide", version: "test" });
      for (const scopes of [[], ["tasks:read", "location:read"]]) {
        const res = response();
        await instance.handle(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }), res, BASE_URL, scopes);
        assert.match(res.body, /"isError":true/);
        assert.match(res.body, /mail:read の認可が必要/);
      }
      assert.equal(calls, 0, name);
      const subject = { sub: "sub-1", email: "owner@example.com" };
      await instance.handle(request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name } }), response(), BASE_URL, ["mail:read"], "c", subject);
      assert.equal(calls, 1, name);
      assert.deepEqual(seen, subject);
    }
  });

  it("kurashioの請求ツールは読み取りscopeで登録できず、登録scopeで照会できない", async () => {
    assert.deepEqual(parseSupportedScopes("kurashio-bills:read kurashio-bills:write kurashio-bills:admin"),
      ["kurashio-bills:read", "kurashio-bills:write"]);
    for (const tool of [kurashioBillContractsTool, kurashioGetBillTool, kurashioImportBillTool]) {
      const required = tool.name === "import_utility_bill" ? "kurashio-bills:write" : "kurashio-bills:read";
      const other = required === "kurashio-bills:read" ? "kurashio-bills:write" : "kurashio-bills:read";
      let calls = 0;
      const registry = new ToolRegistry();
      registry.register({ ...tool, handler: () => { calls++; return { content: [{ type: "text", text: "called" }] }; } });
      const instance = new McpTransport(registry, { name: "aide", version: "test" });
      for (const scopes of [[], [other], ["tasks:write"]]) {
        const res = response();
        await instance.handle(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool.name } }), res, BASE_URL, scopes);
        assert.match(res.body, /"isError":true/);
        assert.equal(calls, 0, tool.name);
      }
      await instance.handle(request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool.name } }), response(), BASE_URL, [required]);
      assert.equal(calls, 1, tool.name);
    }
  });

  it("移動ツールは読取scopeで登録できず、登録scopeで読戻せず、旧tasks:writeでも通らない", async () => {
    assert.deepEqual(parseSupportedScopes("travel:read travel:write travel:admin"), ["travel:read", "travel:write"]);
    for (const tool of [createTravelTool, getTravelTool]) {
      const required = tool.name === "create_travel" ? "travel:write" : "travel:read";
      const other = required === "travel:read" ? "travel:write" : "travel:read";
      let calls = 0;
      const registry = new ToolRegistry();
      registry.register({ ...tool, handler: () => { calls++; return { content: [{ type: "text", text: "called" }] }; } });
      const instance = new McpTransport(registry, { name: "aide", version: "test" });
      for (const scopes of [[], [other], ["tasks:write"]]) {
        const res = response();
        await instance.handle(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool.name } }), res, BASE_URL, scopes);
        assert.match(res.body, /"isError":true/);
        assert.equal(calls, 0, tool.name);
      }
      await instance.handle(request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool.name } }), response(), BASE_URL, [required]);
      assert.equal(calls, 1, tool.name);
    }
  });

  it("活動記録ツールは読取scopeで書けず、書込scopeで読めない", async () => {
    assert.deepEqual(parseSupportedScopes("activity:read activity:write activity:admin"), ["activity:read", "activity:write"]);
    for (const tool of activityTools) {
      const required = tool.requiredScopes![0]!;
      const other = required === "activity:read" ? "activity:write" : "activity:read";
      let calls = 0;
      const registry = new ToolRegistry();
      registry.register({ ...tool, handler: () => { calls++; return { content: [{ type: "text", text: "called" }] }; } });
      const instance = new McpTransport(registry, { name: "aide", version: "test" });
      for (const scopes of [[], [other], ["tasks:write"]]) {
        const res = response();
        await instance.handle(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool.name } }), res, BASE_URL, scopes);
        assert.match(res.body, /"isError":true/);
        assert.equal(calls, 0, tool.name);
      }
      await instance.handle(request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool.name } }), response(), BASE_URL, [required]);
      assert.equal(calls, 1, tool.name);
    }
  });

  it("kurashioの時間別kWhツールは読み取りscopeで登録できず、登録scopeで照会できない", async () => {
    assert.deepEqual(parseSupportedScopes("kurashio-energy:read kurashio-energy:write kurashio-energy:admin"),
      ["kurashio-energy:read", "kurashio-energy:write"]);
    for (const tool of [kurashioGetKepcoHourlyTool, kurashioImportKepcoHourlyTool]) {
      const required = tool.name === "import_hourly_power_usage" ? "kurashio-energy:write" : "kurashio-energy:read";
      const other = required === "kurashio-energy:read" ? "kurashio-energy:write" : "kurashio-energy:read";
      let calls = 0;
      const registry = new ToolRegistry();
      registry.register({ ...tool, handler: () => { calls++; return { content: [{ type: "text", text: "called" }] }; } });
      const instance = new McpTransport(registry, { name: "aide", version: "test" });
      for (const scopes of [[], [other], ["kurashio-bills:write"]]) {
        const res = response();
        await instance.handle(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool.name } }), res, BASE_URL, scopes);
        assert.match(res.body, /"isError":true/);
        assert.equal(calls, 0, tool.name);
      }
      await instance.handle(request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool.name } }), response(), BASE_URL, [required]);
      assert.equal(calls, 1, tool.name);
    }
  });

  it("レビュー中継9ツールは明示的なOAuthスコープがある場合だけ実行する", async () => {
    assert.deepEqual(parseSupportedScopes("review-agent:read review-agent:write review-agent:admin"),
      ["review-agent:read", "review-agent:write"]);
    for (const tool of issueDeckReviewAgentTools) {
      const required = ["list_release_candidates", "get_release_candidate", "get_fix_status"].includes(tool.name)
        ? "review-agent:read" : "review-agent:write";
      let calls = 0;
      const registry = new ToolRegistry();
      registry.register({ ...tool, handler: () => { calls++; return { content: [{ type: "text", text: "called" }] }; } });
      const instance = new McpTransport(registry, { name: "aide", version: "test" });
      for (const scopes of [[], [required === "review-agent:read" ? "review-agent:write" : "review-agent:read"], ["tasks:write"]]) {
        const res = response();
        await instance.handle(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool.name } }), res, BASE_URL, scopes);
        assert.match(res.body, /"isError":true/);
        assert.equal(calls, 0, tool.name);
      }
      await instance.handle(request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool.name } }), response(), BASE_URL, [required]);
      assert.equal(calls, 1, tool.name);
    }
  });
  it("read-onlyのscopeではタスク書き込みを実行しない", async () => {
    const res = response();
    await transport().handle(
      request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aide_write" } }),
      res,
      BASE_URL,
      ["tasks:read"],
    );
    assert.match(res.body, /tasks:write/);
    assert.match(res.body, /"isError":true/);
  });

  it("write scopeがあればタスク書き込みを実行する", async () => {
    const res = response();
    await transport().handle(
      request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aide_write" } }),
      res,
      BASE_URL,
      ["tasks:write"],
    );
    assert.match(res.body, /written/);
  });

  it("ツールの呼び出しを、ツール名つきで残す", async () => {
    await transport().handle(
      request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aide_ok" } }),
      response(),
      BASE_URL,
    );

    const [entry] = await waitForEntries(1);
    assert.equal(entry?.method, "tools/call");
    assert.equal(entry?.tool, "aide_ok");
    assert.equal(entry?.ok, true);
  });

  it("ツールの失敗を失敗として残す（プロトコルエラーにならない経路）", async () => {
    // ツールが投げた例外は isError 付きの「成功レスポンス」で返る。
    // 応答の error だけを見ると、ツールが全滅していても失敗0件になる。
    const res = response();
    await transport().handle(
      request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aide_boom" } }),
      res,
      BASE_URL,
    );
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('"isError":true'));

    const [entry] = await waitForEntries(1);
    assert.equal(entry?.ok, false);
    assert.ok(entry?.detail.includes("外部サービスが落ちている"), entry?.detail);
  });

  it("未知のツールもツール名つきで残す", async () => {
    await transport().handle(
      request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aide_missing" } }),
      response(),
      BASE_URL,
    );

    const [entry] = await waitForEntries(1);
    assert.equal(entry?.tool, "aide_missing");
    assert.equal(entry?.ok, false);
    assert.ok(entry?.detail.includes("未知のツール"));
  });

  it("名乗ったクライアント名を、以降のリクエストにも引き継ぐ", async () => {
    // 名乗りは initialize の1回だけ来る。ここで覚えておかないと、
    // 以降のツール呼び出しが全部「不明」になる。
    const mcp = transport();
    const res = response();
    await mcp.handle(
      request({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", clientInfo: { name: "Claude", version: "1.4.2" } },
      }),
      res,
      BASE_URL,
    );
    const sessionId = res.headers["Mcp-Session-Id"]!;
    assert.ok(sessionId, "セッションIDが発行されていない");

    await mcp.handle(
      request(
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "aide_ok" } },
        { "mcp-session-id": sessionId },
      ),
      response(),
      BASE_URL,
    );

    const entries = await waitForEntries(2);
    assert.deepEqual(
      entries.map((entry) => [entry.method, entry.client, entry.clientVersion]),
      [
        ["initialize", "Claude", "1.4.2"],
        ["tools/call", "Claude", "1.4.2"],
      ],
    );
  });

  it("名乗らない相手は User-Agent で代用する", async () => {
    await transport().handle(
      request({ jsonrpc: "2.0", id: 1, method: "ping" }, { "user-agent": "Anthropic/Toolbox 2.0" }),
      response(),
      BASE_URL,
    );

    const [entry] = await waitForEntries(1);
    assert.equal(entry?.client, "Anthropic/Toolbox");
    assert.equal(entry?.clientVersion, null);
  });

  it("セッションIDとツールの引数は記録に残さない", async () => {
    const res = response();
    await transport().handle(
      request({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "aide_ok", arguments: { secret: "この文字列は残ってはいけない" } },
      }),
      res,
      BASE_URL,
    );

    const [entry] = await waitForEntries(1);
    assert.ok(!JSON.stringify(entry).includes("この文字列は残ってはいけない"));
    assert.ok(!Object.keys(entry!).includes("sessionId"));
  });
});

describe("initialize が名乗る内容", () => {
  it("アイコンを同一オリジンの絶対URLで返す", async () => {
    // クライアントは資格情報なしでアイコンを取りに行き、サーバーと別オリジンのURLは
    // 拒否してよいことになっている。相対パスや別ホストになっていないかを確かめる。
    const res = response();
    await transport().handle(
      request({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      res,
      BASE_URL,
    );

    const { result } = JSON.parse(res.body) as {
      result: { serverInfo: { icons?: { src: string; mimeType: string; sizes: string[] }[] } };
    };
    const icons = result.serverInfo.icons ?? [];
    assert.ok(icons.length > 0, "アイコンを名乗っていない");
    for (const icon of icons) {
      assert.ok(icon.src.startsWith(`${BASE_URL}/icons/`), icon.src);
      assert.equal(icon.mimeType, "image/png");
      assert.match(icon.sizes[0]!, /^\d+x\d+$/);
    }
  });
});

describe("compactToolResult（#489）", () => {
  it("JSONとして読める text は整形なしにし、値は変えない", () => {
    const payload = { a: [1, { b: "改行\nあり" }], c: null };
    const out = compactToolResult({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false });
    assert.equal(out.content[0]?.text, JSON.stringify(payload));
    assert.equal(out.isError, false);
  });

  it("JSONでない text と、{ [ で始まっても読めない text はそのまま返す", () => {
    for (const text of ["ツール aide_x が失敗しました: boom", "{壊れた", "[未完"]) {
      assert.equal(compactToolResult({ content: [{ type: "text", text }] }).content[0]?.text, text);
    }
  });
});

describe("ボディとセッションの上限（#539）", () => {
  it("上限を超えるPOSTは413で断り、ツールを呼ばない", async () => {
    const res = response();
    await transport().handle(
      request({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(MAX_BODY_BYTES) } }),
      res,
      BASE_URL,
    );
    assert.equal(res.status, 413);
  });

  it("Content-Length を偽っても、読みながら数えて断る", async () => {
    const res = response();
    await transport().handle(
      request({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(MAX_BODY_BYTES) } }, { "content-length": "10" }),
      res,
      BASE_URL,
    );
    assert.equal(res.status, 413);
  });

  it("上限ちょうどのバッチは全件に応答する", async () => {
    const res = response();
    const batch = Array.from({ length: MAX_BATCH_MESSAGES }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }));
    await transport().handle(request(batch), res, BASE_URL);
    assert.equal(res.status, 200);
    assert.equal((JSON.parse(res.body) as unknown[]).length, MAX_BATCH_MESSAGES);
    await waitForEntries(MAX_BATCH_MESSAGES);
  });

  it("上限を超えるバッチは、要素を処理せず1件のエラーで断る", async () => {
    resetMcpAccessLog();
    const res = response();
    await transport().handle(request(Array.from({ length: MAX_BATCH_MESSAGES + 1 }, () => 1)), res, BASE_URL);
    assert.equal(res.status, 400);
    const body = JSON.parse(res.body) as { error?: { code: number } };
    assert.equal(body.error?.code, RpcError.InvalidRequest);

    // 記録は待たずに書かれるため、後続の1件が載った時点で、それ以外が無いことを確かめる。
    await transport().handle(request({ jsonrpc: "2.0", id: 1, method: "ping" }), response(), BASE_URL);
    const entries = await waitForEntries(1);
    assert.deepEqual(entries.map((entry) => entry.method), ["ping"]);
  });

  it("セッションは上限を超えたら古いものから忘れる", async () => {
    const t = transport();
    const issued: string[] = [];
    for (let i = 0; i < MAX_SESSIONS + 1; i += 1) {
      const res = response();
      await t.handle(
        request({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: `c${i}` } } }),
        res,
        BASE_URL,
      );
      issued.push(res.headers["Mcp-Session-Id"]!);
    }
    // 最初のセッションは忘れられ、名前は User-Agent の代用に戻る。最後のものは覚えている。
    resetMcpAccessLog();
    for (const id of [issued[0]!, issued.at(-1)!]) {
      await t.handle(request({ jsonrpc: "2.0", id: 2, method: "ping" }, { "mcp-session-id": id, "user-agent": "UA-fallback" }), response(), BASE_URL);
    }
    const entries = await waitForEntries(2);
    const clients = entries.map((e) => e.client).sort();
    assert.ok(clients.includes(`c${MAX_SESSIONS}`), JSON.stringify(clients));
    assert.ok(!clients.includes("c0"), JSON.stringify(clients));
  });
});

describe("形の違う本文（#1040）", () => {
  it("本文が null なら、500ではなく本文つきの InvalidRequest を返して記録に残す", async () => {
    const res = response();
    await transport().handle(request(null), res, BASE_URL);
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { jsonrpc: string; id: number; error: { code: number } };
    assert.equal(body.error.code, RpcError.InvalidRequest);

    const [entry] = await waitForEntries(1);
    assert.equal(entry?.ok, false);
  });

  it("バッチ内の null はその1件だけエラーにし、同じバッチの他の応答も返す", async () => {
    const res = response();
    await transport().handle(
      request([null, { jsonrpc: "2.0", id: 7, method: "ping" }]),
      res,
      BASE_URL,
    );
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { id: number; result?: unknown; error?: { code: number } }[];
    // 不正な1件のエラーと、正しい1件の結果が両方返る。
    assert.equal(body.length, 2);
    assert.equal(body[0]?.error?.code, RpcError.InvalidRequest);
    assert.deepEqual(body[1], { jsonrpc: "2.0", id: 7, result: {} });

    const entries = await waitForEntries(2);
    assert.deepEqual(
      entries.map((entry) => entry.ok),
      [false, true],
    );
  });

  it("数値・文字列などの本文も InvalidRequest として返す", async () => {
    for (const payload of [42, "ping", true]) {
      const res = response();
      await transport().handle(request(payload), res, BASE_URL);
      assert.equal(res.status, 200, JSON.stringify(payload));
      const parsed = JSON.parse(res.body) as { error?: { code: number } };
      assert.equal(parsed.error?.code, RpcError.InvalidRequest, JSON.stringify(payload));
    }
  });

  it("バッチ内の配列・数値も、それぞれ1件分のエラーになる", async () => {
    const res = response();
    await transport().handle(
      request([1, [{ jsonrpc: "2.0", id: 1, method: "ping" }]]),
      res,
      BASE_URL,
    );
    const body = JSON.parse(res.body) as { error?: { code: number } }[];
    assert.equal(body.length, 2);
    assert.equal(body[0]?.error?.code, RpcError.InvalidRequest);
    assert.equal(body[1]?.error?.code, RpcError.InvalidRequest);
  });
});

describe("initialize が名乗るバージョン", () => {
  it("渡された serverInfo.version をそのまま返す", async () => {
    const res = response();
    await new McpTransport(new ToolRegistry(), { name: "aide", version: "7.7.7" }).handle(
      request({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      res,
      BASE_URL,
    );
    const { result } = JSON.parse(res.body) as { result: { serverInfo: { version: string } } };
    assert.equal(result.serverInfo.version, "7.7.7");
  });
});
