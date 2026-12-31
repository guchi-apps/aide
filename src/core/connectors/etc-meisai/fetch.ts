import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createZaimReloginBlock, type ZaimReloginBlock } from "../zaim/relogin-block.ts";
import { ETC_STOPPED, EtcStopDetectedError } from "./errors.ts";
import { buildEtcUsageList, type EtcUsageList } from "./parse.ts";
import { resolveEtcCredentialsPath } from "./scripts/credentials.mjs";
import { STOP_MARKER } from "./scripts/stop.mjs";

const SCRIPT = fileURLToPath(new URL("./scripts/scrape.mjs", import.meta.url));
const TIMEOUT_MS = 5 * 60 * 1000;

export interface EtcFetchDeps {
  exec(): Promise<{ stdout: string }>;
  /** 停止の持ち越し。認証情報のファイルが保存し直されるまで解除しない。 */
  block: ZaimReloginBlock;
}

export function defaultEtcFetchDeps(): EtcFetchDeps {
  return {
    exec: () => promisify(execFile)(process.execPath, [SCRIPT], { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }),
    // 記録は認証情報と同じ場所（既定は ~/.config/aide/）に置く
    block: createZaimReloginBlock(resolveEtcCredentialsPath(), {
      fileName: "etc-meisai-stopped.json",
      logPrefix: "[etc]",
      subject: "取得",
    }),
  };
}

/**
 * 明細を1回取得する。認証情報の無いホストでは null（アクセスしない）。
 * 停止中はアクセスせず例外、続けてはいけない状態を見つけたら記録して例外。
 */
export async function fetchEtcUsages(deps: EtcFetchDeps = defaultEtcFetchDeps()): Promise<EtcUsageList | null> {
  if (await deps.block.isBlocked()) {
    throw new Error(`${ETC_STOPPED}: 取得を停止中のため、アクセスせずに見送りました`);
  }
  const snapshot = await deps.block.snapshot();
  if (snapshot === null) return null;

  const stop = async (reason: string): Promise<never> => {
    await deps.block.record(snapshot, reason);
    throw new EtcStopDetectedError(reason);
  };

  let stdout: string;
  try {
    ({ stdout } = await deps.exec());
  } catch (cause) {
    const lines = ((cause as { stderr?: string }).stderr ?? "").split("\n");
    const stopped = lines.find((line) => line.startsWith(STOP_MARKER));
    if (stopped) return stop(stopped.slice(STOP_MARKER.length).trim());
    // 打ち切りは、ログインを送ったあとかもしれないので止める
    if ((cause as { killed?: boolean }).killed) return stop("時間内に終わらなかったため打ち切りました");
    throw new Error(lines.find((line) => line.startsWith("Error:")) ?? "取得のスクリプトが失敗しました");
  }

  try {
    return buildEtcUsageList(JSON.parse(stdout) as string[][]);
  } catch (cause) {
    return stop(cause instanceof SyntaxError ? "取得した明細を読めません" : (cause as Error).message);
  }
}
