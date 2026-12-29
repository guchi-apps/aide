import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// AIDE_CACHE_DIR はモジュール読み込み時に確定するため、import より前に設定する必要がある。
const dir = await mkdtemp(join(tmpdir(), "mf-view-"));
process.env["AIDE_CACHE_DIR"] = dir;
delete process.env["AIDE_INGEST_URL"];

const { createZaimReloginBlock } = await import("../connectors/zaim/relogin-block.ts");
const { MF_STOP_CACHE_KEY, runMfSync } = await import("../../worker/jobs/mf-sync.ts");
const { readCache } = await import("../cache/store.ts");
const { buildMfSummary } = await import("./money-mf.ts");

after(() => rm(dir, { recursive: true, force: true }));

test("停止すると未取得でも stopped を返し、置き直して取得できると null に戻る", async () => {
  const state = join(dir, "storage-state.json");
  await writeFile(state, "{}");
  const block = createZaimReloginBlock(state, { fileName: "stopped.json" });
  const stopping = {
    block,
    exec: async () => {
      throw Object.assign(new Error("Command failed"), { stderr: "MF_STOP: ログインが切れています\n" });
    },
  };

  assert.equal((await buildMfSummary()).stopped, null);
  await assert.rejects(runMfSync(stopping), /MF_STOPPED/);
  const summary = await buildMfSummary();
  assert.equal(summary.empty, true);
  assert.equal(summary.stopped?.reason, "ログインが切れています");

  // 見送りの回も同じ状態を送り直す
  await rm(join(dir, `${MF_STOP_CACHE_KEY}.json`));
  await assert.rejects(runMfSync(stopping), /MF_STOPPED/);
  assert.equal((await buildMfSummary()).stopped?.since, summary.stopped?.since);

  // 置き直して取得に成功（中身は読めなくても、ログインはできている）
  await writeFile(state, '{"cookies":[]}');
  await assert.rejects(
    runMfSync({ block, exec: async () => ({ stdout: JSON.stringify({ balances: {}, months: [] }) }) }),
  );
  assert.deepEqual((await readCache(MF_STOP_CACHE_KEY))?.data, { stopped: null });
  assert.equal((await buildMfSummary()).stopped, null);
});

test("置き直した後の回が停止以外で失敗しても、stopped は残らない", async () => {
  const state = join(dir, "storage-state-retry.json");
  await writeFile(state, "{}");
  const block = createZaimReloginBlock(state, { fileName: "stopped-retry.json" });
  const failing = (stderr: string) => ({
    block,
    exec: async () => {
      throw Object.assign(new Error("Command failed"), { stderr });
    },
  });

  await assert.rejects(runMfSync(failing("MF_STOP: ログインが切れています\n")), /MF_STOPPED/);
  assert.ok((await buildMfSummary()).stopped);

  await writeFile(state, '{"cookies":[]}');
  await assert.rejects(runMfSync(failing("Error: net::ERR_CONNECTION_RESET\n")), /ERR_CONNECTION_RESET/);
  assert.equal((await buildMfSummary()).stopped, null);
});
