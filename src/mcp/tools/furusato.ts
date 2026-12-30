import { createHash } from "node:crypto";
import { MONEY_WRITE_SCOPE } from "../../auth/oauth.ts";
import type { Tool, ToolResult } from "../types.ts";
import { callAssetManager, writeAssetManager } from "./asset-manager.ts";

/**
 * ふるさと納税の残り枠確認と寄付の登録（#987。Asset Manager 側の受け口は asset-manager#1877）。
 *
 * 寄付の記録と残り枠（見込み上限額・追加可能額）の計算は Asset Manager が持つ。**AIDEは税額を計算し直さない**
 * （画面 `/furusato` と同じ `computeQuota` の結果を受け取るだけ。持ち直すと必ずズレる）。
 * 認証・宛先はサブスクと同じ `AIDE_ASSET_MANAGER_ZAIM_SYNC_SECRET`・`AIDE_ASSET_MANAGER_URL`。
 */

const DAY_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ONE_STOP_STATUSES = ["notApplied", "applied", "accepted", "switchedToTaxReturn"] as const;
const CERTIFICATE_STATUSES = ["notReceived", "received", "notNeeded"] as const;

/** 文字数の上限。Asset Manager の `lib/furusato/validators.ts` と同じ値。 */
const TEXT_LIMITS = { returnItem: 100, category: 50, portalSite: 50, memo: 2000 } as const;
const MAX_MUNICIPALITY_LENGTH = 100;
const MAX_AMOUNT = 100_000_000;
const MAX_OCCURRENCE = 99;

function result(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false };
}

function invalid(reason: string): ToolResult {
  return result({ status: "error", applied: false, reason });
}

function validDayKey(value: unknown): value is string {
  if (typeof value !== "string" || !DAY_KEY_PATTERN.test(value)) return false;
  const [year, month, date] = value.split("-").map(Number) as [number, number, number];
  const parsed = new Date(Date.UTC(year, month - 1, date));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === date;
}

function parseBody(response: ToolResult): Record<string, unknown> | null {
  try {
    const body: unknown = JSON.parse(response.content[0]?.text ?? "");
    return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 全角半角・大文字小文字・空白の違いを無視して自治体名を比べる。 */
function normalizeName(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}

function yearPath(year: number | undefined): string {
  return year === undefined ? "/api/furusato" : `/api/furusato?year=${year}`;
}

export const getFurusatoStatusTool: Tool = {
  name: "get_furusato_status",
  description:
    "Asset Managerが持つふるさと納税の、その年の残り枠と寄付の一覧を返す読み取りツール。" +
    "「ふるさと納税はあといくら寄付できるか」「今年いくら寄付したか」「ワンストップ申請・証明書が残っているものは」を尋ねられたとき、" +
    "また寄付先を提案するときに先に呼んで予算を確かめる。year を省略すると今年（東京時間）。" +
    "quota.remaining が自己負担2,000円のまま追加で寄付できる見込み額、quota.limit が見込み上限額、quota.donated が寄付済額（明細合計＋調整額）、" +
    "quota.excess が上限を超えた分（自己負担になる見込み）。金額は円の整数で、Asset Managerの画面（/furusato）と同じ計算結果。" +
    "quota.status が estimate のときは給与・賞与の見込みを含む推定値なので「見込み」と添えて答え、confirmed は源泉徴収票の値で確定。" +
    "quota.uncovered は計算に入らない控除の名前の配列。空でないときは実際の上限額が quota.limit より下がり得る（quota.remaining も同じ）ので、" +
    "その控除名を添えて答える（status が confirmed でも同じ）。" +
    "quota.available が false のときは年収の記録が無く上限額を計算できないため、金額を答えず Asset Manager の税務確認（/tax）で年収を入れるよう案内する。" +
    "summary.oneStopInvalidated が true（確定申告へ切替がある、または6自治体以上）のときはワンストップ特例が無効になる旨を必ず添える。" +
    "summary.oneStopPendingCount・certificatePendingCount は申請・証明書が未完了の件数。donations は受領日の新しい順の寄付明細。",
  inputSchema: {
    type: "object",
    properties: {
      year: { type: "integer", minimum: 2000, maximum: 2100, description: "対象の年（受領日の年＝控除の対象年）。省略時は今年。" },
    },
    additionalProperties: false,
  },
  handler: async (args) => {
    const year = args["year"];
    if (year !== undefined && (typeof year !== "number" || !Number.isInteger(year) || year < 2000 || year > 2100)) {
      return invalid("year は4桁の西暦（整数）で指定してください");
    }
    return callAssetManager(yearPath(year), { method: "GET" });
  },
};

/** 登録する寄付の本文を作る。問題があれば利用者に見せる理由を返す。Asset Manager 側でも同じ検証が走る。 */
export function buildDonationPayload(args: Record<string, unknown>): Record<string, unknown> | string {
  const donatedAt = args["donatedAt"];
  if (!validDayKey(donatedAt)) return "donatedAt は受領日を YYYY-MM-DD で指定してください";

  const municipality = args["municipality"];
  if (typeof municipality !== "string" || !municipality.trim()) return "municipality（自治体名）は必須です";
  if (municipality.trim().length > MAX_MUNICIPALITY_LENGTH) return `municipality は${MAX_MUNICIPALITY_LENGTH}文字以内で指定してください`;

  const amount = args["amount"];
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || amount >= MAX_AMOUNT) {
    return "amount は寄付額（円・正の整数）で指定してください";
  }

  const payload: Record<string, unknown> = { donatedAt, municipality: municipality.trim(), amount };

  for (const [field, limit] of Object.entries(TEXT_LIMITS)) {
    const value = args[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return `${field} は文字列で指定してください`;
    if (value.trim().length > limit) return `${field} は${limit}文字以内で指定してください`;
    if (value.trim()) payload[field] = value.trim();
  }

  for (const field of ["receiveFrom", "receiveTo"] as const) {
    const value = args[field];
    if (value === undefined || value === null) continue;
    if (!validDayKey(value)) return `${field} は YYYY-MM-DD で指定してください`;
    payload[field] = value;
  }
  if (typeof payload["receiveFrom"] === "string" && typeof payload["receiveTo"] === "string" && payload["receiveFrom"] > payload["receiveTo"]) {
    return "受け取り予定の開始日（receiveFrom）は終了日（receiveTo）以前にしてください";
  }

  const oneStopStatus = args["oneStopStatus"];
  if (oneStopStatus !== undefined) {
    if (!ONE_STOP_STATUSES.includes(oneStopStatus as (typeof ONE_STOP_STATUSES)[number])) {
      return `oneStopStatus は ${ONE_STOP_STATUSES.join(" / ")} のいずれかで指定してください`;
    }
    payload["oneStopStatus"] = oneStopStatus;
  }
  const certificateStatus = args["certificateStatus"];
  if (certificateStatus !== undefined) {
    if (!CERTIFICATE_STATUSES.includes(certificateStatus as (typeof CERTIFICATE_STATUSES)[number])) {
      return `certificateStatus は ${CERTIFICATE_STATUSES.join(" / ")} のいずれかで指定してください`;
    }
    payload["certificateStatus"] = certificateStatus;
  }
  if (oneStopStatus === "switchedToTaxReturn" && certificateStatus === "notNeeded") {
    return "確定申告へ切替（switchedToTaxReturn）の場合、証明書を不要（notNeeded）にはできません";
  }

  return payload;
}

/**
 * 寄付1件の冪等キー（#1006。Asset Manager 側は asset-manager#1897）。
 *
 * **呼び出しの引数だけから決める。** 登録済みの件数などその時点の状態を混ぜると、保存後の再送が別のキーになって
 * 二重に登録される。同じ受領日・自治体・金額の別の寄付は、呼び出し側が `occurrence`（何件目か）で区別する。
 * 返礼品名やメモは会話の再送で言い回しが変わりうるので含めない（重複の確認と同じ3項目）。
 */
export function donationSourceKey(payload: Record<string, unknown>, occurrence: number): string {
  const identity = [payload["donatedAt"], normalizeName(String(payload["municipality"])), payload["amount"], occurrence];
  return `aide:furusato:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
}

/** 同じ受領日・自治体・金額の寄付。会話の再送で二重に登録しないための確認に使う。 */
function findSameDonations(donations: unknown, payload: Record<string, unknown>): unknown[] {
  if (!Array.isArray(donations)) return [];
  const municipality = normalizeName(String(payload["municipality"]));
  return donations.filter((entry) => {
    if (entry === null || typeof entry !== "object") return false;
    const row = entry as Record<string, unknown>;
    return (
      row["donatedAt"] === payload["donatedAt"] &&
      row["amount"] === payload["amount"] &&
      normalizeName(String(row["municipality"] ?? "")) === municipality
    );
  });
}

export const createFurusatoDonationTool: Tool = {
  name: "create_furusato_donation",
  requiredScopes: [MONEY_WRITE_SCOPE],
  description:
    "Asset Managerへふるさと納税の寄付を1件登録する書き込みツール。既存の寄付の編集・削除はできない（誤登録は Asset Manager の画面 /furusato で直す）。" +
    "実行すると寄付が記録され残り枠が減るため、自治体・金額・受領日などの内容を利用者に確認してから呼ぶ。" +
    "donatedAt は寄附金受領証明書に載る受領日（決済が完了した日）で、その年が控除の対象年になる。" +
    "登録前に同じ年の寄付を読み、受領日・自治体・金額が同じ寄付があれば登録せず status: duplicateCandidates と候補を返す（別の寄付なら allowDuplicate: true と occurrence を指定して再実行）。" +
    "受領日・自治体・金額と occurrence が同じ呼び出しは同じ寄付として扱われ、何度送っても1件しか登録されない。" +
    "保存済みだった場合は status: unchanged・applied: false と保存されている donation を返すので、「新しく登録した」と答えない。" +
    "dryRun: true なら検証だけ行い、送る内容（payload）を返して登録しない。" +
    "成功すると status: ok・applied: true・登録した donation と、登録後の残り枠 quota（get_furusato_status と同じ形）を返す。" +
    "残り枠を伝えるときは quota.uncovered などの読み方も get_furusato_status と同じ。" +
    "入力の誤りは status: error と reason を返し、何も登録しない。" +
    "status: unknown・applied: null は、送ったが結果を確かめられなかった（タイムアウト・切断・5xxなど）という意味で、登録できている可能性がある。" +
    "「登録できなかった」と答えず、get_furusato_status で寄付一覧を確かめる。再実行するなら occurrence などの引数を変えない。",
  inputSchema: {
    type: "object",
    properties: {
      donatedAt: { type: "string", pattern: DAY_KEY_PATTERN.source, description: "受領日（YYYY-MM-DD）。決済・納付が完了した日。" },
      municipality: { type: "string", maxLength: MAX_MUNICIPALITY_LENGTH, description: "寄付先の自治体名（例: 北海道紋別市）。" },
      amount: { type: "integer", minimum: 1, description: "寄付額（円）。" },
      returnItem: { type: ["string", "null"], maxLength: TEXT_LIMITS.returnItem, description: "返礼品名。任意。" },
      category: { type: ["string", "null"], maxLength: TEXT_LIMITS.category, description: "返礼品のカテゴリ（例: 海産物）。任意。" },
      portalSite: { type: ["string", "null"], maxLength: TEXT_LIMITS.portalSite, description: "申し込んだポータルサイト（例: 楽天ふるさと納税）。任意。" },
      receiveFrom: { type: ["string", "null"], pattern: DAY_KEY_PATTERN.source, description: "返礼品の受け取り予定の開始日（YYYY-MM-DD）。任意。" },
      receiveTo: { type: ["string", "null"], pattern: DAY_KEY_PATTERN.source, description: "返礼品の受け取り予定の終了日（YYYY-MM-DD）。任意。" },
      oneStopStatus: {
        type: "string",
        enum: [...ONE_STOP_STATUSES],
        description: "ワンストップ特例の申請状況。notApplied=未申請 / applied=申請済み / accepted=受理済み / switchedToTaxReturn=確定申告へ切替。省略時は Asset Manager の既定（未申請）。",
      },
      certificateStatus: {
        type: "string",
        enum: [...CERTIFICATE_STATUSES],
        description: "寄附金受領証明書の状況。notReceived=未取得 / received=取得済み / notNeeded=不要（ワンストップ）。省略時は Asset Manager の既定（未取得）。",
      },
      memo: { type: ["string", "null"], maxLength: TEXT_LIMITS.memo, description: "メモ。任意。" },
      allowDuplicate: { type: "boolean", description: "受領日・自治体・金額が同じ別の寄付があっても登録するときだけ true。occurrence（2以上）も必ず指定する。" },
      occurrence: {
        type: "integer",
        minimum: 1,
        maximum: MAX_OCCURRENCE,
        description:
          "受領日・自治体・金額が同じ寄付のうち何件目か。省略時は1。2件目以降を登録するときだけ指定する（duplicateCandidates の nextOccurrence が目安）。" +
          "同じ寄付を送り直すときは値を変えない（変えると二重に登録される）。",
      },
      dryRun: { type: "boolean", description: "true なら検証だけ行い、登録しない。" },
    },
    required: ["donatedAt", "municipality", "amount"],
    additionalProperties: false,
  },
  handler: async (args) => {
    const payload = buildDonationPayload(args);
    if (typeof payload === "string") return invalid(payload);
    for (const flag of ["allowDuplicate", "dryRun"] as const) {
      if (args[flag] !== undefined && typeof args[flag] !== "boolean") return invalid(`${flag} は true / false で指定してください`);
    }
    const occurrence = args["occurrence"] ?? 1;
    if (typeof occurrence !== "number" || !Number.isInteger(occurrence) || occurrence < 1 || occurrence > MAX_OCCURRENCE) {
      return invalid(`occurrence は1〜${MAX_OCCURRENCE}の整数で指定してください`);
    }
    if (args["allowDuplicate"] === true && occurrence < 2) {
      return invalid("allowDuplicate: true のときは occurrence（同じ受領日・自治体・金額の何件目か。2以上）も指定してください");
    }
    const body = { ...payload, sourceKey: donationSourceKey(payload, occurrence) };
    if (args["dryRun"] === true) return result({ status: "dryRun", applied: false, payload: body });

    // 受領日はUTCの0時として保存され、年は受領日の年になる（Asset Manager の `year` の導出と同じ）。
    const year = Number(String(payload["donatedAt"]).slice(0, 4));

    if (args["allowDuplicate"] !== true) {
      const listed = await callAssetManager(yearPath(year), { method: "GET" });
      const listedBody = parseBody(listed);
      if (listed.isError || listedBody?.["status"] !== "ok") return listed;
      const candidates = findSameDonations(listedBody["donations"], payload);
      if (candidates.length > 0) {
        return result({
          status: "duplicateCandidates",
          applied: false,
          reason:
            "受領日・自治体・金額が同じ寄付が登録済みのため登録していません。別の寄付だと利用者に確認できたら allowDuplicate: true と occurrence で再実行してください。" +
            "直前の登録が status: unknown だった場合、候補はその送信で登録できたものの可能性があります",
          candidates,
          nextOccurrence: candidates.length + 1,
        });
      }
    }

    // 応答なし・5xx・読めない2xxは、登録が済んでいる可能性があるので「未登録」と言い切らない（#997）。
    const { unknown, response: created } = await writeAssetManager(
      "/api/furusato/donations",
      { method: "POST", body },
      "寄付は登録できている可能性があります。get_furusato_status で寄付一覧を確かめてください。再実行するなら occurrence などの引数を変えないでください",
    );
    if (unknown) return created;
    const createdBody = parseBody(created);
    // 409は、同じキーの寄付が画面で削除済み。Asset Manager の理由はキーの差し替えを促すので、このツールの引数で言い直す。
    if (createdBody?.["httpStatus"] === 409) {
      const reason =
        "この内容（受領日・自治体・金額・occurrence）で登録した寄付は Asset Manager の画面で削除されているため、登録していません。" +
        "登録し直すと利用者に確認できたら、occurrence を大きくして再実行してください";
      return { ...result({ ...createdBody, applied: false, reason }), isError: true };
    }
    // 入力エラー（400）などの2xx以外はそのまま返す。未設定には登録されていないことを明示する。
    if (created.isError || !createdBody) return created;
    if (createdBody["status"] !== "ok") return result({ ...createdBody, applied: false });

    // 同じキーの寄付が保存済みで、今回は何も書いていない（送った内容で上書きもしない）。
    const unchanged = createdBody["result"] === "unchanged";

    // 登録後の残り枠。読めなくても登録は済んでいるので、成功として返し理由だけ添える。
    const after = await callAssetManager(yearPath(year), { method: "GET" });
    const afterBody = parseBody(after);
    const quota = !after.isError && afterBody?.["status"] === "ok" ? afterBody["quota"] : undefined;
    return result({
      ...(unchanged
        ? {
            status: "unchanged",
            applied: false,
            reason:
              "同じ寄付がすでに保存されているため、新しくは登録していません（保存されている内容は donation）。" +
              "別の寄付だと利用者に確認できたら、occurrence を大きくして allowDuplicate: true で再実行してください",
          }
        : { status: "ok", applied: true }),
      donation: createdBody["donation"],
      year,
      ...(quota !== undefined ? { quota } : { quotaUnavailable: "登録後の残り枠を読み直せませんでした。get_furusato_status で確かめてください" }),
    });
  },
};
