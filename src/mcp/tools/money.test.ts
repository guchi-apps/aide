import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

// キャッシュの置き場を差し替えてから読み込む（本番のキャッシュを汚さない）。
const dir = await mkdtemp(join(tmpdir(), "aide-mcp-money-test-"));
process.env["AIDE_CACHE_DIR"] = join(dir, "cache");
const { writeCache } = await import("../../core/cache/store.ts");
const { ZAIM_CACHE_KEY } = await import("../../worker/jobs/zaim-sync.ts");
const { MF_CACHE_KEY } = await import("../../worker/jobs/mf-sync.ts");
const { nameMfBalances } = await import("../../core/views/money-mf.ts");
const { balancesTool } = await import("./money.ts");

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function parsed(result: { content: { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

describe("get_balances（#489）", () => {
  it("キャッシュが空なら empty: true のまま、staleAccountNames は空配列", async () => {
    const body = parsed(await balancesTool.handler({}, { sessionId: null }));
    assert.equal(body["empty"], true);
    assert.deepEqual(body["staleAccountNames"], []);
    assert.equal("staleAccounts" in body, false);
  });

  it("当日でない口座は onlineAccounts に残したまま、staleAccounts の重複は名前だけにする", async () => {
    const today = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
    await writeCache(ZAIM_CACHE_KEY, "test", {
      balances: [{ name: "三井住友銀行", amount: 100, lastUpdatedAt: null }],
      holdings: [],
      onlineAccounts: [
        { name: "古い口座", lastUpdatedAt: "2020-01-01T00:00:00+09:00" },
        { name: "今日の口座", lastUpdatedAt: `${today}T00:00:00+09:00` },
      ],
    });
    const body = parsed(await balancesTool.handler({}, { sessionId: null }));
    assert.equal(body["empty"], false);
    assert.deepEqual(body["staleAccountNames"], ["古い口座"]);
    assert.equal((body["onlineAccounts"] as unknown[]).length, 2);
    assert.equal("staleAccounts" in body, false);
  });
});

describe("get_balances の取得元（#1203）", () => {
  const cacheDir = join(dir, "cache");
  const seed = async (key: string, hoursAgo: number, data: unknown) => {
    await mkdir(cacheDir, { recursive: true });
    const fetchedAt = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
    await writeFile(join(cacheDir, `${key}.json`), JSON.stringify({ source: "test", fetchedAt, data }));
  };
  const zaim = { balances: [{ name: "架空銀行", amount: 100, lastUpdatedAt: null }], holdings: [], onlineAccounts: [] };
  const mf = {
    balances: [
      { name: "普通預金", account: "架空銀行", amount: 200, kind: "deposit", lastUpdatedAt: "2020-01-01T00:00:00+09:00" },
      { name: "ローン", account: "架空銀行", amount: -50, kind: "liability", lastUpdatedAt: null },
    ],
    holdings: [],
    points: [],
    onlineAccounts: [{ name: "架空銀行", lastUpdatedAt: "2020-01-01T00:00:00+09:00" }],
    unavailable: [],
  };
  const call = async () => parsed(await balancesTool.handler({}, { sessionId: null }));

  it("Zaimが新しければ、MEの方が新しくてもZaimを返す", async () => {
    await seed(ZAIM_CACHE_KEY, 2, zaim);
    await seed(MF_CACHE_KEY, 1, mf);
    const body = await call();
    assert.equal(body["source"], "zaim");
    assert.deepEqual(body["balances"], zaim.balances);
  });

  it("Zaimが古く、MEの方が新しければMEを行ごとに返す", async () => {
    await seed(ZAIM_CACHE_KEY, 72, zaim);
    await seed(MF_CACHE_KEY, 1, mf);
    const body = await call();
    assert.equal(body["source"], "moneyforward");
    assert.equal(body["stale"], false);
    assert.deepEqual(
      (body["balances"] as { name: string; amount: number }[]).map((b) => [b.name, b.amount]),
      [["架空銀行 普通預金", 200], ["架空銀行 ローン", -50]],
    );
    assert.deepEqual(body["staleAccountNames"], ["架空銀行"]);
    assert.equal("fixedCosts" in body, false);
  });

  it("Zaimが空でもMEを返す", async () => {
    await rm(join(cacheDir, `${ZAIM_CACHE_KEY}.json`), { force: true });
    await seed(MF_CACHE_KEY, 1, mf);
    assert.equal((await call())["source"], "moneyforward");
  });

  it("MEが空か、Zaimより古ければZaimのまま返す", async () => {
    await seed(ZAIM_CACHE_KEY, 72, zaim);
    await seed(MF_CACHE_KEY, 96, mf);
    assert.equal((await call())["source"], "zaim");
    await rm(join(cacheDir, `${MF_CACHE_KEY}.json`), { force: true });
    const body = await call();
    assert.equal(body["source"], "zaim");
    assert.equal(body["stale"], true);
  });

  it("口座名は、どれも他の行の名前に含まれない", () => {
    const row = (account: string, name: string, amount = 1) => ({
      account, name, amount, kind: "deposit" as const, lastUpdatedAt: null,
    });
    const names = nameMfBalances([
      row("架空銀行", "普通", 12345),
      row("架空銀行", "普通預金", -50),
      row("架空銀行", "普通"),
      row("別の銀行", "別の銀行 目的別"),
      row("別の銀行", "定期"),
    ]).map((b) => b.name);
    assert.deepEqual(names, [
      "架空銀行 普通（1/3・12,345円）", "架空銀行 普通預金（2/3・-50円）", "架空銀行 普通（3/3・1円）",
      "別の銀行 目的別", "別の銀行 定期",
    ]);
    const keys = names.map((n) => n.normalize("NFKC").replace(/\s+/g, "").toLowerCase());
    for (const key of keys) assert.equal(keys.filter((k) => k.includes(key) || key.includes(k)).length, 1, key);
  });
});
