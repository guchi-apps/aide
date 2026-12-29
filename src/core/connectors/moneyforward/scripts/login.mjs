// 手でログインし、ログイン状態を所有者だけが読めるファイルへ保存する。
// **画面のある端末で実行する。** 自動ログインはしない（IDやパスワードを扱わない）。
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { createInterface } from "node:readline/promises"
import { loadPlaywright } from "../../zaim/scripts/playwright-loader.mjs"
import { resolveMfStatePath } from "./paths.mjs"

const out = resolveMfStatePath()
const { chromium } = await loadPlaywright()
const browser = await chromium.launch({ headless: false })
const rl = createInterface({ input: process.stdin, output: process.stdout })
try {
    const context = await browser.newContext({ locale: "ja-JP" })
    const page = await context.newPage()
    await page.goto("https://moneyforward.com/sign_in")
    await rl.question("メールアドレスでログインして、MEの画面が出たらEnter: ")
    await mkdir(dirname(out), { recursive: true, mode: 0o700 })
    await writeFile(out, "", { mode: 0o600 })
    await chmod(out, 0o600)
    await writeFile(out, JSON.stringify(await context.storageState()))
    console.log(`保存しました: ${out}`)
} finally {
    rl.close()
    await browser.close()
}
