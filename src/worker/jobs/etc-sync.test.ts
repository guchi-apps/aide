import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { EtcFetchDeps } from "../../core/connectors/etc-meisai/fetch.ts";

const dir = await mkdtemp(join(tmpdir(), "aide-etc-sync-"));
process.env["AIDE_CACHE_DIR"] = join(dir, "cache");
process.env["AIDE_WORKER_STATE_DIR"] = join(dir, "worker");
delete process.env["AIDE_INGEST_URL"];
const { runEtcSync } = await import("./etc-sync.ts");

after(() => rm(dir, { recursive: true, force: true }));

const deps = (...dates: string[]): EtcFetchDeps => ({
  exec: async () => ({
    stdout: JSON.stringify(dates.map((date) => [date, "10:00", date, "10:30", "架空入口", "架空出口", "500"])),
  }),
  block: { isBlocked: async () => false, snapshot: async () => 1, record: async () => {} } as unknown as EtcFetchDeps["block"],
});

test("読めた月が無い回は、公開したことが無ければ成功、公開が古くなったら失敗にする", async () => {
  const onlyOneMonth = deps("26/12/10");
  assert.match(await runEtcSync(onlyOneMonth, new Date("2027-01-01T00:00:00Z")), /見送り/);

  await runEtcSync(deps("26/12/10", "27/01/05"), new Date("2027-01-06T00:00:00Z"));
  assert.match(await runEtcSync(onlyOneMonth, new Date("2027-01-07T00:00:00Z")), /見送り/);
  await assert.rejects(runEtcSync(onlyOneMonth, new Date("2027-01-08T00:00:00Z")), /古くなっています/);
});
