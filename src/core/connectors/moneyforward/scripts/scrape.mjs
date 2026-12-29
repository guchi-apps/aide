// マネーフォワード MEの残高・明細を読み、生の文字列をJSONで標準出力へ出す。
// 画面の操作は「前月へ」「翌月へ」だけで、口座の更新ボタンは押さない。ブラウザの偽装はしない。
import { chmod, rename, stat, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { loadPlaywright } from "../../zaim/scripts/playwright-loader.mjs"
import {
    extractAccounts,
    extractAssetBreakdown,
    extractCashflow,
    extractTables,
    hasLiabilitySection,
} from "./extract.mjs"
import { resolveMfStatePath } from "./paths.mjs"
import { jstToday, moveToCurrentPeriod } from "./period.mjs"
import { detectStop, STOP_MARKER } from "./stop.mjs"

const BASE = process.env.MF_BASE_URL ?? "https://moneyforward.com"
const STATE = resolveMfStatePath()
/** 画面と画面の間を空ける時間。 */
const PAUSE_MS = Number(process.env.MF_PAUSE_MS ?? 3000)

class Stop extends Error {}

async function assertAllowed(page, status, expectedPath) {
    const captcha = (await page.locator('iframe[src*="recaptcha/api2/bframe"], iframe[src*="hcaptcha"]').count()) > 0
    const reason = detectStop({ status, path: new URL(page.url()).pathname, expectedPath, captcha })
    if (reason) throw new Stop(reason)
    if (status !== 200) throw new Error(`${expectedPath} を開けませんでした (HTTP ${status})`)
}

async function open(page, path) {
    await page.waitForTimeout(PAUSE_MS)
    const response = await page.goto(BASE + path, { waitUntil: "load", timeout: 60_000 })
    await assertAllowed(page, response?.status(), path)
}

async function readBalances(page) {
    await open(page, "/accounts")
    const accounts = await page.evaluate(extractAccounts)

    await open(page, "/bs/portfolio")
    const portfolio = {
        breakdown: await page.evaluate(extractAssetBreakdown),
        deposits: await page.evaluate(extractTables, "table.table-depo"),
        stocks: await page.evaluate(extractTables, "table.table-eq"),
        funds: await page.evaluate(extractTables, "table.table-mf"),
        points: await page.evaluate(extractTables, "table.table-pns"),
    }

    await open(page, "/bs/liability")
    const liability = {
        found: await page.evaluate(hasLiabilitySection),
        tables: await page.evaluate(extractTables, "table.table-det"),
    }
    return { accounts, portfolio, liability }
}

/** 隣の月へ切り替える。切り替わらなければ例外（切り替え前の行を別の月として返さない）。 */
async function showMonth(page, direction, before) {
    await page.waitForTimeout(PAUSE_MS)
    const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().includes("/cf/fetch"), { timeout: 30_000 }),
        page.locator(`.fc-button-${direction}`).first().click(),
    ])
    await assertAllowed(page, response.status(), "/cf")
    await page.waitForFunction(
        ([range, firstId]) => {
            const title = document.querySelector(".fc-header-title")?.textContent.replace(/\s+/g, " ").trim()
            const row = document.querySelector("#cf-detail-table tbody > tr")?.id ?? ""
            return title !== range && (row === "" || row !== firstId)
        },
        [before.range, before.rows[0]?.id ?? ""],
        { timeout: 30_000 },
    )
    return page.evaluate(extractCashflow)
}

/** 更新されたCookieを引き継ぐ。実行中に置き直されていたら上書きしない。 */
async function writeBack(context, before) {
    const now = await stat(STATE)
    if (now.ino !== before.ino || now.mtimeMs !== before.mtimeMs) return
    const tmp = `${STATE}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(await context.storageState()), { mode: 0o600 })
    await rename(tmp, STATE)
}

async function main() {
    await chmod(dirname(STATE), 0o700)
    await chmod(STATE, 0o600)
    const before = await stat(STATE)

    const { chromium } = await loadPlaywright()
    const browser = await chromium.launch({ headless: true })
    try {
        const context = await browser.newContext({ locale: "ja-JP", timezoneId: "Asia/Tokyo", storageState: STATE })
        const page = await context.newPage()
        const result = { balances: await readBalances(page), months: [], currentError: null, previousError: null }
        // 明細を読めなくても残高は送れるように、失敗は理由にして返す
        const failureOf = (error) => {
            if (error instanceof Stop) throw error
            return error.message.split("\n")[0]
        }

        await open(page, "/cf")
        const shown = await page.evaluate(extractCashflow)
        if (!shown) throw new Error("/cf に明細の表がありません")
        try {
            const current = await moveToCurrentPeriod(shown, jstToday(), (direction, from) =>
                showMonth(page, direction, from),
            )
            result.months.push(current)
            try {
                const previous = await showMonth(page, "prev", current)
                if (!previous) throw new Error("前月の明細の表がありません")
                result.months.push(previous)
            } catch (error) {
                result.previousError = failureOf(error)
            }
        } catch (error) {
            result.currentError = failureOf(error)
        }

        await writeBack(context, before)
        process.stdout.write(JSON.stringify(result))
    } finally {
        await browser.close()
    }
}

try {
    await main()
} catch (error) {
    // 本文へ画面の内容が混ざらないよう、1行目だけを出す
    const line = String(error.message).split("\n")[0]
    console.error(error instanceof Stop ? `${STOP_MARKER} ${line}` : `Error: ${line}`)
    process.exitCode = 1
}
