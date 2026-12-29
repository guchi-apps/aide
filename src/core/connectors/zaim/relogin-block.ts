import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resolveStatePath } from "./scripts/paths.mjs";

/**
 * 自動再ログインの失敗を次の実行へ持ち越す記録（#1108）。
 *
 * 記録がある間は `session.ts` がZaimへアクセスしない。以前は定期実行のたびに失敗する
 * ログインを繰り返していた（#1093）。
 *
 * **解除は「ログイン状態のファイルが記録の時点から置き換わったか」で判断する。** 時刻の前後では
 * なく更新時刻・サイズ・inodeの違いを見るのは、`scp -p` のように元の更新時刻を引き継いで
 * 置き直すと、新しいファイルが記録より古く見えるため。
 *
 * 記録に書くのは失敗した時刻と上の3つの値、呼び出し側が渡す定型の理由だけ
 * （認証情報・Cookie・取得したデータは書かない）。
 */

interface StateFingerprint {
  mtimeMs: number;
  size: number;
  ino: number;
}

interface BlockBody {
  failedAt: string;
  /** 失敗した時点のログイン状態のファイル。無かったら null。 */
  storageState: StateFingerprint | null;
  reason?: string;
}

/** 画面へ出すための記録の中身。読めない項目は null。 */
export interface BlockDetail {
  failedAt: string | null;
  reason: string | null;
}

export interface ZaimReloginBlock {
  /** いまのログイン状態のファイルを控える。自動再ログインを試す**前**に取る。 */
  snapshot(): Promise<StateFingerprint | null>;
  /** 自動再ログインを見送るべきか。ログイン状態が置き直されていたら記録を消して false。 */
  isBlocked(): Promise<boolean>;
  /** 失敗を記録する。書けなくても投げない（元の失敗を上書きしないため）。 */
  record(snapshot: StateFingerprint | null, reason?: string): Promise<void>;
  /** 記録を読む。解除の判定はしない（`isBlocked` の後で呼ぶ）。 */
  detail(): Promise<BlockDetail>;
}

/** 同じ仕組みを別の取得元（マネーフォワード ME）でも使うための差し替え。既定はZaim。 */
export interface ReloginBlockOptions {
  fileName?: string;
  logPrefix?: string;
  subject?: string;
}

/** 記録はログイン状態のファイルと同じ場所（既定は `data/zaim/`）に置く。 */
export function createZaimReloginBlock(
  statePath: string = resolveStatePath(),
  { fileName = "auto-relogin-failed.json", logPrefix = "[zaim]", subject = "自動再ログイン" }: ReloginBlockOptions = {},
): ZaimReloginBlock {
  const blockPath = resolve(dirname(statePath), fileName);

  async function snapshot(): Promise<StateFingerprint | null> {
    try {
      const { mtimeMs, size, ino } = await stat(statePath);
      return { mtimeMs, size, ino };
    } catch {
      return null;
    }
  }

  return {
    snapshot,
    async isBlocked() {
      let raw: string;
      try {
        raw = await readFile(blockPath, "utf8");
      } catch (cause) {
        // 記録が無いのが普段の状態。読めないだけの場合は、見送る側に倒す。
        return (cause as NodeJS.ErrnoException).code !== "ENOENT";
      }

      let recorded: StateFingerprint | null;
      try {
        recorded = (JSON.parse(raw) as BlockBody).storageState;
      } catch {
        // 壊れた記録も見送る側に倒す。解除はファイルを消す。
        return true;
      }

      const current = await snapshot();
      // 置き直している途中や消しただけの状態では解除しない（使えるログイン状態が無い）。
      if (current === null) return true;
      const unchanged =
        recorded !== null &&
        recorded.mtimeMs === current.mtimeMs &&
        recorded.size === current.size &&
        recorded.ino === current.ino;
      if (unchanged) return true;

      await rm(blockPath, { force: true });
      console.log(`${logPrefix} ログイン状態が置き直されたため、${subject}の見送りを解除しました`);
      return false;
    },
    async detail() {
      try {
        const body = JSON.parse(await readFile(blockPath, "utf8")) as Partial<BlockBody>;
        return {
          failedAt: typeof body.failedAt === "string" ? body.failedAt : null,
          reason: typeof body.reason === "string" ? body.reason : null,
        };
      } catch {
        return { failedAt: null, reason: null };
      }
    },
    async record(storageState, reason) {
      const body: BlockBody = { failedAt: new Date().toISOString(), storageState, ...(reason ? { reason } : {}) };
      try {
        await mkdir(dirname(blockPath), { recursive: true });
        const tmp = `${blockPath}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(body), "utf8");
        await rename(tmp, blockPath);
      } catch (cause) {
        console.error(
          `${logPrefix} ${subject}の失敗を記録できませんでした: ${cause instanceof Error ? cause.message : cause}`,
        );
      }
    },
  };
}
