import {
  addIslandItem,
  ART_COLORS,
  MAX_ART_HEIGHT,
  MAX_ART_WIDTH,
  readIslandWriteConfig,
  type IslandConfig,
  type IslandItemPayload,
} from "../../core/connectors/myroom/island-items.ts";
import type { Tool, ToolResult } from "../types.ts";

/**
 * クラシオのホームの島へ、趣味の飾りを1つ足す（#1154）。受け口は guchi-apps/kurashio#956。
 *
 * - **会話の文は受け取らない・渡さない。** 項目は種類・短い名前・日付・絵・海に浮かべるか・冪等キーだけ
 * - 絵の良し悪しを判定するのは kurashio。422が返ったときだけ、どの行を直せばよいかを添える
 * - 飾りは kurashio の画面でしまう・消せる（取り消せる書き込み）。AIDE に変更・削除の口は無い
 */

export const KURASHIO_ISLAND_WRITE = ["kurashio-island:write"] as const;

/** 説明文に載せる描き方の例（湯気の立つカップ）。テストが上限と色に収まることを確かめる。 */
export const EXAMPLE_ART = [
  "...W...W......",
  "....W...W.....",
  ".KKKKKKKKK....",
  ".KbbbbbbbKKK..",
  ".KWWWWWWWK.K..",
  ".KWrrWWWWKKK..",
  "..KWWWWWK.....",
  "KKKKKKKKKKKK..",
  ".ssssssssss...",
];

const COLOR_GUIDE =
  ".=透明、K=輪郭の濃い色、W=白、u=明るいクリーム、a=石の灰色、q=薄い灰色、b=こげ茶（木）、n=茶、o=明るい茶、y=黄色、" +
  "G=明るい黄色（火・光）、O=オレンジ、p=ピンク、r=赤、R=濃い赤、V=鮮やかな赤、d=濃い緑、m=緑、g=黄緑、l=薄い黄緑、" +
  "s=地面に落ちる影、f=淡い水色（波）、w=水色、e=青緑（海）、D=濃い青緑、B=青、S=空色、c=淡い雲の色、i=雨・雪の白、P=ほぼ黒";

export interface KurashioIslandDeps {
  writeConfig: () => Promise<IslandConfig | null>;
  fetchImpl?: typeof fetch;
}

const DEFAULT_DEPS: KurashioIslandDeps = { writeConfig: readIslandWriteConfig };

function result(payload: unknown, isError = false): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError };
}

/** 絵の直すべき点を、行番号（1始まり）つきで並べる。 */
export function findArtProblems(art: readonly string[]): string[] {
  const problems: string[] = [];
  if (art.length < 1 || art.length > MAX_ART_HEIGHT) {
    problems.push(`行の数は1〜${MAX_ART_HEIGHT}です（いまは${art.length}行）`);
  }
  art.forEach((row, index) => {
    const chars = [...row];
    if (chars.length < 1 || chars.length > MAX_ART_WIDTH) {
      problems.push(`${index + 1}行目: 幅は1〜${MAX_ART_WIDTH}文字です（いまは${chars.length}文字）`);
    }
    const unknown = [...new Set(chars.filter((char) => char !== "." && !ART_COLORS.includes(char)))];
    if (unknown.length) {
      problems.push(`${index + 1}行目: 使えない文字があります（${unknown.map((char) => JSON.stringify(char)).join("・")}）`);
    }
  });
  if (art.length && art.every((row) => [...row].every((char) => char === "." || char === "s"))) {
    problems.push("絵が空です（透明 . と影 s 以外の色を使ってください）");
  }
  return problems;
}

type Parsed = { ok: true; payload: IslandItemPayload } | { ok: false; reason: string };

/** 型だけを確かめる。長さ・文字・日付の判定は kurashio に任せる。 */
export function parseIslandArgs(args: Record<string, unknown>): Parsed {
  const bad = (reason: string): Parsed => ({ ok: false, reason });
  const { idempotencyKey, kind, name, date, art, afloat } = args;
  if (typeof idempotencyKey !== "string" || !idempotencyKey) return bad("idempotencyKey を指定してください");
  if (typeof kind !== "string" || !kind) return bad("kind を指定してください");
  if (typeof name !== "string" || !name) return bad("name を指定してください");
  if (date !== undefined && typeof date !== "string") return bad("date は YYYY-MM-DD の文字列で指定してください");
  if (!Array.isArray(art) || !art.every((row): row is string => typeof row === "string")) {
    return bad("art は文字列の配列（1行が横1列）で指定してください");
  }
  if (afloat !== undefined && typeof afloat !== "boolean") return bad("afloat は true か false で指定してください");
  return {
    ok: true,
    payload: { idempotency_key: idempotencyKey, kind, name, ...(date === undefined ? {} : { date }), art, afloat: afloat === true },
  };
}

export function createAddIslandItemTool(deps: KurashioIslandDeps = DEFAULT_DEPS): Tool {
  return {
    name: "add_island_item",
    description:
      "クラシオのホームの島に、利用者の趣味や体験の飾りを1つ足す書き込みツール（例: 筋トレ→器具、温泉→湯船、釣り→釣り道具）。" +
      "**会話の文は渡さない。** 渡すのは種類・短い名前・日付・絵・海に浮かべるか・idempotencyKey だけで、名前にも文章や個人の情報を入れない。" +
      "島に出るのは新しい3つまでで、古いものは一覧に残る。飾りは利用者がクラシオの画面でしまう・消す（このツールに変更・削除の口は無い）。" +
      `\n絵は自分で描く。art は1行＝横1列の文字列の配列で、1文字＝1ドット。幅${MAX_ART_WIDTH}×高さ${MAX_ART_HEIGHT}まで。` +
      `使える文字はこれだけ: ${COLOR_GUIDE}。` +
      "描き方: 輪郭を K で囲み、中を2〜3色で塗る。余白は . にし、地面に置く絵はいちばん下の行を影 s にする。各行の長さはそろえる。透明 . と影 s だけの絵は弾かれる。" +
      `\n例（湯気の立つカップ）: ${JSON.stringify(EXAMPLE_ART)}` +
      "\nafloat（海に浮かべるか）は、釣りや海遊びなど浮かべて自然なものだけ true。迷ったら false。" +
      "\nstatus は created（足した）/ duplicate（同じ idempotencyKey を受付済みで、何も増えていない）/ filled / invalid / not_configured / " +
      "unauthorized / unsupported / failed / unknown。invalid は何も保存されていないので、reason と problems に従って直し、同じ idempotencyKey で呼び直す。created になったあとは、同じキーで送り直しても絵は差し替わらない。" +
      "unknown は同じ idempotencyKey・同じ内容で送り直してよい（二重にはならない）。",
    requiredScopes: KURASHIO_ISLAND_WRITE,
    inputSchema: {
      type: "object",
      properties: {
        idempotencyKey: {
          type: "string",
          description:
            "この飾り1件を表すキー（半角英数字と . _ : - の64文字まで）。同じ飾りの再送には同じ値、別の飾りには別の値を使う",
        },
        kind: { type: "string", description: "趣味の種類（半角の小文字・数字・_ - の20文字まで。例: gym, onsen, fishing。温泉は onsen にすると湯気が出る）" },
        name: { type: "string", description: "一覧に出る短い名前（20文字まで。例: ダンベル）" },
        date: { type: "string", description: "体験した日（YYYY-MM-DD・未来は不可）。省略すると今日" },
        art: {
          type: "array",
          items: { type: "string" },
          description: `絵。1行＝横1列、1文字＝1ドット。幅${MAX_ART_WIDTH}×高さ${MAX_ART_HEIGHT}まで（使える文字はツールの説明を参照）`,
        },
        afloat: { type: "boolean", description: "海に浮かべるか。浮かべて自然なものだけ true。迷ったら false（省略時は false）" },
      },
      required: ["idempotencyKey", "kind", "name", "art"],
      additionalProperties: false,
    },
    async handler(args) {
      const parsed = parseIslandArgs(args);
      if (!parsed.ok) return result({ status: "invalid", reason: parsed.reason }, true);
      const config = await deps.writeConfig();
      if (!config) {
        return result(
          {
            status: "not_configured",
            reason: "AIDE が kurashio の書込専用の共有トークン（MYROOM_INTERNAL_ISLAND_WRITE_API_KEY）を取得できません",
          },
          true,
        );
      }
      const outcome = await addIslandItem(config, parsed.payload, deps.fetchImpl);
      if (outcome.ok) return result({ status: outcome.status, id: outcome.id });
      if (outcome.kind !== "invalid") return result({ status: outcome.kind, reason: outcome.reason }, true);
      const problems = findArtProblems(parsed.payload.art);
      return result(
        {
          status: "invalid",
          reason: outcome.reason,
          ...(problems.length ? { problems } : {}),
          limits: { maxWidth: MAX_ART_WIDTH, maxHeight: MAX_ART_HEIGHT, colors: `.${ART_COLORS}` },
        },
        true,
      );
    },
  };
}

export const addIslandItemTool = createAddIslandItemTool();
