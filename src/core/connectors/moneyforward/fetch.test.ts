import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { summarizeFailure, decideNotification } from "../../../worker/notify.ts";
import { createZaimReloginBlock } from "../zaim/relogin-block.ts";
import { fetchMoneyForward, readMfStop } from "./fetch.ts";
import { detectStop } from "./scripts/stop.mjs";

test("403・429・CAPTCHA・ログイン切れを停止と判定する", () => {
  const ok = { status: 200, path: "/cf", expectedPath: "/cf", captcha: false };
  assert.equal(detectStop(ok), null);
  for (const over of [{ status: 403 }, { status: 429 }, { captcha: true }, { path: "/sign_in" }]) {
    assert.ok(detectStop({ ...ok, ...over }));
  }
  // 一時的なサーバーエラーは停止にしない
  assert.equal(detectStop({ ...ok, status: 503, path: "/maintenance" }), null);
});

test("停止を検知したら、状態を置き直すまでアクセスしない", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mf-"));
  const state = join(dir, "storage-state.json");
  const block = createZaimReloginBlock(state, { fileName: "stopped.json" });
  let calls = 0;
  const deps = {
    block,
    exec: async () => {
      calls++;
      throw Object.assign(new Error("Command failed"), { stderr: "MF_STOP: ログインが切れています\n" });
    },
  };

  assert.equal(await fetchMoneyForward(deps), null, "状態が無ければ何もしない");
  await writeFile(state, "{}");
  await assert.rejects(fetchMoneyForward(deps), /MF_STOPPED: ログインが切れています/);
  await assert.rejects(fetchMoneyForward(deps), /MF_STOPPED/);
  assert.equal(calls, 1);

  await writeFile(state, '{"cookies":[]}');
  await assert.rejects(fetchMoneyForward(deps));
  assert.equal(calls, 2);
});

test("停止の通知は、送れたあとは時間が経っても繰り返さない", () => {
  const { signature } = summarizeFailure(new Error("MF_STOPPED: ログインが切れています"), {});
  const first = decideNotification(undefined, signature, new Date("2026-12-01T00:00:00Z"));
  assert.equal(first.shouldNotify, true);
  const sent = { ...first.record, notifiedAt: "2026-12-01T00:00:00Z" };
  assert.equal(decideNotification(sent, signature, new Date("2026-12-03T00:00:00Z")).shouldNotify, false);
});

test("停止の状態は、理由と日本時間の検知時刻を返す", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mf-"));
  const state = join(dir, "storage-state.json");
  const block = createZaimReloginBlock(state, { fileName: "stopped.json" });
  await writeFile(state, "{}");
  await block.record(await block.snapshot(), "ログインが切れています");
  const stop = await readMfStop(block);
  assert.equal(stop.reason, "ログインが切れています");
  assert.match(stop.since!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/);
  assert.ok(Math.abs(Date.parse(stop.since!) - Date.now()) < 60_000);

  // 理由を残す前の記録と、壊れた記録
  await writeFile(join(dir, "stopped.json"), '{"failedAt":"2026-01-01T18:04:05.000Z","storageState":null}');
  assert.equal((await readMfStop(block)).since, "2026-01-02T03:04:05+09:00");
  assert.ok((await readMfStop(block)).reason);
  await writeFile(join(dir, "stopped.json"), "{");
  assert.equal((await readMfStop(block)).since, null);
});
