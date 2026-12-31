/**
 * Research Desk へ登録できる事業（テーマ）の登録簿。
 *
 * 週報の `business` の検証・事業ごとの件数上限・MCPツールの enum と説明文は、すべてここから
 * 作る（#314）。中身はコードに書かず、環境変数 `AIDE_RESEARCH_DESK_BUSINESSES` から読む
 * （このリポジトリは公開のため。#1190）。コードやテストに実際の事業名を書かない。
 *
 * 形式は `ID=表示名;ID=表示名`（例: `SAMPLE_A=サンプル事業A;SAMPLE_B=サンプル事業B`）。
 *
 * **値へ足す前に、Research Desk 側が同じIDを受けられる状態で `main` に出ていること。**
 * あちらは事業を事業マスタと `/api/internal/weekly-report` の検証で持っており、知らないIDは
 * 400で弾く。AIDEだけ先に本番へ出すと、本番でだけ失敗する。
 */

export interface ResearchDeskBusinessDefinition {
  /** Research Desk の事業マスタと同じ識別子。 */
  readonly id: string;
  /** ChatGPT へ見せる表示名。 */
  readonly label: string;
}

/**
 * 設定値を登録簿へ変換する。形の崩れた項目と重複したIDは読み飛ばす。
 * 起動は止めない（事業の設定の誤りで、ほかのツールまで使えなくしないため）。
 */
export function parseResearchDeskBusinesses(value: string | undefined): ResearchDeskBusinessDefinition[] {
  const businesses = new Map<string, ResearchDeskBusinessDefinition>();
  for (const entry of (value ?? "").split(";")) {
    const separator = entry.indexOf("=");
    if (separator < 0) continue;
    const id = entry.slice(0, separator).trim();
    const label = entry.slice(separator + 1).trim();
    if (!/^[A-Z][A-Z0-9_]*$/.test(id) || !label || businesses.has(id)) continue;
    businesses.set(id, { id, label });
  }
  return [...businesses.values()];
}

export function businessIds(businesses: readonly ResearchDeskBusinessDefinition[]): string[] {
  return businesses.map((business) => business.id);
}

/** 「サンプル事業A（SAMPLE_A）・サンプル事業B（SAMPLE_B）」のような、説明文へ埋め込む列挙。 */
export function describeBusinesses(businesses: readonly ResearchDeskBusinessDefinition[]): string {
  return businesses.map((business) => `${business.label}（${business.id}）`).join("・");
}

/** 「SAMPLE_A=サンプル事業A、SAMPLE_B=サンプル事業B」のような、`business` 項目の説明。 */
export function describeBusinessIds(businesses: readonly ResearchDeskBusinessDefinition[]): string {
  return businesses.map((business) => `${business.id}=${business.label}`).join("、");
}
