import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";

// 本番の状態を汚さないよう、store と記録の読み込み前に置き場を差し替える。
const dir = await mkdtemp(join(tmpdir(), "aide-assistant-scope-"));
process.env["AIDE_AUTH_STATE_PATH"] = join(dir, "oauth-state.json");
process.env["AIDE_MCP_ACCESS_LOG_PATH"] = join(dir, "mcp-access.json");
process.env["AIDE_AUTH_PASSWORD"] = "pw-for-test";
const {
  ASSISTANT_INCLUDED_SCOPES,
  authorizationServerMetadata,
  expandScopes,
  handleAuthorize,
  handleRegister,
  handleToken,
} = await import("./oauth.ts");
const { findToken } = await import("./store.ts");
const { resetRateLimits } = await import("./ratelimit.ts");
const { buildToolRegistry } = await import("../mcp/catalog.ts");
const { ToolRegistry } = await import("../mcp/registry.ts");
const { McpTransport } = await import("../mcp/transport.ts");
const { connectionPermissionsTool } = await import("../mcp/tools/connection-permissions.ts");
import type { Tool } from "../mcp/types.ts";

/** #1022: まとめた権限 `assistant`。トークンにはそのまま載せ、道具を呼ぶときに展開する。 */

let server: Server;
let base = "";

before(async () => {
  server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/oauth/register") return handleRegister(req, res);
      if (url.pathname === "/oauth/token") return handleToken(req, res);
      if (url.pathname === "/oauth/authorize") return handleAuthorize(req, res, url);
      res.writeHead(404).end();
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const VERIFIER = "v".repeat(43);
const REDIRECT = "https://claude.ai/cb";

async function authorizeUrl(scope: string): Promise<{ url: string; clientId: string }> {
  const registered = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "t", redirect_uris: [REDIRECT] }),
  });
  const { client_id } = (await registered.json()) as { client_id: string };
  const query = new URLSearchParams({
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
    code_challenge_method: "S256",
    scope,
  });
  return { url: `${base}/oauth/authorize?${query}`, clientId: client_id };
}

/** 認可してトークンを受け取り、保存されたscopeを返す。 */
async function grantedScopes(scope: string): Promise<string[]> {
  resetRateLimits();
  const { url, clientId } = await authorizeUrl(scope);
  const authorized = await fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "password=pw-for-test",
  });
  const code = new URL(authorized.headers.get("location")!).searchParams.get("code")!;
  const exchanged = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
  });
  const { access_token } = (await exchanged.json()) as { access_token: string };
  return (await findToken(access_token))!.scopes!;
}

/** 本物のhandler（外部サービスを叩く）は使わず、呼べたかどうかだけを見る。 */
async function call(tool: Tool, scopes: readonly string[]): Promise<boolean> {
  let called = false;
  const registry = new ToolRegistry();
  registry.register({
    ...tool,
    handler: () => {
      called = true;
      return { content: [{ type: "text", text: "called" }] };
    },
  });
  const req = Readable.from([
    Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool.name } })),
  ]) as unknown as IncomingMessage;
  req.method = "POST";
  req.headers = { "content-type": "application/json" };
  const res = { writeHead: () => res, end: () => res };
  await new McpTransport(registry, { name: "aide", version: "test" })
    .handle(req, res as unknown as ServerResponse, "https://aide.example", scopes);
  return called;
}

describe("assistant scope（#1022）", () => {
  it("含める権限を固定する（足すと認可済みの接続にも効くため、意図して増やす）", () => {
    assert.deepEqual([...ASSISTANT_INCLUDED_SCOPES].sort(), [
      "activity:read",
      "activity:write",
      "data:read",
      "dev:write",
      "events:write",
      "home:control",
      "kurashio-bills:read",
      "kurashio-energy:read",
      "kurashio-island:write",
      "money:write",
      "notifications:write",
      "research:write",
      "shopping:read",
      "shopping:write",
      "tasks:read",
      "tasks:write",
      "travel:read",
      "travel:write",
      "work-reports:read",
      "work:read",
    ]);
    const supported = (authorizationServerMetadata(base) as { scopes_supported: string[] }).scopes_supported;
    for (const scope of ["assistant", ...ASSISTANT_INCLUDED_SCOPES]) assert.ok(supported.includes(scope), scope);
  });

  it("トークンには assistant のまま載り、含まれる権限の道具だけが呼べる", async () => {
    const scopes = await grantedScopes("assistant");
    assert.deepEqual(scopes, ["assistant"]);
    const registry = buildToolRegistry();
    const tools = registry.list().map(({ name }) => registry.get(name)!).filter((t) => t.requiredScopes);
    let allowed = 0;
    let refused = 0;
    for (const tool of tools) {
      const expected = tool.requiredScopes!.every((s) => ASSISTANT_INCLUDED_SCOPES.has(s));
      assert.equal(await call(tool, scopes), expected, tool.name);
      if (expected) allowed += 1;
      else refused += 1;
    }
    assert.ok(allowed > 0 && refused > 0);
    for (const name of ["search_mail", "get_current_location", "commit_salary", "import_utility_bill", "set_worker_assignment"]) {
      assert.equal(await call(registry.get(name)!, scopes), false, name);
    }
  });

  it("書き込み・操作の道具は、scopeの無い接続・読み取りだけの接続から呼べず、assistant からは呼べる（#1155）", async () => {
    const registry = buildToolRegistry();
    const readOnlyScopes = [...ASSISTANT_INCLUDED_SCOPES].filter((s) => s.endsWith(":read"));
    for (const name of ["control_aircon", "press_room_button", "create_event", "delete_event", "import_payment", "create_issue", "create_notification", "import_weekly_industry_report"]) {
      const tool = registry.get(name)!;
      assert.equal(await call(tool, []), false, name);
      assert.equal(await call(tool, readOnlyScopes), false, name);
      assert.equal(await call(tool, ["assistant"]), true, name);
    }
  });

  it("一覧へ権限を足すと、認可し直さずにその道具が呼べる", async () => {
    const scopes = await grantedScopes("assistant");
    const tool: Tool = {
      name: "future_tool",
      description: "後から足す道具",
      inputSchema: { type: "object" },
      requiredScopes: ["future:read"],
      handler: () => ({ content: [] }),
    };
    assert.equal(await call(tool, scopes), false);
    ASSISTANT_INCLUDED_SCOPES.add("future:read");
    try {
      assert.equal(await call(tool, scopes), true);
    } finally {
      ASSISTANT_INCLUDED_SCOPES.delete("future:read");
    }
  });

  it("個別のscopeだけの接続は展開されない", () => {
    assert.deepEqual(expandScopes(["tasks:read", "mail:read"]), ["tasks:read", "mail:read"]);
    assert.deepEqual(expandScopes([]), []);
  });

  it("接続診断は、付与そのままの scopes と、展開後の有無を返す", async () => {
    const result = await connectionPermissionsTool.handler({}, { sessionId: null, scopes: ["assistant"], clientId: "c", subject: null });
    const body = JSON.parse((result.content[0] as { text: string }).text) as { scopes: string[]; checks: Record<string, boolean> };
    assert.deepEqual(body.scopes, ["assistant"]);
    assert.equal(body.checks["assistant"], true);
    assert.equal(body.checks["tasks:write"], true);
    assert.equal(body.checks["kurashio-bills:read"], true);
    assert.equal(body.checks["mail:read"], false);
    assert.equal(body.checks["location:read"], false);
    assert.equal(body.checks["work-reports:write"], false);
  });

  it("認可画面は、含まれる権限と一覧が増えうることを出す", async () => {
    const page = await (await fetch((await authorizeUrl("assistant")).url)).text();
    assert.match(page, /に含まれる権限/);
    for (const scope of ASSISTANT_INCLUDED_SCOPES) assert.ok(page.includes(scope), scope);
    assert.match(page, /今後増えることがあります/);
    const individual = await (await fetch((await authorizeUrl("tasks:read")).url)).text();
    assert.doesNotMatch(individual, /に含まれる権限/);
  });
});
