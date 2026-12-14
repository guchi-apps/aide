import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { ZAIM_AUTO_RELOGIN_FAILED, ZAIM_SESSION_EXPIRED } from "./errors.ts";
import type { ZaimScriptDeps } from "./session.ts";

// 自動再ログインは画面ロックの中で行う（#1053）。本物の置き場を取り合わないよう、import より前に差し替える。
const dir = await mkdtemp(join(tmpdir(), "aide-zaim-refresh-test-"));
const lockPath = join(dir, "screen.lock");
process.env["AIDE_ZAIM_SCREEN_LOCK_PATH"] = lockPath;
const { refreshZaimOnlineAccounts } = await import("./refresh.ts");

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * 一括更新がセッション失効から自力で回復するかのテスト（#190）。
 *
 * 以前はここだけ `execFile` を直呼びしており、失効すると自動再ログインを試さないまま
 * 落ちていた。そのぶん「データを更新する」が押されず、60分後の巡回が前回更新時点の
 * 残高を当日の値として記録していた。実行本体はPlaywrightを起動する子プロセスなので、
 * `deps.exec` を差し替えて「どのスクリプトが何回呼ばれたか」だけを見る。
 */

const EXPIRED = `Error: ${ZAIM_SESSION_EXPIRED}:https://example.test/`;

/** 押下に成功したときのスクリプトの出力。 */
const PRESSED = JSON.stringify({
  pressed: true,
  accounts: [{ name: "ゆうちょ銀行", lastUpdatedAt: "08/29 22:35", previousLastUpdatedAt: "08/28 22:35", advanced: true }],
  waitedMs: 2_400_000,
  timedOut: false,
});

function stubDeps(
  results: (string | Error)[],
  onExec: (script: string) => Promise<void> = async () => undefined,
): ZaimScriptDeps & { calls: string[] } {
  const calls: string[] = [];
  let clock = 0;
  return {
    calls,
    async exec(script) {
      calls.push(basename(script));
      await onExec(basename(script));
      // 失効は押す前後の早い段階で分かる。やり直せる残り時間がある状態を再現する。
      clock += 2 * 60_000;
      const result = results.shift();
      if (result === undefined) throw new Error("想定より多く呼ばれました");
      if (result instanceof Error) throw result;
      return { stdout: result };
    },
    async sleep() {},
    now() {
      return clock;
    },
  };
}

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

describe("refreshZaimOnlineAccounts", () => {
  it("資格情報があれば、失効しても自動再ログインを挟んで押し直す", async () => {
    process.env["ZAIM_EMAIL"] = "someone@example.test";
    process.env["ZAIM_PASSWORD"] = "dummy-password";

    const deps = stubDeps([new Error(EXPIRED), "logged-in", PRESSED]);
    const result = await refreshZaimOnlineAccounts(deps);

    assert.deepEqual(deps.calls, ["refresh.mjs", "auto-login.mjs", "refresh.mjs"]);
    assert.equal(result.pressed, true);
    assert.equal(result.accounts.length, 1);
  });

  it("資格情報が無ければ、失効のマーカーを保ったまま投げる", async () => {
    // マーカーが消えると、通知側が「手動ログインが必要な失敗」として扱えなくなる。
    delete process.env["ZAIM_EMAIL"];
    delete process.env["ZAIM_PASSWORD"];

    const deps = stubDeps([new Error(EXPIRED)]);
    await assert.rejects(
      () => refreshZaimOnlineAccounts(deps),
      new RegExp(ZAIM_SESSION_EXPIRED),
    );
    assert.deepEqual(deps.calls, ["refresh.mjs"]);
  });

  it("自動再ログインは画面ロックを持った状態で行い、終われば手放す", async () => {
    process.env["ZAIM_EMAIL"] = "someone@example.test";
    process.env["ZAIM_PASSWORD"] = "dummy-password";

    const lockedDuring: Record<string, boolean> = {};
    const deps = stubDeps([new Error(EXPIRED), "logged-in", PRESSED], async (script) => {
      lockedDuring[script] = await readFile(lockPath, "utf8").then(() => true, () => false);
    });
    await refreshZaimOnlineAccounts(deps);

    // 一括更新のスクリプト自身はロックを持たずに起動される（押下と書き戻しの区間はスクリプトが取る）。
    assert.deepEqual(lockedDuring, { "refresh.mjs": false, "auto-login.mjs": true });
    assert.equal(await readFile(lockPath, "utf8").then(() => true, () => false), false);
  });

  it("画面ロックが空かなければ自動再ログインを試さず、「自動でも直らない」とは言わない", async () => {
    process.env["ZAIM_EMAIL"] = "someone@example.test";
    process.env["ZAIM_PASSWORD"] = "dummy-password";
    // 生きているプロセス（自分）が持っているロック。上限時間内なので奪えない。
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
    const realNow = Date.now;
    // 待ちの上限（2分）をすぐ越えるよう、時計を進める。
    let offset = 0;
    Date.now = () => realNow() + (offset += 60_000);
    try {
      const deps = stubDeps([new Error(EXPIRED)]);
      await assert.rejects(
        () => refreshZaimOnlineAccounts(deps),
        (cause: Error) => !cause.message.includes(ZAIM_AUTO_RELOGIN_FAILED) && /別の処理が終わらない/.test(cause.message),
      );
      assert.deepEqual(deps.calls, ["refresh.mjs"]);
    } finally {
      Date.now = realNow;
      await rm(lockPath, { force: true });
    }
  });

  it("応答が壊れていれば失敗として扱う", async () => {
    const deps = stubDeps([JSON.stringify({ pressed: true })]);
    await assert.rejects(() => refreshZaimOnlineAccounts(deps), /応答が不正/);
  });
});
