// ETC利用照会サービスへログインし、明細のCSVから使う列だけをJSONで標準出力へ出す（#1206）。
// ログインの送信は1回だけ。ブラウザの偽装はしない。CSVは保存しない。
// 押すのは「ログイン」「明細CSV」「ログアウト」だけで、登録内容の変更にあたる画面は開かない。
import { readFile } from "node:fs/promises"
import { loadPlaywright } from "../../zaim/scripts/playwright-loader.mjs"
import { readEtcCredentials } from "./credentials.mjs"
import { decodeCsv, parseCsv, pickUsageRows } from "./csv.mjs"
import { STOP_MARKER } from "./stop.mjs"

const START_URL = process.env.ETC_MEISAI_START_URL ?? "https://www.etc-meisai.jp/"
/** 画面と画面の間を空ける時間。 */
const PAUSE_MS = Number(process.env.ETC_MEISAI_PAUSE_MS ?? 2000)
const WAIT_MS = Number(process.env.ETC_MEISAI_WAIT_MS ?? 45_000)

const passwordField = (page) => page.locator('input[name="risPassword"]')
/** 文字がリンクの中の別の要素に入っていても見つかるよう、リンク全体の文字で比べる。 */
const csvLink = (page) => page.locator("a").filter({ hasText: /^\s*明細CSV\s*$/ })
const logoutLink = (page) => page.locator("a").filter({ hasText: /^\s*ログアウト\s*$/ })

/** 再試行してはいけない状態。人が解除するまで次のアクセスをしない。 */
class Stop extends Error {}

const trustedHost = new URL(START_URL).hostname.replace(/^www\d*\./, "")
function isTrusted(url) {
    const { hostname, protocol } = new URL(url)
    return protocol === new URL(START_URL).protocol && (hostname === trustedHost || hostname.endsWith(`.${trustedHost}`))
}

async function main() {
    const credentials = await readEtcCredentials()
    const { chromium } = await loadPlaywright()
    const browser = await chromium.launch({ headless: true })
    try {
        const context = await browser.newContext({ locale: "ja-JP", timezoneId: "Asia/Tokyo", acceptDownloads: true })
        let blockedStatus = null
        let serverError = null
        let dialogAllowed = false
        let unexpectedDialog = false
        let onDownload
        const downloaded = new Promise((resolve) => (onDownload = resolve))
        // 別の窓で開いたりダウンロードが始まったりしても拾えるよう、全部の窓を見る
        context.on("page", (page) => {
            page.on("download", onDownload)
            page.on("dialog", (dialog) => {
                if (dialogAllowed) return void dialog.accept().catch(() => {})
                unexpectedDialog = true
                dialog.dismiss().catch(() => {})
            })
            page.on("response", (response) => {
                if (!response.request().isNavigationRequest()) return
                const status = response.status()
                if (status === 403 || status === 429) blockedStatus = status
                else if (status >= 500) serverError = status
            })
        })

        const assertAllowed = async () => {
            if (blockedStatus !== null) throw new Stop(`HTTP ${blockedStatus} で遮断されました`)
            if (unexpectedDialog) throw new Stop("想定していない確認の表示が出ました")
            for (const page of context.pages()) {
                const captcha = page.locator('iframe[src*="recaptcha/api2/bframe"], iframe[src*="hcaptcha"]')
                if ((await captcha.count().catch(() => 0)) > 0) throw new Stop("CAPTCHAが表示されました")
            }
        }

        /** 部品が見えるまで待つ。見えなければ null。 */
        const waitForVisible = async (locate) => {
            const deadline = Date.now() + WAIT_MS
            while (Date.now() < deadline) {
                await assertAllowed()
                if (serverError !== null) return null
                for (const page of context.pages().toReversed()) {
                    const found = locate(page).first()
                    if (await found.isVisible().catch(() => false)) return { page, found }
                }
                await new Promise((resolve) => setTimeout(resolve, 250))
            }
            return null
        }

        const top = await context.newPage()
        const response = await top.goto(START_URL, { waitUntil: "load", timeout: 60_000 })
        await assertAllowed()
        if (response?.status() !== 200) throw new Error(`公開ページを開けませんでした (HTTP ${response?.status()})`)
        const entry = top.getByRole("link", { name: "ログイン", exact: true }).first()
        if ((await entry.count()) === 0) throw new Stop("公開ページにログインのリンクがありません")
        await top.waitForTimeout(PAUSE_MS)
        await entry.click({ timeout: 30_000 })

        const form = await waitForVisible(passwordField)
        // ログインを送る前のサーバーエラーは一時的なものとして、次の回に任せる
        if (!form && serverError !== null) throw new Error(`ログイン画面を開けませんでした (HTTP ${serverError})`)
        if (!form || !isTrusted(form.page.url())) throw new Stop("ログイン画面が想定と違います")
        const user = form.page.locator('input[name="risLoginId"]')
        const submit = form.page.locator('input[type="button"][value="ログイン"]')
        if ((await user.count()) !== 1 || (await submit.count()) !== 1) throw new Stop("ログイン画面が想定と違います")

        // ここから先は、原因が何であっても止める（ログインを送り直さないため）
        try {
            await user.fill(credentials.user)
            await form.found.fill(credentials.password)
            await form.page.waitForTimeout(PAUSE_MS)
            await submit.click({ timeout: 30_000 })

            const list = await waitForVisible(csvLink)
            if (!list) {
                const stillLogin = await passwordField(form.page).first().isVisible().catch(() => false)
                throw new Stop(stillLogin ? "ログインできませんでした" : "ログイン後の画面に明細CSVの出力がありません")
            }
            await list.page.waitForTimeout(PAUSE_MS)
            await assertAllowed()
            // 「全ての明細を対象に発行/出力します」の確認が出る
            dialogAllowed = true
            await list.found.click({ timeout: 30_000 })
            let timer
            const timeout = new Promise((resolve) => (timer = setTimeout(resolve, WAIT_MS, null)))
            const download = await Promise.race([downloaded, timeout])
            clearTimeout(timer)
            await assertAllowed()
            if (!download) throw new Stop("明細CSVを出力できませんでした")

            let rows
            try {
                rows = pickUsageRows(parseCsv(decodeCsv(await readFile(await download.path())).text))
            } catch {
                // 例外の文面に明細の中身を混ぜない
                throw new Stop("明細CSVを読めませんでした（列か文字コードが変わった可能性があります）")
            }
            await download.delete()

            const logout = logoutLink(list.page).first()
            try {
                await logout.click({ timeout: 5_000 })
                await list.page.waitForTimeout(PAUSE_MS)
            } catch {
                // 明細は取れているので、ログアウトできなくても失敗にしない
            }
            process.stdout.write(JSON.stringify(rows))
        } catch (error) {
            if (error instanceof Stop) throw error
            throw new Stop("ログインの途中で画面を操作できませんでした")
        }
    } finally {
        await browser.close()
    }
}

try {
    await main()
} catch (error) {
    // 2行目以降には操作の詳細（入力した値）が載りうるので出さない
    const line = String(error.message).split("\n")[0]
    console.error(error instanceof Stop ? `${STOP_MARKER} ${line}` : `Error: ${line}`)
    process.exitCode = 1
}
