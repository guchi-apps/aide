/**
 * 続けてアクセスしてはいけない状態の判定。**当てはまったら再試行せず、ログイン状態が
 * 置き直されるまでMEへ触らない**（`../fetch.ts`）。
 */
export const STOP_MARKER = "MF_STOP:"
/** 取得は成功したが知らせておくことがある行の印。 */
export const WARN_MARKER = "MF_WARN:"

/** 止める理由を返す。当てはまらなければ null。 */
export function detectStop({ status, path, expectedPath, captcha }) {
    if (status === 403 || status === 429) return `HTTP ${status} で遮断されました`
    if (captcha) return "CAPTCHAが表示されました"
    // 別のパスへ飛ばされたら、ログイン画面（別ドメインの id.moneyforward.com を含む）とみなす
    if (status === 200 && path !== expectedPath) return "ログインが切れています"
    return null
}
