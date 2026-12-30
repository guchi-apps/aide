import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createZaimReloginBlock, type ZaimReloginBlock } from "../zaim/relogin-block.ts";
import { MF_STOPPED, MfStopDetectedError } from "./errors.ts";
import { resolveMfStatePath } from "./scripts/paths.mjs";
import { STOP_MARKER, WARN_MARKER } from "./scripts/stop.mjs";
import type { MfRawScrapeResult, MfStop } from "./types.ts";

const SCRIPT = fileURLToPath(new URL("./scripts/scrape.mjs", import.meta.url));
const TIMEOUT_MS = 5 * 60 * 1000;

export interface MfFetchDeps {
  exec(): Promise<{ stdout: string; stderr?: string }>;
  /** 停止の持ち越し。ログイン状態のファイルが置き直されるまで解除しない（#1108 と同じ）。 */
  block: ZaimReloginBlock;
}

export function defaultMfFetchDeps(): MfFetchDeps {
  return {
    exec: () => promisify(execFile)(process.execPath, [SCRIPT], { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }),
    block: createZaimReloginBlock(resolveMfStatePath(), {
      fileName: "stopped.json",
      logPrefix: "[mf]",
      subject: "取得",
    }),
  };
}

/** 停止中の状態を、画面へ出せる形（`since` は日本時間）で返す。停止中かは呼び出し側が判断する。 */
export async function readMfStop(block: ZaimReloginBlock): Promise<MfStop> {
  const { failedAt, reason } = await block.detail();
  const at = failedAt === null ? Number.NaN : Date.parse(failedAt);
  return {
    since: Number.isNaN(at) ? null : `${new Date(at + 9 * 60 * 60 * 1000).toISOString().slice(0, 19)}+09:00`,
    // 理由を残す前の記録や壊れた記録でも、停止していることは伝える
    reason: reason ?? "取得を停止しています。ログインし直す必要があります",
  };
}

/**
 * MEを1回巡回する。ログイン状態が置かれていないホストでは null（アクセスしない）。
 * 停止中はアクセスせず例外、遮断・CAPTCHA・ログイン切れを見つけたら記録して例外。
 */
export async function fetchMoneyForward(deps: MfFetchDeps = defaultMfFetchDeps()): Promise<MfRawScrapeResult | null> {
  if (await deps.block.isBlocked()) {
    throw new Error(`${MF_STOPPED}: 取得を停止中のため、アクセスせずに見送りました`);
  }
  // 巡回の**前**の状態を控える（巡回中に置き直されたら、次の回は試せるようにする）
  const snapshot = await deps.block.snapshot();
  if (snapshot === null) return null;

  try {
    const { stdout, stderr = "" } = await deps.exec();
    for (const line of stderr.split("\n")) if (line.startsWith(WARN_MARKER)) console.warn(`[mf] ${line}`);
    return JSON.parse(stdout) as MfRawScrapeResult;
  } catch (cause) {
    const stderr = (cause as { stderr?: string }).stderr ?? "";
    const lines = stderr.split("\n");
    const stopped = lines.find((line) => line.startsWith(STOP_MARKER));
    if (stopped) {
      const reason = stopped.slice(STOP_MARKER.length).trim();
      await deps.block.record(snapshot, reason);
      throw new MfStopDetectedError(reason);
    }
    // execFile の文面（コマンドライン）ではなく、スクリプトが出した1行を理由にする
    const reason = lines.find((line) => line.startsWith("Error:"));
    throw new Error(reason ?? (cause instanceof Error ? cause.message.split("\n")[0] : String(cause)));
  }
}
