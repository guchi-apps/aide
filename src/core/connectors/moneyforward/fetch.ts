import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createZaimReloginBlock, type ZaimReloginBlock } from "../zaim/relogin-block.ts";
import { MF_STOPPED } from "./errors.ts";
import { resolveMfStatePath } from "./scripts/paths.mjs";
import { STOP_MARKER } from "./scripts/stop.mjs";
import type { MfRawScrapeResult } from "./types.ts";

const SCRIPT = fileURLToPath(new URL("./scripts/scrape.mjs", import.meta.url));
const TIMEOUT_MS = 5 * 60 * 1000;

export interface MfFetchDeps {
  exec(): Promise<{ stdout: string }>;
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
    return JSON.parse((await deps.exec()).stdout) as MfRawScrapeResult;
  } catch (cause) {
    const stderr = (cause as { stderr?: string }).stderr ?? "";
    const lines = stderr.split("\n");
    const stopped = lines.find((line) => line.startsWith(STOP_MARKER));
    if (stopped) {
      await deps.block.record(snapshot);
      throw new Error(`${MF_STOPPED}: ${stopped.slice(STOP_MARKER.length).trim()}`);
    }
    // execFile の文面（コマンドライン）ではなく、スクリプトが出した1行を理由にする
    const reason = lines.find((line) => line.startsWith("Error:"));
    throw new Error(reason ?? (cause instanceof Error ? cause.message.split("\n")[0] : String(cause)));
  }
}
