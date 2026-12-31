import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { JOB_CATALOG } from "./jobs/catalog.ts";

const jobs = ["zaim-keep-alive", "zaim-sync", "zaim-money-sync", "zaim-refresh"];

test("廃止した定期ジョブは古い設定から呼ばれても実行しない", () => {
  for (const job of jobs) {
    assert.equal(JOB_CATALOG.some((entry) => entry.name === job), false);
    const output = execFileSync(process.execPath, ["src/worker/run.ts", job], {
      encoding: "utf8",
      env: { ...process.env, AIDE_WORKER_JOBS: "invalid" },
    });
    assert.match(output, /廃止したジョブ/);
    const unit = readFileSync(`deploy/systemd/aide-${job}.service`, "utf8");
    const timer = readFileSync(`deploy/systemd/aide-${job}.timer`, "utf8");
    assert.match(unit, /^ExecStart=\/bin\/true$/m);
    assert.match(timer, /^ConditionPathExists=!\/$/m);
  }
});
