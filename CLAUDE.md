# aide — エージェント向けガイド

生活情報まわりの共通バックエンド／ハブ。責務・レイヤー分け（Core と MCP層の境界）・設計の背景は
[README.md](./README.md) を参照する。**設計判断の正本は Notion 側**で、READMEはコードを読むうえで
必要な範囲だけを持つ。ここにはエージェント（Claude Code）が守る運用ルールと、READMEに書かれていない
判断基準だけを書く。

**GitHub Actions 上での無人実行は、このリポジトリをチェックアウトしたワークツリーしか参照できない。**
ローカル実行ではユーザー個人環境のグローバルルール（`~/.claude/CLAUDE.md`）も読み込まれるが、
無人実行では読み込まれない。したがって無人実行でも守られる必要があるルールは、このファイルに
明文化しておく必要がある。

## 検証コマンド

**このリポジトリには `lint` も `build` も無い。** Node 24 が型ストリッピングで `.ts` を直接実行するため
ビルド工程そのものが存在せず、CI（`.github/workflows/ci.yml`）も下記の2つだけを実行している。
**存在しないコマンドを探さず、下記を使うこと。**

| 目的 | コマンド |
|---|---|
| 型チェック | `npm run typecheck` |
| テスト | `npm test`（`node --test "src/**/*.test.ts"`） |

どちらもラッパーを通さず、`.env` も要求しないため無人実行から使える。

**Node 24 以上が要る**（`package.json` の `engines` が `>=24`）。それより下では型注釈付きの `.ts` を
そのまま実行できず、`npm run dev`・`npm start` が起動しない。

**`npm run dev` は `.env` に `AIDE_AUTH_PASSWORD` が無いと起動しない。** worktreeへコピーされる
`.env` にはこの値が入っておらず、`loadAuthConfig`（`src/auth/config.ts`）が起動時に例外を投げて
落ちる。**シークレットを`.env`へ書き足さず**、画面やMCPを手元で確かめるときは認証を明示的に
切って起動する（#211）。

```bash
AIDE_AUTH_DISABLED=1 PORT=19211 node --env-file-if-exists=.env src/server.ts
```

`/mcp` は Bearer 認証の後ろにあるため、`AIDE_AUTH_DISABLED=1` を付けないと `tools/list` も
`tools/call` も401で終わり、ツールの動作を確かめられない。

**手元で起動したサーバーへMCPを呼ぶと、worktreeの `data/mcp-access.json` にアクセスの記録が残り、
そのあとの `npm test` で `transport.test.ts` の「MCPのやり取りの記録」が落ちる**（#927で実際に起きた）。
確かめ終えたら、自分の呼び出しで作られたこのファイルを消してからテストを流す。

**型ストリッピングは「型注釈を消すだけ」で、実行時に別のコードを生む構文は使えない。**
`tsc --noEmit` は通るのに実行時だけ `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` で落ちるため、
型チェックだけでは気づけない。該当するのは constructor 引数への修飾子（parameter property。
`constructor(readonly x: string)`）・`enum`・`namespace`・実装付き `declare` など。
フィールドは明示的に宣言する。

**`src/core/connectors/zaim/scripts/*.mjs` の一部は、対になる手書きの `*.d.mts` で型を持つ**
（例: `receipt-form.mjs` と `receipt-form.d.mts`）。`allowJs` を有効にしていないため、`.ts` から
`.mjs` をimportしたとき、TypeScriptは対になる `.d.mts` があればそれだけを型情報として使い、
`.mjs` の実装は一切読まない。**`.mjs` へ関数を追加してもエクスポート漏れには気づけず**、対の
`.d.mts` に宣言を足し忘れると `tsc --noEmit` が「そんなエクスポートは無い」（類似名への
サジェスト付き）とだけ報告する。実装を疑って探し回っても見つからないので、まず対の `.d.mts`
の有無を確認する。

`dependencies` は `imapflow`（メール画面のIMAP取得元。#782で承認のうえ追加）だけで、`devDependencies` は
`typescript` と `@types/node` の2つだけ。**実行時依存は増やさない方針**（`imapflow` は例外として承認済み）なので、
依存を足す判断は下記「依存関係の追加」に従う。

## DeskMiniの本体チェックアウト（`~/apps/aide`）で作業しない

**DeskMiniの `/home/guchi/apps/aide` は本番の巡回・受け口が動いている実体で、`aide-self-update` が毎時
`origin/develop` へ追従させている。** ここでブランチを切り替えたりコミットしたりせず、作業は必ず
`~/apps/aide-worktrees/issue-<番号>` などの git worktree で行う。

self-update は、`develop` 以外に置き去りにされたチェックアウトでも、クリーンかつ `origin/develop` に
取り込み済みなら自動で `develop` へ戻す（#807）。**未取り込みのコミットを本体チェックアウトに残すと
自動では戻らず、毎時の更新が止まり続ける**（status-hub#648 では約20時間止まった）。誤って本体で
作業してしまったら、コミットをworktreeのブランチへ移してから本体を `develop` へ戻す。

## iOSアプリ（`ios/`）とのつなぎ目

**`ios/` は AIDE を `WKWebView` で開く殻**（旧 `guchi-apps/aide-ios`。#525 で統合）。subpc には Xcode が無いので、
Swift の変更はビルドを確かめられないまま渡る。作業ルール・Xcodeで確認が要る項目は `ios/CLAUDE.md`、
入れ直し手順は `ios/README.md` が正。

- **`npm run typecheck`・`npm test` は `ios/` を見ない。** iOS の照合は `node ios/scripts/check-consistency.mjs`・
  `bash ios/scripts/check-swift-imports.sh`・`node --test ios/scripts/*.test.mjs`（CIの `ci.yml` が毎回実行）
- **`MARKETING_VERSION` は package.json の version と常に一致させる。** 手で書き換えず、リリースのバンプPRが
  `ios/scripts/sync-version.mjs` で同期する（`release-flow-version.yml` の `bump-command`。消さない）
- ログインの戻り先（`src/web/app-auth.ts` の `APP_CALLBACK_URL`）を変えるときは、Swift の `callbackScheme`・
  `AIDEios-Info.plist` も同時に直す（`check-consistency.mjs` が照合する）

## マルチエージェント運用

**Issueの計画・実装はホスト上のセッションで行い、GitHub Actions では行わない。** `@claude` コメントから
実装を起こす `claude-issue-dispatch.yml` は、呼び先が共有ワークフローから廃止されたため削除した
（issue-deck#4680・#978。呼び先は `workflows/v53` 以降に無いので、戻さない）。

GitHub Actions に残るのはPRレビュー・CI修復・コンフリクト解消・進捗同期・リリース・デプロイなど。
ワークフローの実体は `guchi-apps/issue-deck` にあり、このリポジトリの `.github/workflows/` には
`uses:` で参照する薄い caller だけを置いている（`@workflows/v64`）。

develop向けPRが `develop` とコンフリクトした場合は、`claude-conflict-resolve.yml`（caller）が
無人でClaude Codeによる解消を試みる。人が `@claude コンフリクトを解消して` と依頼する必要はない。

**caller の `uses:` のタグと `prompts-ref` は必ず同じ値にする。** 参照タグを上げるときは
`.github/workflows/` 配下の caller をまとめて更新し、この節の記述も合わせて直す。

設計・運用の詳細は issue-deck 側を参照する。

- 進捗管理の設計: [progress-status-architecture.md](https://github.com/guchi-apps/issue-deck/blob/main/docs/progress-status-architecture.md)
- Actionsでの実装の廃止: [actions-implementation-retirement.md](https://github.com/guchi-apps/issue-deck/blob/main/docs/actions-implementation-retirement.md)
- 自動修復の挙動: [multi-agent/auto-repair.md](https://github.com/guchi-apps/issue-deck/blob/main/docs/multi-agent/auto-repair.md)

### IssueやPRの本文をプログラムで読むときは `gh api` を使う

**`gh issue view --comments` と `gh pr view --json body` はこのリポジトリで落ちる**（#215）。
Projects (classic) の廃止で `GraphQL: ... (repository.issue.projectCards)` だけが返り、本文は
1行も出ない。パイプの先で「本文が空」として扱うと黙って壊れるので、REST版に置き換える。

```bash
gh api repos/guchi-apps/aide/issues/<番号>/comments --jq '.[] | .body'
gh api repos/guchi-apps/aide/pulls/<番号> --jq .body
gh api repos/guchi-apps/aide/pulls/<番号> --method PATCH -F body=@body.md
```

人が読むだけなら `gh issue view <番号> --json title,body,labels,comments` も通る
（フィールドを明示すれば `projectCards` を引かない）。

### 連携先リポジトリの対応状況は、Issueの状態ではなくブランチの実物で確かめる

AIDEは asset-manager など他リポジトリのAPIを呼ぶため、「相手側が対応済みか」を前提にした変更を
入れることがある。**その判定にIssueのopen/closedを使わない。** issue-deckの運用では
`develop` へマージ済みでもIssueはopenのまま（Statusが`Develop`）なので、openを見て「未対応」と
判断すると誤る。逆に、対応が`develop`止まりで**本番（`main`）へは出ていない**こともある。

```bash
cd ~/apps/<相手リポジトリ> && git fetch origin develop main -q
git show origin/develop:<相手のファイル> | grep -n <確かめたい実装>
git show origin/main:<相手のファイル>    | grep -n <確かめたい実装>
```

`main` に入っていない機能に依存する変更をAIDEだけ先に本番へ出すと、本番でだけ失敗する
（#236では、時刻付き `date` を送ると asset-manager の `main` が400を返す状態だった）。
その場合は**リリース順**をPR本文の「注意点」とIssueコメントに明記する。

### リリース・デプロイ通知

`ci.yml`・`deploy.yml`（`notify`＝デプロイ、`notify-release`＝リリース）・`ios-testflight.yml` が
`.github/scripts/discord-notify.sh` を呼ぶ。Signaly は廃止済みで、宛先は repo secret
`AIDE_DISCORD_WEBHOOK_URL`（worker と同じWebhook）の1つだけ。**送るのは失敗だけ**で、成功・キャンセルは
送らない（#710）。スクリプトは送信に失敗しても0で終わり `::warning::` を残すので、通知ステップに
`continue-on-error` は付けない。

**`NOTIFY_KIND: リリース` の行を消さない。** issue-deck の共有ファイル配布
（`propagate-shared-files.sh`）はこの行をアンカーにして通知まわりの追記を各リポジトリへ配るため、
行が無いリポジトリには以後の更新が黙って届かない。実際に aide だけリリース通知のジョブが無く、
リリースがどのチャンネルにも通知されない状態が続いていた（#184）。

### 本番デプロイ（app-deploy-gate）

`deploy.yml` の `deploy` ジョブは、VPSのgate（`/usr/local/sbin/app-deploy-gate`。guchi-apps/vps#275）へ
**アプリ専用の鍵（`SSH_PRIVATE_KEY`＝`op://apps/aide/deploy-ssh-key`）**で `upload`・`env`・`deploy` の
3語だけを送る（#662）。gateのアプリ名は `aide`（置き場 `/home/github-user/apps/aide`、pm2 のプロセス名 `aide`）で、
VPSの `authorized_keys` の `command=` が固定する。旧配布物の削除・展開・`.env` 更新・`npm ci --omit=dev`・
`pm2 delete/start/save`（`deploy/ecosystem.config.cjs`）・`/api/app-version` の `sha` と `APP_COMMIT_SHA` の
照合はgateが行う。`TARGET_DIR` はgateが置き場を固定するため使わない。

- **配布物（tar）には `package-lock.json` を含める。** 実行時依存（`dependencies`。現在は `imapflow`）はgateの
  `npm ci --omit=dev` が本番へ入れる。外すとgateは
  インストールを飛ばす
- **gateの外の処理は動かない。** SSH先で任意のコマンドは実行できない（以前の deploy.yml にあった
  Node 24 未満で止める確認も無くなった。古いNodeでは起動に失敗し、gateの稼働版の照合で落ちる）
- 本番へ渡す値を足すときは README「環境変数の配線」の5か所に通す（`src/deploy-env-wiring.test.ts` が検査する）

### ブランチ

- 機能開発: `develop`（**デフォルトブランチ**）
- 安定版 / 本番デプロイ: `main`（マージ時に GitHub Actions が VPS へデプロイ）

Issue専用ブランチは `develop` から作成し、ブランチ名は **`issue-<Issue番号>`** とする（例: `issue-11`）。
ワークフローはブランチ名から対象Issueを特定するため、**この命名規約に従わないブランチはすべて対象外**になる。

デフォルトブランチは `develop` から変えない。`issues`・`workflow_run`・`schedule` などのイベントは
デフォルトブランチのワークフロー定義で動くため、`main` にすると `develop` で直した内容が反映されない。

### Issueの進捗

**進捗は GitHub Projects の Status で管理する。進捗ラベルは存在しない**
（issue-deck#1010 / #991 Phase 5 で `01.wip`〜`09.main` を廃止した）。

1. `Ready` — 未着手
2. `Planning` — 計画検討中（`21.plan-required` 選択時のみ経由）
3. `Implementation` — 実装中
4. `Develop PR` — developへPR作成・マージ中
5. `Develop` — developへマージ完了（main未反映）
6. `Release` — mainへPR作成・マージ中
7. `Done` — mainへマージ完了。この時点でissueをcloseする

**`gh issue edit` で進捗を進めることはできない。** Status を書けるのは issue-deck だけで、
ワークフローは進捗報告API（`POST /api/progress`）へ報告する。ブランチのpush・PR作成・PRマージを
トリガーに自動で遷移するため、エージェントが自分で進捗を動かす必要はない。

### 条件を表すラベル（進捗とは別軸）

Status = 今どこにいるか、Label = どんな性質・条件があるか、という役割分担にしている。

| ラベル | 意味 |
|---|---|
| `00.check-user` | ユーザーの確認・指示が必要。どの段階でも併用する |
| `00.qa-answered` | 質問への回答のみ完了（`00.check-user` と常に併用） |
| `11.local` | ローカル（VSCode等）で対応中。付いている間は無人実行を起動しない |
| `21.plan-required` | 実装前に計画を提示し承認を得る |
| `22.merge-confirm-required` | 内容によらず、developへのマージ前に必ず `00.check-user` を付ける |
| `23.preview-required` | PR作成前に開発サーバーでの画面確認を必須にする |
| `24.screenshot-required` | PR作成前にスクリーンショット取得を必須にする |
| `71.manual-step` | エージェントが代行できないユーザー自身の手作業 |

### 自動マージ不可カテゴリ

以下に該当する変更で、`00.check-user` を付けてユーザーの確認を待つのは **`develop` → `main` のマージ**。
**`develop`向けPRでは、該当することだけを理由に `00.check-user` を付けない**（セッションが自分で付けない）。
`claude-review-develop.yml` は `merge-policy` を指定せず既定の `relaxed` で、カテゴリだけでは自動マージを
止めない。変更は `develop` → `main` であらためて人の確認を通る。

- 認証・認可（`src/auth/`）
- **外部サービスの認証情報を扱う経路**（Zaim の storage state、各コネクタの資格情報）
- 本番環境の設定（`deploy/`）
- GitHub Actionsやデプロイ設定（`.github/workflows/**`）
- Secretsや環境変数（`.env*`）
- 課金・決済
- **依存関係の追加**（依存ゼロを保つ方針そのものの変更にあたるため、更新規模によらず対象）

`develop`向けPRでも、次の場合は止まる。

- CIが失敗した、または自動レビューが直すべき問題を指摘した・失敗した
- 対応Issueに `22.merge-confirm-required` が付いている
- `.github/workflows/**` の変更で自動レビューが走らなかった（内容を人が確認してからマージする）
- `.shared-context/` が混入している

作業前にユーザーへ相談する決まり（下記「依存関係の追加」など）は、上の扱いによらず適用する。

### 実装エージェントの禁止事項

- `main` / `develop` への直接コミット・push
- 他Issueのブランチの編集
- 担当Issue以外の実装（別件を新規Issueとして起票するのはよい）
- 不要なforce push
- 自分が作成したPull Requestの自己マージ
- **外部サービスへの実アクセス**（Zaim へのログイン・巡回など。storage state はCookieそのものであり、
  無人実行から触らない）
- **Zaim へ実際に明細を登録すること**（`POST /api/zaim/payment/web` ・
  `scripts/web-payment.mjs`）。**この経路は削除を持たない**ので、間違って作った明細は人が
  Zaim の画面から手で消すことになる。画面の当て方を確かめる必要があるときは、送信を行わない
  `ZAIM_WEB_PAYMENT_DRY_RUN=1` を必ず付ける（#214）
- **Zaim の既存明細のカテゴリを実際に変更すること**（`POST /api/zaim/payment/web/genre` ・
  `scripts/edit-genre.mjs`）。**この経路は変更前の値を覚えておらず元に戻せない**ので、
  画面の当て方を確かめる必要があるときは、保存を行わない `ZAIM_WEB_GENRE_EDIT_DRY_RUN=1`
  を必ず付ける（#273）
- **Zaim の既存明細のメモを実際に書き換えること**（`POST /api/zaim/payment/web/memo` ・
  `scripts/edit-memo.mjs`）。**この経路は書き換え前のメモを覚えておらず元に戻せない**ので、
  画面の当て方を確かめる必要があるときは、保存を行わない `ZAIM_WEB_MEMO_EDIT_DRY_RUN=1`
  を必ず付ける（#354）
- **DeskMiniで動いている受け口（`aide-zaim-web.service` / `npm run zaim-web-server`）を止める・
  再起動すること**（#215）。VPSからのZaim登録がその間ずっと届かなくなる。手元で挙動を
  確かめるときは `AIDE_ZAIM_WEB_PORT` を空きポートにして別に起動する

### コミット・PR・コメントの書き方

- コミットメッセージ・PRタイトル・PR本文・issueコメントは**日本語**で書く
- コミットの author は `Claude Code <claude-code@example.com>` にする
- `develop` 宛のPR本文には、対応Issue・実装内容・テスト内容・確認方法・注意点を記載する。
  developマージ時点ではissueをcloseしない運用のため、`closes #番号` / `fixes #番号` は使わず
  `#番号` のみ記載する

### 依存関係の追加

**このリポジトリは実行時依存を最小に保っている**（現在は `imapflow` のみ。#782）。 新しい依存関係を追加する前には、必ずユーザーに
確認を取る。無人実行では確認相手がいないため、追加が必要だと判断した場合は追加せずに作業を止め、
`00.check-user` を付与したうえでなぜ必要かをIssueコメントで相談する。

### シークレットの扱い

APIキー・トークン・パスワード等の実シークレットをコミットしない。コミットしてよいのは値を空にした
サンプル（`.env.example`）と、1Passwordの `op://vault/item/field` 形式の参照だけを書いたテンプレートに
限る。実値は `.gitignore` 済みの `.env*` と1Password側、およびGitHubのsecret/variableにのみ置く。

**`data/` には Zaim のログイン状態（Cookieそのもの）が入っている。** `.gitignore` 済み。
**その中身を読み書きする変更や、ログ・Issueコメントへ内容を出す変更は行わない。**
`data/` 配下にはこのほかにOAuthの状態（`data/auth/`）とMCPアクセスの記録（`data/mcp-access.json`）も
置くが、**ここへ新しいファイルを足すときは「シークレットも取得したデータ本体も書かない」ことを
確かめる**（記録に残してよい粒度の判断は README「MCPへのアクセスの記録」に例がある）。

**実行時の1Password呼び出しは行わない**（issue-deck#1307）。GitHub Actions は GitHubの
secret/variable から値を取得する。
