/** AMS Lite のスロット1つぶん（sekiso `src/lib/printer/state.ts`）。 */
export interface SekisoPrinterAmsSlot {
  slot?: number | null;
  /** 空きスロットか（材料が読めない）。 */
  empty?: boolean | null;
  /** 材料の種類（PLA・PETG など）。 */
  material?: string | null;
  /** 色（`#RRGGBB`）。 */
  color?: string | null;
  /** 残量（%）。読めないスロットは null（0 を「残量0%」として返さない）。 */
  remainPercent?: number | null;
}

/** AMS Lite の1台ぶん。 */
export interface SekisoPrinterAmsUnit {
  id?: number | null;
  slots?: SekisoPrinterAmsSlot[] | null;
}

/** HMS（プリンターのヘルス通知）の1件。 */
export interface SekisoPrinterHms {
  /** `HMS_0300_0100_0001_0007` の形。 */
  code?: string | null;
  /** `fatal` / `serious` / `common` / `info`。 */
  severity?: string | null;
}

/**
 * 3Dプリンター（Bambu Lab A1 mini）1台の正規化済みの状態。sekiso `src/lib/printer/state.ts` の
 * `buildSnapshot()` が組み立てる形（項目名はクラシオの `bambu.build_snapshot()` と同じ）。値はどれも欠けうる。
 *
 * **接続情報（ホスト・シリアル番号・アクセスコード）はここに宣言しない。** 宣言していない項目は
 * 正規化の段階で捨てるため、sekiso が誤って返しても AIDE の応答・ログ・通知には出ない。
 */
export interface SekisoPrinter {
  /**
   * 印刷状態。sekiso が `gcode_state` から `idle`・`preparing`・`printing`・`paused`・
   * `finished`・`failed`・`unknown` へ読み替え済み。
   */
  state?: string | null;
  /** Bambu の `gcode_state` そのもの（`RUNNING` など）。 */
  rawState?: string | null;
  job?: {
    name?: string | null;
    progressPercent?: number | null;
    layer?: number | null;
    totalLayers?: number | null;
    /** 準備・印刷中・一時停止のときだけ入る。 */
    remainingMinutes?: number | null;
    /** 終了予測時刻（ISO8601）。プリンターからの最後の受信時刻＋残り時間。 */
    estimatedFinishAt?: string | null;
  } | null;
  nozzle?: { temperature?: number | null; target?: number | null } | null;
  bed?: { temperature?: number | null; target?: number | null } | null;
  /** 印刷速度モード。`mode` は `silent` / `standard` / `sport` / `ludicrous`。 */
  speed?: { level?: number | null; mode?: string | null } | null;
  ams?: {
    connected?: boolean | null;
    units?: SekisoPrinterAmsUnit[] | null;
  } | null;
  errors?: {
    /** `print_error` が 0 でないとき。`code` は `0300_4001` の形。 */
    printError?: { code?: string | null } | null;
    hms?: SekisoPrinterHms[] | null;
  } | null;
}

/**
 * `GET /api/internal/printer` のレスポンス（sekiso `buildReadResponse()`）。
 *
 * **現在値（`printer`）は `connection` が `online` のときだけ入り、それ以外は null。**
 * 最後に受け取った値は `lastKnown` へ分かれる。`lastKnown` は現在の値ではない。
 */
export interface SekisoPrinterSnapshot {
  /** sekiso が応答を組み立てた時刻（ISO8601）。 */
  fetchedAt?: string;
  /** 収集が止まったとみなす秒数（sekiso の `STALE_SECONDS`）。 */
  staleThresholdSeconds?: number;
  /** 収集から一度でも届いているか。false なら以下はすべて空。 */
  configured?: boolean;
  /**
   * - `no_data`: 収集が一度も届いていない
   * - `collector_stale`: 収集からの受信が `staleThresholdSeconds` を超えて途絶えている
   * - `printer_offline`: 収集は生きているが、プリンターに繋がっていない（電源断など）
   * - `online`: プリンターに繋がっている
   */
  connection?: string;
  /** `connection === "online"`。 */
  online?: boolean;
  /** 収集からの受信が途絶えているか。 */
  stale?: boolean;
  /** 収集から最後に受信した時刻（ISO8601）。収集は変化が無くても毎分送ってくる。 */
  lastUpdateAt?: string | null;
  ageSeconds?: number | null;
  /** プリンターから最後にメッセージを受けた時刻（ISO8601）。値はこの時点のもの。 */
  lastMessageAt?: string | null;
  messageAgeSeconds?: number | null;
  /** 現在値。`online` のときだけ入る。 */
  printer?: SekisoPrinter | null;
  /** 最後に受け取った値。`online` でないときだけ入る。**現在の値ではない。** */
  lastKnown?: SekisoPrinter | null;
}

/** 取得できなかった理由。落ちたこと自体が状態なので、握りつぶさず返す。 */
export interface SekisoFailure {
  source: string;
  /** 失敗の理由。**URL・ヘッダ・トークンは載せない**（HTTPステータスと例外名まで）。 */
  reason: string;
}
