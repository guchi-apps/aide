import assert from "node:assert/strict";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { buildMfMoneyList } from "../../../worker/jobs/mf-sync.ts";
import { buildMfSnapshot } from "./parse.ts";
import type { MfRawScrapeResult } from "./types.ts";

/**
 * 偽の画面を本物のブラウザで読む（MEへは接続しない）。
 * Playwright が入っていない環境（CI）ではスキップする。
 */
let available = false;
try {
  // @ts-expect-error 依存に含めない、実行環境側のモジュール
  const { loadPlaywright } = await import("../zaim/scripts/playwright-loader.mjs");
  const { chromium } = await loadPlaywright();
  await (await chromium.launch()).close();
  available = true;
} catch {
  // スキップ
}

const page = (body: string) => `<!doctype html><meta charset="utf-8"><body>${body}</body>`;
const cfRows = (date: string, id: number) =>
  `<tr id="js-transaction-${id}" class="transaction_list"><td></td><td><div><span>${date}</span></div></td>` +
  `<td>架空商店</td><td><div><span class="offset">-100</span></div></td><td class="note">架空銀行</td>` +
  `<td><a class="v_l_ctg">食費</a></td><td><a class="v_m_ctg">外食</a></td>` +
  `<td><div class="noform"><span></span></div><div><input class="v_memo" value="メモ"></div></td></tr>` +
  `<tr id="js-transaction-${id + 1}" class="transaction_list mf-grayout"><td></td><td><div><span>${date}</span></div></td>` +
  `<td>振替</td><td><div><span class="offset">-200</span></div></td>` +
  `<td>架空銀行<div class="transfer_account_box"><a>架空カード</a><ul><li>別の口座</li></ul></div></td><td></td><td></td><td></td></tr>`;

const PAGES: Record<string, string> = {
  "/accounts": page(
    `<table id="account-table"><tr><th>金融機関</th></tr><tr><td class="service"><a>架空銀行</a></td><td></td>` +
      `<td class="created"><p>2026/01/02</p><p>(1/2 3:04)</p></td></tr></table>`,
  ),
  "/bs/portfolio": page(
    `<section class="bs-total-assets"><table><tr><th>預金</th><td>1,000円</td></tr></table></section>` +
      `<table class="table-depo"><thead><tr><th>種類・名称</th><th>残高</th><th>保有金融機関</th></tr></thead>` +
      `<tbody><tr><td>普通預金</td><td>1,000円</td><td>架空銀行</td></tr></tbody></table>`,
  ),
  "/bs/liability": page(`<section class="bs-liability"></section>`),
  "/cf": page(
    `<h2 class="fc-header-title">2026/12/1 - 2026/12/31</h2><span class="fc-button-prev">前</span>` +
      `<table id="cf-detail-table"><tbody>${cfRows("12/5(土)", 1)}</tbody></table>` +
      `<script>document.querySelector(".fc-button-prev").onclick = async () => {
        const html = await (await fetch("/cf/fetch", { method: "POST" })).text()
        document.querySelector(".fc-header-title").textContent = "2026/11/1 - 2026/11/30"
        document.querySelector("#cf-detail-table tbody").innerHTML = html
      }</script>`,
  ),
  "/cf/fetch": cfRows("11/7(土)", 11),
};

async function run(status: (path: string) => number) {
  const server = createServer((req, res) => {
    const code = status(req.url!);
    res.writeHead(code, { "content-type": "text/html; charset=utf-8" }).end(PAGES[req.url!] ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const state = join(await mkdtemp(join(tmpdir(), "mf-e2e-")), "storage-state.json");
  await writeFile(state, JSON.stringify({ cookies: [], origins: [] }), { mode: 0o644 });
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("./scripts/scrape.mjs", import.meta.url))],
      {
        env: {
          ...process.env,
          MF_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          MF_STORAGE_STATE_PATH: state,
          MF_PAUSE_MS: "0",
        },
      },
    );
    return { raw: JSON.parse(stdout) as MfRawScrapeResult, mode: (await stat(state)).mode & 0o777 };
  } finally {
    server.close();
  }
}

test("偽の画面から残高と当月・前月の明細を読む", { skip: !available }, async () => {
  const { raw, mode } = await run(() => 200);
  assert.equal(mode, 0o600);
  assert.equal(buildMfSnapshot(raw.balances, new Date()).balances[0]!.amount, 1000);
  const list = buildMfMoneyList(raw);
  assert.deepEqual(list.failedMonths, []);
  assert.deepEqual(list.months, ["202611", "202612"]);
  assert.deepEqual(list.entries.map((e) => e.id), [11, 12, 1, 2]);
  assert.equal(list.entries[1]!.toAccount, "架空カード");
  assert.equal(list.entries[0]!.comment, "メモ");
});

test("403が返ったら停止の印を出して終わる", { skip: !available }, async () => {
  await assert.rejects(run(() => 403), (error: { stderr: string }) => error.stderr.startsWith("MF_STOP:"));
});
