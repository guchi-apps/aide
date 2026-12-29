# 各アプリの目録と取得の契約（aide#1023）

AIDEの汎用の読み取り道具 `list_data_sources`・`query_data` が中継する、**アプリ側の口の契約**。
アプリはこの形の目録APIと取得APIを持てば、AIDEのコードを変えずにチャット（Morrow・Claude）から
情報を引けるようになる。接続先の追加はAIDE側の設定（宛先と認証）を足すだけで済む。

最初の接続先は car-care（guchi-apps/car-care#368）。ほかのアプリへの展開と、対象外にしたアプリの理由は
末尾の「展開の状況」（aide#1024）にある。

## 方針

- **読み取り専用。** 書き込みはこの経路に載せない（確認や二重実行の防止が道具ごとに違うため、専用の道具のまま）
- **アプリが明示的に選んだ項目だけを出す。** 表の全列を返さない。認証用のテーブル・外部サービスの接続情報・
  トークンは目録に載せない
- **AIDEは中継だけ。** データの写しを持たず、AIの判断もしない。目録はAIDEのメモリに60秒だけ覚える
  （アプリの定義であり、利用者のデータではない）
- **敏感な情報（メール・位置・給与など、本人確認や個別の承認を要するもの）を出すアプリは接続しない。**
  この経路のscope `data:read` はまとめた権限 `assistant` に含まれるため、接続先に足したアプリは
  認可済みの接続（Morrowなど）から確認なしで読めるようになる。そうした情報は専用の道具と個別のscopeにする
- **金融の情報は集計だけを出す**（aide#1024で利用者が判断）。資産ごとの残高・評価額、積立の状況、目標配分は
  出してよい。個々の取引の明細（いつ・何に・いくら）は出さない。給与は上のとおり接続しない
- **どの利用者のデータを返すかはアプリが決める。** AIDEは利用者を指定しない（個人用アプリの持ち主の
  データを返す想定。アプリ側の設定で対象の利用者を固定する）

## 認証

AIDEは両方のAPIへ `Authorization: Bearer <トークン>` と `Accept: application/json` を付ける。

- トークンはアプリごとに1つ。値は **issue-deck の共有トークンAPI** に置き、AIDEは実行時にそこから引く
  （`src/core/connectors/issue-deck/shared-tokens.ts`）。リポジトリ・Issue・ログには書かない
- アプリは一致しないトークンに `401` を返す。AIDEは `401` を受けると手元の値を捨てて、次回は引き直す

## 目録: `GET /api/aide-data/catalog`

```json
{
  "version": 1,
  "sources": [
    {
      "name": "vehicles",
      "description": "登録している車両。車検期限を確かめるときに使う",
      "params": [
        { "name": "active", "type": "boolean", "description": "true なら使用中の車両だけ", "required": false }
      ],
      "fields": [
        { "name": "name", "description": "車両名" },
        { "name": "inspectionExpiry", "description": "車検の期限（YYYY-MM-DD）" }
      ]
    }
  ]
}
```

| 項目 | 決まり |
|---|---|
| `version` | `1` 固定。形を変えるときは数を上げる（AIDEは知らない版を「契約の形でない」として扱う） |
| `sources[].name` | 情報の名前。英小文字・数字・`-`・`_`（64文字まで）。アプリ内で重複しない |
| `sources[].description` | チャットのAIが「何の情報で、いつ使うか」を判断する説明。日本語でよい |
| `params[]` | 指定できる条件。無ければ空配列 |
| `params[].type` | `string`・`number`・`boolean`・`date`（`YYYY-MM-DD` の文字列）のいずれか |
| `params[].required` | 省略時は `false` |
| `params[].enum` | 任意。値を列挙できる条件はここに並べる（AIDEはこれ以外の値を断る） |
| `fields[]` | 返る項目。**ここに無い項目は、取得の応答に入っていてもAIDEが落とす**。1つ以上 |

## 取得: `POST /api/aide-data/query`

AIDEが送る本文:

```json
{ "source": "vehicles", "params": { "active": true }, "limit": 20 }
```

- `params` は目録の条件と照らし済み（目録に無い条件・型違い・必須の欠け・`enum` 外の値は、AIDEが
  アプリへ送る前に断る）。アプリ側でも検証して、合わなければ `400` を返す
- `limit` は1〜50（既定20）。アプリは `limit` 件までを返す

アプリが返す本文:

```json
{ "items": [{ "name": "ミニバン", "inspectionExpiry": "2027-05-01" }], "hasMore": false }
```

- `items` は必ず配列。**該当なしは `200` と `items: []`**（エラーにしない。AIDEは失敗と0件を区別して伝える）
- `hasMore` は `limit` で切った続きがあれば `true`
- 並び順は情報ごとにアプリが決め、`description` に書く（例: 新しい順）
- 目録に無い `source` は `404`、条件の誤りは `400`、内部の失敗は `5xx`

## AIDE側の扱い

| 状況 | `query_data` の応答 |
|---|---|
| 取得できた（0件を含む） | `isError: false`・`{ ok: true, app, source, count, items, hasMore }` |
| AIDEの設定が無い・トークンを引けない | `isError: true`・`kind: "not_configured"` |
| 接続されていないアプリ | `kind: "unknown_app"` |
| 目録に無い情報 | `kind: "unknown_source"` |
| 目録に無い条件・型違い・`limit` の範囲外 | `kind: "invalid_params"` |
| アプリが `401`/`403` | `kind: "unauthorized"` |
| アプリがその他の非2xx・接続できない | `kind: "upstream_error"` |
| 8秒以内に応答が無い | `kind: "timeout"` |
| 目録・取得結果が契約の形でない | `kind: "bad_response"` |

- 応答の `items` はJSONにして約2万文字までに切る（先頭から収まる分だけ。切ったら `hasMore: true` と `note`）
- 失敗の理由にはアプリのURLや応答本文を載せない

## AIDE側の設定

環境変数 `AIDE_DATA_APPS` に、`名前|起点URL|共有トークン名` をカンマで並べる（GitHubのrepo variable。
秘密ではない。配線は README「環境変数の配線」）。

```text
car-care|https://car.example.com|CAR_CARE_AIDE_DATA_TOKEN
```

- 名前は `query_data` の `app` に指定する値。英小文字・数字・`-`・`_`
- 形の崩れた行は捨てる（1件の書き損じで他のアプリを止めない）
- アプリを足すときは、①アプリ側にこの契約のAPIを実装、②共有トークンを発行してアプリとAIDEが同じ名前で引く、
  ③`AIDE_DATA_APPS` へ1行足す、の3つで済み、AIDEのコードは変えない

## 新しいアプリで実装するときの確認

- 認証なし・違うトークンで両方のAPIが `401` になる
- 取得の応答に、目録の `fields` に無い項目が入らない（アプリ側のテストで固定する）
- 該当なしが `200` と `items: []` になる
- テーブルごとの公開可否の宣言と、その照合テストがある（次節）

## テーブルごとの公開可否の宣言（必須。aide#1024）

目録は「選んだ項目だけを出す」許可リストなので、**テーブルを足しても目録は勝手には増えない**。
足したデータを出し忘れたことにも、出してはいけない情報を混ぜたことにも、誰も気づけない。そこで、
目録を持つアプリは**全テーブルについて「目録へ出す」か「出さない（理由付き）」かを宣言し、宣言の無い
テーブルがあるとテストが落ちる**ようにする。テーブルを自動で全部出すための仕組みではない。

宣言の形（アプリの言語で書く。例はTypeScript）:

```ts
// テーブル名 → 出す情報名の一覧、または出さない理由
export const TABLE_EXPOSURE = {
  Vehicle: { expose: ["vehicles"] },
  MaintenanceLog: { expose: ["maintenance_logs", "maintenance_schedule"] },
  Account: { hidden: "認証の資格情報" },
  KakeiboSetting: { hidden: "家計簿連携の設定。生活情報ではない" },
} as const;
```

照合テストが確かめること:

- **DBの全テーブルが宣言にある**（足したテーブルの宣言漏れで落ちる）。テーブルの一覧はスキーマの正本から
  取る。Prismaなら `prisma/schema.prisma` の `model` 、SQLAlchemyならモデルの `metadata.tables`
- **宣言にあるテーブルがDBに実在する**（消したテーブルの宣言が残らない）
- **`expose` に挙げた情報名が目録の `sources[].name` に実在し**、目録の情報はどれかのテーブルから
  `expose` されている
- `hidden` の理由が空でない

**データを増やすPRでは、同じPRで宣言と目録を更新する**（共有の開発ルールにも置く。docs#341）。
照合テストはCIで必ず走らせる（`npm test` 等がCIに無いアプリは、CIへ足すところまでが実装の範囲）。

## 展開の状況（aide#1024）

試行（car-care#368・morrow#1600）の評価では、変更前に答えられなかった車の質問へ目録→取得で正しく答え、
所要時間は約25秒から12〜16秒に縮んだ。取得に失敗した回も「記録が無い」と答えなかった。形は変えずに広げる。

| アプリ | 判断 | 出す情報・理由 |
|---|---|---|
| car-care | 接続済み | 車両・整備記録・次回整備・給油記録。宣言と照合テスト、CIでのテスト実行を足す（car-care#373） |
| asset-manager | 対象 | 資産ごとの残高・評価額、積立の状況、目標配分、指数（集計だけ。取引の明細・レシート・Zaim連携の設定・運用の記録は出さない。asset-manager#1968） |
| sekiso | 接続済み | フィラメント（スプール）の在庫と残量（`filament_spools`）。プリンターのいまの状態は専用の `get_printer_status` で返す（#1112） |
| kurashio（myroom） | 対象 | 部屋のセンサーの履歴、エアコンの運転の履歴、日別の電力、照明の履歴。現在値・操作・請求・時間別電力の専用の道具は残す（kurashio#920）。クラシオに残る `filament_spools` は消すまで古い値なので使わず、sekiso を読む（#1112） |
| dayspan（koyomio） | 対象外 | 予定・タスクの本体はGoogleカレンダーとNotionにあり、専用の道具（予定・タスク・旅行・活動・作業記録）が揃っている。DBに残るのは設定と資格情報だけ |

- **既存の専用の道具は置き換えない。** 書き込み・機器の操作・現在値・取込を持ち、確認や二重実行の防止が道具ごとに
  違うため。asset-managerの金融の道具（aide#1020。残高などの要約）も残し、目録は要約では引けない中身を補う
- 一覧に無いアプリは、データを足すときに上の判断基準（生活情報として聞く価値があるか・専用の道具で足りているか・
  敏感な情報か）で決める。接続するなら、この契約のAPIと宣言を実装し `AIDE_DATA_APPS` へ1行足す
