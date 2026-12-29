import {
  AppDataClient,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  readAppDataApps,
  type AppDataApp,
  type AppDataDeps,
  type AppDataFailure,
  type AppDataFailureKind,
} from "../../core/connectors/app-data/index.ts";
import type { Tool, ToolResult } from "../types.ts";

/**
 * 各アプリの目録と取得を中継する汎用の読み取り道具（aide#1023）。契約は `docs/app-data-contract.md`。
 *
 * アプリに情報を足すたびにAIDEへ専用の道具を作らずに済むようにする。**読み取り専用**で、AIDEは中継だけ
 * （写しを持たず、判断もしない）。よく使う既存の専用の道具（予定・タスクなど）は置き換えない。
 *
 * **失敗は必ず `isError: true` と `{ ok: false, kind }` で返す。** 成功時の `items: []` は
 * 「問い合わせた結果0件」を意味し、取得できなかったこととは混ぜない。
 */
const DATA_READ = ["data:read"] as const;

function json(payload: unknown, isError: boolean): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError };
}

const NEXT: Record<AppDataFailureKind, string> = {
  not_configured: "AIDE側の接続設定が足りません（再試行しても直りません）。",
  unknown_app: "接続されていないアプリです。list_data_sources で接続済みのアプリを確かめてください。",
  unknown_source: "目録に無い情報です。list_data_sources で情報の名前を確かめてください。",
  invalid_params: "目録に無い条件、または形の違う条件です。list_data_sources で指定できる条件を確かめてください。",
  unauthorized: "アプリが認証を拒否しました。鍵の設定を確認してください（再試行しても同じです）。",
  upstream_error: "アプリ側で失敗しました。時間を置いて再試行できます。",
  timeout: "アプリが時間内に応答しませんでした。時間を置いて再試行できます。",
  bad_response: "アプリの応答が契約の形になっていませんでした（アプリ側の不具合）。",
};

const NOT_EMPTY = "**取得できていないので「0件」「無い」とは伝えないでください。**";

function failure(app: string | null, f: AppDataFailure): ToolResult {
  return json({ ok: false, ...(app ? { app } : {}), kind: f.kind, reason: f.reason, next: `${NEXT[f.kind]}${NOT_EMPTY}` }, true);
}

export interface AppDataToolOptions extends AppDataDeps {
  /** 接続先の一覧。既定は呼び出しのたびに `AIDE_DATA_APPS` を読む。 */
  apps?: () => AppDataApp[];
}

export function createAppDataTools(options: AppDataToolOptions = {}): { listDataSourcesTool: Tool; queryDataTool: Tool } {
  const client = new AppDataClient(options);
  const apps = options.apps ?? (() => readAppDataApps());

  const listDataSourcesTool: Tool = {
    name: "list_data_sources",
    requiredScopes: DATA_READ,
    description:
      "接続済みのアプリ（車の整備記録など）が出せる情報の目録をまとめて返す読み取り専用ツール。" +
      "アプリごとに、情報の name・description・指定できる条件 params（name・type・required・enum）・返る項目 fields を返す。" +
      "query_data で取る前に、アプリ名・情報名・条件の名前をここで確かめる。入力は無い。" +
      "**3Dプリンターのフィラメント在庫は app=sekiso の filament_spools を使う**（kurashio に同じ名前の情報があっても古いので使わない）。" +
      "目録を取れなかったアプリは ok: false と kind・reason を付けて返す（他のアプリの目録は返す）。" +
      "予定・タスク・買い物リストなど専用の道具がある情報は、そちらを使う。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      const configured = apps();
      if (configured.length === 0) {
        return failure(null, { ok: false, kind: "not_configured", reason: "接続先のアプリが1つも設定されていない（AIDE_DATA_APPS）" });
      }
      const results = await Promise.all(
        configured.map(async (app) => {
          const catalog = await client.catalog(app);
          if ("ok" in catalog) return { app: app.name, ok: false, kind: catalog.kind, reason: catalog.reason };
          return { app: app.name, ok: true, sources: catalog.sources };
        }),
      );
      const anyOk = results.some((r) => r.ok);
      return json({ ok: anyOk, apps: results }, !anyOk);
    },
  };

  const queryDataTool: Tool = {
    name: "query_data",
    requiredScopes: DATA_READ,
    description:
      "接続済みのアプリから、目録にある情報を条件を付けて取る読み取り専用ツール。" +
      "app（アプリ名）・source（情報名）・params（条件。目録の params にある名前だけ）・limit（件数。" +
      `既定${DEFAULT_LIMIT}・上限${MAX_LIMIT}）を指定する。**アプリ名・情報名・条件は先に list_data_sources で確かめる。**` +
      "**フィラメント在庫（filament_spools）は app=sekiso から取る**（kurashio の同名の情報は古い）。" +
      "目録に無い情報・条件は断る。返すのは目録の fields にある項目だけ。" +
      "成功は { ok: true, app, source, count, items, hasMore }。**items が空配列なら、問い合わせた結果0件。**" +
      "hasMore が true なら続きがある（条件を絞るか limit を増やす）。" +
      "失敗は isError: true で { ok: false, kind, reason, next } を返し、items は含めない（失敗を「0件」と伝えない）。" +
      "予定・タスク・買い物リストなど専用の道具がある情報は、そちらを使う。",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "アプリ名（list_data_sources の app）。" },
        source: { type: "string", description: "情報名（目録の sources[].name）。" },
        params: { type: "object", description: "条件。目録の params にある名前だけを指定できる。", additionalProperties: true },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: `件数（既定${DEFAULT_LIMIT}・上限${MAX_LIMIT}）。` },
      },
      required: ["app", "source"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const appName = typeof args["app"] === "string" ? args["app"].trim() : "";
      const sourceName = typeof args["source"] === "string" ? args["source"].trim() : "";
      if (!appName || !sourceName) {
        return failure(appName || null, { ok: false, kind: "invalid_params", reason: "app と source は必須です" });
      }
      let limit = DEFAULT_LIMIT;
      if (args["limit"] !== undefined) {
        const raw = args["limit"];
        if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_LIMIT) {
          return failure(appName, { ok: false, kind: "invalid_params", reason: `limit は1〜${MAX_LIMIT}の整数で指定してください` });
        }
        limit = raw;
      }
      const configured = apps();
      if (configured.length === 0) {
        return failure(appName, { ok: false, kind: "not_configured", reason: "接続先のアプリが1つも設定されていない（AIDE_DATA_APPS）" });
      }
      const app = configured.find((a) => a.name === appName);
      if (!app) {
        return failure(appName, {
          ok: false,
          kind: "unknown_app",
          reason: `接続されていないアプリです（接続済み: ${configured.map((a) => a.name).join(", ")}）`,
        });
      }
      const result = await client.query(app, sourceName, args["params"], limit);
      if (!result.ok) return failure(app.name, result);
      return json(
        {
          ok: true,
          app: app.name,
          source: result.source.name,
          count: result.items.length,
          items: result.items,
          hasMore: result.hasMore,
          ...(result.capped ? { note: "文字数の上限で途中までにしました。条件を絞ると残りを取れます。" } : {}),
        },
        false,
      );
    },
  };

  return { listDataSourcesTool, queryDataTool };
}

export const { listDataSourcesTool, queryDataTool } = createAppDataTools();
