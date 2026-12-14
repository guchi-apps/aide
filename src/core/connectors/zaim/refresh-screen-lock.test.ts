import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type StorageStateWriteBackOptions, writeBackStorageState } from "./refresh-screen-lock.ts";
import { tryAcquireZaimScreenFileLock } from "./screen-file-lock.ts";

/**
 * 一括更新がログイン状態を書き戻す区間（#1053）。
 *
 * 反映待ちの間（最大45分）は画面ロックを手放すため、その間にセッション延長・巡回・登録が
 * ログイン状態を書き換えうる。書き戻しは画面ロックの中で、書き換えられていないときだけ行う。
 */

let dir: string;
let statePath: string;
let lockPath: string;

const LOADED = JSON.stringify({ cookies: [{ name: "session", value: "loaded" }], origins: [] });
const NEWER = JSON.stringify({ cookies: [{ name: "session", value: "newer" }], origins: [] });
const OURS = JSON.stringify({ cookies: [{ name: "session", value: "ours" }], origins: [] });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aide-zaim-refresh-lock-"));
  statePath = join(dir, "storage-state.json");
  lockPath = join(dir, "screen.lock");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function options(overrides: Partial<StorageStateWriteBackOptions> = {}): StorageStateWriteBackOptions & {
  saved: string[];
} {
  const saved: string[] = [];
  return {
    saved,
    path: statePath,
    loadedText: LOADED,
    save: async (path) => {
      saved.push(path);
      await writeFile(path, OURS);
    },
    acquireLock: () => tryAcquireZaimScreenFileLock(Date.now, lockPath),
    ...overrides,
  };
}

describe("writeBackStorageState", () => {
  it("読んだあとに誰も書き換えていなければ書き戻す", async () => {
    await writeFile(statePath, LOADED);
    const opts = options();
    assert.equal(await writeBackStorageState(opts), "saved");
    assert.equal(await readFile(statePath, "utf8"), OURS);
  });

  it("待つ間にほかの処理が書き換えていたら、古いCookieで上書きしない", async () => {
    await writeFile(statePath, NEWER);
    const opts = options();
    assert.equal(await writeBackStorageState(opts), "changed_by_others");
    assert.deepEqual(opts.saved, []);
    assert.equal(await readFile(statePath, "utf8"), NEWER);
  });

  it("画面ロックが空かなければ書き戻さない", async () => {
    await writeFile(statePath, LOADED);
    const held = await tryAcquireZaimScreenFileLock(Date.now, lockPath);
    assert.ok(held);
    try {
      const opts = options();
      assert.equal(await writeBackStorageState(opts), "busy");
      assert.deepEqual(opts.saved, []);
    } finally {
      await held.release();
    }
  });

  it("書き戻している間は画面ロックを持ち、終われば手放す", async () => {
    await writeFile(statePath, LOADED);
    let lockedWhileSaving = false;
    const opts = options({
      save: async (path) => {
        lockedWhileSaving = (await tryAcquireZaimScreenFileLock(Date.now, lockPath)) === null;
        await writeFile(path, OURS);
      },
    });
    assert.equal(await writeBackStorageState(opts), "saved");
    assert.equal(lockedWhileSaving, true);
    const again = await tryAcquireZaimScreenFileLock(Date.now, lockPath);
    assert.ok(again);
    await again.release();
  });

  it("保存に失敗しても画面ロックは手放す", async () => {
    await writeFile(statePath, LOADED);
    const opts = options({
      save: async () => {
        throw new Error("保存に失敗");
      },
    });
    await assert.rejects(() => writeBackStorageState(opts), /保存に失敗/);
    const again = await tryAcquireZaimScreenFileLock(Date.now, lockPath);
    assert.ok(again);
    await again.release();
  });

  it("ファイルが消えていたら書き換えられたものとして扱う", async () => {
    const opts = options();
    assert.equal(await writeBackStorageState(opts), "changed_by_others");
    assert.deepEqual(opts.saved, []);
  });
});
