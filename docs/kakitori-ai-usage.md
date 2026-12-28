# kakitori のAI使用量

kakitori（iOS。サーバーを持たない）の使用量をAIDEが預かり、ステータスハブ（status-hub）の
「アプリ別のAI利用」へ返す（#1094。送信側は guchi-apps/kakitori#210、連携先への追加は guchi-apps/status-hub#901）。

URL（本番）: `https://aide.gucchii.com/api/ai-usage/kakitori`

## 送信（kakitori → AIDE）

```
POST /api/ai-usage/kakitori
Authorization: Bearer <送信用トークン>
Content-Type: application/json

{ "records": [
  { "date": "2026-11-10", "model": "claude-example-1", "calls": 3, "inputTokens": 1200, "outputTokens": 340 }
] }
```

- `date` は端末の現地日付（`yyyy-MM-dd`。西暦・グレゴリオ暦で作る）
- `calls`・`inputTokens`・`outputTokens` は**その日のそのモデルの累計**（差分ではない）。同じ `date`・`model` は
  上書きするので、再送しても二重に数えない
- **送る端末は1台が前提。** 端末を区別する項目が無いので、同じトークンを2台で使うと、同じ `date`・`model` は
  後から送った端末の累計で上書きされる（kakitori は iPhone 専用。端末の識別子は受け取らない）
- `model` はモデルID（英数字と `. _ : -`、100文字まで）
- 上の項目以外（文・端末の識別子など）を含む本文は、全体を400で断る
- 1回に500件・64KBまで。過去の日をまとめて送ってよい。60日より古い日は200で受けるが残らない

| 応答 | 意味 |
| --- | --- |
| 200 `{"ok":true,"received":n}` | 受け取った |
| 400 | 形・値が不正（`reason` に理由。日本の今日より2日以上先の日付も含む） |
| 401 | トークンが違う |
| 413 / 415 | 本文が大きすぎる / JSONではない |
| 429 | 認証の失敗が続いたため一時的に拒否（`Retry-After`） |
| 503 | AIDE側のトークン未設定、または保存に失敗。後で再送する |

## 読み取り（status-hub → AIDE）

`GET /api/ai-usage/kakitori` に `Authorization: Bearer <OPS_API_TOKEN>`。応答は
status-hub の `src/lib/ai-app-usage/parse.ts` の形で、`label` は「文の整形」、キャッシュのトークンは0。
7日以内の記録が無ければ `{"features":[]}`。

記録が日単位なので、`last24h` は日本時間の当日分、`last7d` は当日を含む7日分の近似。

status-hub が同じVPSから読むときのURLは `http://127.0.0.1:3114/api/ai-usage/kakitori`。

## 送信用トークンの発行と受け渡し

- 名前は `AIDE_KAKITORI_USAGE_TOKEN`。正は1Password `op://apps/aide/kakitori-usage-token`
  （ランダム生成。GitHub secretへ同期し、デプロイで本番の `.env` へ入る）
- kakitori へは、本人が iPhone の1Passwordアプリでその項目をコピーし、アプリの入力欄へ貼る。
  アプリは端末のKeychainに保存し、ソース・ビルド設定には含めない
- このトークンでできるのは使用量の書き込みだけ。`OPS_API_TOKEN` など他のキーは端末に置かない
- 漏れた場合は1Passwordの値を作り直し、GitHubへ同期して再デプロイし、端末へ貼り直す

## 保存

`data/kakitori-ai-usage.json`（0600・gitignore済み）。日付・モデルID・回数・トークン数だけを60日分持つ。
