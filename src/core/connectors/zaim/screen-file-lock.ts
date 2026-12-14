import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DATA_DIR } from "../../paths.ts";

/**
 * Zaimの画面を開く処理を**プロセスをまたいで**1つに絞るロック（#600）。
 *
 * `web-screen-lock.ts` は受け口プロセスの中でしか見えない。一方、定期のジョブは systemd / launchd が
 * 別プロセスで起こすため、受け口の操作と同時に走るとログイン状態のファイル（storage state）を
 * 2つのChromiumが同時に更新し、セッションを壊しうる。そこで、受け口の画面操作（登録・編集・
 * 手動の取り直し）と定期のジョブ（`zaim-keep-alive`・`zaim-sync`・`zaim-money-sync`）は
 * このファイルロックを取り合う（#1038）。受け口は待たずに断り、定期のジョブは空くまで待つ。
 * 連携口座の一括更新（`zaim-refresh`・受け口の「連携口座の更新」）は、押すまでと書き戻しの短い区間
 * だけをスクリプトの中で取る（#1053。`refresh-screen-lock.ts`）。
 *
 * 中身はプロセスIDと取得時刻だけ（シークレットも取得したデータも書かない）。
 * 取得したプロセスが落ちて残ったロックは、**持ち主のプロセスが居ない**か**上限時間を超えた**ときに
 * 奪ってよい。
 */

/**
 * ロックを持ち続けてよい上限。巡回1回の最大（再試行込み。定期ジョブの systemd の
 * `TimeoutStartSec=30min`）以上に取る。持ち主が落ちた場合はこれを待たずに奪える。
 */
export const ZAIM_SCREEN_FILE_LOCK_MAX_AGE_MS = 30 * 60_000;

/**
 * 既定の置き場。`data/` は gitignore 済み（ログイン状態のファイルと同じ場所）。
 * `AIDE_ZAIM_SCREEN_LOCK_PATH` はテスト用の差し替え（本物を取り合うと、並行するテストどうしが
 * 「使用中」で落ちる）。
 */
export const ZAIM_SCREEN_FILE_LOCK_PATH = process.env["AIDE_ZAIM_SCREEN_LOCK_PATH"]
  ? resolve(process.env["AIDE_ZAIM_SCREEN_LOCK_PATH"])
  : resolve(DATA_DIR, "zaim/screen.lock");

/**
 * 「データを更新する」の押下から完了待ちまでを1つに絞るロック（#918）。定期の `zaim-refresh` と
 * 手動の依頼（`worker/account-refresh-jobs.ts`）が取り合い、二重に押さない。
 *
 * **画面ロック（`screen.lock`）とは別に持つ。** 更新は最大45分待つため、画面ロックを握り続けると
 * 巡回や明細一覧の取り直しがその間ずっと始められなくなる。画面ロックは、スクリプト
 * （`scripts/refresh.mjs`）が押すまでと書き戻しの区間だけ取る（#1053）。
 */
export const ZAIM_REFRESH_FILE_LOCK_PATH = resolve(DATA_DIR, "zaim/refresh.lock");
/** 更新1回の上限（`refresh.ts` の50分）より長く取る。 */
export const ZAIM_REFRESH_FILE_LOCK_MAX_AGE_MS = 60 * 60_000;

/**
 * 残高の巡回（`zaim-sync`）が実行中である印（#918）。手動の更新依頼が巡回との重なりを断るために読む。
 * 巡回はこのロックが取れなくても止まらない。
 */
export const ZAIM_SYNC_FILE_LOCK_PATH = resolve(DATA_DIR, "zaim/sync.lock");

interface LockBody {
  pid: number;
  acquiredAt: number;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    // EPERM は「居るが権限が無い」。居ないと決めつけて奪わない。
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readLock(path: string): Promise<LockBody | null> {
  try {
    const body = JSON.parse(await readFile(path, "utf8")) as Partial<LockBody>;
    if (Number.isInteger(body.pid) && typeof body.acquiredAt === "number") return body as LockBody;
    return null;
  } catch {
    return null;
  }
}

export interface ZaimScreenFileLock {
  release(): Promise<void>;
}

/**
 * 取れたらロックを返す。他のプロセスが画面を使っていれば null（待たない）。
 * `now` はテスト用。`maxAgeMs` はこれを超えて持たれたロックを奪ってよい上限。
 */
export async function tryAcquireZaimScreenFileLock(
  now: () => number = Date.now,
  path: string = ZAIM_SCREEN_FILE_LOCK_PATH,
  maxAgeMs: number = ZAIM_SCREEN_FILE_LOCK_MAX_AGE_MS,
): Promise<ZaimScreenFileLock | null> {
  await mkdir(dirname(path), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // `wx`: 既にあれば失敗する。存在確認と作成を1回で行い、取り合いを防ぐ。
      const handle = await open(path, "wx");
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: now() } satisfies LockBody));
      } finally {
        await handle.close();
      }
      return {
        release: async () => {
          // 自分のロックだけを消す（奪われた後に他人のロックを消さない）。
          const current = await readLock(path);
          if (current?.pid === process.pid) await rm(path, { force: true });
        },
      };
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
    }

    const holder = await readLock(path);
    // 中身を読めないのは、作成した直後でまだ書き込み中の可能性がある。少し経っても読めなければ壊れとみなす。
    const unreadableForLong =
      holder === null && (await stat(path).then((s) => now() - s.mtimeMs > 10_000, () => true));
    const stale =
      unreadableForLong ||
      (holder !== null &&
        (!processAlive(holder.pid) || now() - holder.acquiredAt > maxAgeMs));
    if (!stale) return null;
    await rm(path, { force: true });
  }
  return null;
}

/**
 * 定期ジョブが空くのを待つ上限。同じ時刻（:30）に3つのジョブが重なるため、前の2つが終わるのを
 * 待てる長さにする。`zaim-keep-alive` の `TimeoutStartSec=15min` より短く取る。
 */
export const ZAIM_SCREEN_FILE_LOCK_WAIT_MS = 10 * 60_000;

/**
 * 取れるまで待つ版。定期巡回のように**待ってよい側**が使う（受け口の操作は待たずに断る）。
 * 上限まで待っても取れなければ null。
 */
export async function acquireZaimScreenFileLockWaiting(
  options: {
    timeoutMs?: number;
    pollMs?: number;
    sleep?: (ms: number) => Promise<unknown>;
    now?: () => number;
    path?: string;
  } = {},
): Promise<ZaimScreenFileLock | null> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + (options.timeoutMs ?? ZAIM_SCREEN_FILE_LOCK_WAIT_MS);
  for (;;) {
    const lock = await tryAcquireZaimScreenFileLock(now, options.path);
    if (lock) return lock;
    if (now() >= deadline) return null;
    await sleep(options.pollMs ?? 5_000);
  }
}

/**
 * 定期ジョブ用。画面ロックが空くまで待ち、取れたら `run` を実行して返す。
 *
 * **上限まで待っても取れなければ投げる**（何もせず成功にしない）。成功にすると `run.ts` が
 * 「セッションは有効」とみなして失効の記録を消してしまうため（#191）。
 */
export async function withZaimScreenFileLock<T>(
  run: () => Promise<T>,
  options: Parameters<typeof acquireZaimScreenFileLockWaiting>[0] = {},
): Promise<T> {
  const lock = await acquireZaimScreenFileLockWaiting(options);
  if (!lock) {
    throw new Error("Zaimの画面を使う別の処理が終わらないため、始められませんでした");
  }
  try {
    return await run();
  } finally {
    await lock.release().catch(() => undefined);
  }
}
