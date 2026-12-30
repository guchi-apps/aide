import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { loadAuthConfig, resolveBaseUrl, verifyPassword } from "./config.ts";
import {
  allowRegistration,
  clientKey,
  FAILURE_DELAY_MS,
  lockedFor,
  recordFailure,
  recordSuccess,
} from "./ratelimit.ts";
import {
  addClient,
  addCode,
  addToken,
  consumeCode,
  consumeRefreshToken,
  findClient,
  findToken,
} from "./store.ts";
import { escapeHtml, renderPage } from "../web/layout.ts";
import type { AuthorizedSubject } from "./types.ts";

/** タスク専用の読み取り・書き込みを別承認単位にする。 */
export const TASK_READ_SCOPE = "tasks:read";
export const TASK_WRITE_SCOPE = "tasks:write";
/** dotの作業報告（#609）。書き込みと読み取りは別の承認単位にする。 */
export const WORK_REPORTS_READ_SCOPE = "work-reports:read";
export const WORK_REPORTS_WRITE_SCOPE = "work-reports:write";
/** kurashioの月次請求（#678）。照会と登録は別の承認単位にする。 */
export const KURASHIO_BILLS_READ_SCOPE = "kurashio-bills:read";
export const KURASHIO_BILLS_WRITE_SCOPE = "kurashio-bills:write";
/** kurashioの関西電力 時間別kWh（#692）。照会と登録は別の承認単位にする。 */
export const KURASHIO_ENERGY_READ_SCOPE = "kurashio-energy:read";
export const KURASHIO_ENERGY_WRITE_SCOPE = "kurashio-energy:write";
/** kurashioのホームの島の飾り（#1154）。足すだけで、飾りは kurashio の画面でしまう・消せる。 */
export const KURASHIO_ISLAND_WRITE_SCOPE = "kurashio-island:write";
/** YoteiFlowの移動（#707）。読戻しと登録は別の承認単位にする。 */
export const TRAVEL_READ_SCOPE = "travel:read";
export const TRAVEL_WRITE_SCOPE = "travel:write";
/** 現在地の最終測位（#715）。読み取り専用。位置は書き込みscopeを持たず、端末トークンだけが書ける。 */
export const LOCATION_READ_SCOPE = "location:read";
/** 給与明細メールの代理登録（#725）。プレビュー・読み戻しと保存は別の承認単位にする。 */
export const SALARY_AGENT_READ_SCOPE = "salary-agent:read";
export const SALARY_AGENT_WRITE_SCOPE = "salary-agent:write";
/** worker ジョブの担当ホストの切り替え（#897）。固定は定期jobを止めうるので、読み取り系とは別の承認単位にする。 */
export const WORKER_ASSIGNMENT_WRITE_SCOPE = "worker-assignment:write";
/**
 * 受信メールの検索・本文取得（#905）。読み取り専用で、**認可したのがメールの持ち主本人だったときだけ**
 * 付与する（認可時にGoogleログインの本人をトークンへ記録する。`AuthorizedSubject`）。
 */
export const MAIL_READ_SCOPE = "mail:read";
/** 固定の買い物リスト（#926）。照会と書き込み（追加・購入済み・編集・削除）は別の承認単位にする。 */
export const SHOPPING_READ_SCOPE = "shopping:read";
export const SHOPPING_WRITE_SCOPE = "shopping:write";
/** YoteiFlowの活動記録（#939）。確認と、開始・停止・修正は別の承認単位にする。 */
export const ACTIVITY_READ_SCOPE = "activity:read";
export const ACTIVITY_WRITE_SCOPE = "activity:write";
/** YoteiFlowの勤務記録（#1011）。未申請の出張・年休の読み取り専用。書き込みscopeは持たない。 */
export const WORK_READ_SCOPE = "work:read";
/**
 * 各アプリの目録と取得の中継（#1023）。読み取り専用で、書き込みscopeは持たない。
 * `assistant` に含めるため、**敏感な情報（メール・位置・給与など）を出すアプリは `AIDE_DATA_APPS` に載せない**
 * （載せると認可済みの接続から確認なしで読めるようになる）。そうしたアプリは専用の道具と個別のscopeにする。
 */
export const DATA_READ_SCOPE = "data:read";
/**
 * 書き込み・操作の権限（#1155）。**書き込みや機器の操作をする道具は必ずいずれかのscopeを要求する**
 * （`catalog.test.ts` が検査する）。読み取りだけの接続は、これらを要求しないことで作れる。
 */
export const EVENTS_WRITE_SCOPE = "events:write";
export const HOME_CONTROL_SCOPE = "home:control";
export const MONEY_WRITE_SCOPE = "money:write";
export const NOTIFICATIONS_WRITE_SCOPE = "notifications:write";
export const RESEARCH_WRITE_SCOPE = "research:write";
export const DEV_WRITE_SCOPE = "dev:write";
/**
 * まとめた権限（#1022）。権限を足すたびに呼び出し側の接続を認可し直さずに済むようにする。
 * **トークンには `assistant` のまま載せ、展開した結果は保存しない**（判定のたびに `expandScopes` を通すので、
 * 下の一覧へ後から足した権限は認可済みの接続にも効く）。
 */
export const ASSISTANT_SCOPE = "assistant";
/**
 * `assistant` に含める権限。足すのは、読み取りと取り消せる書き込みが原則。
 * 本人確認を伴う・敏感な読み取り（`mail:read`・`location:read`・給与）、取り消せない操作（台帳への登録など）、
 * 開発運用系は入れない。**ここへ足すと認可済みの接続にもそのまま効く**。
 * ただし #1155 で追加した書き込み・操作の権限は、もともと `assistant` の接続が使えていた道具のためのものなので、
 * 区分によらず入れている（繋ぎ直さずに使い続けられるようにする）。
 */
export const ASSISTANT_INCLUDED_SCOPES = new Set<string>([
  TASK_READ_SCOPE,
  TASK_WRITE_SCOPE,
  TRAVEL_READ_SCOPE,
  TRAVEL_WRITE_SCOPE,
  SHOPPING_READ_SCOPE,
  SHOPPING_WRITE_SCOPE,
  ACTIVITY_READ_SCOPE,
  ACTIVITY_WRITE_SCOPE,
  WORK_READ_SCOPE,
  DATA_READ_SCOPE,
  WORK_REPORTS_READ_SCOPE,
  KURASHIO_BILLS_READ_SCOPE,
  KURASHIO_ENERGY_READ_SCOPE,
  KURASHIO_ISLAND_WRITE_SCOPE,
  EVENTS_WRITE_SCOPE,
  HOME_CONTROL_SCOPE,
  MONEY_WRITE_SCOPE,
  NOTIFICATIONS_WRITE_SCOPE,
  RESEARCH_WRITE_SCOPE,
  DEV_WRITE_SCOPE,
]);

/** 付与されたscopeを、道具の可否を判定する形へ展開する。scopeを判定するところは必ずここを通す。 */
export function expandScopes(scopes: readonly string[]): string[] {
  if (!scopes.includes(ASSISTANT_SCOPE)) return [...scopes];
  return [...new Set([...scopes, ...ASSISTANT_INCLUDED_SCOPES])];
}

export const SUPPORTED_SCOPES: ReadonlySet<string> = new Set([
  ASSISTANT_SCOPE,
  TASK_READ_SCOPE,
  TASK_WRITE_SCOPE,
  WORK_REPORTS_READ_SCOPE,
  WORK_REPORTS_WRITE_SCOPE,
  KURASHIO_BILLS_READ_SCOPE,
  KURASHIO_BILLS_WRITE_SCOPE,
  KURASHIO_ENERGY_READ_SCOPE,
  KURASHIO_ENERGY_WRITE_SCOPE,
  KURASHIO_ISLAND_WRITE_SCOPE,
  TRAVEL_READ_SCOPE,
  TRAVEL_WRITE_SCOPE,
  LOCATION_READ_SCOPE,
  SALARY_AGENT_READ_SCOPE,
  SALARY_AGENT_WRITE_SCOPE,
  WORKER_ASSIGNMENT_WRITE_SCOPE,
  MAIL_READ_SCOPE,
  SHOPPING_READ_SCOPE,
  SHOPPING_WRITE_SCOPE,
  ACTIVITY_READ_SCOPE,
  ACTIVITY_WRITE_SCOPE,
  WORK_READ_SCOPE,
  DATA_READ_SCOPE,
  EVENTS_WRITE_SCOPE,
  HOME_CONTROL_SCOPE,
  MONEY_WRITE_SCOPE,
  NOTIFICATIONS_WRITE_SCOPE,
  RESEARCH_WRITE_SCOPE,
  DEV_WRITE_SCOPE,
]);

/**
 * 自分が発行できる権限だけを認可コードへ保存する。
 *
 * OAuthクライアントは `openid` や `offline_access` など、リソースサーバー固有ではない
 * scope を同時に求めることがある。未知のscopeで接続全体を失敗させず、AIDEの権限としては
 * 付与しないことで既存クライアントとの互換性を保つ（#564）。
 */
export function parseSupportedScopes(value: string | null): string[] {
  if (!value?.trim()) return [];
  const scopes = [...new Set(value.trim().split(/\s+/))];
  return scopes.filter((scope) => SUPPORTED_SCOPES.has(scope));
}

/**
 * MCP向けの OAuth 2.1 認可サーバー兼リソースサーバー。
 *
 * Claudeアプリが接続時に叩くパスは実測で判明している（2026-08-14）。
 *   /.well-known/oauth-protected-resource/mcp
 *   /.well-known/oauth-protected-resource
 *   /.well-known/oauth-authorization-server
 * これらが404を返すと無認証のまま接続を継続してしまうため、必ず応答する。
 *
 * 利用者が1人なので、認可はパスワード1つで行う。
 * クライアントは動的登録（RFC 7591）で client_secret を持たないため、PKCE を必須にする。
 */

const AUTH_CODE_TTL_MS = 60_000;
// 個人利用のため再認証の手間を避けて長めに取る。トークンはサーバー側照合なので、
// 漏洩時は data/auth/oauth-state.json を消せば即座に全失効できる。
const ACCESS_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 180 * 24 * 60 * 60 * 1000;

const token = () => randomBytes(32).toString("base64url");

function json(res: ServerResponse, status: number, body: unknown): void {
  res
    .writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    })
    .end(JSON.stringify(body));
}

/**
 * ボディの上限。**3つの口はどれも認証前に公開されている**（登録・認可・トークン）。
 * 際限なく受け取ると、本番のヒープ（96MB）を大きなPOST1本で使い切らせられる。
 * 動的登録（RFC 7591）のメタデータでも数百バイトなので、数KBあれば足りる。
 */
export const MAX_BODY_BYTES = 8192;

/**
 * リクエストボディをフォームとして読む。読めなかったときは応答を書き終えて `null` を返す。
 *
 * - 上限（`MAX_BODY_BYTES`）を超えたら 413。**超えた時点で読むのをやめる**ので、
 *   巨大なボディでもメモリに載るのは上限ぶんまで。
 * - `application/json` が不正なJSON・オブジェクトでない値のときは `invalid_request` の400。
 *   例外にすると `server.ts` の未処理の例外として500になる。
 */
export async function readForm(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<URLSearchParams | null> {
  const tooLarge = (): null => {
    // 続きを読み捨てずに接続ごと閉じる。残りのボディを受け取り続ける理由が無い。
    res
      .writeHead(413, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
        Connection: "close",
      })
      .end(
        JSON.stringify({
          error: "invalid_request",
          error_description: `リクエストが大きすぎます（上限 ${MAX_BODY_BYTES} バイト）`,
        }),
      );
    return null;
  };

  // 宣言された長さが上限を超えているなら、1バイトも読まずに断る。
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge();

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // Content-Length を偽る・chunked で送る場合に備えて、読みながら数える。
    if (size > MAX_BODY_BYTES) return tooLarge();
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");

  const type = String(req.headers["content-type"] ?? "");
  if (!type.includes("application/json")) return new URLSearchParams(raw);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    json(res, 400, { error: "invalid_request", error_description: "JSONのオブジェクトが必要です" });
    return null;
  }
  return new URLSearchParams(Object.entries(parsed as Record<string, string>));
}

/** PKCE（S256）の検証。plain は受け付けない。 */
export function verifyPkce(verifier: string, challenge: string): boolean {
  return createHash("sha256").update(verifier).digest("base64url") === challenge;
}

// ---- メタデータ ----

export function protectedResourceMetadata(baseUrl: string): unknown {
  return {
    resource: `${baseUrl}/mcp`,
    authorization_servers: [baseUrl],
    bearer_methods_supported: ["header"],
  };
}

export function authorizationServerMetadata(baseUrl: string): unknown {
  return {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/oauth/authorize`,
    token_endpoint: `${baseUrl}/oauth/token`,
    registration_endpoint: `${baseUrl}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...SUPPORTED_SCOPES],
  };
}

// ---- 動的クライアント登録 (RFC 7591) ----

/** ネイティブアプリのカスタムスキームは許す（RFC 8252）。スクリプトやデータとして解釈されるものだけ断る。 */
const FORBIDDEN_REDIRECT_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);

export function isAcceptableRedirectUri(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return !FORBIDDEN_REDIRECT_SCHEMES.has(parsed.protocol);
}

export async function handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // 登録エンドポイントは仕様上未認証で公開される。無制限に受け付けると状態ファイルが膨らむ。
  if (!allowRegistration(clientKey(req))) {
    json(res, 429, { error: "too_many_requests", error_description: "登録の回数制限を超えました" });
    return;
  }
  const form = await readForm(req, res);
  if (!form) return;
  const redirectUris = form.getAll("redirect_uris");
  // JSONで {"redirect_uris": [...]} と来る場合、URLSearchParams化でカンマ連結された1件になる。
  const uris = (redirectUris.length === 1 ? redirectUris[0]!.split(",") : redirectUris)
    .map((u) => u.trim())
    .filter(Boolean);

  if (uris.length === 0) {
    json(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris が必要です" });
    return;
  }

  // 登録された値は認可後にそのまま `Location` へ載る。解釈できない値や、ブラウザで
  // スクリプトとして動きうるスキームを受け付けると、認可のたびに500か踏み台になる。
  if (!uris.every(isAcceptableRedirectUri)) {
    json(res, 400, {
      error: "invalid_redirect_uri",
      error_description: "redirect_uris は絶対URL（javascript:・data: などは不可）で指定してください",
    });
    return;
  }

  const clientId = token();
  await addClient({
    clientId,
    clientName: form.get("client_name") ?? "unknown",
    redirectUris: uris,
    createdAt: new Date().toISOString(),
  });

  console.log(`[auth] クライアント登録: ${form.get("client_name")} -> ${uris.join(", ")}`);
  json(res, 201, {
    client_id: clientId,
    client_name: form.get("client_name"),
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
}

// ---- 認可エンドポイント ----

/**
 * 戻り先として警告なしで見せるホスト。動的登録は未認証で `client_name` も自己申告のため、
 * 「Claude」を名乗って自分の `redirect_uri` を登録し、認可コードを受け取る手口を防ぐには、
 * 利用者が戻り先を見て気づけることが要る。ここに無いホストは警告を出す（拒否はしない）。
 */
const KNOWN_REDIRECT_HOSTS = ["claude.ai", "claude.com", "chatgpt.com", "openai.com"];

/** 戻り先の表示用の要約。ホスト（スキームのみのURIはスキーム）と、既知のホストかどうか。 */
export function describeRedirect(redirectUri: string): { label: string; known: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return { label: redirectUri, known: false };
  }
  if (parsed.protocol !== "https:") return { label: `${parsed.protocol}//${parsed.host}`, known: false };
  const host = parsed.hostname;
  const known = KNOWN_REDIRECT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  return { label: parsed.host, known };
}

/**
 * 認可画面。見た目は他のページと共通の部品（`src/web/layout.ts`）に載せている。
 * **`clientName` は登録時にクライアントが名乗った値**なので、必ずエスケープして出す。
 */
const LOGIN_PAGE = (params: string, clientName: string, redirectUri: string, error: string, scopes: readonly string[] = []): string => {
  const redirect = describeRedirect(redirectUri);
  const warning = redirect.known
    ? ""
    : `<p class="err">この接続先は見覚えのあるものではありません。心当たりが無い場合は許可しないでください。</p>`;
  return renderPage({
    title: "AIDE への接続を許可",
    centered: true,
    // 接続を許可するだけの画面をホーム画面へ追加させない（マニフェストは機能一覧側だけ）。
    manifest: false,
    body: `<form class="box" method="post" action="/oauth/authorize?${escapeHtml(params)}">
<span class="brand">AIDE</span>
<h1>接続を許可する</h1>
<p>${escapeHtml(clientName)} が AIDE のデータへのアクセスを求めています。許可する場合はパスワードを入力してください。</p>
<p>許可後の戻り先: <strong>${escapeHtml(redirect.label)}</strong></p>
${scopes.length ? `<p>要求された権限: <strong>${escapeHtml(scopes.join(" "))}</strong></p>` : ""}
${scopes.includes(ASSISTANT_SCOPE) ? `<p><strong>${ASSISTANT_SCOPE}</strong> に含まれる権限: ${escapeHtml([...ASSISTANT_INCLUDED_SCOPES].join(" "))}<br>この一覧は今後増えることがあります。増えた権限は、許可し直さなくてもこの接続に適用されます。</p>` : ""}
${warning}
<label>パスワード<input type="password" name="password" autofocus required autocomplete="current-password"></label>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<button type="submit">許可する</button>
</form>`,
  });
};

/**
 * `mail:read` を求める認可で本人を確かめるための口（#905）。パスワードだけの認可は本人を持たないため、
 * 画面のGoogleログイン（`src/web/login.ts`）のセッションを借りる。
 */
export interface AuthorizeIdentity {
  /** いまログインしている本人。未ログイン・Googleログイン未設定なら null。 */
  current(req: IncomingMessage): Promise<AuthorizedSubject | null>;
  /** 未ログインのときの送り先（Googleログインの開始パス）。Googleログイン未設定なら null。 */
  loginPath: string | null;
}

export async function handleAuthorize(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  identity: AuthorizeIdentity | null = null,
): Promise<void> {
  const config = loadAuthConfig();
  const clientId = url.searchParams.get("client_id") ?? "";
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const challenge = url.searchParams.get("code_challenge") ?? "";
  const method = url.searchParams.get("code_challenge_method") ?? "";
  const state = url.searchParams.get("state");
  let scopes = parseSupportedScopes(url.searchParams.get("scope"));
  let subject: AuthorizedSubject | null = null;

  const client = await findClient(clientId);
  // redirect_uri が登録済みでない場合、そこへリダイレクトするとオープンリダイレクトになる。
  // エラーもクライアントへ返さず、この画面で止める。
  if (!client || !client.redirectUris.includes(redirectUri)) {
    res
      .writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
      .end("client_id または redirect_uri が登録内容と一致しません");
    return;
  }
  if (method !== "S256" || !challenge) {
    res
      .writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
      .end("PKCE (code_challenge_method=S256) が必要です");
    return;
  }

  // `mail:read` は本人をトークンに結び付けて初めて意味を持つ。パスワードの前に、本人を確かめる。
  if (scopes.includes(MAIL_READ_SCOPE) && config.enabled) {
    subject = (await identity?.current(req)) ?? null;
    if (!subject) {
      if (identity?.loginPath) {
        // Googleログインへ送り、戻ってきたらこの認可画面を開き直す（`safeLanding` が認可のパスだけ許す）。
        const back = `${url.pathname}${url.search}`;
        res
          .writeHead(302, { Location: `${identity.loginPath}?next=${encodeURIComponent(back)}`, "Cache-Control": "no-store" })
          .end();
        return;
      }
      // 本人を確かめる手段が無い環境では、メールの権限だけ付けずに続ける（接続全体は失敗させない）。
      console.warn("[auth] Googleログインが未設定のため mail:read を付与しません");
      scopes = scopes.filter((scope) => scope !== MAIL_READ_SCOPE);
    }
  }
  if (req.method === "GET") {
    res
      .writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
      .end(LOGIN_PAGE(url.searchParams.toString(), client.clientName, redirectUri, "", scopes));
    return;
  }

  const key = clientKey(req);
  const locked = lockedFor(key);
  if (locked !== null) {
    res
      .writeHead(429, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Retry-After": String(locked) })
      .end(
        LOGIN_PAGE(
          url.searchParams.toString(),
          client.clientName,
          redirectUri,
          `試行回数が多すぎます。${Math.ceil(locked / 60)}分後に再試行してください。`, scopes,
        ),
      );
    return;
  }

  const form = await readForm(req, res);
  if (!form) return;
  if (config.enabled && !verifyPassword(form.get("password") ?? "", config.password!)) {
    recordFailure(key);
    console.warn(`[auth] 認可失敗: client=${client.clientName} from=${key}`);
    // 機械的な連続試行の速度を落とす。
    await new Promise((resolve) => setTimeout(resolve, FAILURE_DELAY_MS));
    res
      .writeHead(401, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
      .end(LOGIN_PAGE(url.searchParams.toString(), client.clientName, redirectUri, "パスワードが違います", scopes));
    return;
  }
  recordSuccess(key);

  const code = token();
  await addCode({
    code,
    clientId,
    redirectUri,
    codeChallenge: challenge,
    resource: url.searchParams.get("resource"),
    scopes,
    ...(subject && scopes.includes(MAIL_READ_SCOPE) ? { subject } : {}),
    expiresAt: Date.now() + AUTH_CODE_TTL_MS,
  });

  const location = new URL(redirectUri);
  location.searchParams.set("code", code);
  if (state) location.searchParams.set("state", state);
  console.log(`[auth] 認可成功: client=${client.clientName}`);
  res.writeHead(302, { Location: location.toString(), "Cache-Control": "no-store" }).end();
}

// ---- トークンエンドポイント ----

/**
 * 更新の結果を本番のログへ残す。再認可を求められたクライアントが `client_id` を送っていたかを、
 * 後から確かめられるようにする（#1059）。PM2のログには時刻が付かないので本文へ入れる。
 * **トークンの値は渡さない。** `clientName` はクライアントの自己申告なので、改行を無害化して出す。
 */
async function logRefresh(clientId: string, failure?: "client_id_missing" | "client_id_mismatch"): Promise<void> {
  const name = (await findClient(clientId))?.clientName;
  console.log(
    `[auth] トークン更新${failure ? "失敗" : "成功"}: at=${new Date().toISOString()}${failure ? ` reason=${failure}` : ""} client=${JSON.stringify(name ?? null)} id=${clientId.slice(0, 8)}`,
  );
}

export async function handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const form = await readForm(req, res);
  if (!form) return;
  const grantType = form.get("grant_type");

  if (grantType === "refresh_token") {
    const previous = await consumeRefreshToken(form.get("refresh_token") ?? "");
    if (!previous) {
      // 未認証で叩ける口なので、送られてきた値は出さず、`client_id` の有無だけを残す。
      console.log(
        `[auth] トークン更新失敗: at=${new Date().toISOString()} reason=invalid_refresh_token client_id=${form.get("client_id") ? "sent" : "missing"}`,
      );
      json(res, 400, { error: "invalid_grant", error_description: "リフレッシュトークンが無効です" });
      return;
    }
    // 公開クライアントは認証をしないので、`client_id` の照合が発行先を確かめる唯一の手段になる。
    if (previous.clientId !== form.get("client_id")) {
      const reason = form.get("client_id") ? "client_id_mismatch" : "client_id_missing";
      await logRefresh(previous.clientId, reason);
      json(res, 400, { error: "invalid_grant", error_description: "client_id が一致しません" });
      return;
    }
    await issueTokens(res, previous.clientId, previous.scopes ?? [], previous.subject);
    await logRefresh(previous.clientId);
    return;
  }

  if (grantType !== "authorization_code") {
    json(res, 400, { error: "unsupported_grant_type" });
    return;
  }

  const authCode = await consumeCode(form.get("code") ?? "");
  if (!authCode) {
    json(res, 400, { error: "invalid_grant", error_description: "認可コードが無効または期限切れです" });
    return;
  }
  // PKCEだけに頼らず、コードの発行先かどうかも確かめる（RFC 6749 §4.1.3）。
  if (authCode.clientId !== form.get("client_id")) {
    json(res, 400, { error: "invalid_grant", error_description: "client_id が一致しません" });
    return;
  }
  if (authCode.redirectUri !== form.get("redirect_uri")) {
    json(res, 400, { error: "invalid_grant", error_description: "redirect_uri が一致しません" });
    return;
  }
  if (!verifyPkce(form.get("code_verifier") ?? "", authCode.codeChallenge)) {
    json(res, 400, { error: "invalid_grant", error_description: "code_verifier が一致しません" });
    return;
  }

  await issueTokens(res, authCode.clientId, authCode.scopes ?? [], authCode.subject);
}

async function issueTokens(
  res: ServerResponse,
  clientId: string,
  scopes: string[],
  subject?: AuthorizedSubject,
): Promise<void> {
  const accessToken = token();
  const refreshToken = token();
  const now = Date.now();
  await addToken({
    token: accessToken,
    clientId,
    refreshToken,
    expiresAt: now + ACCESS_TOKEN_TTL_MS,
    refreshExpiresAt: now + REFRESH_TOKEN_TTL_MS,
    scopes,
    ...(subject ? { subject } : {}),
    createdAt: new Date(now).toISOString(),
  });
  json(res, 200, {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: refreshToken,
    refresh_expires_in: Math.floor(REFRESH_TOKEN_TTL_MS / 1000),
    scope: scopes.join(" "),
  });
}

// ---- Bearer 検証 ----

/**
 * MCPエンドポイントの保護。未認証なら 401 と WWW-Authenticate を返す。
 * このヘッダが無いとClaudeはディスカバリを始めず、そのまま接続を諦める。
 */
export async function requireBearer(
  req: IncomingMessage,
  res: ServerResponse,
  baseUrl: string,
): Promise<import("./types.ts").AccessToken | "disabled" | null> {
  if (!loadAuthConfig().enabled) return "disabled";

  const header = String(req.headers["authorization"] ?? "");
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const found = presented ? await findToken(presented) : null;
  if (found) return found;

  res
    .writeHead(401, {
      "WWW-Authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    })
    .end(JSON.stringify({ error: "invalid_token", error_description: "認証が必要です" }));
  return null;
}

export { resolveBaseUrl };
