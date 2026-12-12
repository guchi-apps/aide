import type { Tool, ToolAnnotations, ToolDefinition } from "./types.ts";

/**
 * ツールの登録簿。
 *
 * AIDEのMCP層に出すのは「横断ビュー」と「**公開のリモートMCPサーバーが存在しないもの**」に限る。
 * Notionのように公開URLのあるものは、呼び出し側がそちらへ直接繋げるため登録しない
 * （同じ機能のツールが2セット並び、ツール選択が曖昧になりコンテキストも食う）。
 * 例外は固定の「🛒 買い物リスト」を扱うツールだけ（#926。手の届く範囲をそのDBに絞るために置く）。
 *
 * **判断の基準は「Claudeアプリにコネクタがあるか」ではない**（aide#173）。あれはAnthropic製品側の
 * 機能で、Messages APIを叩く自前のクライアント（`guchi-apps/aide-bot`）からは利用できない。
 * Googleカレンダーがこれにあたるため、予定は `list_events` として出している。
 */
export class ToolRegistry {
  readonly #tools = new Map<string, Tool>();
  readonly #aliases = new Map<string, string>();

  register(tool: Tool): void {
    if (this.#tools.has(tool.name)) {
      throw new Error(`ツール名が重複しています: ${tool.name}`);
    }
    this.#tools.set(tool.name, tool);
  }

  list(): ToolDefinition[] {
    return [...this.#tools.values()].map(({ name, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      ...(annotations ? { annotations } : {}),
    }));
  }

  /** 登録済みの名前に宣言を付ける。名前が無ければ例外（表の綴り違いを黙って見逃さない）。 */
  annotate(name: string, annotations: ToolAnnotations): void {
    const tool = this.#tools.get(name);
    if (!tool) throw new Error(`annotations の対象ツールが未登録です: ${name}`);
    tool.annotations = annotations;
  }

  /**
   * 改名前の名前を、今の名前の道具へ通す（#927）。**`list()` には出さない**（同じ道具が2つ並ぶと
   * ツールの選択が曖昧になる）。`get()` だけが旧名でも引けるので、`tools/call` はそのまま通り、
   * scope・annotations も今の名前の道具のものが効く。
   */
  alias(oldName: string, newName: string): void {
    if (this.#tools.has(oldName)) throw new Error(`旧名が今のツール名と重なっています: ${oldName}`);
    if (!this.#tools.has(newName)) throw new Error(`旧名の行き先が未登録です: ${oldName} → ${newName}`);
    if (this.#aliases.has(oldName)) throw new Error(`旧名が重複しています: ${oldName}`);
    this.#aliases.set(oldName, newName);
  }

  /** 旧名→今の名前の対応。機能一覧で旧名を添えるために使う。 */
  aliases(): ReadonlyMap<string, string> {
    return this.#aliases;
  }

  get(name: string): Tool | undefined {
    return this.#tools.get(name) ?? this.#tools.get(this.#aliases.get(name) ?? "");
  }
}
