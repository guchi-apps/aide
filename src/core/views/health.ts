import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readAuthSummary, type AuthSummary } from "../../auth/store.ts";
import type { SupabaseAuthConfig } from "../../auth/supabase.ts";
import { readMcpAccessSummary, type McpAccessSummary } from "../../mcp/access-log.ts";
import { JOB_CATALOG, type JobInfo } from "../../worker/jobs/catalog.ts";
import { readJobRuns, type JobRun } from "../../worker/job-history.ts";
import { jobRecordKey, type JobRecord } from "../../worker/record.ts";
import { ZAIM_CACHE_KEY } from "../../worker/jobs/zaim-sync.ts";
import { ZAIM_MONEY_CACHE_KEY } from "../../worker/jobs/zaim-money-sync.ts";
import { readCache, type CachedValue } from "../cache/store.ts";
import { REPO_ROOT } from "../paths.ts";
import { readDaySpanConfig } from "../connectors/dayspan/index.ts";
import { readGitHubConfig, readGitHubWriteConfig } from "../connectors/github/index.ts";
import { readMyRoomControlConfig } from "../connectors/myroom/control.ts";
import { readMyRoomConfig } from "../connectors/myroom/index.ts";
import { readOpsDashboardConfig } from "../connectors/ops-dashboard/index.ts";
import { readAssetManagerConfig } from "../connectors/asset-manager/index.ts";
import { findStaleZaimAccounts } from "../connectors/zaim/parse.ts";
import { zaimWebUpstreamUrl } from "../connectors/zaim/web-payment-forward.ts";
import type { ZaimMoneyList, ZaimSnapshot } from "../connectors/zaim/types.ts";
import { STALE_AFTER_MINUTES } from "./money.ts";
import { STALE_AFTER_MINUTES as MONEY_STALE_AFTER_MINUTES } from "./money-transactions.ts";

/**
 * AIDE自身の動作状況の横断ビュー。
 *
 * 他の横断ビュー（`money` / `ops` / `dev`）が**外の世界**を畳むのに対し、ここは
 * **AIDE自身**が正しく動いているかを畳む。「Zaimの残高がいくらか」ではなく
 * 「巡回が動いているか・キャッシュが古くないか・接続先の設定が残っているか」に答える。
 *
 * 材料はすべて手元にあるもので、**この関数は外部サービスへ問い合わせない**。
 * ページを開くたびに GitHub や ops-dashboard を叩くと、相手が落ちているだけで画面が
 * 開かなくなる。疎通の確認は押されたときだけ走らせる（`src/api/status.ts` の `runProbes()`）。
 *
 * 判定の基準はここに集める。表示は ops-dashboard の「AIDE」タブが `/api/status` を読んで行う。
 */

export type HealthSeverity = "ok" | "warn" | "danger" | "unknown";

export interface HealthAttention {
  severity: "warn" | "danger";
  message: string;
  /** 何をすれば直るか。分かる場合だけ。 */
  action?: string;
}

export interface HealthServer {
  version: string;
  nodeVersion: string;
  uptimeSeconds: number;
  startedAt: string;
  /** パスワード認証が有効か。**無効なら誰でも実データを読める状態にある。** */
  authEnabled: boolean;
  baseUrl: string;
  mcpUrl: string;
}

export interface HealthJob extends JobInfo {
  severity: HealthSeverity;
  /** 最後に実行した記録。まだ1件も無ければ null。 */
  lastRun: {
    ok: boolean;
    /** 記録が書かれた時刻（＝実行の終了時刻）。 */
    at: string;
    ageMinutes: number;
    seconds: number;
    message: string;
    host: string;
  } | null;
  /**
   * 実行記録の履歴。新しい順で最大30件。まだ1件も無ければ空配列（#441）。
   * `lastRun` は互換のため残してあり、`recentRuns[0]` と同じ内容。
   */
  recentRuns: JobRun[];
}

export interface HealthCache {
  key: string;
  /** まだ一度も取得していなければ true。 */
  empty: boolean;
  fetchedAt: string | null;
  ageMinutes: number | null;
  stale: boolean;
  balances: number;
  holdings: number;
  /** Zaim側の最終更新が当日でない連携口座の名前。 */
  staleAccounts: string[];
  severity: HealthSeverity;
}

/** Zaimの家計簿明細のキャッシュの状態（aide#760）。 */
export interface HealthMoneyCache {
  key: string;
  empty: boolean;
  fetchedAt: string | null;
  ageMinutes: number | null;
  stale: boolean;
  entries: number;
  /** 全日を読めた暦月（`YYYYMM`） */
  months: string[];
  /** 読めなかったZaimの月。旧キャッシュでは空 */
  failedMonths: string[];
  severity: HealthSeverity;
}

export interface HealthConnector {
  key: string;
  label: string;
  /**
   * その設定を使うプロセス。
   *
   * **`worker` のものはこのサーバーからは判定できない。** 本番では worker がworker のホスト（DeskMini／Mac mini）、
   * サーバーがVPSで動き、`.env` が別（`deploy.yml` がVPSへ書くのは `AIDE_*` の一部だけで、
   * `ZAIM_*` と `AIDE_DISCORD_WEBHOOK_URL` は含まれない）。サーバー側の環境変数を見て
   * 「未設定」と表示すると、正しく動いていても常に未設定と出る。
   */
  side: "server" | "worker";
  /** サーバー側の設定だけを判定する。worker 側は null（判定しない）。 */
  configured: boolean | null;
  /** この画面から疎通を確認できるか。false の理由は `note` に書く。 */
  probeable: boolean;
  note: string;
}

export interface Health {
  checkedAt: string;
  severity: HealthSeverity;
  attention: HealthAttention[];
  server: HealthServer;
  jobs: HealthJob[];
  cache: HealthCache;
  /** Zaimの家計簿明細のキャッシュ（aide#760）。asset-managerの家計簿の取り込み元 */
  moneyCache: HealthMoneyCache;
  connectors: HealthConnector[];
  mcp: AuthSummary;
  /**
   * MCPへのアクセスの記録（#116）。
   *
   * **全体の状態（`severity`）には混ぜない。** ツールの失敗はAIDEの障害とは限らず
   * （相手のサービスが落ちている・まだ設定していない）、混ぜるとページ全体が
   * 「注意」のまま戻らなくなる。カード単体の状態としてだけ出す。
   */
  mcpAccess: McpAccessSummary;
}

/** 悪いほうを採る。`unknown`（材料が無い）は判定に影響させない。 */
export function worst(severities: HealthSeverity[]): HealthSeverity {
  if (severities.includes("danger")) return "danger";
  if (severities.includes("warn")) return "warn";
  return "ok";
}

export function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間${minutes % 60}分`;
  return `${Math.floor(hours / 24)}日${hours % 24}時間`;
}

/**
 * ジョブ1つぶんの判定。**純粋関数。テストはここに当てる。**
 *
 * 記録が無い状態を「異常」にしない。デプロイ直後や、そのジョブをまだ一度も動かして
 * いない環境では記録が無いのが正しく、異常として出すと本物の失敗が埋もれる。
 */
export function summarizeJob(
  info: JobInfo,
  cached: CachedValue<JobRecord> | null,
  runs: JobRun[] = [],
): HealthJob {
  if (!cached) return { ...info, severity: "unknown", lastRun: null, recentRuns: [] };

  const record = cached.data;
  const lastRun = {
    ok: record.ok,
    at: cached.fetchedAt,
    ageMinutes: cached.ageMinutes,
    seconds: record.seconds,
    message: record.message,
    host: record.host,
  };
  // 履歴を持つ前から動いている環境では、最初の記録が届くまで履歴が無い。空にせず最新1件を出す。
  const recentRuns =
    runs.length > 0
      ? runs
      : [
          {
            ok: lastRun.ok,
            at: lastRun.at,
            seconds: lastRun.seconds,
            message: lastRun.message,
            host: lastRun.host,
          },
        ];

  if (!record.ok) return { ...info, severity: "danger", lastRun, recentRuns };
  // 成功しているのに間隔ぶん動いていない＝スケジューラ側が止まっている疑い。
  // ジョブ自身は何も報告しないため、この経路でしか気づけない。
  const severity = cached.ageMinutes > info.staleAfterMinutes ? "warn" : "ok";
  return { ...info, severity, lastRun, recentRuns };
}

function jobAttention(job: HealthJob): HealthAttention[] {
  if (!job.lastRun) return [];

  if (!job.lastRun.ok) {
    return [
      {
        severity: "danger",
        message: `${job.name} が失敗しています（${job.lastRun.message}）`,
        action: "worker のホストで状態を見る（DeskMini: systemctl status aide-" + job.name + ".service ／ Mac mini: launchctl list の aide-" + job.name + " の行）",
      },
    ];
  }
  if (job.severity === "warn") {
    return [
      {
        severity: "warn",
        message: `${job.name} が ${formatDuration(job.lastRun.ageMinutes)} 実行されていません（想定は${job.interval}）`,
        action: "worker のホストで定期実行が有効か確認する（DeskMini: systemd timer ／ Mac mini: launchd）",
      },
    ];
  }
  return [];
}

/** キャッシュ（Zaim巡回の結果）の判定。**純粋関数。** */
export function summarizeCache(
  cached: CachedValue<ZaimSnapshot> | null,
  now: Date,
): HealthCache {
  if (!cached) {
    return {
      key: ZAIM_CACHE_KEY,
      empty: true,
      fetchedAt: null,
      ageMinutes: null,
      stale: false,
      balances: 0,
      holdings: 0,
      staleAccounts: [],
      severity: "unknown",
    };
  }

  const stale = cached.ageMinutes > STALE_AFTER_MINUTES;
  const staleAccounts = findStaleZaimAccounts(cached.data.onlineAccounts ?? [], now).map(
    (account) => account.name,
  );

  return {
    key: ZAIM_CACHE_KEY,
    empty: false,
    fetchedAt: cached.fetchedAt,
    ageMinutes: cached.ageMinutes,
    stale,
    balances: cached.data.balances.length,
    holdings: cached.data.holdings.length,
    staleAccounts,
    // 更新できない口座があるのは Zaim 側の連携設定の問題で、AIDEの障害ではない。
    // 気づけるように出すが、鮮度切れ（巡回が届いていない）より軽く扱う。
    severity: stale ? "warn" : staleAccounts.length > 0 ? "warn" : "ok",
  };
}

/**
 * 接続先の設定状況。**トークンの値は読まず、設定されているかどうかだけを見る。**
 *
 * 本番の `.env` の値はデプロイのたびに deploy.yml が送るもので、配線を1か所落とすと
 * 静かに「未設定」のまま残る（#55）。それに気づける場所がこれまで無かった。
 */
export async function readConnectors(options: { supabase?: SupabaseAuthConfig | null } = {}): Promise<HealthConnector[]> {
  return [
    // Googleログインを使っていないときは行ごと出さない。他の接続先と違って
    // 「未設定」が正常な状態（パスワードでのログイン）にあたり、警告にすると常時鳴り続ける。
    ...(options.supabase
      ? [
          {
            key: "supabase-redirect",
            label: "Supabase（戻り先URL）",
            side: "server" as const,
            configured: true,
            probeable: true,
            note: "Googleログインの戻り先が Redirect URLs に登録されているか（#114）。共有プロジェクトのため他アプリの変更で外れうる。",
          },
        ]
      : []),
    {
      key: "ops-dashboard",
      label: "ops-dashboard",
      side: "server",
      configured: (await readOpsDashboardConfig()) !== null,
      probeable: true,
      note: "VPS・DeskMini・Mac miniの稼働状況の取得元（get_host_status / list_uptime_monitors / get_service_quotas）。",
    },
    {
      key: "github",
      label: "GitHub",
      side: "server",
      configured: readGitHubConfig() !== null,
      probeable: true,
      note: "開発状況の取得元（get_dev_status / get_repo_status / list_repo_labels）。読み取り専用。",
    },
    {
      key: "github-write",
      label: "GitHub（起票）",
      side: "server",
      // 取得用とは別のトークン。読み取りだけ設定されていても、ここは未設定になる。
      configured: readGitHubWriteConfig() !== null,
      // 疎通の確認が「実際にIssueを1件立てる」ことになるため、押せる確認は用意しない。
      probeable: false,
      note: "Issue起票の書き込み用トークン（create_issue）。疎通の確認が実際の起票になるため確認しない。",
    },
    {
      key: "myroom",
      label: "myroom",
      side: "server",
      configured: (await readMyRoomConfig()) !== null,
      probeable: true,
      note: "部屋の状態（室温・湿度・CO2・エアコン）の取得元（get_room_sensors / get_aircon_status）。",
    },
    {
      key: "myroom-control",
      label: "myroom（操作）",
      side: "server",
      // 読み取り用とは別のトークン（#317）。読み取りだけ設定されていても、ここは未設定になる。
      configured: (await readMyRoomControlConfig()) !== null,
      probeable: false,
      note: "照明・エアコンの操作用トークン（list_room_buttons / press_room_button / control_aircon）。部屋の機器を動かす経路のため、ここからは確認しない。",
    },
    {
      key: "dayspan",
      label: "DaySpan",
      side: "server",
      configured: (await readDaySpanConfig()) !== null,
      probeable: true,
      note: "予定・タスク・日付リマインド・移動の取得元（list_events）。",
    },
    {
      key: "asset-manager",
      label: "Asset Manager",
      side: "server",
      configured: (await readAssetManagerConfig()) !== null,
      probeable: true,
      note: "月額固定費の取得元（get_fixed_costs）と、サブスクの読み書き・請求メールの取り込み先（list_subscriptions ほか Asset Manager向けのツール）。",
    },
    {
      key: "zaim",
      label: "Zaim",
      side: "worker",
      configured: null,
      probeable: false,
      note: "巡回は worker（DeskMini／Mac mini）が担当する。動いているかは定期ジョブの記録で分かる。",
    },
    {
      key: "zaim-web-upstream",
      label: "Zaim Web版登録の受け口（worker のホスト（DeskMini／Mac mini））",
      side: "server",
      configured: zaimWebUpstreamUrl() !== null,
      probeable: true,
      // **ここを確かめる手段が他に無い。** 実際に登録して確かめると本物の明細ができ、
      // この経路には削除が無いので人がZaimの画面から手で消すことになる（#215）。
      note: "POST /api/zaim/payment/web の中継先。落ちている間、asset-manager からのZaim登録は届かない。",
    },
    {
      key: "discord",
      label: "Discord（異常通知）",
      side: "worker",
      configured: null,
      probeable: false,
      note: "ジョブの失敗とプリンター異常の通知先。worker（DeskMini／Mac mini）から送る。送信専用。配送の失敗は data/worker/notify-delivery.json に残る。",
    },
  ];
}

/**
 * 未設定の接続先は**1件にまとめる。** 1つずつ並べると、同じ対応方法の行が接続先の数だけ
 * 続き、他の注意（ジョブの失敗など）が押し出される。
 */
function connectorAttention(connectors: HealthConnector[]): HealthAttention[] {
  // `configured === null`（worker 側）は判定していないだけなので、未設定に数えない。
  const missing = connectors.filter((connector) => connector.configured === false);
  if (missing.length === 0) return [];
  return [
    {
      severity: "warn",
      message: `接続先の設定がありません: ${missing.map((connector) => connector.label).join("・")}`,
      action:
        "本番の .env は deploy.yml がデプロイのたびにgateへ送る値で書く。5か所すべてに通っているか確認する（README「環境変数の配線」）",
    },
  ];
}

/** package.json のバージョン。読めなければ空文字（表示側で「不明」にする）。 */
async function readVersion(): Promise<string> {
  try {
    const raw = await readFile(join(REPO_ROOT, "package.json"), "utf8");
    return (JSON.parse(raw) as { version?: string }).version ?? "";
  } catch {
    return "";
  }
}

export interface HealthInput {
  /** 起動時に決まった認証の有効・無効。ここで読み直すと未設定時に例外になる。 */
  authEnabled: boolean;
  /** 起動時に決まったGoogleログインの設定。`authEnabled` と同じ理由で読み直さない。 */
  supabase?: SupabaseAuthConfig | null;
  baseUrl: string;
  now?: Date;
}

/** Zaimの家計簿明細のキャッシュを畳む（aide#760）。純粋関数。 */
export function summarizeMoneyCache(cached: CachedValue<ZaimMoneyList> | null): HealthMoneyCache {
  if (!cached) {
    return {
      key: ZAIM_MONEY_CACHE_KEY,
      empty: true,
      fetchedAt: null,
      ageMinutes: null,
      stale: false,
      entries: 0,
      months: [],
      failedMonths: [],
      severity: "unknown",
    };
  }
  const stale = cached.ageMinutes > MONEY_STALE_AFTER_MINUTES;
  const failedMonths = (cached.data.failedMonths ?? []).map((f) => f.month);
  return {
    key: ZAIM_MONEY_CACHE_KEY,
    empty: false,
    fetchedAt: cached.fetchedAt,
    ageMinutes: cached.ageMinutes,
    stale,
    entries: cached.data.entries.length,
    months: cached.data.months ?? [],
    failedMonths,
    severity: stale || failedMonths.length > 0 ? "warn" : "ok",
  };
}

/** 画面から呼ばれる入口。手元の材料を集めて畳む。 */
export async function buildHealth(input: HealthInput): Promise<Health> {
  const now = input.now ?? new Date();

  const [version, jobRecords, jobRuns, zaimCache, mcp, mcpAccess, zaimMoneyCache] = await Promise.all([
    readVersion(),
    Promise.all(JOB_CATALOG.map((job) => readCache<JobRecord>(jobRecordKey(job.name)))),
    Promise.all(JOB_CATALOG.map((job) => readJobRuns(jobRecordKey(job.name)))),
    readCache<ZaimSnapshot>(ZAIM_CACHE_KEY),
    readAuthSummary(),
    readMcpAccessSummary(now),
    readCache<ZaimMoneyList>(ZAIM_MONEY_CACHE_KEY).catch(() => null),
  ]);

  const jobs = JOB_CATALOG.map((job, index) =>
    summarizeJob(job, jobRecords[index] ?? null, jobRuns[index] ?? []),
  );
  const cache = summarizeCache(zaimCache, now);
  const moneyCache = summarizeMoneyCache(zaimMoneyCache);
  const connectors = await readConnectors({ supabase: input.supabase ?? null });

  const attention: HealthAttention[] = [
    ...jobs.flatMap(jobAttention),
    ...connectorAttention(connectors),
  ];

  if (!input.authEnabled) {
    attention.unshift({
      severity: "danger",
      message: "パスワード認証が無効です（AIDE_AUTH_DISABLED=1）",
      action: "公開されている場合は今すぐ AIDE_AUTH_PASSWORD を設定して再起動する",
    });
  }
  if (cache.stale) {
    attention.push({
      severity: "warn",
      message: `残高のキャッシュが ${formatDuration(cache.ageMinutes ?? 0)} 前のものです`,
      action: "zaim-sync が動いているか確認する",
    });
  }
  if (moneyCache.failedMonths.length > 0) {
    attention.push({
      severity: "warn",
      message: `Zaimの家計簿明細のうち ${moneyCache.failedMonths.join("・")} 月を読めませんでした`,
      action: "zaim-money-sync のログを確認する。次の巡回で読めれば戻る",
    });
  }
  if (cache.staleAccounts.length > 0) {
    attention.push({
      severity: "warn",
      message: `Zaim側で当日更新されていない連携口座が ${cache.staleAccounts.length}件（${cache.staleAccounts.join("・")}）`,
      action: "Zaimの「口座の連携」から設定を直す。AIDE側では直せない",
    });
  }

  return {
    checkedAt: now.toISOString(),
    severity: worst([
      ...attention.map((item) => item.severity),
      ...jobs.map((job) => job.severity),
      cache.severity,
    ]),
    attention,
    server: {
      version,
      nodeVersion: process.version,
      uptimeSeconds: Math.round(process.uptime()),
      startedAt: new Date(now.getTime() - process.uptime() * 1000).toISOString(),
      authEnabled: input.authEnabled,
      baseUrl: input.baseUrl,
      mcpUrl: `${input.baseUrl}/mcp`,
    },
    jobs,
    cache,
    moneyCache,
    connectors,
    mcp,
    mcpAccess,
  };
}
