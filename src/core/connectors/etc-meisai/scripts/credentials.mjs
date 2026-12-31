import { readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { resolve } from "node:path"

/** 認証情報の置き場。リポジトリの外に置き、ほかのジョブの環境変数には載せない。 */
export function resolveEtcCredentialsPath() {
    return resolve(process.env.ETC_MEISAI_CREDENTIALS_PATH || resolve(homedir(), ".config/aide/etc-meisai.env"))
}

/** 認証情報を読む。**値を例外・ログへ出さない。** */
export async function readEtcCredentials(path = resolveEtcCredentialsPath()) {
    if (((await stat(path)).mode & 0o077) !== 0) {
        throw new Error("認証情報のファイルを本人だけが読める権限（600）にしてください")
    }
    const values = new Map()
    for (const line of (await readFile(path, "utf8")).split(/\r?\n/)) {
        const at = line.indexOf("=")
        // 記号を含むパスワードをそのまま書けるよう、引用符やコメントの解釈はしない
        if (at > 0) values.set(line.slice(0, at).trim(), line.slice(at + 1))
    }
    const user = values.get("ETC_MEISAI_USER")?.trim()
    const password = values.get("ETC_MEISAI_PASSWORD")
    if (!user || !password) throw new Error("認証情報のファイルに ETC_MEISAI_USER と ETC_MEISAI_PASSWORD が必要です")
    return { user, password }
}
