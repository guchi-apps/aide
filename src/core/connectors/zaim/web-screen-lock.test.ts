import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  acquireZaimWebScreen,
  acquireZaimWebScreenLock,
  releaseZaimWebScreenLock,
} from "./web-screen-lock.ts";

describe("acquireZaimWebScreenLock / releaseZaimWebScreenLock", () => {
  it("最初の取得は true、解放するまで次は false", () => {
    assert.equal(acquireZaimWebScreenLock(), true);
    assert.equal(acquireZaimWebScreenLock(), false, "画面を操作中なら待たせずに断る");
    releaseZaimWebScreenLock();
    assert.equal(acquireZaimWebScreenLock(), true, "解放後は取得できる");
    releaseZaimWebScreenLock();
  });
});

describe("acquireZaimWebScreen", () => {
  it("両方を取り、release で両方を返す", async () => {
    let released = 0;
    const screen = await acquireZaimWebScreen(async () => ({
      release: async () => {
        released += 1;
      },
    }));
    assert.ok(screen.ok);
    assert.equal(acquireZaimWebScreenLock(), false, "受け口のロックも持っている");
    await screen.release();
    assert.equal(released, 1);
    assert.equal(acquireZaimWebScreenLock(), true);
    releaseZaimWebScreenLock();
  });

  it("別プロセスがファイルロックを持っていれば断り、受け口のロックを残さない", async () => {
    const screen = await acquireZaimWebScreen(async () => null);
    assert.equal(screen.ok, false);
    assert.equal(acquireZaimWebScreenLock(), true);
    releaseZaimWebScreenLock();
  });

  it("ファイルロックの取得が失敗しても断り、受け口のロックを残さない", async () => {
    const screen = await acquireZaimWebScreen(async () => {
      throw new Error("EACCES");
    });
    assert.equal(screen.ok, false);
    assert.equal(acquireZaimWebScreenLock(), true);
    releaseZaimWebScreenLock();
  });

  it("受け口のロックが塞がっていればファイルロックに触れない", async () => {
    assert.equal(acquireZaimWebScreenLock(), true);
    const screen = await acquireZaimWebScreen(async () => assert.fail("呼ばれないはず"));
    assert.equal(screen.ok, false);
    releaseZaimWebScreenLock();
  });
});
