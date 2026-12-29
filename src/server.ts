import { createServer } from "node:http";
import { handleAppVersion } from "./api/app-version.ts";
import { handleImageMailSend } from "./api/image-mail.ts";
import { handleMailApiAction, handleMailApiAttachment, handleMailApiList, handleMailApiMessage, handleMailArchive } from "./api/mail.ts";
import { handleIngest } from "./api/ingest.ts";
import { handleKakitoriUsage } from "./api/kakitori-usage.ts";
import { handleNewsMailSend } from "./api/news-mail.ts";
import { handleTextMailSend } from "./api/text-mail.ts";
import {
  handleEtcTransactions,
  handleMfSummary,
  handleMfTransactions,
  handleMoneySummary,
  handleMoneyTransactions,
} from "./api/read.ts";
import { DEV_AUTH_DISABLED_CLIENT_ID } from "./mcp/types.ts";
import { handleLocation } from "./api/location.ts";
import { handleWorkReports } from "./api/work-reports.ts";
import { handleWorkerAssignment, handleWorkerClaim } from "./api/worker-assignment.ts";
import { loadAssignment } from "./core/worker-assignment.ts";
import { handleStatusApi, handleStatusApiChecks, type StatusApiOptions } from "./api/status.ts";
import {
  handleZaimAccountRefresh,
  handleZaimMoneyListRefresh,
  handleZaimReceiptRefresh,
  handleZaimRetiredApi,
  handleZaimWebGenreEdit,
  handleZaimWebMemoEdit,
  handleZaimWebPayment,
  isRetiredZaimApiPath,
} from "./api/zaim.ts";
import {
  accountRefreshJobId,
  moneyListRefreshJobId,
  receiptRefreshJobId,
} from "./core/connectors/zaim/receipt-refresh-forward.ts";
import { loadAuthConfig, resolveBaseUrl } from "./auth/config.ts";
import {
  authorizationServerMetadata,
  handleAuthorize,
  handleRegister,
  handleToken,
  protectedResourceMetadata,
  requireBearer,
} from "./auth/oauth.ts";
import { logRedirectCheck } from "./auth/redirect-check.ts";
import { startAccessHeartbeat } from "./auth/access.ts";
import { CALLBACK_PATH, loadSupabaseAuthConfig } from "./auth/supabase.ts";
import { recordMcpAuthFailure } from "./mcp/access-log.ts";
import { getProcessInfo } from "./core/process-info.ts";
import { McpTransport } from "./mcp/transport.ts";
import { buildToolRegistry } from "./mcp/catalog.ts";
import { handleAasa } from "./web/aasa.ts";
import { handleAsset } from "./web/assets.ts";
import { handleFeaturesPage } from "./web/features.ts";
import {
  currentSession,
  handleStatusAppAuthConsume,
  handleStatusAppAuthStart,
  handleStatusAuthCallback,
  handleStatusAuthStart,
  handleStatusLogin,
  handleStatusLogout,
  type LoginOptions,
} from "./web/login.ts";
import { handleMapIssue, handleMapPage } from "./web/map.ts";

/**
 * AIDE のエントリポイント。
 *
 * MCPサーバー・OAuth認可サーバー・REST APIを1プロセスで提供する。
 * VPSのメモリが2GBしかなく、常駐プロセスを増やしたくないため意図的に分けていない。
 * Playwright等の重い取得処理はここではなく worker 側で動かし、キャッシュ経由で読む。
 */

const PORT = Number(process.env["PORT"] ?? 4747);
const HOST = process.env["HOST"] ?? "127.0.0.1";

// 起動時に読んで、設定不備ならここで落とす。
// リクエストが来て初めて「認証が無効だった」と気づく事態を避ける。
const authConfig = loadAuthConfig();
// 画面のGoogleログイン。未設定なら null で、画面は従来のパスワードになる。
// 半端に設定されている場合はここで例外になる（許可メールだけ抜けた状態を通さないため）。
const supabaseAuthConfig = loadSupabaseAuthConfig();

const registry = buildToolRegistry();

// ops-dashboard向けの動作状況JSON API（#276）。
const statusApiOptions: StatusApiOptions = {
  authConfig,
  supabase: supabaseAuthConfig,
  registry,
};

const mcp = new McpTransport(registry, { name: "aide", version: getProcessInfo().version });

const server = createServer((req, res) => {
  void handle(req, res).catch((cause: unknown) => {
    console.error("[server] 未処理の例外", cause);
    if (!res.headersSent) res.writeHead(500).end();
  });
});

async function handle(req: Parameters<typeof handleAuthorize>[0], res: Parameters<typeof handleAuthorize>[1]) {
  const baseUrl = resolveBaseUrl(req.headers);
  const url = new URL(req.url ?? "/", baseUrl);
  const path = url.pathname;

  // ルートを増やしたら src/web/features.ts の ENDPOINTS も更新する。
  // 機能一覧ページはそこだけ静的な宣言で、放置すると実態とずれる唯一の箇所。

  if (path === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" }).end("ok\n");
    return;
  }

  // 稼働中の版の照合用（#662）。デプロイのgate（guchi-apps/vps の app-deploy-gate）と issue-deck のリリース確認が、
  // ここの sha を今回デプロイしたコミットと突き合わせる。/health と同じく認証は通さない。
  if (path === "/api/app-version" && (req.method === "GET" || req.method === "HEAD")) {
    handleAppVersion(req.method, res);
    return;
  }

  // アイコンとPWAマニフェスト。公開してよい静的ファイルなので認証は通さない。
  if (await handleAsset(req.method, path, res)) return;

  // iOSアプリのUniversal Links用（#464）。認証もリダイレクトも通さない。
  if (handleAasa(req.method, path, res)) return;

  // ---- 画面（アプリ連携 #328・機能一覧 #332・メール #770） ----
  // **どちらもログインの内側に置く。** 公開してよい静的ファイル（上のアイコン等）とは扱いが違う。
  // 認証はMCPのOAuthではなく画面用のCookie（src/web/session.ts）。
  // Supabaseが設定されていれば許可メールだけのGoogleログイン、無ければパスワード。
  const loginOptions: LoginOptions = {
    authConfig,
    supabase: supabaseAuthConfig,
    baseUrl,
    registry,
  };
  if (path === "/map" && (req.method === "GET" || req.method === "HEAD")) {
    await handleMapPage(req, res, loginOptions);
    return;
  }
  // 「機能を同期」の結果からIssueを起案する（#355）。ログインの関門は handleMapIssue が通す。
  if (path === "/map/issue" && req.method === "POST") {
    await handleMapIssue(req, res, loginOptions);
    return;
  }
  if (path === "/features" && (req.method === "GET" || req.method === "HEAD")) {
    await handleFeaturesPage(req, res, loginOptions);
    return;
  }
  // 以前あった動作状況（→ ops-dashboard の「AIDE」タブ）と共通知識（→ IssueDeck）の画面。
  // ホーム画面のショートカットやブックマークから来た人を、404ではなく今の画面へ送る。
  if ((path === "/status" || path === "/knowledge") && (req.method === "GET" || req.method === "HEAD")) {
    res.writeHead(302, { Location: "/map", "Cache-Control": "no-store" }).end();
    return;
  }
  // ログインの受け口。**パスが /status/... のままなのは、Supabaseに登録した戻り先を変えないため**
  // （src/web/login.ts）。
  if (path === "/status/auth/start" && (req.method === "GET" || req.method === "HEAD")) {
    await handleStatusAuthStart(req, res, url, loginOptions);
    return;
  }
  if (path === "/status/auth/app/start" && (req.method === "GET" || req.method === "HEAD")) {
    await handleStatusAppAuthStart(req, res, url, loginOptions);
    return;
  }
  if (path === "/status/auth/app/consume" && req.method === "POST") {
    await handleStatusAppAuthConsume(req, res, loginOptions);
    return;
  }
  if (path === CALLBACK_PATH && (req.method === "GET" || req.method === "HEAD")) {
    await handleStatusAuthCallback(req, res, url, loginOptions);
    return;
  }
  if (path === "/status/login" && req.method === "POST") {
    await handleStatusLogin(req, res, loginOptions);
    return;
  }
  if (path === "/status/logout" && req.method === "POST") {
    handleStatusLogout(req, res);
    return;
  }

  // ---- OAuth ディスカバリ ----
  // Claudeは接続時にこの3パスを順に叩く（2026-08-14 実測）。
  // 404を返すと無認証のまま接続を続けてしまうため、必ず応答する。
  if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
    res
      .writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" })
      .end(JSON.stringify(protectedResourceMetadata(baseUrl)));
    return;
  }
  if (path === "/.well-known/oauth-authorization-server") {
    res
      .writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" })
      .end(JSON.stringify(authorizationServerMetadata(baseUrl)));
    return;
  }

  // ---- OAuth エンドポイント ----
  if (path === "/oauth/register" && req.method === "POST") {
    await handleRegister(req, res);
    return;
  }
  if (path === "/oauth/authorize" && (req.method === "GET" || req.method === "POST")) {
    await handleAuthorize(req, res, url, {
      // `mail:read` を求める認可で、ログイン中の本人（Googleログイン）を記録する（#905）。
      async current(request) {
        if (!supabaseAuthConfig) return null;
        const session = await currentSession(request, loginOptions);
        return session?.email && session.sub ? { sub: session.sub, email: session.email } : null;
      },
      loginPath: supabaseAuthConfig ? "/status/auth/start" : null,
    });
    return;
  }
  if (path === "/oauth/token" && req.method === "POST") {
    await handleToken(req, res);
    return;
  }

  // ---- worker からの取得結果の受け口 ----
  // MCPのOAuthとは別系統。呼び出し元が自分のworkerに限られるため共有シークレットで足りる。
  const ingestMatch = /^\/api\/cache\/([a-z0-9][a-z0-9-]*)$/.exec(path);
  if (ingestMatch && req.method === "POST") {
    await handleIngest(req, res, ingestMatch[1]!);
    return;
  }

  // ---- 個人アプリ向けの読み取りAPI ----
  // MCPと同じデータをRESTでも出す。こちらもOAuthとは別系統だが、
  // 読み取り側に書き込み権限を渡さないよう、受け口とはシークレットを分けている。
  if (path === "/api/money/summary") {
    await handleMoneySummary(req, res);
    return;
  }
  // Zaim Web版の家計簿明細一覧（公式APIが返さない自動連携明細を含む）を読む口（#244）。
  if (path === "/api/money/transactions") {
    await handleMoneyTransactions(req, res);
    return;
  }
  // マネーフォワード MEの残高と明細（#1113）。Zaimの口とは別に置き、既存の口は変えない。
  if (path === "/api/money/mf/summary") {
    await handleMfSummary(req, res);
    return;
  }
  if (path === "/api/money/mf/transactions") {
    await handleMfTransactions(req, res);
    return;
  }
  // car-care向け。ETC利用照会の口座の明細だけを、専用トークンで返す（#1068）。
  if (path === "/api/money/etc-transactions") {
    await handleEtcTransactions(req, res);
    return;
  }

  // ---- ops-dashboard向けの動作状況API（#276） ----
  // 動作状況の判定 buildHealth() をサーバー間で読める形で出す。人が見るのは ops-dashboard の画面。
  // AIDE_READ_SECRET とは別のシークレット（AIDE_STATUS_SECRET）で認証する。
  if (path === "/api/status") {
    await handleStatusApi(req, res, statusApiOptions);
    return;
  }
  if (path === "/api/status/checks") {
    await handleStatusApiChecks(req, res, statusApiOptions);
    return;
  }

  // ---- worker ジョブの担当ホスト（#891） ----
  // 各ホストの worker が実行前に問い合わせる口（AIDE_INGEST_SECRET）と、StatusHub が担当を
  // 表示・切り替える口（AIDE_STATUS_SECRET / AIDE_WORKER_CONTROL_SECRET）。
  if (path === "/api/worker/claim") {
    await handleWorkerClaim(req, res);
    return;
  }
  if (path === "/api/worker/assignment") {
    await handleWorkerAssignment(req, res);
    return;
  }

  // ---- 位置共有（#715） ----
  // iOSアプリが端末トークンで測位を送る口と、共有の有効化・停止。MCPのOAuthとは別系統。
  if (path === "/api/location" || path === "/api/location/enable" || path === "/api/location/disable") {
    await handleLocation(req, res, { hasSession: async (r) => (await currentSession(r, loginOptions)) !== null });
    return;
  }

  // ---- kakitori のAI使用量（#1094） ----
  // iOSアプリが送信専用トークンで送り、ステータスハブが OPS_API_TOKEN で読む。
  if (path === "/api/ai-usage/kakitori") {
    await handleKakitoriUsage(req, res);
    return;
  }

  // ---- dotの作業報告の読み取りAPI（#609） ----
  // StatusHubが保存済みの報告を読む。MCPの list_work_reports と同じ正本。専用シークレットで認証する。
  if (path === "/api/work-reports") {
    await handleWorkReports(req, res);
    return;
  }

  // ---- 個人アプリ向けのZaim登録API ----
  // Zaimの資格情報をAIDEだけに持たせるための口（#37）。上の2つとはさらに別のシークレットで、
  // 残高を読みたいだけのアプリへZaimへの書き込み権限を渡さない。
  // 公式APIで動いていた口（`/api/zaim/payment`・`/api/zaim/master`）は廃止し、410を返す（#714）。
  if (isRetiredZaimApiPath(path)) {
    handleZaimRetiredApi(path, res);
    return;
  }
  // Web版の入力画面を操作して登録する口（#214）。公式APIで作った明細はZaimの
  // 「レシート置き換え」の候補にならないため、置き換えに載せたいものはこちらを通す。
  // **Playwrightとログイン状態がある実行環境（サブPC）でだけ成立する。**
  if (path === "/api/zaim/payment/web") {
    await handleZaimWebPayment(req, res);
    return;
  }
  // 既存明細（自動連携明細を含む）のカテゴリ・内訳だけを編集画面から変更する口（#273）。
  // 上と同じくPlaywrightとログイン状態がある実行環境（サブPC）でだけ成立する。
  if (path === "/api/zaim/payment/web/genre") {
    await handleZaimWebGenreEdit(req, res);
    return;
  }
  // 既存明細（自動連携明細を含む）のメモだけを編集画面から書き換える口（#354）。
  // 上と同じくPlaywrightとログイン状態がある実行環境（サブPC）でだけ成立する。
  if (path === "/api/zaim/payment/web/memo") {
    await handleZaimWebMemoEdit(req, res);
    return;
  }
  // 対象の1取引の商品内訳をZaimから最新取得する口（#600）。非同期（受付→状態の読み取り）で、
  // 実行はPlaywrightとログイン状態があるサブPCの受け口。ここ（VPS）は中継する。
  if (path === "/api/zaim/receipt-detail/refresh") {
    await handleZaimReceiptRefresh(req, res, null);
    return;
  }
  if (path.startsWith("/api/zaim/receipt-detail/refresh/")) {
    const jobId = receiptRefreshJobId(path);
    if (jobId === null) {
      res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not found" }));
      return;
    }
    await handleZaimReceiptRefresh(req, res, jobId);
    return;
  }

  // Zaimの明細一覧をその場で取り直す口（#863）。形は上と同じ（受付→状態の読み取り、VPSは中継）。
  if (path === "/api/zaim/money-list/refresh") {
    await handleZaimMoneyListRefresh(req, res, null);
    return;
  }
  if (path.startsWith("/api/zaim/money-list/refresh/")) {
    const jobId = moneyListRefreshJobId(path);
    if (jobId === null) {
      res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not found" }));
      return;
    }
    await handleZaimMoneyListRefresh(req, res, jobId);
    return;
  }

  // Zaimの「データを更新する」を依頼する口（#918）。形は上と同じ。
  if (path === "/api/zaim/online-accounts/refresh") {
    await handleZaimAccountRefresh(req, res, null);
    return;
  }
  if (path.startsWith("/api/zaim/online-accounts/refresh/")) {
    const jobId = accountRefreshJobId(path);
    if (jobId === null) {
      res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not found" }));
      return;
    }
    await handleZaimAccountRefresh(req, res, jobId);
    return;
  }

  // ---- 画像メール送信API（#230） ----
  // Research Desk**のサーバー**からmultipart/form-dataで届く画像ZIPをGmailで送る。
  // サーバー間通信のためCORS対応は不要。公開URLの遮断リスト（README「公開URLからの遮断」）
  // には入れない——Research Desk側から直接届く必要があるため。
  if (path === "/api/image-mail/send") {
    await handleImageMailSend(req, res);
    return;
  }

  // ---- Morrow向けメールAPI（#795） ----
  // Morrow**のサーバー**がメールの一覧・本文・整理に使う。資格情報と取得処理はAIDEに残し、画面と通知は
  // Morrow側で持つ。サーバー間通信のためCORS対応は不要で、認証は専用の共有トークン（AIDE_MAIL_API_TOKEN）。
  if (path === "/api/mail/messages" && (req.method === "GET" || req.method === "HEAD")) {
    await handleMailApiList(req, res);
    return;
  }
  if (path.startsWith("/api/mail/messages/") && (req.method === "GET" || req.method === "HEAD")) {
    if (path.includes("/attachments/")) {
      await handleMailApiAttachment(req, res, path);
      return;
    }
    await handleMailApiMessage(req, res, path);
    return;
  }
  if (path === "/api/mail/actions" && req.method === "POST") {
    await handleMailApiAction(req, res);
    return;
  }

  // ---- YoteiFlow専用のアーカイブ口（#942） ----
  // タスクを完了したときに元メールをアーカイブする。持つ操作はそれだけで、トークンも
  // Morrow向けとは別（YOTEIFLOW_MAIL_ARCHIVE_TOKEN）。
  if (path === "/api/mail/archive" && req.method === "POST") {
    await handleMailArchive(req, res);
    return;
  }

  // ---- 業界ニュース週報メール送信API（#257） ----
  // Research Desk**のサーバー**からapplication/jsonで届くHTML/テキスト本文をGmailで送る。
  // 画像メールと同じくサーバー間通信で、公開URLの遮断リストには入れない。
  if (path === "/api/news-mail/send") {
    await handleNewsMailSend(req, res);
    return;
  }

  // ---- 共有メモのメール送信API（#841） ----
  // work-relay**のサーバー**からapplication/jsonで届くメモ本文をGmailで送る。サーバー間通信で、
  // 公開URLの遮断リストには入れない。
  if (path === "/api/text-mail/send") {
    await handleTextMailSend(req, res);
    return;
  }

  // ---- MCP ----
  if (path === "/mcp") {
    // プリフライトは認証前に通す。ここで401を返すとブラウザ経由の接続が始まらない。
    const startedAt = Date.now();
    const access = req.method === "OPTIONS" ? "disabled" : await requireBearer(req, res, baseUrl);
    if (access === null) {
      // **弾いたアクセスもここで記録する。** 401はこの行で終わり、transport まで届かない。
      // 記録しないと、Claudeのトークンが切れて呼び出しが全部落ちている状態と、
      // 誰も繋いでいない状態が動作状況（ops-dashboard）で区別できない（#116）。
      void recordMcpAuthFailure({
        userAgent: req.headers["user-agent"],
        ms: Date.now() - startedAt,
      });
      return;
    }
    await mcp.handle(
      req,
      res,
      baseUrl,
      access === "disabled"
        ? ["tasks:read", "tasks:write", "work-reports:read", "work-reports:write", "kurashio-bills:read", "kurashio-bills:write", "kurashio-energy:read", "kurashio-energy:write", "kurashio-island:write", "travel:read", "travel:write", "location:read", "salary-agent:read", "salary-agent:write", "worker-assignment:write", "mail:read", "shopping:read", "shopping:write", "activity:read", "activity:write", "work:read", "data:read"]
        : (access.scopes ?? []),
      access === "disabled" ? DEV_AUTH_DISABLED_CLIENT_ID : access.clientId,
      access === "disabled" ? null : (access.subject ?? null),
    );
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" }).end("not found\n");
}

// Zaim Web版の中継先（担当ホストの受け口）を同期で選べるよう、担当の状態を先に読んでおく（#891）。
await loadAssignment();

server.listen(PORT, HOST, () => {
  console.log(`AIDE listening on http://${HOST}:${PORT} (mcp: /mcp)`);
  console.log(`[auth] 認証: ${authConfig.enabled ? "有効" : "無効"}`);
  console.log(
    `[status] 画面のログイン: ${
      supabaseAuthConfig
        ? "Google（許可はStatusHubの共通アクセス設定）"
        : "パスワード（Googleログインは未設定）"
    }`,
  );

  // 許可判定の反映状況を、StatusHubの管理画面（「反映済み」の表示）へ知らせる。
  // 画面のログインを使わない環境では判定そのものが無いので送らない。
  if (supabaseAuthConfig) startAccessHeartbeat();

  // Googleログインの戻り先がSupabaseに登録されているかを起動時に一度だけ確かめる（#114）。
  // **待たない・失敗させない。** 判定にはSupabaseへの1往復が要り、相手が落ちているだけで
  // 起動が遅れたり止まったりしてよいものではない。壊れていた場合の唯一の気づき口が
  // ログである理由は src/auth/redirect-check.ts に書いてある。
  //
  // 公開URLは `AIDE_BASE_URL` からしか分からない（起動時点ではリクエストのHostが無い）。
  // 未設定＝ローカル開発なので、確認そのものを行わない。
  const publicBaseUrl = process.env["AIDE_BASE_URL"];
  if (supabaseAuthConfig && publicBaseUrl) {
    void logRedirectCheck(supabaseAuthConfig, publicBaseUrl.replace(/\/$/, "")).catch(
      (cause: unknown) => {
        console.warn("[status] Googleログインの戻り先の確認に失敗", cause);
      },
    );
  }
});
