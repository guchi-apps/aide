import { type MfFetchDeps, defaultMfFetchDeps, fetchMoneyForward, readMfStop } from "../../core/connectors/moneyforward/fetch.ts";
import { isMfStopped } from "../../core/connectors/moneyforward/errors.ts";
import { buildMfEntries, buildMfSnapshot, coveredMonths, parseMfRange } from "../../core/connectors/moneyforward/parse.ts";
import type { MfMoneyEntry, MfMoneyList, MfRawScrapeResult, MfStopState } from "../../core/connectors/moneyforward/types.ts";
import { jstToday } from "../../core/connectors/moneyforward/scripts/period.mjs";
import { publish } from "../sink.ts";

/** キャッシュのキー。参照側（ビュー）と受け口（`api/ingest.ts`）と共有する。 */
export const MF_CACHE_KEY = "mf-snapshot";
export const MF_MONEY_CACHE_KEY = "mf-money-snapshot";
export const MF_STOP_CACHE_KEY = "mf-stop";

/**
 * 停止状態を送る。**送れなくてもジョブの結果を変えない**（停止の例外を送信の失敗で
 * 上書きすると通知の抑制が効かなくなる。停止中は毎回送り直すので次の回で届く）。
 */
async function publishStop(state: MfStopState): Promise<boolean> {
  try {
    await publish(MF_STOP_CACHE_KEY, "mf", state, { attempts: 1 });
    return true;
  } catch (cause) {
    console.warn(`[mf] 停止状態を送れませんでした: ${cause instanceof Error ? cause.message : cause}`);
    return false;
  }
}

/** `YYYY-MM-DD` の期間から、その月の呼び名（終わりの日の `YYYYMM`）。 */
const monthOf = (date: string): string => date.slice(0, 7).replace("-", "");

/** JSTの当月が読めなければ例外。前月だけの失敗は `failedMonths` に残す。 */
export function buildMfMoneyList(raw: MfRawScrapeResult, now: Date = new Date()): MfMoneyList {
  const [current, previous] = raw.months;
  if (!current) throw new Error(raw.currentError ?? "当月の明細がありません");
  const ranges = [parseMfRange(current.range)];
  const today = jstToday(now);
  if (today < ranges[0]!.from || today > ranges[0]!.to) throw new Error("当月の明細が表示されていません");
  const entries: MfMoneyEntry[] = buildMfEntries(current);
  const previousStart = new Date(`${ranges[0]!.from}T00:00:00Z`);
  previousStart.setUTCDate(previousStart.getUTCDate() - 1);
  const previousEnd = previousStart.toISOString().slice(0, 10);
  const previousMonth = monthOf(previousEnd);

  let failure = raw.previousError;
  if (previous) {
    try {
      const range = parseMfRange(previous.range);
      if (range.to !== previousEnd) throw new Error("前月へ切り替わっていません");
      entries.unshift(...buildMfEntries(previous));
      ranges.unshift(range);
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : String(cause);
    }
  }

  return {
    entries,
    months: coveredMonths(ranges),
    requestedMonths: [previousMonth, monthOf(ranges.at(-1)!.to)],
    failedMonths: ranges.length < 2 ? [{ month: previousMonth, reason: failure ?? "読めませんでした" }] : [],
  };
}

/**
 * マネーフォワード MEの残高と明細を巡回してキャッシュへ送る。
 *
 * **残高と明細は別々に組み立てる。** 片方が読めなくても、読めた方は送ってからジョブを失敗にする
 * （読めなかった方は前回のキャッシュが残り、欠けた一覧で上書きしない）。
 */
export async function runMfSync(deps: MfFetchDeps = defaultMfFetchDeps()): Promise<string> {
  let raw: MfRawScrapeResult | null;
  try {
    raw = await fetchMoneyForward(deps);
  } catch (cause) {
    // 止めた回も、アクセスせずに見送る回も送る。停止以外の失敗まで来た回は停止中ではないので、解除を送る
    // （置き直した直後の回が通信断などで失敗しても、前の停止状態を残さない）
    const stopped = cause instanceof Error && isMfStopped(cause.message) ? await readMfStop(deps.block) : null;
    await publishStop({ stopped });
    throw cause;
  }
  if (raw === null) return "マネーフォワード MEのログイン状態が無いため見送り（アクセスしていません）";

  const failures: string[] = [];
  const messages: string[] = [];
  // 読めた＝ログインできているので、停止は解けている
  const cleared = await publishStop({ stopped: null });
  try {
    const snapshot = buildMfSnapshot(raw.balances, new Date());
    await publish(MF_CACHE_KEY, "mf", snapshot);
    messages.push(
      `残高 ${snapshot.balances.length}・銘柄 ${snapshot.holdings.length}・ポイント ${snapshot.points.length} 件` +
        (snapshot.unavailable.length > 0 ? "（負債は画面で伏せられていて含まれない）" : ""),
    );
  } catch (cause) {
    failures.push(`残高: ${cause instanceof Error ? cause.message : cause}`);
  }
  try {
    const list = buildMfMoneyList(raw);
    await publish(MF_MONEY_CACHE_KEY, "mf-money", list);
    messages.push(`明細 ${list.entries.length} 件${list.failedMonths.length > 0 ? "（前月は読めなかった）" : ""}`);
  } catch (cause) {
    failures.push(`明細: ${cause instanceof Error ? cause.message : cause}`);
  }

  if (failures.length > 0) throw new Error(failures.join(" / "));
  return `マネーフォワード MEから${messages.join("、")}を取得した${cleared ? "" : "（停止状態の解除は送れなかった）"}`;
}
