import type { IncomingMessage, ServerResponse } from "node:http";
import type { ToolRegistry } from "../mcp/registry.ts";
import { TOOL_AREAS, TOOL_PROFILES, type ToolAccess } from "../mcp/tool-profiles.ts";
import { JOB_CATALOG } from "../worker/jobs/catalog.ts";
import { CALLERS, type Caller } from "./callers.ts";
import { card, escapeHtml, renderPage, siteNav } from "./layout.ts";
import { accountAction, handleGatedPage, type LoginOptions } from "./login.ts";
import { renderInlineMarkdown } from "./markdown.ts";

/**
 * 機能一覧ページ（`GET /features`）。
 *
 * 「このAIDEで今なにが使えるか」をブラウザから確認するための人間向けページ。
 * `src/api/`（機械向けのJSON）とは用途が違うため層を分けている。
 *
 * **このページはログインの内側にある**（アプリ連携 `/map` と同じ関門。#332）。以前は認証なしで
 * 公開していたが、どのツール・エンドポイントを持つかの一覧は利用状況を読み取れる材料になる。
 * 載せてよいのは、どんな機能が存在するかという静的なカタログだけに限る。具体的には次を載せない。
 *
 * - キャッシュの中身・取得時刻などの実データや稼働状況
 * - 環境変数の値、シークレットの設定有無（認証が無効な環境で出す警告だけは例外）
 *
 * 稼働状況は ops-dashboard の「AIDE」タブ（`/api/status` を読む）が答える。
 *
 * MCPツールは登録簿（`src/mcp/registry.ts`）から自動生成するため、ツールを増やせば
 * 何もしなくてもここに出る。分野・区分は `src/mcp/tool-profiles.ts`、scope は各ツールの `requiredScopes`、
 * 利用元は `src/web/callers.ts` から引き、手書きの一覧は持たない（#927。README の表もこれに置き換えた）。HTTPエンドポイントだけは静的な宣言（`ENDPOINTS`）なので、
 * `src/server.ts` にルートを足したらここも更新する。
 */

export { escapeHtml };

export interface FeatureItem {
  name: string;
  description: string;
  /** 名前の脇に小さく添える補足（HTTPメソッド・実行間隔など）。 */
  meta?: string;
  /** 選択時に出す、静的な呼び出し・応答の案内。workerジョブには持たせない。 */
  detail?: FeatureDetail;
  /** 名前の下に並べる札（MCPツールの区分・scope・利用元・旧名）。 */
  tags?: FeatureTag[];
}

export interface FeatureTag {
  label: string;
  kind: ToolAccess | "scope" | "caller" | "alias";
}

export interface FeatureDetail {
  request: string;
  success: string;
  /** 空配列・未取得など、データ量による成功時の意味。 */
  empty?: string;
  errors: string[];
}

export interface FeatureSection {
  title: string;
  /** ページ内リンクの行き先。 */
  id?: string;
  note?: string;
  items: FeatureItem[];
  /** 項目の代わりに置く集計（MCPツールの分野×区分の件数表）。 */
  summary?: ToolSummary;
  /** 見出しの脇に出す件数。無ければ項目数。 */
  count?: number;
  /** PC・iPadで2列に並べる（MCPツールの分野ごとの節）。無ければ1列に広げる。 */
  half?: boolean;
}

/** 分野×区分の件数表。 */
export interface ToolSummary {
  rows: { area: string; id: string; counts: Record<ToolAccess, number>; total: number }[];
}

/**
 * 外部データの帰属表示。
 *
 * Open-Meteo の無料利用は **CC BY 4.0 の帰属表示が条件**（非商用・1日10,000回未満と併せて3つ）。
 * 天気予報そのものは認証の内側（キャッシュ・横断ビュー）にしか出ず、帰属表示は天気のデータにも
 * 同梱している（`WeatherForecast.attribution`）。このページは天気を見られる人（ログインした人）
 * だけが開けるため、そこへ載せておけば条件は満たせる。取得元を増やしたらここへ足す。
 *
 * リンクは踏むまで外部へリクエストが飛ばないので、レイアウトの「外部を読み込まない」方針
 * （`src/web/layout.ts`）とは両立する。
 */
const ATTRIBUTION_HTML =
  '天気予報のデータは <a href="https://open-meteo.com/" rel="noopener noreferrer">Open-Meteo</a>' +
  '（<a href="https://creativecommons.org/licenses/by/4.0/" rel="noopener noreferrer">CC BY 4.0</a>）' +
  "を利用しています。";

/** `src/server.ts` が処理するHTTPエンドポイント。ルートを増やしたらここも足す。 */
export const ENDPOINTS: FeatureItem[] = [
  {
    name: "/mcp",
    meta: "POST / GET / DELETE",
    description: "MCPサーバー本体（Streamable HTTP）。OAuthのアクセストークンが要る。",
  },
  {
    name: "/map",
    meta: "GET",
    description:
      "アプリ連携の画面。AIDEを中心に、どのアプリがAIDEを使い、AIDEがどこへ読みに行き・書き込むのかを図で示す。「機能を同期」（?sync=1）で、図に載っていない機能・実在しない機能を突き合わせて出す。許可されたGoogleアカウントでのログインが要る（未設定の環境ではパスワード）。",
  },
  {
    name: "/map/issue",
    meta: "POST",
    description:
      "アプリ連携の「機能を同期」で見つけた差から、図を直すIssueを起票する。本文は同期し直して組み立て、画面からの入力は使わない。ログインが要る。結果は /map へ戻して出す。",
  },
  {
    name: "/status/auth/start",
    meta: "GET",
    description: "画面のGoogleログインを始める。Supabase経由でGoogleへ送り出す。",
  },
  {
    name: "/status/auth/callback",
    meta: "GET",
    description:
      "Googleログインの戻り先。メールアドレスが許可リストにあるときだけログイン状態にする。",
  },
  {
    name: "/status/auth/app/start",
    meta: "GET",
    description:
      "iOSアプリのGoogleログインを始める。アプリが作ったPKCE challengeを認証の往復に保持する。",
  },
  {
    name: "/status/auth/app/consume",
    meta: "POST",
    description:
      "iOSアプリの短寿命・一回限りコードをPKCE verifierと交換し、WKWebViewへ画面用Cookieを発行する。",
  },
  {
    name: "/features",
    meta: "GET",
    description: "このページ。ログインが要る（/map と同じ。許可されたGoogleアカウント、未設定の環境ではパスワード）。",
  },
  {
    name: "/manifest.webmanifest",
    meta: "GET",
    description: "PWAのマニフェスト。ホーム画面へ追加したときの名前とアイコンを返す。認証は不要。",
  },
  {
    name: "/",
    meta: "GET",
    description: "アイコンを指すだけの空のページ。Claudeアプリなどがファビコンを引くために置いている。認証は不要。",
  },
  {
    name: "/icons/:name",
    meta: "GET",
    description: "アイコン画像。/favicon.ico も同じ画像を返す。認証は不要。",
  },
  {
    name: "/health",
    meta: "GET",
    description: "死活確認。ok を返すだけ。認証は不要。",
  },
  {
    name: "/api/app-version",
    meta: "GET",
    description:
      "稼働中の版（package.json の version）とコミットSHA（APP_COMMIT_SHA）をJSONで返す。デプロイのヘルスチェックとリリースの稼働確認が使う。認証は不要。",
  },
  {
    name: "/.well-known/oauth-protected-resource",
    meta: "GET",
    description: "保護リソースのメタデータ。末尾に /mcp が付いた形でも同じ内容を返す。",
  },
  {
    name: "/.well-known/oauth-authorization-server",
    meta: "GET",
    description: "認可サーバーのメタデータ。クライアントはここから各エンドポイントを見つける。",
  },
  {
    name: "/.well-known/apple-app-site-association",
    meta: "GET",
    description: "iOSアプリのUniversal Links用。認証は不要。AIDE_IOS_TEAM_ID が未設定なら404。",
  },
  {
    name: "/oauth/register",
    meta: "POST",
    description: "動的クライアント登録（RFC 7591）。仕様上、未認証で公開される。",
  },
  {
    name: "/oauth/authorize",
    meta: "GET / POST",
    description: "認可画面。パスワードを確認して認可コードを発行する（PKCE必須）。",
  },
  {
    name: "/oauth/token",
    meta: "POST",
    description: "アクセストークンの発行と、リフレッシュトークンによる更新。",
  },
  {
    name: "/api/cache/:key",
    meta: "POST",
    description: "worker が取得結果を送り込む受け口。OAuthとは別系統の共有シークレットで認証する。",
  },
  {
    name: "/api/money/summary",
    meta: "GET",
    description:
      "個人アプリ向けの読み取りAPI。Zaimの残高と get_fixed_costs を合わせた内容（残高一覧・保有銘柄・連携口座のZaim側の最終更新・取得時刻・経過分数・月額固定費）をJSONで返す。読み取り専用の共有シークレットで認証する。",
    detail: {
      request: "GET /api/money/summary\nAuthorization: Bearer <AIDE_READ_SECRET>",
      success: "200: 残高・保有銘柄・固定費・取得時刻を含むJSONオブジェクトを返す。",
      empty: "キャッシュが未取得でも200を返す。empty と fetchedAt を見て、残高ゼロと区別する。",
      errors: ["401: 認証情報が無い、または一致しない。", "503: 読み取り用の共有シークレットが未設定。", "405: GET・HEAD以外。"],
    },
  },
  {
    name: "/api/money/transactions",
    meta: "GET",
    description:
      "Zaim Web版の家計簿明細一覧（Zaimの月で当月＋前月ぶん、JST）をJSONで返す。公式API（GET /v2/home/money）が返さない自動連携明細（スマートレシート等）も含む。1件の明細に複数品目がある場合、品目名は一覧に出る先頭の1件しか取れない。読み取り専用の共有シークレットで認証する。",
    detail: {
      request:
        "GET /api/money/transactions[?from=YYYY-MM-DD&to=YYYY-MM-DD]\nAuthorization: Bearer <AIDE_READ_SECRET>\nIf-None-Match: <前回のETag>（任意）\nAccept-Encoding: gzip（任意）",
      success:
        "200: { empty, fetchedAt, ageMinutes, stale, months, requestedMonths, failedMonths, sourceFields, range, entries, note } のオブジェクトを返す。entries が明細の配列で、mode・fromAccountId・toAccountId・childIds・calcFlag は明細JSONに項目があったときだけ付く。from/to を付けると entries をその期間に絞り、months は期間に月まるごと入る月だけになる（range はこのときだけ付く）。ETag が If-None-Match と一致すれば本文無しの304。鮮度は X-AIDE-Fetched-At・X-AIDE-Age-Minutes・X-AIDE-Stale ヘッダーでも返す。",
      empty: "まだ一度も巡回していなければ empty: true・entries: [] を返す。取得失敗ではない。",
      errors: [
        "400: from・to が YYYY-MM-DD の実在する日付でない、または from が to より後。",
        "401: 認証情報が無い、または一致しない。",
        "503: 読み取り用の共有シークレットが未設定。",
        "405: GET・HEAD以外。",
      ],
    },
  },
  {
    name: "/api/money/mf/summary",
    meta: "GET",
    description:
      "マネーフォワード MEの残高（預金・電子マネーと負債）・保有銘柄・ポイント・口座の最終取得をJSONで返す。/api/money/summary と同じ形で、認証も同じ。",
    detail: {
      request: "GET /api/money/mf/summary\nAuthorization: Bearer <AIDE_READ_SECRET>",
      success:
        "200: balances は預金と負債（負債はマイナス）で、証券口座の合計は含まない。画面で伏せられて読めない区分は unavailable に入る。取得を停止している（再ログインが必要な）あいだは stopped に { since, reason } が入り、それ以外は null。",
      empty: "まだ一度も巡回していなければ empty: true を返す。",
      errors: ["401: 認証情報が無い、または一致しない。", "503: 読み取り用の共有シークレットが未設定。", "405: GET・HEAD以外。"],
    },
  },
  {
    name: "/api/money/mf/transactions",
    meta: "GET",
    description:
      "マネーフォワード MEの明細（当月と前月）をJSONで返す。/api/money/transactions と同じ形・同じ使い方（from/to・ETag・gzip）。",
    detail: {
      request: "GET /api/money/mf/transactions[?from=YYYY-MM-DD&to=YYYY-MM-DD]\nAuthorization: Bearer <AIDE_READ_SECRET>",
      success:
        "200: { empty, fetchedAt, ageMinutes, stale, months, requestedMonths, failedMonths, range, entries, note } を返す。振替の出金元・入金先の向きは未確認。",
      empty: "まだ一度も巡回していなければ empty: true・entries: [] を返す。",
      errors: ["400: from・to が不正。", "401: 認証情報が無い、または一致しない。", "503: 読み取り用の共有シークレットが未設定。", "405: GET・HEAD以外。"],
    },
  },
  {
    name: "/api/money/etc-transactions",
    meta: "GET",
    description:
      "car-care向けの読み取りAPI。ETCの利用明細だけ（明細id・日付・金額・区間）をJSONで返す。2026年12月以降はETC利用照会サービス、それより前はZaimの明細。car-care専用の共有トークンで認証する。",
    detail: {
      request:
        "GET /api/money/etc-transactions[?from=YYYY-MM-DD&to=YYYY-MM-DD]\nAuthorization: Bearer <AIDE_CARCARE_ETC_TOKEN>",
      success:
        "200: { empty, fetchedAt, ageMinutes, stale, months, range, entries, note } を返す。entries は { id, date, amount, section } の配列で、section は利用区間（入口－出口）。ETC利用照会サービスの取得が36時間より古いと stale が true になり、2026年12月以降の明細は含まない。",
      empty: "まだ一度も巡回していなければ empty: true・entries: [] を返す。取得失敗ではない。",
      errors: [
        "400: from・to が YYYY-MM-DD の実在する日付でない、または from が to より後。",
        "401: 認証情報が無い、または一致しない（AIDE_READ_SECRET では通らない）。",
        "503: 専用の共有トークンが未設定。",
        "405: GET・HEAD以外。",
      ],
    },
  },
  {
    name: "/api/status",
    meta: "GET",
    description:
      "ops-dashboard向けの動作状況API。ジョブ・キャッシュ・接続先・MCPアクセスの判定（health）とMCPツール名一覧（tools）をJSONで返す。動作状況専用の共有シークレットで認証する。",
  },
  {
    name: "/api/status/checks",
    meta: "POST",
    description:
      "押されたときだけ外部の接続先へ疎通確認を行い、結果をJSONで返す。/api/status と同じ共有シークレットで認証する。",
  },
  {
    name: "/api/worker/claim",
    meta: "POST",
    description:
      "workerのホスト（DeskMini／Mac mini）がジョブの実行前に「自分が動かしてよいか」を問い合わせる口。問い合わせをハートビートとして記録し、担当ホストを判定して返す（主が15分途切れたら予備へ、主が30分続いたら主へ戻す）。workerの送信と同じ共有シークレットで認証する。",
  },
  {
    name: "/api/worker/assignment",
    meta: "GET / POST",
    description:
      "workerジョブの担当ホストの状態（担当・モード・各ホストの最終問い合わせ・最後の切り替え）を返し、POSTでモード（auto／subpc／macmini）を切り替える。読み取りは動作状況と同じ共有シークレット、切り替えは担当切り替え専用の共有シークレットで認証する。",
  },
  {
    name: "/api/location",
    meta: "POST",
    description:
      "AIDE iOSが測位（緯度経度・水平精度・測位時刻）を送る口。位置共有の端末トークンだけで認証し、最新の1件だけ保存する。古い測位・同じ測位の再送は無視（200）。本文は2KBまで、1分30回まで。座標はログに出さない。",
  },
  {
    name: "/api/location/enable",
    meta: "POST",
    description: "位置共有をオンにして端末トークンを1回だけ返す。画面ログインのセッションが要る。以前のトークンと保存位置は破棄する。",
  },
  {
    name: "/api/location/disable",
    meta: "POST",
    description: "位置共有をオフにする。端末トークンまたは画面ログインで認証し、トークン失効と保存位置の削除を同時に行う。",
  },
  {
    name: "/api/ai-usage/kakitori",
    meta: "GET / POST",
    description:
      "kakitoriのAI使用量。POSTはiOSアプリが日付・モデル・回数・入出力トークンの累計を送信専用のトークンで送る口（同じ日付・モデルは上書き）。GETはステータスハブが24時間・7日の集計をOPS_API_TOKENで読む口。文や識別情報は受け取らない。",
  },
  {
    name: "/api/work-reports",
    meta: "GET",
    description:
      "dotが報告した作業状況の読み取りAPI（StatusHub向け）。作業ID・適用版・状態・結果と鮮度（fresh / stale / final）をJSONで返し、無報告（reportState: none）・更新途絶・取得失敗（503）を区別できる。作業報告専用の共有シークレットで認証する。",
  },

  {
    name: "/api/zaim/payment/web",
    meta: "POST",
    description:
      "Zaim Web版の入力画面を操作して品目明細を1件登録する。Zaimへ支出を登録する唯一の口（公式API経由の /api/zaim/payment は廃止）。応答まで数十秒かかり、レコードIDは返らない。画面の操作が成立するのはログイン状態のあるworker のホスト（DeskMini／Mac mini）だけなので、VPSのサーバーはそこへ中継する。",
  },
  {
    name: "/api/zaim/payment/web/genre",
    meta: "POST",
    description:
      "Zaim Web版の編集画面を操作して、既存明細（自動連携明細を含む）のカテゴリ・内訳だけを変更する。金額・日付・口座・品目・お店・集計対象外は変えない。開いた明細の日付・金額が本文と一致しなければ何も変えずに止める。応答まで数十秒かかり、渡した moneyId をそのまま返す。画面の操作が成立するのはログイン状態のあるworker のホスト（DeskMini／Mac mini）だけなので、VPSのサーバーはそこへ中継する。",
  },
  {
    name: "/api/zaim/payment/web/memo",
    meta: "POST",
    description:
      "Zaim Web版の編集画面を操作して、既存明細（自動連携明細を含む）のメモだけを書き換える。銀行口座・デビットカードの連携明細はZaimの「置き換え」の対象外なので、代わりに買った物をメモへ直接書く。空文字ならメモを消す。カテゴリ・金額・日付・口座などは変えず、開いた明細の日付・金額が本文と一致しなければ何も変えずに止める。応答まで数十秒かかり、渡した moneyId をそのまま返す。画面の操作が成立するのはログイン状態のあるworker のホスト（DeskMini／Mac mini）だけなので、VPSのサーバーはそこへ中継する。",
  },

  {
    name: "/api/image-mail/send",
    meta: "POST",
    description:
      "Research Deskのサーバーからmultipart/form-dataで届く画像ZIPを、AIDEが保持するGmail資格情報で固定の宛先へ送信する。件名は「[画像] {title}」固定、宛先・BCCも環境変数で固定する。専用の共有シークレットで認証し、idempotencyKeyで二重送信を防ぐ。",
  },
  {
    name: "/api/mail/messages",
    meta: "GET",
    description:
      "Morrow向けのメール一覧（#795）。取得元（Gmail / IMAP。環境で1つ。#782）から1ページ分を返す（view・label・q・page。since で新着だけに絞る）。応答に持ち主のメールアドレスを載せ、ログイン中の人が本人かの照合はMorrow側で行う。専用の共有トークン（AIDE_MAIL_API_TOKEN）で認証する。メール本文はAIDEに保存しない。",
  },
  {
    name: "/api/mail/messages/<id>",
    meta: "GET",
    description: "Morrow向けのメール本文1件（#795）。HTMLは加工せずに返すので、表示側でスクリプトを動かさない枠に閉じ込める。",
  },
  {
    name: "/api/mail/orders",
    meta: "GET",
    description:
      "Asset Manager向けの注文確認メールの読み取り（#1213）。since（日本時間の日付）以降に受信した、Amazonと楽天市場の注文確認メールだけを本文つきで返す。受信トレイから外したものも対象で、ゴミ箱と迷惑メールは読まない。専用の共有トークン（AIDE_ORDER_MAIL_TOKEN）で認証し、本文・件名・差出人はログに出さない。",
  },
  {
    name: "/api/mail/archive",
    meta: "POST",
    description:
      "YoteiFlow専用のアーカイブ口（#942）。タスクを完了したときに元メールを受信トレイから外す。持つ操作はアーカイブだけで、指定された持ち主がメールボックスの持ち主と違えば何も変えずに断る。専用の共有トークン（YOTEIFLOW_MAIL_ARCHIVE_TOKEN）で認証する。",
  },
  {
    name: "/api/mail/actions",
    meta: "POST",
    description:
      "Morrow向けのメール整理（#795）。元に戻せる操作だけ（既読/未読・アーカイブ・受信トレイへ戻す・スター・ラベルの付け外し・ゴミ箱への移動と戻し）。返信・送信・完全削除は持たない。",
  },
  {
    name: "/api/news-mail/send",
    meta: "POST",
    description:
      "Research Deskのサーバーから届く業界ニュース週報（HTMLとテキストの本文）を、画像メールと同じGmail資格情報で固定の宛先へ送信する。宛先・送信元は環境変数で固定し、画像メールとは別の共有シークレットで認証する。",
  },
  {
    name: "/api/text-mail/send",
    meta: "POST",
    description:
      "work-relayのサーバーから届く共有メモ（HTMLとテキストの本文）を、画像メールと同じGmail資格情報で固定の宛先へ送信する。宛先・送信元は環境変数で固定し、他のメール送信口とは別の共有シークレットで認証する。",
  },
];

const ACCESS_LABEL: Record<ToolAccess, string> = {
  read: "読み取り",
  reversible: "取り消せる書き込み",
  irreversible: "取り消せない書き込み",
};
const ACCESS_ORDER: ToolAccess[] = ["read", "reversible", "irreversible"];
/** 分野の宣言が無いツール（テストで止まるので本番には出ない。登録直後の手元で見えるようにしておく）。 */
const UNCLASSIFIED = "未分類";

function toolDetail(name: string, inputSchema: Record<string, unknown>): FeatureDetail {
  return {
    request:
      "POST /mcp\nAuthorization: Bearer <access token>\nContent-Type: application/json\n\n" +
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }, null, 2) +
      "\n\n入力スキーマ:\n" + JSON.stringify(inputSchema, null, 2),
    success: "JSON-RPCのresult.content[0].textに、このツールが返すJSONまたはテキストを返す。内容は上の説明にあるデータに限る。",
    empty: "データが無い・未取得の場合も、ツールごとの状態値を返す。エラーとして再試行する前に、説明にあるempty・configured等の状態を確認する。",
    errors: ["入力が要件を満たさない場合はJSON-RPCのInvalidParamsを返す。", "ツール内の取得・処理が失敗した場合は、resultのisErrorと理由を返す。", "接続・認可に失敗した場合は、MCPのOAuth認証エラーとなる。"],
  };
}

/**
 * MCPツールを分野ごとの節に分ける（#927）。先頭に分野×区分の件数表の節を置く。
 *
 * 札は区分・scope・利用元・旧名の順。利用元は `callers` の `uses` に名前があるアプリで、
 * **実際の呼び出し回数ではない**（回数はアクセス記録が持つ）。
 */
export function buildToolSections(registry: ToolRegistry, callers: readonly Caller[] = CALLERS): FeatureSection[] {
  const oldNames = new Map<string, string[]>();
  for (const [oldName, newName] of registry.aliases()) oldNames.set(newName, [...(oldNames.get(newName) ?? []), oldName]);
  const areas = [...TOOL_AREAS, UNCLASSIFIED];
  const byArea = new Map<string, FeatureItem[]>(areas.map((area) => [area, []]));
  const rows = areas.map((area, index) => ({
    area,
    id: `mcp-area-${index + 1}`,
    counts: { read: 0, reversible: 0, irreversible: 0 } as Record<ToolAccess, number>,
    total: 0,
  }));
  for (const tool of registry.list()) {
    const profile = TOOL_PROFILES[tool.name];
    const area = profile?.area ?? UNCLASSIFIED;
    const access: ToolAccess = profile?.access ?? (tool.annotations?.readOnlyHint ? "read" : "irreversible");
    const scopes = registry.get(tool.name)?.requiredScopes ?? [];
    const tags: FeatureTag[] = [
      { label: ACCESS_LABEL[access], kind: access },
      ...(scopes.length ? scopes.map((scope) => ({ label: scope, kind: "scope" as const })) : [{ label: "scopeなし", kind: "scope" as const }]),
      ...callers.filter((caller) => caller.uses.includes(tool.name)).map((caller) => ({ label: caller.short ?? caller.name, kind: "caller" as const })),
      ...(oldNames.get(tool.name) ?? []).map((oldName) => ({ label: `旧名 ${oldName}`, kind: "alias" as const })),
    ];
    byArea.get(area)!.push({ name: tool.name, description: tool.description, tags, detail: toolDetail(tool.name, tool.inputSchema) });
    const row = rows[areas.indexOf(area)]!;
    row.counts[access] += 1;
    row.total += 1;
  }
  const used = rows.filter((row) => row.total > 0);
  return [
    {
      title: "MCPツール",
      note: "ClaudeアプリなどのLLMクライアントから呼べる機能。横断ビューと、公式MCPが無い領域だけを出している。分野を選ぶとその一覧へ移る。利用元は各アプリが使うと宣言している道具で、呼び出し回数ではない。",
      items: [],
      summary: { rows: used },
      count: registry.list().length,
    },
    ...used.map((row) => ({ title: `MCPツール：${row.area}`, id: row.id, half: true, items: byArea.get(row.area)! })),
  ];
}

export function buildSections(registry: ToolRegistry, callers: readonly Caller[] = CALLERS): FeatureSection[] {
  return [
    ...buildToolSections(registry, callers),
    {
      title: "HTTPエンドポイント",
      note: "MCP・OAuth・worker からの取り込み口・個人アプリ向けの読み取りAPIを1プロセスで提供している。",
      items: ENDPOINTS,
    },
    {
      title: "worker ジョブ",
      note: "重い取得処理は常駐させず、ワンショットで実行してキャッシュへ書く。スケジューリングは cron / systemd timer / PM2 に任せている。",
      items: JOB_CATALOG.map((job) => ({
        name: job.name,
        description: job.description,
        meta: job.interval,
      })),
    },
  ];
}

function defaultHttpDetail(item: FeatureItem): FeatureDetail {
  return {
    request: `${item.meta ?? "GET"} ${item.name}\n認証が必要なAPIは Authorization: Bearer <token> を付けて呼び出す。`,
    success: "200番台の応答で、この項目の説明にあるJSON・画面・静的ファイルを返す。",
    errors: ["401: 認証が必要な経路で、認証情報が無い、または一致しない。", "405: 記載以外のHTTPメソッド。", "5xx: AIDEまたは接続先の設定・処理に失敗。"],
  };
}

function renderDetail(id: string, item: FeatureItem, section: FeatureSection): string {
  const detail = item.detail ?? (section.title === "HTTPエンドポイント" ? defaultHttpDetail(item) : undefined);
  if (!detail) return "";
  const empty = detail.empty ? `<li><b>データなし・未取得</b><span>${escapeHtml(detail.empty)}</span></li>` : "";
  return `<section id="${id}" class="feature-detail" popover="auto" role="dialog" aria-labelledby="${id}-title">
<div class="popover-head"><h2 id="${id}-title">${escapeHtml(item.name)}</h2>${item.meta ? `<span class="popover-meta">${escapeHtml(item.meta)}</span>` : ""}
<button type="button" class="popover-close" popovertarget="${id}" popovertargetaction="hide" aria-label="閉じる">×</button></div>
<p>${renderInlineMarkdown(item.description)}</p>
<h3>リクエスト方法</h3><pre>${escapeHtml(detail.request).replaceAll("**", "&#42;&#42;")}</pre>
<h3>レスポンス</h3><ul class="feature-responses"><li><b>成功</b><span>${escapeHtml(detail.success)}</span></li>${empty}${detail.errors.map((error) => `<li><b>失敗</b><span>${escapeHtml(error)}</span></li>`).join("")}</ul>
</section>`;
}

function renderItem(item: FeatureItem, section: FeatureSection, index: number, details: string[]): string {
  const meta = item.meta ? `<span class="mt">${escapeHtml(item.meta)}</span>` : "";
  const id = `feature-detail-${details.length}`;
  const detail = item.detail ?? (section.title === "HTTPエンドポイント" ? defaultHttpDetail(item) : undefined);
  if (detail) details.push(renderDetail(id, item, section));
  const name = detail
    ? `<button type="button" class="nm feature-trigger" popovertarget="${id}" aria-haspopup="dialog">${escapeHtml(item.name)}</button>`
    : `<span class="nm">${escapeHtml(item.name)}</span>`;
  const tags = item.tags?.length
    ? `<span class="ftags">${item.tags.map((tag) => `<span class="ftag ${tag.kind}">${escapeHtml(tag.label)}</span>`).join("")}</span>`
    : "";
  return `<li data-feature-index="${index}"><span>${name}${meta}</span>${tags}
<span class="ds${item.tags ? " clamp" : ""}">${renderInlineMarkdown(item.description)}</span></li>`;
}

function renderSummary(summary: ToolSummary): string {
  const sum = (pick: (row: ToolSummary["rows"][number]) => number) => summary.rows.reduce((total, row) => total + pick(row), 0);
  const cell = (value: number) => `<td>${value || "–"}</td>`;
  const body = summary.rows
    .map((row) => `<tr><th scope="row"><a href="#${row.id}">${escapeHtml(row.area)}</a></th>${ACCESS_ORDER.map((access) => cell(row.counts[access])).join("")}<td>${row.total}</td></tr>`)
    .join("");
  const foot = `<tr><th scope="row">合計</th>${ACCESS_ORDER.map((access) => cell(sum((row) => row.counts[access]))).join("")}<td>${sum((row) => row.total)}</td></tr>`;
  const legend = ACCESS_ORDER.map((access) => `<span><span class="ftag ${access}">${ACCESS_LABEL[access]}</span>${{ read: "何も変えない", reversible: "対になる道具・相手の画面で戻せる", irreversible: "この経路から戻せない" }[access]}</span>`).join("");
  return `<div class="tool-matrix"><table><thead><tr><th scope="col">分野</th>${ACCESS_ORDER.map((access) => `<th scope="col">${ACCESS_LABEL[access]}</th>`).join("")}<th scope="col">計</th></tr></thead><tbody>${body}</tbody><tfoot>${foot}</tfoot></table></div>
<p class="tag-legend">${legend}<span><span class="ftag scope">scope</span>必要なOAuth scope</span><span><span class="ftag caller">利用元</span>使っているアプリ</span><span><span class="ftag alias">旧名</span>改名前の名前（呼び出しだけ受ける）</span></p>`;
}

function renderSection(section: FeatureSection, details: string[]): string {
  const note = section.note ? `<p class="sub">${escapeHtml(section.note)}</p>` : "";
  if (section.summary) {
    return card({ title: section.title, meta: String(section.count ?? section.items.length), body: `${note}${section.summary.rows.length ? renderSummary(section.summary) : `<p class="sub">（まだありません）</p>`}`, wide: true, id: section.id });
  }
  const items = section.items.length
    ? `<ul class="items">${section.items.map((item, index) => renderItem(item, section, index, details)).join("\n")}</ul>`
    : `<p class="sub">（まだありません）</p>`;
  return card({
    title: section.title,
    meta: String(section.count ?? section.items.length),
    body: `${note}${items}`,
    id: section.id,
    // 節ごとの項目数に差があるため、2列に分けず縦に並べる（MCPツールの分野ごとの節だけは2列）。
    wide: !section.half,
  });
}

/**
 * 節をカードにする。2列にする節（`half`）は続けて段組みの枠へ入れる。グリッドの2列に置くと、
 * 項目数の差（接続2本とお金20本など）で短いカードの下が大きく空くため。
 */
function renderCards(sections: FeatureSection[]): string {
  const details: string[] = [];
  const out: string[] = [];
  let column: string[] = [];
  const flush = () => {
    if (column.length) out.push(`<div class="tool-areas">${column.join("\n")}</div>`);
    column = [];
  };
  for (const section of sections) {
    const html = renderSection(section, details);
    if (section.half) column.push(html);
    else {
      flush();
      out.push(html);
    }
  }
  flush();
  return `${out.join("\n")}</div>${details.join("\n")}`;
}

export interface FeaturesPageOptions {
  /** ヘッダー右端（ログイン中の表示・ログアウト）。 */
  headerAction?: string;
  /** 認証が無効な環境か。無効なら画面の先頭で警告する。 */
  authDisabled?: boolean;
}

/** ページのHTMLを組み立てる純粋関数。テストはここに当てる。 */
export function renderFeaturesPage(
  sections: FeatureSection[],
  baseUrl: string,
  options: FeaturesPageOptions = {},
): string {
  const warning = options.authDisabled
    ? `<p class="notice">認証が無効です（AIDE_AUTH_DISABLED=1）。この画面もMCPも誰でも開けます。</p>`
    : "";
  const body = `<section class="hero">
<div class="hero-top"><h1>機能一覧</h1></div>
<p class="lead">生活情報まわりの共通バックエンド／ハブ。このサーバーで使える機能の一覧です。MCPツール・HTTPエンドポイントを選ぶと、リクエスト方法とレスポンスを確認できます。</p>
${warning}
<dl class="connect">
  <dt>MCP接続先</dt>
  <dd><span class="mono">${escapeHtml(baseUrl)}/mcp</span></dd>
  <dt>接続方法</dt>
  <dd>ClaudeアプリのカスタムコネクタにこのURLを登録します（末尾の <span class="mono">/mcp</span> が要ります）。</dd>
</dl>
</section>
<div class="grid">
${renderCards(sections)}`;

  return renderPage({
    title: "AIDE の機能一覧",
    nav: siteNav("features"),
    headerAction: options.headerAction ?? "",
    body,
    footer: `このページには機能の一覧だけを載せています（実データ・設定値は含みません）。各アプリとのつながりは「アプリ連携」で図にしています。<br>${ATTRIBUTION_HTML}`,
  });
}

export async function handleFeaturesPage(
  req: IncomingMessage,
  res: ServerResponse,
  options: LoginOptions,
): Promise<void> {
  await handleGatedPage(req, res, options, "/features", (session) =>
    renderFeaturesPage(buildSections(options.registry), options.baseUrl, {
      headerAction: accountAction(session, options.authConfig.enabled),
      authDisabled: !options.authConfig.enabled,
    }),
  );
}
