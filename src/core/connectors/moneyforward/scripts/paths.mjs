import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..")

/**
 * ログイン状態の置き場。**中身はCookieそのもの**なので、所有者だけが読める権限にし、
 * ログや応答へ内容を出さない。`data/` は `.gitignore` 済み。
 */
export function resolveMfStatePath() {
    const configured = process.env.MF_STORAGE_STATE_PATH
    return configured ? resolve(configured) : resolve(REPO_ROOT, "data/mf/storage-state.json")
}
