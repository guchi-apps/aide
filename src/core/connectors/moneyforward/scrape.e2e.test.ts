import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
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
import { jstToday } from "./scripts/period.mjs";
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
const cfRows = (date: string, id: string, title = "") =>
  `<tr id="js-transaction-${id}1" class="transaction_list"><td></td><td><div><span>${date}</span></div></td>` +
  `<td>架空商店</td><td><div><span class="offset">-100</span></div></td><td class="note" data-original-title="${title}">架空銀行</td>` +
  `<td><a class="v_l_ctg">食費</a></td><td><a class="v_m_ctg">外食</a></td>` +
  `<td><div class="noform"><span></span></div><div><input class="v_memo" value="メモ"></div></td></tr>` +
  `<tr id="js-transaction-${id}2" class="transaction_list mf-grayout"><td></td><td><div><span>${date}</span></div></td>` +
  `<td>振替</td><td><div><span class="offset">-200</span></div></td>` +
  `<td title="架空銀行 000 架空口座A - 円普通 0000000から架空カード 架空ゴールドへの振替">架空銀行<div class="transfer_account_box"><a>架空カード</a><ul><li>別の口座</li></ul></div></td><td></td><td></td><td></td></tr>`;

/** 今日の月から `offset` か月ずらした月の、期間の見出しと明細。 */
function fakeMonth(offset: number) {
  const [year, mon] = jstToday().split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, mon + offset, 0));
  const [y, m] = [last.getUTCFullYear(), last.getUTCMonth() + 1];
  return {
    range: `${y}/${m}/1 - ${y}/${m}/${last.getUTCDate()}`,
    month: `${y}${String(m).padStart(2, "0")}`,
    rows: cfRows(`${m}/5`, `900000000000${y}${String(m).padStart(2, "0")}`, "架空銀行 000 架空口座A - 円普通 0000000"),
  };
}
const [previous, current] = [fakeMonth(-1), fakeMonth(0)];

const PAGES: Record<string, string> = {
  "/accounts": page(
    `<table id="account-table"><tr><th>金融機関</th></tr><tr><td class="service"><a>架空銀行</a></td><td></td>` +
      `<td class="created"><p>2026/01/02</p><p>(1/2 3:04)</p></td></tr></table>`,
  ),
  "/bs/portfolio": page(
    `<section class="bs-total-assets"><table><tr><th>預金</th><td>1,000円</td></tr><tr><th>年金</th><td>700円</td></tr></table></section>` +
      `<table class="table-depo"><thead><tr><th>種類・名称</th><th>残高</th><th>保有金融機関</th></tr></thead>` +
      `<tbody><tr><td>普通預金</td><td>1,000円</td><td>架空銀行</td></tr></tbody></table>` +
      `<section id="portfolio_det_pns"><table class="table-pns"><tr><th>名称</th><th>現在価値</th></tr>` +
      `<tr><td>架空年金</td><td>700円</td></tr></table></section>`,
  ),
  "/bs/liability": page(`<section class="bs-liability"></section>`),
  // 画面は前月を覚えている
  "/cf": page(
    `<h2 class="fc-header-title">${previous.range}</h2>` +
      `<span class="fc-button-prev">前</span><span class="fc-button-next">次</span>` +
      `<table id="cf-detail-table"><tbody>${previous.rows}</tbody></table>` +
      `<script>const months = ${JSON.stringify([fakeMonth(-2), previous, current])}
      let at = 1
      for (const [name, delta] of [["prev", -1], ["next", 1]]) {
        document.querySelector(".fc-button-" + name).onclick = async () => {
          await fetch("/cf/fetch", { method: "POST" })
          at += delta
          document.querySelector(".fc-header-title").textContent = months[at].range
          document.querySelector("#cf-detail-table tbody").innerHTML = months[at].rows
        }
      }</script>`,
  ),
  "/cf/fetch": "",
};

/** グループの選択はMEと同じくサーバー側が覚える。グループを選んでいる間は口座を1件も表示しない。 */
interface FakeGroup {
  selected: string;
  /** 選び直された値の記録。 */
  changes: string[];
  /** このパスを開いたら、別の端末がグループを選んだことにする。 */
  switchOn?: string;
  /** 選択欄を出さない。 */
  missing?: boolean;
}

function renderGroup(group: FakeGroup): string {
  if (group.missing) return "";
  const options = [["架空1", "架空グループ"], ["0", "グループ選択なし"]]
    .map(([value, text]) => `<option value="${value}"${value === group.selected ? " selected" : ""}>${text}</option>`)
    .join("");
  return (
    `<form method="post" action="/groups/change_group"><select id="group_id_hash" name="group_id_hash"` +
    ` onchange="this.form.submit()">${options}</select></form>`
  );
}

const stateDir = () => mkdtemp(join(tmpdir(), "mf-e2e-"));

async function run(
  status: (path: string) => number,
  group: FakeGroup = { selected: "0", changes: [] },
  dir?: string,
) {
  const server = createServer((req, res) => {
    if (req.url === "/groups/change_group") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        group.selected = new URLSearchParams(body).get("group_id_hash")!;
        group.changes.push(group.selected);
        res.writeHead(302, { location: "/accounts" }).end();
      });
      return;
    }
    const code = status(req.url!);
    if (req.url === group.switchOn) group.selected = "架空1";
    let html = PAGES[req.url!] ?? "";
    if (group.selected !== "0") html = html.replace(/<td class="service">.*?<\/tr>/s, "</tr>");
    res.writeHead(code, { "content-type": "text/html; charset=utf-8" }).end(html && html + renderGroup(group));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const state = join(dir ?? (await stateDir()), "storage-state.json");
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

test("前月が表示された状態からでも、残高と当月・前月の明細を読む", { skip: !available }, async () => {
  const { raw, mode } = await run(() => 200);
  assert.equal(mode, 0o600);
  assert.equal(buildMfSnapshot(raw.balances, new Date()).balances[0]!.amount, 1000);
  const list = buildMfMoneyList(raw);
  assert.deepEqual(list.failedMonths, []);
  assert.deepEqual(list.months, [previous.month, current.month]);
  assert.equal(list.entries[0]!.id, `900000000000${previous.month}1`);
  assert.equal(list.entries[0]!.accountDetail, "架空口座A - 円普通");
  assert.equal(list.entries[1]!.toAccount, "架空カード");
  assert.deepEqual([list.entries[1]!.accountDetail, list.entries[1]!.toAccountDetail], ["架空口座A - 円普通", "架空ゴールド"]);
  assert.equal(list.entries[0]!.comment, "メモ");
});

test("403が返ったら停止の印を出して終わる", { skip: !available }, async () => {
  await assert.rejects(run(() => 403), (error: { stderr: string }) => error.stderr.startsWith("MF_STOP:"));
});

test("グループを選んでいても全口座の表示で読み、元の選択へ戻す", { skip: !available }, async () => {
  const group: FakeGroup = { selected: "架空1", changes: [] };
  const { raw } = await run(() => 200, group);
  assert.equal(raw.balances.accounts!.length, 1);
  assert.deepEqual(group.changes, ["0", "架空1"]);
});

test("読んでいる途中で絞り込まれたら、結果を出さずに失敗する", { skip: !available }, async () => {
  const group: FakeGroup = { selected: "0", changes: [], switchOn: "/bs/liability" };
  await assert.rejects(run(() => 200, group), (error: { stderr: string; stdout: string }) => {
    assert.match(error.stderr, /全口座の表示になっていません/);
    return error.stdout === "";
  });
  assert.deepEqual(group.changes, []);
});

test("グループの選択欄が無ければ失敗する", { skip: !available }, async () => {
  await assert.rejects(run(() => 200, { selected: "0", changes: [], missing: true }), (error: { stderr: string }) =>
    /全口座の表示かを確かめられません/.test(error.stderr),
  );
});

test("戻せないまま終わった選択は、次の巡回で戻して控えを消す", { skip: !available }, async () => {
  const dir = await stateDir();
  const pending = join(dir, "pending-group");
  const group: FakeGroup = { selected: "架空1", changes: [] };
  // 停止を検知した回は戻すためのアクセスをしない
  await assert.rejects(run((path) => (path === "/bs/portfolio" ? 403 : 200), group, dir));
  assert.equal(group.selected, "0");
  assert.equal(await readFile(pending, "utf8"), "架空1");

  await run(() => 200, group, dir);
  assert.deepEqual(group.changes, ["0", "架空1"]);
  await assert.rejects(stat(pending), { code: "ENOENT" });
});

test("控えたグループが無くなっていたら、全口座のままにして控えを消す", { skip: !available }, async () => {
  const dir = await stateDir();
  await writeFile(join(dir, "pending-group"), "削除済み");
  const group: FakeGroup = { selected: "0", changes: [] };
  await run(() => 200, group, dir);
  assert.deepEqual(group.changes, []);
  await assert.rejects(stat(join(dir, "pending-group")), { code: "ENOENT" });
});
