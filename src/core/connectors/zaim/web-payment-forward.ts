import { currentOwner } from "../../worker-assignment.ts";
import type {
  CreateWebPaymentOutcome,
  ZaimWebPaymentInput,
  ZaimWebPaymentRegistered,
} from "./web-payment.ts";
import { WEB_PAYMENT_TIMEOUT_MS } from "./web-payment.ts";
import type { CreateWebGenreEditOutcome, ZaimWebGenreEditInput } from "./web-genre-edit.ts";
import { WEB_GENRE_EDIT_TIMEOUT_MS } from "./web-genre-edit.ts";
import type { CreateWebMemoEditOutcome, ZaimWebMemoEditInput } from "./web-memo-edit.ts";
import { WEB_MEMO_EDIT_TIMEOUT_MS } from "./web-memo-edit.ts";
import { pinZaimWebRoute, unpinZaimWebRoute, type ZaimWebRouteScope } from "./web-route-record.ts";

/**
 * Web版の入力画面からの登録を、**それが成立するマシンへ中継する**（#215）。
 *
 * ## なぜ要るのか
 *
 * `POST /api/zaim/payment/web` は Playwright とログイン状態（`data/zaim/storage-state.json`）が
 * ある環境——いまはサブPC——でしか成立しない。ところが呼び出し元（asset-manager）も AIDE の
 * サーバーもVPSにいるため、**#214 の実装だけでは呼び出し元から一度も届かない**。
 *
 * そこでサブPCにもこの1経路だけを開いた受け口（`src/worker/zaim-web-server.ts`）を常駐させ、
 * VPSの同じパスがそこへ同期で中継する。**呼び出し元から見えるURLは変えない**——
 * asset-manager が知っているのは `AIDE_BASE_URL` だけで、AIDEの置き場所は AIDE 側の都合だから。
 *
 * ## 結果の記録はここに残さない
 *
 * 二重登録を止める記録（`web-idempotency.ts`）は**実際に画面を操作した側にだけ**残す。
 * 中継する側にも書くと、サブPCが登録できていないのにVPSでは「登録済み」になり、
 * 再送が永久に `duplicated` で返る。
 *
 * 中継する側が持つのは**どのホストへ送ったか**だけ（`web-route-record.ts`。#1037）。受け口の記録は
 * ホストごとのローカルファイルなので、担当が切り替わっても再送は前回のホストへ送る
 * （`forwardZaimWebPinned`）。
 */

/**
 * 中継先のURL。未設定なら中継しない（＝自分のところで画面を操作する）。
 *
 * 値は2つの書き方を受け付ける（#891）。
 *
 * - URL1つ: 常にそこへ中継する（従来どおり）
 * - `subpc=<URL>,macmini=<URL>`: **worker ジョブの担当ホスト**（`currentOwner()`）の受け口へ中継する。
 *   Zaim のログイン状態は担当ホストの側にしか保たれない（`zaim-keep-alive` が担当ホストでだけ動く）
 *   ため、受け口も担当と一緒に切り替える。担当ホストのURLが書かれていなければ、書かれている方へ送る
 */
export function zaimWebUpstreamUrl(): string | null {
  return zaimWebUpstreamTarget()?.url ?? null;
}

/** URL1つの書き方のときに、送り先の記録へ残すホスト名。 */
const SINGLE_UPSTREAM_HOST = "*";

/** いま新しい操作を送るホストと、その受け口のURL。 */
function zaimWebUpstreamTarget(): { host: string; url: string } | null {
  const raw = process.env["AIDE_ZAIM_WEB_UPSTREAM_URL"]?.trim();
  if (!raw) return null;
  const byHost = parseUpstreamUrls(raw);
  if (!byHost) return { host: SINGLE_UPSTREAM_HOST, url: raw.replace(/\/$/, "") };
  const owner = currentOwner();
  const chosen = byHost.has(owner) ? ([owner, byHost.get(owner)!] as const) : [...byHost][0];
  return chosen ? { host: chosen[0], url: chosen[1].replace(/\/$/, "") } : null;
}

/**
 * 記録してあるホストの受け口のURL。設定から消えていれば null。
 *
 * URL1つの書き方と `host=URL` の書き方をまたいだ場合も null にする（同じマシンだと確かめられない）。
 */
function zaimWebUpstreamUrlFor(host: string): string | null {
  const raw = process.env["AIDE_ZAIM_WEB_UPSTREAM_URL"]?.trim();
  if (!raw) return null;
  const byHost = parseUpstreamUrls(raw);
  const url = byHost ? byHost.get(host) : host === SINGLE_UPSTREAM_HOST ? raw : undefined;
  return url ? url.replace(/\/$/, "") : null;
}

/** `host=URL` をカンマで並べた形なら対応表を返す。URL1つ（`=` を含まない先頭）なら null。 */
export function parseUpstreamUrls(raw: string): Map<string, string> | null {
  if (!/^[a-z0-9-]+=/i.test(raw)) return null;
  const map = new Map<string, string>();
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const host = part.slice(0, eq).trim().toLowerCase();
    const url = part.slice(eq + 1).trim();
    if (host && url) map.set(host, url);
  }
  return map;
}

/**
 * 中継したことを表すヘッダ。
 *
 * **受け側はこれが付いていたらもう中継しない。** 受け側の `.env` に中継先URLが残っていると
 * 2台のあいだで永久に回り続けるため、1往復で必ず止める。
 */
export const ZAIM_WEB_FORWARDED_HEADER = "x-aide-zaim-web-forwarded";

/**
 * 中継の上限。
 *
 * 相手は画面を操作して数十秒かける（上限 `WEB_PAYMENT_TIMEOUT_MS`）。**その上限より必ず長く取る**——
 * 短いと、相手が正常に失敗を返そうとしている最中にこちらが切ることになり、
 * 「登録されたか分からない」状態を自分で作る。
 */
export const ZAIM_WEB_FORWARD_TIMEOUT_MS = WEB_PAYMENT_TIMEOUT_MS + 30_000;

/** 既存明細のカテゴリ変更（#273）の中継の上限。考え方は上と同じ。 */
export const ZAIM_WEB_GENRE_EDIT_FORWARD_TIMEOUT_MS = WEB_GENRE_EDIT_TIMEOUT_MS + 30_000;

/** 既存明細のメモの書き換え（#354）の中継の上限。考え方は上と同じ。 */
export const ZAIM_WEB_MEMO_EDIT_FORWARD_TIMEOUT_MS = WEB_MEMO_EDIT_TIMEOUT_MS + 30_000;

/**
 * 接続そのものが確立できなかったことを示すエラーコード。
 *
 * **ここに当てはまる失敗だけ「Zaimには何も登録されていない」と言い切れる。** リクエストが
 * 相手のプロセスへ届いていないため。それ以外（応答待ちでの切断・打ち切り）は、相手が
 * すでに送信ボタンを押していた可能性が残る。
 */
export const NOT_DELIVERED_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EHOSTDOWN",
]);

/**
 * 相手が画面を操作する前に断ったと分かるHTTPステータス。
 *
 * 認証・設定・叩き方の誤りで、いずれも**Zaimへは何も送られていない**。`rejected` にすると
 * 呼び出し元は直して送り直せる（`failed` にすると人がZaimを確認するまで止まる）。
 */
const NOT_STARTED_STATUSES = new Set([401, 403, 404, 405, 413, 429, 503]);

/** 相手の応答に載っていた `kind` として信用してよい値。 */
const KNOWN_KINDS = new Set(["invalid", "conflict", "rejected", "failed"]);

export function errorCode(cause: unknown): string | null {
  let current: unknown = cause;
  // fetch の失敗は `TypeError: fetch failed` で、実際の理由は cause に入れ子で入る。
  for (let depth = 0; depth < 5 && current !== null && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * 相手が返した「実際に入力された内容」を読み直す。
 *
 * **これは呼び出し元が桁違いや口座の取り違えに気づくための値**なので、読めなかった項目を
 * 入力値で埋めない（埋めると「送ったとおりに入っていた」と誤って見える）。
 */
function normalizeRegistered(raw: unknown): ZaimWebPaymentRegistered | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const text = (key: string): string => (typeof value[key] === "string" ? (value[key] as string) : "");
  const rawItems = value["items"];
  const items = Array.isArray(rawItems)
    ? rawItems.flatMap((entry) => {
        if (typeof entry !== "object" || entry === null) return [];
        const row = entry as Record<string, unknown>;
        return typeof row["name"] === "string" && typeof row["amount"] === "number"
          ? [
              {
                name: row["name"],
                genre: typeof row["genre"] === "string" ? row["genre"] : "",
                amount: row["amount"],
              },
            ]
          : [];
      })
    : null;
  const verified = value["verified"];
  const lineCount =
    typeof verified === "object" && verified !== null
      ? (verified as Record<string, unknown>)["lineCount"]
      : undefined;
  return {
    date: text("date"),
    amount: typeof value["amount"] === "number" ? value["amount"] : 0,
    name: text("name"),
    place: text("place"),
    genre: text("genre"),
    accountName: text("accountName"),
    comment: text("comment"),
    ...(items ? { items } : {}),
    ...(typeof lineCount === "number" ? { verified: { lineCount } } : {}),
  };
}

/**
 * 受け口が生きているかだけを確かめる（ops-dashboard の疎通確認 `POST /api/status/checks` から呼ぶ）。
 *
 * **配線が効いているかを確かめる手段がこれしか無い。** 実際に登録して確かめると本物の明細が
 * でき、この経路には削除が無いので人がZaimの画面から手で消すことになる。
 *
 * **URLも理由の全文も返さない。** 中継先はTailscaleのアドレスそのもので、画面へ出す値ではない
 * （`runProbes()` が「コネクタ側で外へ出してよい粒度に丸めてある」前提で動いている）。
 * 相手は静的な `/health` を返すだけなので、待つのは3秒で足りる。
 */
export async function probeZaimWebUpstream(
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ ok: boolean; detail: string }> {
  const base = zaimWebUpstreamUrl();
  if (!base) return { ok: false, detail: "未設定" };
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${base}/health`, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 3_000),
    });
    if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
    return { ok: true, detail: "" };
  } catch (cause) {
    const code = errorCode(cause);
    return { ok: false, detail: code ?? (cause instanceof Error ? cause.name : "接続できない") };
  }
}

export interface ZaimWebForwardOptions {
  /** 中継先の基底URL（末尾の `/` は付けない）。 */
  baseUrl: string;
  /** 中継先の認証に使う値。`AIDE_ZAIM_WRITE_SECRET` を両方のマシンで同じにする。 */
  secret: string;
  timeoutMs?: number;
  /** テスト用の差し替え。 */
  fetchImpl?: typeof fetch;
  /**
   * 同じ `requestId` を過去にも送っている（#1037）。今回届かなくても前回の結果は分からないので、
   * 「届かなかった」を `rejected` ではなく `conflict` にする。
   */
  resend?: boolean;
}

/** 再送が前回の送り先へ届かなかったときの応答。呼び出し元には人の確認を求める。 */
function unconfirmedResend(detail: string): { ok: false; kind: "conflict"; reason: string } {
  return {
    ok: false,
    kind: "conflict",
    reason:
      `同じ requestId を過去に送ったマシンへ届きませんでした（${detail}）。前回の結果を確かめられません。` +
      "そのマシンの復旧後に同じ requestId で送り直すか、Zaimの画面で確認し、" +
      "反映されていなければ別の requestId で送り直してください。",
  };
}

/**
 * 中継先の応答を、ローカルで実行したときと同じ形へ戻す。
 *
 * **相手が返した `kind` はそのまま通す。** 特に `conflict`（前回の結果が確定していない）を
 * 別の分類へ潰すと、呼び出し元が再送してよいかの判断を誤り、同じ支出が2件できうる。
 *
 * 再送（`resend`）でも同じ。受け口は画面ロックで断る前に自分の記録を見る（#1058）ので、
 * 受け口が返す `rejected` は「そのホストからは何も送っていない」と読める。
 */
export async function forwardZaimWebPayment(
  input: ZaimWebPaymentInput,
  options: ZaimWebForwardOptions,
): Promise<CreateWebPaymentOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${options.baseUrl.replace(/\/$/, "")}/api/zaim/payment/web`;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.secret}`,
        "content-type": "application/json",
        [ZAIM_WEB_FORWARDED_HEADER]: "1",
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(options.timeoutMs ?? ZAIM_WEB_FORWARD_TIMEOUT_MS),
    });
  } catch (cause) {
    const code = errorCode(cause);
    if (code !== null && NOT_DELIVERED_CODES.has(code)) {
      if (options.resend) return unconfirmedResend(code);
      return {
        ok: false,
        kind: "rejected",
        reason:
          `Zaim Web版の登録を行うマシンへ接続できませんでした（${code}）。` +
          "Zaimには何も登録されていません。受け口が起動しているかを確認してください。",
      };
    }
    // 打ち切り・応答待ちでの切断。**送信ボタンを押した後かもしれない**ので言い切らない。
    const name = cause instanceof Error ? cause.name : "Error";
    return {
      ok: false,
      kind: "failed",
      reason:
        `Zaim Web版の登録を行うマシンとの通信が途切れました（${code ?? name}）。` +
        "登録されたかどうかは分かりません。Zaimの画面で確認してください。",
    };
  }

  let body: Record<string, unknown> | null = null;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }

  if (response.ok && body?.["ok"] === true) {
    return {
      ok: true,
      moneyId: null,
      duplicated: body["duplicated"] === true,
      registered: normalizeRegistered(body["registered"]),
    };
  }

  const kind = typeof body?.["kind"] === "string" ? (body["kind"] as string) : null;
  const reason = typeof body?.["error"] === "string" ? (body["error"] as string) : null;

  if (kind !== null && KNOWN_KINDS.has(kind)) {
    return {
      ok: false,
      kind: kind as "invalid" | "conflict" | "rejected" | "failed",
      reason: reason ?? `Zaim Web版の登録に失敗しました（${kind}）`,
    };
  }

  if (NOT_STARTED_STATUSES.has(response.status)) {
    if (options.resend) return unconfirmedResend(`HTTP ${response.status}`);
    return {
      ok: false,
      kind: "rejected",
      reason:
        `Zaim Web版の登録を行うマシンが受け付けませんでした（HTTP ${response.status}）。` +
        `Zaimには何も登録されていません。${reason ?? ""}`.trimEnd(),
    };
  }

  return {
    ok: false,
    kind: "failed",
    reason:
      `Zaim Web版の登録を行うマシンの応答を読めませんでした（HTTP ${response.status}）。` +
      "登録されたかどうかは分かりません。Zaimの画面で確認してください。",
  };
}

/**
 * 既存明細を編集画面から変更する経路（カテゴリ・内訳の #273、メモの #354）の中継。考え方は
 * `forwardZaimWebPayment` と同じで、判定に使う定数（`NOT_DELIVERED_CODES`・`NOT_STARTED_STATUSES`・
 * `KNOWN_KINDS`）もそのまま使い回す。**経路が違うのは相手のパスと打ち切りの上限だけ。**
 *
 * **`moneyId` は呼び出し元が渡した値をそのまま返す**（新規登録と違い `null` にならない）。
 * 相手の応答に載っていればそちらを、読めなければ入力の `moneyId` を使う。
 */
async function forwardZaimWebEdit(
  path: string,
  defaultTimeoutMs: number,
  input: { moneyId: number },
  options: ZaimWebForwardOptions,
): Promise<CreateWebGenreEditOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${options.baseUrl.replace(/\/$/, "")}${path}`;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.secret}`,
        "content-type": "application/json",
        [ZAIM_WEB_FORWARDED_HEADER]: "1",
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(options.timeoutMs ?? defaultTimeoutMs),
    });
  } catch (cause) {
    const code = errorCode(cause);
    if (code !== null && NOT_DELIVERED_CODES.has(code)) {
      if (options.resend) return unconfirmedResend(code);
      return {
        ok: false,
        kind: "rejected",
        reason:
          `Zaim Web版の変更を行うマシンへ接続できませんでした（${code}）。` +
          "Zaimには何も変更されていません。受け口が起動しているかを確認してください。",
      };
    }
    const name = cause instanceof Error ? cause.name : "Error";
    return {
      ok: false,
      kind: "failed",
      reason:
        `Zaim Web版の変更を行うマシンとの通信が途切れました（${code ?? name}）。` +
        "変更されたかどうかは分かりません。Zaimの画面で確認してください。",
    };
  }

  let body: Record<string, unknown> | null = null;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }

  if (response.ok && body?.["ok"] === true) {
    const moneyId = typeof body["moneyId"] === "number" ? body["moneyId"] : input.moneyId;
    return { ok: true, moneyId, duplicated: body["duplicated"] === true };
  }

  const kind = typeof body?.["kind"] === "string" ? (body["kind"] as string) : null;
  const reason = typeof body?.["error"] === "string" ? (body["error"] as string) : null;

  if (kind !== null && KNOWN_KINDS.has(kind)) {
    return {
      ok: false,
      kind: kind as "invalid" | "conflict" | "rejected" | "failed",
      reason: reason ?? `Zaim Web版の変更に失敗しました（${kind}）`,
    };
  }

  if (NOT_STARTED_STATUSES.has(response.status)) {
    if (options.resend) return unconfirmedResend(`HTTP ${response.status}`);
    return {
      ok: false,
      kind: "rejected",
      reason:
        `Zaim Web版の変更を行うマシンが受け付けませんでした（HTTP ${response.status}）。` +
        `Zaimには何も変更されていません。${reason ?? ""}`.trimEnd(),
    };
  }

  return {
    ok: false,
    kind: "failed",
    reason:
      `Zaim Web版の変更を行うマシンの応答を読めませんでした（HTTP ${response.status}）。` +
      "変更されたかどうかは分かりません。Zaimの画面で確認してください。",
  };
}

/** 既存明細のカテゴリ・内訳の変更（#273）を中継する。 */
export function forwardZaimWebGenreEdit(
  input: ZaimWebGenreEditInput,
  options: ZaimWebForwardOptions,
): Promise<CreateWebGenreEditOutcome> {
  return forwardZaimWebEdit(
    "/api/zaim/payment/web/genre",
    ZAIM_WEB_GENRE_EDIT_FORWARD_TIMEOUT_MS,
    input,
    options,
  );
}

/** 既存明細のメモの書き換え（#354）を中継する。 */
export function forwardZaimWebMemoEdit(
  input: ZaimWebMemoEditInput,
  options: ZaimWebForwardOptions,
): Promise<CreateWebMemoEditOutcome> {
  return forwardZaimWebEdit(
    "/api/zaim/payment/web/memo",
    ZAIM_WEB_MEMO_EDIT_FORWARD_TIMEOUT_MS,
    input,
    options,
  );
}

/**
 * 中継先を決めて送る（#1037）。**同じ `requestId` は、担当ホストが切り替わっても前回のホストへ送る。**
 *
 * `dryRun` は受け口も記録を残さないので、固定せずにいまの担当へ送る。
 * 呼ぶのは `zaimWebUpstreamUrl()` が値を返すときだけ。
 */
export async function forwardZaimWebPinned<
  Outcome extends { ok: true } | { ok: false; kind: string },
>(
  request: { scope: ZaimWebRouteScope; requestId: string; dryRun?: boolean; secret: string },
  forward: (options: ZaimWebForwardOptions) => Promise<Outcome>,
): Promise<Outcome | { ok: false; kind: "rejected" | "conflict"; reason: string }> {
  const { scope, requestId, secret } = request;
  const target = zaimWebUpstreamTarget();
  if (!target) return { ok: false, kind: "rejected", reason: "中継先が設定されていません" };
  if (request.dryRun === true) return forward({ baseUrl: target.url, secret });

  const pinned = await pinZaimWebRoute(scope, requestId, target.host);
  const baseUrl = zaimWebUpstreamUrlFor(pinned.host);
  if (!baseUrl) return unconfirmedResend("前回の送り先が中継先の設定にありません");

  const outcome = await forward({ baseUrl, secret, resend: !pinned.first });
  if (pinned.first && !outcome.ok && (outcome.kind === "rejected" || outcome.kind === "invalid")) {
    await unpinZaimWebRoute(scope, requestId);
  }
  return outcome;
}
