import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createZaimReloginBlock } from "../zaim/relogin-block.ts";
import { fetchEtcUsages } from "./fetch.ts";

/**
 * 偽の画面を本物のブラウザで操作する（ETC利用照会サービスへは接続しない）。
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

const HEADER = "利用年月日（自）,時分（自）,利用年月日（至）,時分（至）,利用ＩＣ（自）,利用ＩＣ（至）,後納料金,ＥＴＣカード番号";
const CSV = `${HEADER}\n26/11/01,08:00,26/11/01,09:00,架空A,架空B,100,secret\n26/12/01,08:00,26/12/01,09:00,架空A,架空B,200,secret\n`;
const html = (body: string) => `<!doctype html><meta charset="utf-8"><body>${body}</body>`;

interface Site {
  loginStatus?: number;
  /** ログインの送信への応答。既定は明細の画面。 */
  menu?: string;
  csv?: string;
}

const MENU =
  `<a href="javascript:void(0)" onclick="if (confirm('全ての明細を対象に発行/出力します。')) location.href='/csv'"><span>明細CSV</span></a>` +
  `<a href="/logout">ログアウト</a>`;
const LOGIN =
  `<form method="post" action="/menu"><input name="risLoginId"><input type="password" name="risPassword">` +
  `<input type="button" name="focusTarget" value="ログイン" onclick="this.form.submit()"></form>`;

async function withSite(site: Site, check: (run: () => ReturnType<typeof fetchEtcUsages>, ctx: { posts: string[]; paths: string[]; credentials: string; stopped: string }) => Promise<void>) {
  const posts: string[] = [];
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url!);
    const send = (body: string, status = 200) =>
      res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(html(body));
    if (req.url === "/") return send(`<a href="/login">ログイン</a>`);
    if (req.url === "/login") return send(LOGIN, site.loginStatus);
    if (req.url === "/csv") {
      return res.writeHead(200, { "content-disposition": "attachment; filename=a.csv" }).end(site.csv ?? CSV);
    }
    if (req.url === "/menu") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        posts.push(body);
        send(site.menu ?? MENU);
      });
      return;
    }
    send("");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = await mkdtemp(join(tmpdir(), "etc-e2e-"));
  const credentials = join(dir, "etc.env");
  await writeFile(credentials, "ETC_MEISAI_USER=dummy\nETC_MEISAI_PASSWORD=p=a#s\n", { mode: 0o600 });
  const block = createZaimReloginBlock(credentials, { fileName: "stopped.json" });
  const exec = () =>
    promisify(execFile)(process.execPath, [fileURLToPath(new URL("./scripts/scrape.mjs", import.meta.url))], {
      env: {
        ...process.env,
        ETC_MEISAI_START_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
        ETC_MEISAI_CREDENTIALS_PATH: credentials,
        ETC_MEISAI_PAUSE_MS: "0",
        ETC_MEISAI_WAIT_MS: "3000",
      },
    });
  try {
    await check(() => fetchEtcUsages({ exec, block }), { posts, paths, credentials, stopped: join(dir, "stopped.json") });
  } finally {
    server.close();
  }
}

test("認証情報が無ければアクセスしない", async () => {
  const dir = await mkdtemp(join(tmpdir(), "etc-none-"));
  const block = createZaimReloginBlock(join(dir, "etc.env"), { fileName: "stopped.json" });
  assert.equal(await fetchEtcUsages({ block, exec: () => assert.fail("アクセスした") }), null);
});

test("時間切れで打ち切ったら止め、送信前の失敗は止めない", async () => {
  const dir = await mkdtemp(join(tmpdir(), "etc-kill-"));
  const credentials = join(dir, "etc.env");
  await writeFile(credentials, "x");
  const block = createZaimReloginBlock(credentials, { fileName: "stopped.json" });
  const fail = (over: object) => ({ block, exec: () => Promise.reject(Object.assign(new Error("Command failed"), over)) });
  await assert.rejects(fetchEtcUsages(fail({ stderr: "Error: HTTP 503\n" })), /^Error: Error: HTTP 503$/);
  await assert.rejects(fetchEtcUsages(fail({ killed: true })), /ETC_STOPPED: 時間内/);
  await assert.rejects(fetchEtcUsages(fail({})), /ETC_STOPPED: 取得を停止中/);
});

test("ログインして明細を読み、ログアウトする", { skip: !available }, async () => {
  await withSite({}, async (run, { posts, paths }) => {
    const list = await run();
    assert.deepEqual(list?.months, ["202612"]);
    assert.deepEqual(list?.entries.map((entry) => [entry.date, entry.amount, entry.section]), [["2026-12-01", 200, "架空A－架空B"]]);
    assert.ok(!JSON.stringify(list).includes("secret"));
    assert.equal(posts.length, 1);
    assert.equal(new URLSearchParams(posts[0]).get("risPassword"), "p=a#s");
    assert.ok(paths.includes("/logout"));
  });
});

test("ログインに失敗したら1回で止まり、認証情報を保存し直すまでアクセスしない", { skip: !available }, async () => {
  await withSite({ menu: LOGIN }, async (run, { posts, paths, credentials, stopped }) => {
    await assert.rejects(run(), /ETC_STOPPED: ログインできませんでした/);
    assert.ok(existsSync(stopped));
    const accessed = paths.length;
    await assert.rejects(run(), /ETC_STOPPED: 取得を停止中/);
    assert.equal(paths.length, accessed);
    assert.equal(posts.length, 1);
    await utimes(credentials, new Date(), new Date(Date.now() + 5000));
    await assert.rejects(run(), /ログインできませんでした/);
    assert.equal(posts.length, 2);
  });
});

test("遮断・CSVの列の変化・想定外の確認の表示で止まる", { skip: !available }, async () => {
  const cases: [Site, RegExp, number][] = [
    [{ loginStatus: 403 }, /ETC_STOPPED: HTTP 403/, 0],
    [{ csv: "日付,金額\n1,2\n" }, /ETC_STOPPED: 明細CSVを読めませんでした/, 1],
    [{ menu: `<script>alert("お知らせ")</script>${MENU}` }, /ETC_STOPPED: 想定していない確認/, 1],
  ];
  await Promise.all(
    cases.map(([site, expected, sent]) =>
      withSite(site, async (run, { posts }) => {
        await assert.rejects(run(), expected);
        assert.equal(posts.length, sent);
      }),
    ),
  );
});

test("ログインを送る前のサーバーエラーは、止めずに次の回へ任せる", { skip: !available }, async () => {
  await withSite({ loginStatus: 503 }, async (run, { stopped }) => {
    await assert.rejects(run(), /ログイン画面を開けませんでした \(HTTP 503\)/);
    assert.ok(!existsSync(stopped));
  });
});
