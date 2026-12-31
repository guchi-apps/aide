# ChatGPTのスケジュールからAIDEへ登録する

ChatGPTのスケジュールが接続済みアプリから情報を集め、AIDEのMCPツール経由で各アプリへ登録する。
AIDEはGmail・カレンダーの取得を担当せず、選別・要約済みの内容を受け取る。

> **ツール名は #927 で改名した**（`aide_research_desk_import_weekly_report` →
> `import_weekly_industry_report` など）。旧名でも呼び出しは通るが、一覧には新しい名前しか出ない。
> スケジュールの指示文に旧名を書いている場合は新しい名前へ直し、コネクタを再接続して一覧を取り直す。

ChatGPT側のMCP接続には既存AIDEの公開URL末尾 `/mcp` を指定する。設定変更後はメタデータ更新または再接続が
必要になる場合がある。スケジュール実行時の承認有無はChatGPT側の仕様に依存するため、実測結果を記録する。

---

## 請求メールの取り込み（import_payment）

ChatGPT定期タスクは、Gmailから抽出した明細を `import_payment` でAsset Managerへ送る。
カード明細はZaim経由で家計簿に継続して入るため、メールの取り込みには次の線引きを置く（#764）。

- **取り込む**: サービス提供元の請求書・領収書・購入確認・購入履歴など、品目や用途が分かるもの
  （例: ChatGPTのサブスクの請求、ゲームの課金・購入履歴）
- **取り込まない**: クレジットカード会社・デビットカード・銀行・決済サービスからの利用通知や
  引き落としのお知らせ（例: 「三井住友カード ご利用のお知らせ」）。同じカード会社のカードを2枚持つと
  どちらか分からず、同じ支払いがカード明細として必ず入るため、重複の確認が増えるだけになる

**確認待ちで止める指定と品目ごとの明細（#832。Asset Manager側は asset-manager#1216）。**

- `review: true`: 分類・信頼度によらず確認待ちで作り、確定も家計簿への登録もしない。`place`・`amount` は省略できる。
  利用者がAsset Managerのレシート編集画面（`/receipts/<receiptId>`）で直してから確定する流れに使う（morrow#781）
- `items: [{ name, amount, quantity? }]`（1〜100件）: 品目ごとの行が作られる。`name`・`amount` は省略でき、`amount` は品目の合計になる。
  合計が `amount` と合わないときは、Asset Managerが断らず確認待ちに倒す
- `receiptId` は Asset Manager の応答をそのまま返す（`duplicate` でも含まれる）
- **リリース順**: 旧版のAsset Managerは `review` を無視して自動登録に進みうるので、asset-manager#1216 の本番反映後に本番へ出す

**1通に複数の支払明細があるとき（#1191）。**

- 別々の請求の明細が複数あるときだけ `lineKey`（`^[A-Za-z0-9:._-]{1,64}$`。例: `JPY:590:1`）を付け、明細ごとに呼ぶ。
  同じ `gmailMessageId` でも `lineKey` が違えば別の支出になる。省けば今までどおりの重複判定になる
- 1つの支払いの品目を分けるだけなら `items` を使う。合計額で取り込み済みのメールには付けない（二重の支出になる）
- **リリース順**: 重複判定をするのはAsset Manager側なので、受け側の対応が本番へ出た後に本番へ出す

**結果が分からないとき（#1000）。** タイムアウト・切断・503以外の5xxなどは `status: unknown`・`applied: null` を返す。
取り込めている可能性があるので失敗と決めつけず、同じ `gmailMessageId`（`lineKey` を付けた場合は同じ `lineKey` も）で再送する
（取り込み済みなら `duplicate`）。

ツールの `description` にも同じ線引きを書いている。定期タスクのプロンプト側にも同じ線引きを入れる
（ユーザー自身がChatGPTの画面で直す）。

---

# ChatGPTのスケジュールからResearch Deskへ週報を登録する

登録簿にある各事業の業界情報は、ChatGPTの定期タスクが**毎日20:00（Asia/Tokyo）**に直近7日分を
検索・選定・要約し、AIDE経由でResearch Deskへ登録する（#211 / #226 / guchi-apps/research-desk#31 /
guchi-apps/research-desk#43）。**週へ集約するのはResearch Desk側**（日曜始まり）で、AIDEは1回の
呼び出しを中継するだけ。

**Research Deskの独立MCPへ直接繋がない。** 静的Bearer認証の独立MCPはChatGPT側の認証運用と合わず、
アプリごとに接続を増やすより、既に接続・認証済みのAIDEを共通窓口にするほうが既存のAsset Manager連携と
揃う。ChatGPTはAIDEの接続認証だけを使い、Research Desk側の認証情報には触れない。

```
ChatGPT定期タスク → AIDE（import_weekly_industry_report）
                  → Research Desk（POST /api/internal/weekly-report）→ DB
```

## AIDE側の設定

サーバーの `.env` に次の3つを設定する。値はIssue、ログ、MCPの引数や応答へ記録しない。

| 設定 | 内容 |
| --- | --- |
| `AIDE_RESEARCH_DESK_URL` | Research Deskの公開URL（例: `https://research.gucchii.com`） |
| `AIDE_RESEARCH_DESK_TOKEN` | Research Desk側の `INTERNAL_API_KEY` と同じサーバー間Bearerシークレット |
| `AIDE_RESEARCH_DESK_BUSINESSES` | 対象の事業。`ID=表示名;ID=表示名` の形式（例: `SAMPLE_A=サンプル事業A;SAMPLE_B=サンプル事業B`） |

いずれかが未設定、またはURLが `http` / `https` でない場合、ツールは外部へ送信せず未設定結果を返す。

## 入力と制限

`import_weekly_industry_report` の引数は `executedAt`、`targetFrom`、`targetTo`、`articles`。
日時はISO 8601形式で指定する。記事は**1回あたり全体で1〜15件、1事業あたり5件まで**（#226・#744。
全体は6件→10件→15件と広げた。**以前の件数の呼び出しはそのまま通る**）。

記事の必須項目は `business`（指定できる値は `AIDE_RESEARCH_DESK_BUSINESSES` に登録した `ID`）、`informationType`、
`title`、`url`、`sourceName`。任意で `publisher`、`isPrimarySource`、`publishedAt`、`occurredAt`、
`summary`、`content`、`implications`（今後の企画・検討への示唆）、`importance`、`targetCompany`、
`targetProduct`、`extractedMetrics`、`keywords`、`tags`、`periodScope`（`IN_SCOPE` /
`PAST_30_DAYS_SUPPLEMENT`）を渡せる。

## 対象の事業を増やす（#314）

対象の事業は環境変数 `AIDE_RESEARCH_DESK_BUSINESSES` に `ID=表示名` を `;` で区切って登録する。
`business` の検証・事業ごとの件数上限・ツールの `enum` と説明文はすべてここから作られるため、
**AIDE側で直すのはこの値だけ**（コードの変更は要らない）。`ID` は英大文字で始まる英大文字・数字・`_`、
表示名に `;`・`"`・`\` は使えない。このリポジトリは公開なので、実際の事業名はコード・テスト・
文書に書かず、例は架空のものにする（#1190）。本番の値は 1Password の
`op://apps/aide/research-desk-businesses` を正として GitHub の secret へ同期し、次のデプロイで反映される。

**ただし、AIDEへ足す前に Research Desk 側が `main` で同じ `id` を受けられる状態になっている**
必要がある。あちらは事業を事業マスタと `/api/internal/weekly-report` の
検証で持っており（画面・週あたりの保持上限・解析の関連性判定も事業ごとに分かれている）、知らない
`id` は400で弾く。AIDEだけ先に本番へ出すと、**AIDEの検証は通るのに本番でだけ失敗する**。
リリースは **Research Desk（`main`）→ AIDE（`main`）** の順にする。
連携先の対応状況は、Issueの状態ではなく `git show origin/main:` で実物を確かめる。

**どの事業を集めるかは、AIDEの登録簿ではなく ChatGPT 定期タスクの指示文で決まる。** 登録簿へ足しても
指示文を変えない限り新事業の記事は集まらないため、事業を足すときは次の順で進める。

1. Research Desk 側で新事業を受けられるようにし、`main` へ出す（別リポジトリ・別Issue）
2. `AIDE_RESEARCH_DESK_BUSINESSES` に1件足して同期し、本番へデプロイする
3. **ChatGPT定期タスクの指示文を更新する（ユーザー自身の手作業）**。下の「指示例」の事業名と、
   事業ごと・全体の件数配分を新しい事業に合わせる
4. 下の「手動確認」で、新事業の記事が登録され `businessCounts` に出ることを確かめる

**全体の上限（15件）は事業を増やしても広がらない。** Research Desk 側にも同じ定数があるため、
事業が4つ以上になると1事業あたりに割ける件数は全体15件の内訳になる。広げるときは、次の段落のとおり
両方を揃える。

**件数の上限はAIDEとResearch Deskの両方に、それぞれ独立した定数として書かれている**
（AIDE側は `src/core/connectors/research-desk/index.ts` の `MAX_ARTICLES` /
`MAX_ARTICLES_PER_BUSINESS`、Research Desk側は `src/app/api/internal/weekly-report/route.ts` の
`ARTICLE_LIMIT` / `ARTICLE_LIMIT_PER_BUSINESS`）。**片方だけ広げると、AIDEの検証は通るのに
Research Deskが400で弾く**という形で失敗する。上限を動かすときは必ず両方を揃える。

`extractedMetrics` は主要数値を項目名と値で持つオブジェクト（例: `{"導入件数": 12, "利用者数": 480}`）。
**30項目・JSONにして2000文字まで**で、AIDEが見るのは入れ物の形と大きさだけ。要約や本文の置き場に
しない（`summary` / `content` がある）。

**重複判定・同一イベントの統合更新・実行履歴・冪等性はResearch Desk側が持つ。** AIDEは入力の形だけを
検証し、応答をそのまま返す（件数や `status` を読み替えない）。URLが違っても発表主体
（`publisher` / `targetCompany`）・対象製品（`targetProduct`）・発表日（`occurredAt` / `publishedAt`）・
`informationType`・`extractedMetrics` から同一の発表と判定されたものは、新規作成されず既存記事へ
統合・上書き更新される。**統合させたい記事ほどこれらを埋める。**

応答で1件ごとの結末が分かる。

| 項目 | 意味 |
| --- | --- |
| `insertedCount` | 新規に追加された |
| `mergedCount` | 別URLの同一発表として既存記事へ統合・上書きされた（記事は増えない） |
| `duplicateCount` | 同一URL、または内容に変化が無く何もしなかった |
| `excludedCount` | 週あたりの保持上限を超え、取り込まれなかった・既存記事と入れ替えられた |

このほか `status`・`runId`・`failedCount`・`businessCounts`（新規＋統合更新の事業別内訳）・
`duplicateBusinessCounts`・`errors` が返る。**AIDEが必須として見るのは `runId` と `status` だけ**なので、
Research Desk側で項目が増えてもそのまま届く。

登録できなかった場合は `ok: false` と日本語の `reason` を返す。入力の誤りは `INVALID_REQUEST`、
接続・認証・Research Desk側のエラーは `FAILED`。**HTTPの応答本文は理由文へ混ぜない**（認証情報や
取得データが漏れる経路になるため）。

## ChatGPT定期タスクの指示例

（`<事業の一覧>` は、`AIDE_RESEARCH_DESK_BUSINESSES` に登録した表示名に置き換える。事業を増やしたときは件数配分も書き換える）

「<事業の一覧>の業界情報を直近7日から探し、事業ごとに5件まで（合計15件まで）選ぶ。7日で
足りなければ30日まで広げ、その記事の `periodScope` を `PAST_30_DAYS_SUPPLEMENT` にする。各記事に
タイトル・URL・情報源・発表元（`publisher`）・対象製品（`targetProduct`）・発表日（`occurredAt`）・
要約・今後の企画への示唆・重要度・キーワードを付け、件数や金額などの数字が分かるものは
`extractedMetrics` に入れる。`import_weekly_industry_report` を1回だけ呼ぶ。」

## 手動確認

1. 通常のChatGPTチャットから記事1件を登録し、Research Deskの週間画面に出ることを確認する。
2. 同じ内容をもう一度送り、`insertedCount` が増えず `duplicateCount` が増えることを確認する。
3. 同じ発表を**別のURL**で、`publisher` と `targetProduct` を揃えて送り、`mergedCount` が増えて
   画面の記事が増えないことを確認する。
4. 複数の事業を混ぜて送り、`businessCounts` が分かれて返り、画面でも分かれて見えることを確認する。

---

# ChatGPT・ClaudeからIssueDeckへ画像をアップロードする

ChatGPTで生成した画像などを、IssueDeckの画像置き場へ保存してIssue本文で参照する（#449）。

```
ChatGPT / Claude → AIDE（upload_issue_image）→ IssueDeck（POST /api/issues/images）
```

## AIDE側の設定

| 設定 | 内容 |
| --- | --- |
| `AIDE_ISSUE_DECK_URL` | IssueDeckの**公開URL（https）**（GitHubのvariable）。返す画像URLの元になるため内部アドレスにしない |
| `AIDE_ISSUE_DECK_UPLOAD_TOKEN` | IssueDeck側の画像アップロード用シークレットと同じ値（GitHubのsecret。1Password: `op://apps/aide/issue-deck-upload-token`） |

どちらかが未設定なら、ツールは送信せず `not_configured` を返す。

## 使い方

`upload_issue_image` に `dataBase64`（画像のbase64）と `mimeType` を渡すと、`url`（と貼り付け用の
`markdown`）が返る。そのURLを `create_issue` の本文へ `![説明](URL)` として書けばIssueに画像が載る。
送る前に確かめたいときは `dryRun: true`（検査だけ行い、アップロードしない）。

## リリース順（重要）

IssueDeck側が、`POST /api/issues/images` でこのシークレットのBearer認証を受け付ける版を `main` へ
出してから、AIDEを出す。先にAIDEだけ出すと、ツールは `HTTP 401` を返す。
IssueDeckの画像の配信（GET）は認証が要り、URLだけでは他人に読まれない。

---

# 書き込みに要る権限（scope）

書き込みの道具は、接続に用途ごとのscopeが無いと断られる（#1155）。読み取りだけの接続には要らない。

| 使う道具 | 要るscope |
| --- | --- |
| `import_payment` | `money:write` |
| `import_weekly_industry_report` | `research:write` |
| `upload_issue_image` / `create_issue` | `dev:write` |

ほかの道具のscopeは、READMEの「書き込み・操作の権限」にある。まとめた権限 `assistant` を持つ接続は、上のすべてを使える。

定期タスクを動かす前に、同じ接続で `get_connection_permissions` を呼び、使うscopeの `checks` が `true` かを確かめる。
`false` なら繋ぎ直して、もう一度確かめる。AIDEは、認可の要求でクライアントが指定したscopeだけを付けるため、
**scopeを指定せずに認可するクライアントは、繋ぎ直すだけではscopeが付かない**。その場合は、クライアントの
接続設定で `assistant`（または上の個別のscope）を要求するようにする。
