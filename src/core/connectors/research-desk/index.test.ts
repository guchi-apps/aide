import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { resetSharedTokenCacheForTest } from "../issue-deck/shared-tokens.ts";
import { readResearchDeskBusinesses } from "./businesses.ts";
import {
  importWeeklyReport,
  normalizeWeeklyReportInput as normalizeWithBusinesses,
  readResearchDeskConfig,
  type ResearchDeskWeeklyReportInput,
} from "./index.ts";

/** 架空の事業。実際の事業名は公開リポジトリへ書かない（#1186）。 */
const BUSINESSES = [
  { id: "GARDEN", label: "園芸" },
  { id: "TOY", label: "玩具" },
  { id: "BOOK", label: "書籍" },
];

const normalizeWeeklyReportInput = (args: Record<string, unknown>, businesses = BUSINESSES) =>
  normalizeWithBusinesses(args, businesses);

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetSharedTokenCacheForTest();
});

const config = { url: "https://research.example.test", token: "service-secret" };

function article(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    business: "GARDEN",
    informationType: "NEW_PRODUCT",
    title: "園芸用品の新製品が発表された",
    url: "https://news.example.test/articles/1",
    sourceName: "園芸ニュース",
    summary: "概要。",
    implications: "示唆。",
    importance: "HIGH",
    keywords: ["園芸", "新製品"],
    periodScope: "IN_SCOPE",
    ...overrides,
  };
}

function validArgs(articles: Record<string, unknown>[] = [article()]): Record<string, unknown> {
  return {
    executedAt: "2026-08-30T18:00:00+09:00",
    targetFrom: "2026-08-23T18:00:00+09:00",
    targetTo: "2026-08-30T18:00:00+09:00",
    articles,
  };
}

const succeededBody = {
  runId: "run-1",
  status: "SUCCEEDED",
  insertedCount: 2,
  duplicateCount: 1,
  failedCount: 0,
  businessCounts: { GARDEN: 2, TOY: 1 },
  duplicateBusinessCounts: { GARDEN: 0, TOY: 1 },
  errors: [],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("research-desk config", () => {
  it("URLとトークンが揃わなければ未設定として扱う", async () => {
    assert.equal(await readResearchDeskConfig({}), null);
    assert.equal(await readResearchDeskConfig({ AIDE_RESEARCH_DESK_URL: "https://research.example.test" }), null);
    assert.equal(
      await readResearchDeskConfig({ AIDE_RESEARCH_DESK_URL: "ftp://research.example.test", AIDE_RESEARCH_DESK_TOKEN: "x" }),
      null,
    );
  });

  it("末尾のスラッシュを落とす", async () => {
    const result = await readResearchDeskConfig({
      AIDE_RESEARCH_DESK_URL: "https://research.example.test/",
      AIDE_RESEARCH_DESK_TOKEN: " service-secret ",
    });
    assert.deepEqual(result, { url: "https://research.example.test", token: "service-secret" });
  });

  it("共有トークンAPIから取得できればそちらを優先する", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ name: "RESEARCH_DESK_INTERNAL_API_KEY", value: "shared-token" }), { status: 200 })) as typeof fetch;
    const result = await readResearchDeskConfig({
      AIDE_RESEARCH_DESK_URL: "https://research.example.test",
      AIDE_RESEARCH_DESK_TOKEN: "env-token",
      AIDE_ISSUE_DECK_URL: "https://deck.example.test",
      SHARED_TOKEN_API_SECRET: "shared-token-api-secret",
    });
    assert.deepEqual(result, { url: "https://research.example.test", token: "shared-token" });
  });
});

describe("research-desk 対象の事業の設定（#1186）", () => {
  it("ID|表示名 のカンマ区切りを読み、前後の空白を落とす", () => {
    assert.deepEqual(readResearchDeskBusinesses(" GARDEN | 園芸（庭・畑） ,TOY|玩具"), [
      { id: "GARDEN", label: "園芸（庭・畑）" },
      { id: "TOY", label: "玩具" },
    ]);
  });

  it("空なら空配列、崩れた項目と重複したIDは捨てる", () => {
    assert.deepEqual(readResearchDeskBusinesses(""), []);
    assert.deepEqual(readResearchDeskBusinesses("GARDEN,|玩具,TOY|,庭|園芸,A|B|C,BOOK|書籍,BOOK|本,"), [{ id: "BOOK", label: "書籍" }]);
  });

  it("事業が無ければ、どの入力も未設定として拒否する", () => {
    const result = normalizeWeeklyReportInput(validArgs(), []);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /AIDE_RESEARCH_DESK_BUSINESSES/);
  });
});

describe("research-desk 週報入力の検証", () => {
  it("日時をISO 8601へ正規化する", () => {
    const result = normalizeWeeklyReportInput(validArgs());
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.input.executedAt, "2026-08-30T09:00:00.000Z");
    assert.equal(result.input.targetFrom, "2026-08-23T09:00:00.000Z");
    assert.equal(result.input.articles[0]?.title, "園芸用品の新製品が発表された");
  });

  it("必須の日時・順序を検証する", () => {
    assert.equal(normalizeWeeklyReportInput({ ...validArgs(), executedAt: "先週の日曜" }).ok, false);
    assert.equal(normalizeWeeklyReportInput({ ...validArgs(), targetTo: undefined }).ok, false);
    const reversed = normalizeWeeklyReportInput({
      ...validArgs(),
      targetFrom: "2026-08-30T18:00:00+09:00",
      targetTo: "2026-08-23T18:00:00+09:00",
    });
    assert.equal(reversed.ok, false);
  });

  it("記事は1〜15件、1事業あたり5件までに制限する（#226・#744）", () => {
    assert.equal(normalizeWeeklyReportInput(validArgs([])).ok, false);
    assert.equal(normalizeWeeklyReportInput(validArgs(Array.from({ length: 16 }, () => article()))).ok, false);

    const sixGarden = normalizeWeeklyReportInput(validArgs(Array.from({ length: 6 }, () => article())));
    assert.equal(sixGarden.ok, false);
    if (!sixGarden.ok) assert.match(sixGarden.reason, /GARDEN/);

    // 3事業×5件の日次15件が通ること。
    const mixed = normalizeWeeklyReportInput(validArgs([
      ...Array.from({ length: 5 }, () => article()),
      ...Array.from({ length: 5 }, () => article({ business: "TOY" })),
      ...Array.from({ length: 5 }, () => article({ business: "BOOK" })),
    ]));
    assert.equal(mixed.ok, true);
    if (mixed.ok) assert.equal(mixed.input.articles.length, 15);
  });

  it("登録簿に無い事業は外部へ送る前に拒否し、受け付ける事業を理由へ示す（#314）", () => {
    const unknown = normalizeWeeklyReportInput(validArgs([article({ business: "MUSIC" })]));
    assert.equal(unknown.ok, false);
    if (!unknown.ok) {
      assert.match(unknown.reason, /articles\[0\]\.business/);
      assert.match(unknown.reason, /GARDEN/);
      assert.match(unknown.reason, /TOY/);
      assert.match(unknown.reason, /BOOK/);
    }

    // 大文字小文字の違いや配列など、文字列でない値も同じく弾く。
    assert.equal(normalizeWeeklyReportInput(validArgs([article({ business: "garden" })])).ok, false);
    assert.equal(normalizeWeeklyReportInput(validArgs([article({ business: ["GARDEN"] })])).ok, false);
  });

  it("登録簿へ事業を足すと、検証と事業ごとの件数上限がその事業にも効く（#314）", () => {
    const businesses = [...BUSINESSES, { id: "MUSIC", label: "音楽" }];

    // 既定の登録簿では通らない事業が、足した登録簿では通る。
    assert.equal(normalizeWeeklyReportInput(validArgs([article({ business: "MUSIC" })])).ok, false);
    const added = normalizeWeeklyReportInput(validArgs([article({ business: "MUSIC" })]), businesses);
    assert.equal(added.ok, true);
    if (added.ok) assert.equal(added.input.articles[0]?.business, "MUSIC");

    // 上限は事業ごとに数える。3事業に3件ずつ（合計9件）は通り、1事業に6件は弾く。
    const spread = normalizeWeeklyReportInput(validArgs(["GARDEN", "TOY", "MUSIC"].flatMap((business) =>
      Array.from({ length: 3 }, () => article({ business })))), businesses);
    assert.equal(spread.ok, true);
    const sixHome = normalizeWeeklyReportInput(validArgs(Array.from({ length: 6 }, () => article({ business: "MUSIC" }))), businesses);
    assert.equal(sixHome.ok, false);
    if (!sixHome.ok) assert.match(sixHome.reason, /MUSIC/);

    // 全体の上限（15件）は事業を足しても広がらない。4事業に4件ずつ（合計16件）は弾く。
    const sixteen = normalizeWeeklyReportInput(validArgs(["GARDEN", "TOY", "BOOK", "MUSIC"].flatMap((business) =>
      Array.from({ length: 4 }, () => article({ business })))), businesses);
    assert.equal(sixteen.ok, false);
  });

  it("以前までの6件・1事業3件の呼び出しはそのまま通る", () => {
    const legacy = normalizeWeeklyReportInput(validArgs([
      ...Array.from({ length: 3 }, () => article()),
      ...Array.from({ length: 3 }, () => article({ business: "TOY" })),
    ]));
    assert.equal(legacy.ok, true);
  });

  it("主要数値は形と大きさだけを検証して素通しする（#226）", () => {
    const metrics = { 導入店舗数: 12, 販売数: 480, 完了予定: "2027-03", 全国展開: true, 備考: null };
    const result = normalizeWeeklyReportInput(validArgs([article({ extractedMetrics: metrics })]));
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.input.articles[0]?.extractedMetrics, metrics);

    // 空オブジェクトは渡さなかったのと同じ扱いにする。
    const empty = normalizeWeeklyReportInput(validArgs([article({ extractedMetrics: {} })]));
    assert.equal(empty.ok, true);
    if (empty.ok) assert.equal(empty.input.articles[0]?.extractedMetrics, undefined);

    for (const invalid of [
      [1, 2],
      "販売数は12個",
      Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`項目${index}`, index])),
      { 本文: "あ".repeat(2_001) },
      { ["k".repeat(101)]: 1 },
    ]) {
      const rejected = normalizeWeeklyReportInput(validArgs([article({ extractedMetrics: invalid })]));
      assert.equal(rejected.ok, false, `${JSON.stringify(invalid).slice(0, 40)} は不正として扱うべき`);
    }
  });

  it("事業・種別・URL・列挙値の誤りを弾く", () => {
    for (const overrides of [
      { business: "UNKNOWN" },
      { informationType: "SOMETHING" },
      { url: "example.test/1" },
      { url: "javascript:alert(1)" },
      { title: "  " },
      { sourceName: undefined },
      { importance: "LOW" },
      { periodScope: "LAST_YEAR" },
      { publishedAt: "きのう" },
      { keywords: [1, 2] },
      { isPrimarySource: "yes" },
    ]) {
      const result = normalizeWeeklyReportInput(validArgs([article(overrides)]));
      assert.equal(result.ok, false, `${JSON.stringify(overrides)} は不正として扱うべき`);
    }
  });
});

describe("research-desk 週報の登録", () => {
  const input = (normalizeWeeklyReportInput(validArgs()) as { ok: true; input: ResearchDeskWeeklyReportInput }).input;

  it("登録簿に無い事業のキーが応答に含まれても、そのまま返す（#314）", async () => {
    const body = { ...succeededBody, businessCounts: { GARDEN: 1, MUSIC: 2 }, duplicateBusinessCounts: { MUSIC: 1 } };
    const outcome = await importWeeklyReport(input, config, (async () => jsonResponse(body)) as unknown as typeof fetch);
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.deepEqual(outcome.result.businessCounts, { GARDEN: 1, MUSIC: 2 });
      assert.deepEqual(outcome.result.duplicateBusinessCounts, { MUSIC: 1 });
    }
  });

  it("未設定なら外部へ送信しない", async () => {
    let called = false;
    const outcome = await importWeeklyReport(input, null, (async () => {
      called = true;
      return jsonResponse(succeededBody);
    }) as unknown as typeof fetch);
    assert.equal(called, false);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, /未設定/);
  });

  it("AIDE専用内部APIへBearer認証付きで送り、結果をそのまま返す", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const outcome = await importWeeklyReport(input, config, (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return jsonResponse(succeededBody);
    }) as unknown as typeof fetch);

    const request = requests[0];
    assert.equal(request?.url, "https://research.example.test/api/internal/weekly-report");
    assert.equal(request?.init.method, "POST");
    const headers = request?.init.headers as Record<string, string>;
    assert.equal(headers["Authorization"], "Bearer service-secret");
    assert.deepEqual(JSON.parse(String(request?.init.body)), input);

    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.equal(outcome.result.runId, "run-1");
      assert.equal(outcome.result.duplicateCount, 1);
      assert.deepEqual(outcome.result.businessCounts, { GARDEN: 2, TOY: 1 });
    }
  });

  it("重複だけの再送も業務上の結果として返す", async () => {
    const outcome = await importWeeklyReport(input, config, (async () =>
      jsonResponse({ ...succeededBody, insertedCount: 0, duplicateCount: 3, duplicateBusinessCounts: { GARDEN: 2, TOY: 1 } })) as unknown as typeof fetch);
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.equal(outcome.result.insertedCount, 0);
      assert.equal(outcome.result.duplicateCount, 3);
    }
  });

  it("HTTPエラーを判断できる理由へ変換し、応答本文を漏らさない", async () => {
    const cases: [number, RegExp][] = [
      [401, /認証/],
      [400, /入力/],
      [404, /接続先URL/],
      [429, /上限/],
      [500, /Research Desk側/],
    ];
    for (const [status, pattern] of cases) {
      const outcome = await importWeeklyReport(input, config, (async () =>
        jsonResponse({ error: "secret-leak" }, status)) as unknown as typeof fetch);
      assert.equal(outcome.ok, false);
      if (!outcome.ok) {
        assert.match(outcome.reason, pattern);
        assert.doesNotMatch(outcome.reason, /secret-leak|service-secret/);
      }
    }
  });

  it("入力エラーはResearch Deskの説明文を添えて返す", async () => {
    const outcome = await importWeeklyReport(input, config, (async () =>
      jsonResponse({ error: "invalid_request", message: "articles[0].urlが不正です" }, 400)) as unknown as typeof fetch);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, /articles\[0\]\.urlが不正です/);
  });

  it("認証の失敗には応答本文を添えない", async () => {
    const outcome = await importWeeklyReport(input, config, (async () =>
      jsonResponse({ error: "unauthorized", message: "INTERNAL_API_KEYが一致しません" }, 401)) as unknown as typeof fetch);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.reason, /認証/);
      assert.doesNotMatch(outcome.reason, /INTERNAL_API_KEY/);
    }
  });

  it("タイムアウト・接続失敗を区別して返す", async () => {
    const aborted = await importWeeklyReport(input, config, (async () => {
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }) as unknown as typeof fetch);
    assert.equal(aborted.ok, false);
    if (!aborted.ok) assert.match(aborted.reason, /タイムアウト/);

    const failed = await importWeeklyReport(input, config, (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch);
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.match(failed.reason, /接続できません/);
  });

  it("統合更新・除外の件数もそのまま返す（#226 / research-desk#43）", async () => {
    const outcome = await importWeeklyReport(input, config, (async () =>
      jsonResponse({
        ...succeededBody,
        insertedCount: 6,
        mergedCount: 2,
        duplicateCount: 1,
        excludedCount: 1,
        businessCounts: { GARDEN: 4, TOY: 4 },
        supplementalFrom: "2026-08-01T09:00:00.000Z",
      })) as unknown as typeof fetch);
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.equal(outcome.result.mergedCount, 2);
      assert.equal(outcome.result.excludedCount, 1);
      // 契約に無い項目も読み替えずに素通しする。
      assert.equal(outcome.result["supplementalFrom"], "2026-08-01T09:00:00.000Z");
    }
  });

  it("件数の項目が欠けた応答でも runId と status があれば結果として扱う", async () => {
    const outcome = await importWeeklyReport(input, config, (async () =>
      jsonResponse({ runId: "run-2", status: "SUCCEEDED" })) as unknown as typeof fetch);
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.equal(outcome.result.runId, "run-2");
  });

  it("実行結果を含まない応答は失敗として扱う", async () => {
    const outcome = await importWeeklyReport(input, config, (async () =>
      jsonResponse({ ok: true })) as unknown as typeof fetch);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, /実行結果/);
  });
});
