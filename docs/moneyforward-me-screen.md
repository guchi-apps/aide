# マネーフォワード MEの画面の構造

`src/core/connectors/moneyforward/` を直すときに要る、実画面でしか分からないこと（#1160 で確認）。
画面が変われば合わなくなる。

## グループの選択

- `form#js-form-change-group`（`POST /groups/change_group`、`authenticity_token` 付き）の
  `select#group_id_hash`。値 `0` が「グループ選択なし」（全口座）。選び直すと 302 で戻る
- `/accounts`・`/bs/portfolio`・`/bs/liability`・`/cf` の4画面すべてに出る
- **グループを選ぶと4画面とも絞り込まれる。** 選択はサーバー側に保存され、別の接続にも効く
  （そのため巡回は元の選択を `data/mf/pending-group` に控えてから切り替える）
- グループ選択中は、`/cf` の口座欄の補足表示（`data-original-title`）で、グループ外の相手に
  「(他グループ)」が付く

## `/bs/portfolio` の区画

| 区画の ID | 分類 | 表のクラス | 保有金融機関の列 |
|---|---|---|---|
| `portfolio_det_depo` | 預金・現金 | `table-depo` | あり |
| `portfolio_det_eq` | 株式(現物) | `table-eq` | あり |
| `portfolio_det_mf` | 投資信託 | `table-mf` | あり |
| `portfolio_det_crpt` | 暗号資産 | `table-depo`（預金と同じ形） | あり |
| `portfolio_det_pns` | 年金 | `table-pns` | **なし** |
| `portfolio_det_po` | ポイント | `table-pns`（年金と同じ） | あり |

**分類は持っている資産で増える。** 知らない分類が増えると、資産の内訳との照合で残高の取得が失敗する
（債券・保険などの表は未確認）。
