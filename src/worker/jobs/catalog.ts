/**
 * worker ジョブのメタデータ。
 *
 * 実行本体（runner）を import していないのが要点。ジョブ名と説明だけを知りたい側
 * （機能一覧ページ）がここを読んでも、Zaim巡回まわりのモジュールを一切読み込まない。
 * runner との対応付けは `src/worker/run.ts` が持ち、網羅性は `JobName` の型で担保する。
 */
export interface JobInfo {
  name: string;
  /** 何をするジョブか。 */
  description: string;
  /** 想定する実行間隔。スケジューリング自体は外（cron / systemd timer / PM2）に任せている。 */
  interval: string;
  /**
   * 最後の成功からこれ以上経っていたら「動いていない」とみなす分数。
   *
   * 実行間隔の文字列（`interval`）は人向けの表示で、機械が読める形になっていない。
   * 動作状況（`/api/status`）が鮮度を判定するために、間隔そのものではなく
   * **見逃してよい遅れを含めた猶予**をここに持たせている。
   */
  staleAfterMinutes: number;
}

export const JOB_CATALOG = [
  {
    name: "self-update",
    description:
      "worker のホスト（DeskMini／Mac mini）の aide チェックアウトを origin/develop にfast-forwardし、依存変更時だけ再導入する。" +
      "develop 以外に置き去りでも、取り込み済みなら develop へ戻して続ける。" +
      "更新後はsystemd unitを反映し、Zaim Web版の受け口を再起動する。",
    interval: "1時間ごと",
    // 毎時なので、3回ぶん飛んだら気づけるように180分。
    staleAfterMinutes: 180,
  },
  {
    name: "zaim-refresh",
    description:
      "Zaimの連携口座を一括更新する（「データを更新する」を押す）。押すまで各金融機関から" +
      "再取得されないため、これを先に走らせないと巡回しても古い残高が記録される。" +
      "反映まで5〜15分、遅い口座では約35分かかるので、巡回の60分前に置く。",
    interval: "1日2回（9:30 / 21:30 JST）",
    // 12時間おきなので、1回飛んだ時点で気づけるよう12時間＋実行のずれと再試行のぶんを見て18時間（zaim の巡回2つも同じ）。
    staleAfterMinutes: 18 * 60,
  },
  {
    name: "zaim-sync",
    description:
      "Zaimを巡回して残高・保有銘柄を取得し、キャッシュを更新する。Playwrightを使うため重い。" +
      "その日の最終データを確定させるため、zaim-refresh の完了を見込んだ時刻に置く。" +
      "その日の最後の1回（22:30）では、当日の更新が入らなかった連携口座も判定して通知する。",
    interval: "1日2回（10:30 / 22:30 JST）",
    staleAfterMinutes: 18 * 60,
  },
  {
    name: "zaim-keep-alive",
    description:
      "Zaimのセッションを延長するだけの軽量ジョブ。認証Cookieは約2時間で失効し、" +
      "アクセスのたびにその時点から延長されるため、間隔を失効時間より短く保つ。" +
      "一時的な失敗は再試行し、失効を検知したときは資格情報があれば自動で再ログインする。",
    interval: "30分ごと",
    // 30分間隔なので、2回ぶん飛んだら気づけるように90分。
    staleAfterMinutes: 90,
  },
  {
    name: "zaim-money-sync",
    description:
      "Zaim Web版の家計簿明細一覧（当月＋先月ぶん、JST）を巡回し、キャッシュを更新する。公式APIが返さない" +
      "自動連携明細（スマートレシート等）もこの経路なら読める。Playwrightを使うため重い。",
    interval: "1日2回（10:30 / 22:30 JST）",
    staleAfterMinutes: 18 * 60,
  },
  {
    name: "weather-sync",
    description:
      "Open-Meteo から今日・明日の天気・最高／最低気温・降水確率を取得し、キャッシュを更新する。" +
      "取得自体は軽いが、無料枠に利用回数の条件があるため呼ばれるたびに外部へ出さず、" +
      "毎時ここで取っておく。朝のブリーフィングが読む。",
    interval: "1時間ごと",
    // 毎時なので、3回ぶん飛んだら気づけるように180分。
    staleAfterMinutes: 180,
  },
  {
    name: "claude-sessions-sync",
    description:
      "worker のホスト（DeskMini／Mac mini）で動いている Claude Code のセッションを集めてキャッシュを更新する。" +
      "台帳（~/.claude/sessions）はworker のホスト（DeskMini／Mac mini）のファイルにしか無く、VPSのMCPサーバーからは" +
      "呼ばれたときに読めないため、ここで定期的に送っておく。" +
      "リモートコントロールのURLを返すツール（list_claude_sessions）が読む。",
    interval: "2分ごと",
    // 2分間隔なので、5回ぶん飛んだら気づけるように10分。
    // セッションの一覧は数分古いだけで「いま動いているもの」として使えなくなるため、
    // 他のジョブより猶予を短く取っている。
    staleAfterMinutes: 10,
  },
  {
    name: "gmail-watch",
    description:
      "メインのGmailの受信トレイへ users.watch をかけ直し、新着をPub/Subのトピックへ通知させる" +
      "（Morrowの「必要なメールのお知らせ」を受信から数秒で判定するため。#829）。watchの期限は7日なので" +
      "毎日かけ直す。トピック名（AIDE_GMAIL_WATCH_TOPIC）が未設定なら何もしない。" +
      "Gmailの資格情報（AIDE_GMAIL_CLIENT_ID・AIDE_GMAIL_CLIENT_SECRET・AIDE_GMAIL_INBOX_REFRESH_TOKEN）が" +
      "worker のホスト（DeskMini／Mac mini）の .env に要る。",
    interval: "1日1回（04:00 JST）",
    // 24時間ごとで期限は7日。2回ぶん飛んでも切れないが、気づけるように36時間。
    staleAfterMinutes: 36 * 60,
  },
  {
    name: "mf-sync",
    description:
      "マネーフォワード MEの残高・保有銘柄・ポイント・負債・口座の最終更新と、当月と前月の明細を読み、キャッシュを更新する。" +
      "手でログインした状態が置かれたホストだけがアクセスする。遮断・CAPTCHA・ログイン切れを検知したら、" +
      "ログイン状態が置き直されるまで停止する。",
    interval: "1日2回（10:10 / 22:10 JST）",
    staleAfterMinutes: 18 * 60,
  },
  {
    name: "etc-sync",
    description:
      "ETC利用照会サービスへログインし、利用区間付きの明細をCSVで読んでキャッシュを更新する。" +
      "認証情報のファイルが置かれたホスト（DeskMini）だけがアクセスする。ログインの失敗・遮断・CAPTCHA・" +
      "画面やCSVの変化を検知したら、認証情報のファイルが保存し直されるまで停止する。",
    interval: "1日1回（11:40 JST）",
    // 1日1回なので、1回飛んだら気づけるように36時間（ビューの「古い」の基準と同じ）。
    staleAfterMinutes: 36 * 60,
  },
] as const satisfies readonly JobInfo[];

export type JobName = (typeof JOB_CATALOG)[number]["name"];

/**
 * 廃止したジョブ名。ホストの `.env` やタイマーには廃止後も名前が残りうるため、
 * 打ち間違いとは区別して、エラーにせず読み飛ばす（#1148）。
 */
export const RETIRED_JOBS: ReadonlySet<string> = new Set([
  "printer-watch", // #1118
]);
