/**
 * Research Desk へ登録できる事業（テーマ）の登録簿。
 *
 * 週報の `business` の検証・事業ごとの件数上限・MCPツールの enum と説明文は、すべてここから
 * 作る（#314）。**具体的な事業名はコード・コメント・テストに書かない**（#1186）。このリポジトリは
 * 公開で、事業名は書き手の仕事を推測できる情報にあたるため、環境変数 `AIDE_RESEARCH_DESK_BUSINESSES`
 * （本番ではGitHubのsecret）からだけ読む。テストには架空の事業を使う。
 *
 * **事業を足す前に、Research Desk 側が同じIDを受けられる状態で `main` に出ていること。**
 * あちらは事業を事業マスタと `/api/internal/weekly-report` の検証で持っており、知らないIDは
 * 400で弾く。AIDEだけ先に本番へ出すと、本番でだけ失敗する。
 */

export interface ResearchDeskBusinessDefinition {
  /** Research Desk の事業マスタと同じ識別子。 */
  readonly id: string;
  /** ChatGPT へ見せる表示名。 */
  readonly label: string;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * `AIDE_RESEARCH_DESK_BUSINESSES` を読む。書式は `ID|表示名` をカンマで並べたもの
 * （例: `GARDEN|園芸,TOY|玩具`）。表示名に半角の `,` と `|` は使えない。
 * 形の崩れた項目と、2つ目以降の同じIDは捨てる。空なら空配列で、ツールは「未設定」を返す。
 */
export function readResearchDeskBusinesses(
  value: string | undefined = process.env["AIDE_RESEARCH_DESK_BUSINESSES"],
): ResearchDeskBusinessDefinition[] {
  const businesses: ResearchDeskBusinessDefinition[] = [];
  for (const entry of (value ?? "").split(",")) {
    const parts = entry.split("|").map((part) => part.trim());
    const [id, label] = parts;
    if (parts.length !== 2 || !id || !label || !ID_PATTERN.test(id)) continue;
    if (businesses.some((business) => business.id === id)) continue;
    businesses.push({ id, label });
  }
  return businesses;
}

export function businessIds(businesses: readonly ResearchDeskBusinessDefinition[]): string[] {
  return businesses.map((business) => business.id);
}

/** 「園芸（GARDEN）・玩具（TOY）」のような、説明文へ埋め込む列挙。 */
export function describeBusinesses(businesses: readonly ResearchDeskBusinessDefinition[]): string {
  return businesses.map((business) => `${business.label}（${business.id}）`).join("・");
}

/** 「GARDEN=園芸、TOY=玩具」のような、`business` 項目の説明。 */
export function describeBusinessIds(businesses: readonly ResearchDeskBusinessDefinition[]): string {
  return businesses.map((business) => `${business.id}=${business.label}`).join("、");
}
