import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ZAIM_AUTO_RELOGIN_FAILED, ZAIM_SESSION_EXPIRED } from "./errors.ts";
import { createZaimReloginBlock } from "./relogin-block.ts";
import { MAX_ATTEMPTS } from "./retry.ts";
import { type ZaimScriptDeps, runZaimScript, zaimScriptPath } from "./session.ts";

/**
 * `runZaimScript` の回復判断のテスト。
 *
 * 実行本体はPlaywrightを起動する子プロセスなので、`deps.exec` を差し替えて
 * 「どのスクリプトが何回呼ばれたか」だけを見る。待ち時間も潰してテストを速く保つ。
 */

const TARGET = zaimScriptPath("keep-alive.mjs");
const TRANSIENT = "page.goto: net::ERR_ADDRESS_UNREACHABLE at https://example.test/";
const EXPIRED = `Error: ${ZAIM_SESSION_EXPIRED}:https://example.test/`;

/**
 * 呼ばれたスクリプト名を順に記録しつつ、指定した結果を返す `deps`。
 *
 * 時計は自前で進める。`elapsePerCall` を渡すと1回の `exec` ごとにその時間が経過したことに
 * なり、`totalTimeout` の判断（残り時間で次を実行できるか）を実時間を待たずに試せる。
 */
function stubDeps(
  results: (string | Error)[],
  elapsePerCall = 0,
): ZaimScriptDeps & { calls: string[]; timeouts: number[] } {
  const calls: string[] = [];
  const timeouts: number[] = [];
  let clock = 0;
  return {
    calls,
    timeouts,
    async exec(script, options) {
      calls.push(basename(script));
      timeouts.push(options.timeout);
      clock += elapsePerCall;
      const result = results.shift();
      if (result === undefined) throw new Error("想定より多く呼ばれました");
      if (result instanceof Error) throw result;
      return { stdout: result };
    },
    async sleep() {
      // 待ち時間はテストでは不要。判断だけを見る。
    },
    now() {
      return clock;
    },
  };
}

const originalEnv = { ...process.env };

function setCredentials(configured: boolean): void {
  if (configured) {
    process.env["ZAIM_EMAIL"] = "someone@example.test";
    process.env["ZAIM_PASSWORD"] = "dummy-password";
  } else {
    delete process.env["ZAIM_EMAIL"];
    delete process.env["ZAIM_PASSWORD"];
  }
}

afterEach(() => {
  process.env = { ...originalEnv };
});

describe("runZaimScript: 一時的な失敗の再試行", () => {
  it("成功したらその場で返す", async () => {
    setCredentials(false);
    const deps = stubDeps(["ok"]);
    assert.equal(await runZaimScript(TARGET, { timeout: 1 }, deps), "ok");
    assert.deepEqual(deps.calls, ["keep-alive.mjs"]);
  });

  it("一時的な失敗は間を空けてやり直す", async () => {
    // #63: ネットワーク断で1回落ちただけでセッションを失っていた。
    setCredentials(false);
    const deps = stubDeps([new Error(TRANSIENT), "ok"]);
    assert.equal(await runZaimScript(TARGET, { timeout: 1 }, deps), "ok");
    assert.deepEqual(deps.calls, ["keep-alive.mjs", "keep-alive.mjs"]);
  });

  it("やり直す回数には上限があり、最後の失敗を投げる", async () => {
    setCredentials(false);
    const deps = stubDeps(Array.from({ length: MAX_ATTEMPTS }, () => new Error(TRANSIENT)));
    await assert.rejects(() => runZaimScript(TARGET, { timeout: 1 }, deps), /ERR_ADDRESS_UNREACHABLE/);
    assert.equal(deps.calls.length, MAX_ATTEMPTS);
  });
});

describe("runZaimScript: セッション失効", () => {
  it("資格情報が無ければやり直さず、失効のマーカーを保ったまま投げる", async () => {
    // マーカーが消えると、通知側が「手動ログインが必要な失敗」として扱えなくなる。
    setCredentials(false);
    const deps = stubDeps([new Error(EXPIRED)]);
    await assert.rejects(
      () => runZaimScript(TARGET, { timeout: 1 }, deps),
      new RegExp(ZAIM_SESSION_EXPIRED),
    );
    assert.deepEqual(deps.calls, ["keep-alive.mjs"]);
  });

  it("自動再ログインを試していない失敗には、自動失敗のマーカーを付けない", async () => {
    // #191: 付けると、資格情報が無いだけの環境の失敗まで「自動でも直らない」と通知される。
    setCredentials(false);
    const deps = stubDeps([new Error(EXPIRED)]);
    await assert.rejects(
      () => runZaimScript(TARGET, { timeout: 1 }, deps),
      (cause: Error) => !cause.message.includes(ZAIM_AUTO_RELOGIN_FAILED),
    );
  });

  it("資格情報があれば自動再ログインを挟んでやり直す", async () => {
    setCredentials(true);
    const deps = stubDeps([new Error(EXPIRED), "logged-in", "ok"]);
    assert.equal(await runZaimScript(TARGET, { timeout: 1 }, deps), "ok");
    assert.deepEqual(deps.calls, ["keep-alive.mjs", "auto-login.mjs", "keep-alive.mjs"]);
  });

  it("自動再ログインは1回きり。再ログイン後も失効するなら諦める", async () => {
    // 資格情報が古い場合に、ログインと失効を延々と往復させない。
    setCredentials(true);
    const deps = stubDeps([new Error(EXPIRED), "logged-in", new Error(EXPIRED)]);
    await assert.rejects(
      () => runZaimScript(TARGET, { timeout: 1 }, deps),
      // 自動では直らなかったので、両方のマーカーが載る。
      (cause: Error) =>
        cause.message.includes(ZAIM_SESSION_EXPIRED) &&
        cause.message.includes(ZAIM_AUTO_RELOGIN_FAILED),
    );
    assert.deepEqual(deps.calls, ["keep-alive.mjs", "auto-login.mjs", "keep-alive.mjs"]);
  });

  it("自動再ログイン自体が失敗したら、元の失効エラーにマーカーを足して投げる", async () => {
    // 通知の分類は「セッション失効」のままであるべき。ログイン失敗に差し替えない。
    // そのうえで #191 のため「自動でも直らなかった」ことを伝えられるようにする。
    setCredentials(true);
    const deps = stubDeps([new Error(EXPIRED), new Error("追加認証が要求されました")]);
    await assert.rejects(
      () => runZaimScript(TARGET, { timeout: 1 }, deps),
      (cause: Error) =>
        cause.message.includes(EXPIRED) && cause.message.includes(ZAIM_AUTO_RELOGIN_FAILED),
    );
    assert.deepEqual(deps.calls, ["keep-alive.mjs", "auto-login.mjs"]);
  });

  it("一時的な失敗を挟んでから失効した場合も自動再ログインへ進む", async () => {
    setCredentials(true);
    const deps = stubDeps([new Error(TRANSIENT), new Error(EXPIRED), "logged-in", "ok"]);
    assert.equal(await runZaimScript(TARGET, { timeout: 1 }, deps), "ok");
    assert.deepEqual(deps.calls, [
      "keep-alive.mjs",
      "keep-alive.mjs",
      "auto-login.mjs",
      "keep-alive.mjs",
    ]);
  });
});

/**
 * `totalTimeout` は一括更新（`refresh.ts`）のためにある。1回で最大45分待つため、
 * やり直しを無制限に許すと systemd の `TimeoutStartSec`（55分）に掛かって殺される（#190）。
 */
describe("runZaimScript: 呼び出し全体の上限（totalTimeout）", () => {
  /** 一括更新の実値に合わせる（`refresh.ts` の REFRESH_TIMEOUT_MS）。 */
  const TOTAL = 50 * 60_000;

  it("指定しなければ、実行ごとの上限をそのまま渡す", async () => {
    setCredentials(false);
    const deps = stubDeps([new Error(TRANSIENT), "ok"], 25 * 60_000);
    assert.equal(await runZaimScript(TARGET, { timeout: TOTAL }, deps), "ok");
    assert.deepEqual(deps.timeouts, [TOTAL, TOTAL]);
  });

  it("残り時間があればやり直し、その実行の上限を残りまで縮める", async () => {
    setCredentials(true);
    const deps = stubDeps([new Error(EXPIRED), "logged-in", "ok"], 2 * 60_000);
    assert.equal(
      await runZaimScript(TARGET, { timeout: TOTAL, totalTimeout: TOTAL }, deps),
      "ok",
    );
    assert.deepEqual(deps.calls, ["keep-alive.mjs", "auto-login.mjs", "keep-alive.mjs"]);
    // 失敗した実行と自動再ログインで4分使ったぶんだけ短くなる。
    assert.equal(deps.timeouts.at(-1), TOTAL - 4 * 60_000);
  });

  it("残り時間が足りなければやり直さず、失効のマーカーを保ったまま投げる", async () => {
    // 再ログインまでは行う。この実行では押し直せなくても、次の定期実行が通るようになる。
    setCredentials(true);
    const deps = stubDeps([new Error(EXPIRED), "logged-in"], 25 * 60_000);
    await assert.rejects(
      () => runZaimScript(TARGET, { timeout: TOTAL, totalTimeout: TOTAL }, deps),
      new RegExp(ZAIM_SESSION_EXPIRED),
    );
    assert.deepEqual(deps.calls, ["keep-alive.mjs", "auto-login.mjs"]);
  });

  it("一時的な失敗も、残り時間が足りなければ上限回数より前に諦める", async () => {
    setCredentials(false);
    const deps = stubDeps(
      Array.from({ length: MAX_ATTEMPTS }, () => new Error(TRANSIENT)),
      27 * 60_000,
    );
    await assert.rejects(
      () => runZaimScript(TARGET, { timeout: TOTAL, totalTimeout: TOTAL }, deps),
      /ERR_ADDRESS_UNREACHABLE/,
    );
    assert.equal(deps.calls.length, 2);
  });
});

/**
 * 書き込み（Web版の入力画面からの登録・#214）のために足した2つ。
 *
 * どちらも**やり直しと引数の扱いが巡回とは違う**ことを縛る。巡回は何度実行しても
 * 結果が変わらないが、登録は変わる——やり直すと同じ明細が2件できる。
 */
describe("runZaimScript: 書き込み向けのオプション", () => {
  it("retryTransient: false なら一時的な失敗をやり直さない", async () => {
    const deps = stubDeps([new Error(TRANSIENT), "should not be reached"]);
    await assert.rejects(
      runZaimScript(TARGET, { timeout: 1_000, retryTransient: false }, deps),
      /ERR_ADDRESS_UNREACHABLE/,
    );
    assert.equal(deps.calls.length, 1);
  });

  it("retryTransient: false でも、セッション失効なら自動再ログインを挟んでやり直す", async () => {
    // 失効はページを開いた時点で分かる＝送信より前なので、やり直しても二重登録にならない。
    setCredentials(true);
    const deps = stubDeps([new Error(EXPIRED), "", "ok"]);
    assert.equal(
      await runZaimScript(TARGET, { timeout: 1_000, retryTransient: false }, deps),
      "ok",
    );
    assert.deepEqual(deps.calls, ["keep-alive.mjs", "auto-login.mjs", "keep-alive.mjs"]);
  });
});

describe("runZaimScript: 自動再ログインの失敗の持ち越し（#1108）", () => {
  let dir: string;
  let statePath: string;

  beforeEach(async () => {
    setCredentials(true);
    dir = await mkdtemp(join(tmpdir(), "zaim-relogin-"));
    statePath = join(dir, "storage-state.json");
    await writeFile(statePath, "old");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** 実行のたびに作り直す（定期実行は別プロセスで、持ち越すのはファイルだけ）。 */
  function deps(results: (string | Error)[]) {
    return { ...stubDeps(results), reloginBlock: createZaimReloginBlock(statePath) };
  }

  function isManualLoginNeeded(cause: Error): boolean {
    return (
      cause.message.includes(ZAIM_SESSION_EXPIRED) && cause.message.includes(ZAIM_AUTO_RELOGIN_FAILED)
    );
  }

  async function failRelogin(): Promise<void> {
    await assert.rejects(() =>
      runZaimScript(TARGET, { timeout: 1 }, deps([new Error(EXPIRED), new Error("追加認証")])),
    );
  }

  async function assertSkipped(): Promise<void> {
    const next = deps([]);
    await assert.rejects(() => runZaimScript(TARGET, { timeout: 1 }, next), isManualLoginNeeded);
    assert.deepEqual(next.calls, []);
  }

  async function assertResumed(): Promise<void> {
    const next = deps(["ok"]);
    assert.equal(await runZaimScript(TARGET, { timeout: 1 }, next), "ok");
    assert.deepEqual(next.calls, ["keep-alive.mjs"]);
  }

  it("失敗したら、次の実行はZaimへアクセスしない", async () => {
    await failRelogin();
    await assertSkipped();
    await assertSkipped();
  });

  it("再ログイン後もまだ失効する場合も持ち越す", async () => {
    await assert.rejects(() =>
      runZaimScript(TARGET, { timeout: 1 }, deps([new Error(EXPIRED), "logged-in", new Error(EXPIRED)])),
    );
    await assertSkipped();
  });

  it("成功した再ログインは持ち越さない", async () => {
    await runZaimScript(TARGET, { timeout: 1 }, deps([new Error(EXPIRED), "logged-in", "ok"]));
    await assertResumed();
  });

  it("ログイン状態を上書きしたら解除する", async () => {
    await failRelogin();
    await writeFile(statePath, "new-state");
    await assertResumed();
  });

  it("元の更新時刻を引き継いで置き直しても解除する（scp -p）", async () => {
    await failRelogin();
    const copied = join(dir, "copied.json");
    await writeFile(copied, "new");
    const past = new Date("2020-01-01T00:00:00Z");
    await utimes(copied, past, past);
    await rename(copied, statePath);
    await assertResumed();
  });

  it("ログイン状態を消しただけでは解除しない", async () => {
    await failRelogin();
    await rm(statePath);
    await assertSkipped();
  });

  it("ロックを待つ間にほかの実行が失敗していたら、再ログインを試さない", async () => {
    const waiting = deps([new Error(EXPIRED)]);
    await assert.rejects(
      () =>
        runZaimScript(
          TARGET,
          {
            timeout: 1,
            aroundAutoLogin: async (run) => {
              await failRelogin();
              return run();
            },
          },
          waiting,
        ),
      isManualLoginNeeded,
    );
    assert.deepEqual(waiting.calls, ["keep-alive.mjs"]);
  });

  it("記録には認証情報やログイン状態の中身を書かない", async () => {
    await failRelogin();
    const record = await readFile(join(dir, "auto-relogin-failed.json"), "utf8");
    assert.deepEqual(Object.keys(JSON.parse(record)), ["failedAt", "storageState"]);
    assert.doesNotMatch(record, /dummy-password|someone@|"old"/);
  });
});
