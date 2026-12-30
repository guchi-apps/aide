// マネーフォワード MEの残高・明細を読み、生の文字列をJSONで標準出力へ出す。
// 画面の操作は「前月へ」「翌月へ」とグループの選び直しだけで、口座の更新ボタンは押さない。
// グループの作成・編集・削除もしない。ブラウザの偽装はしない。
import { chmod, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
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
import { detectStop, STOP_MARKER, WARN_MARKER } from "./stop.mjs"

const BASE = process.env.MF_BASE_URL ?? "https://moneyforward.com"
const STATE = resolveMfStatePath()
/** 画面と画面の間を空ける時間。 */
const PAUSE_MS = Number(process.env.MF_PAUSE_MS ?? 3000)
/** グループの選択欄の「グループ選択なし」（全口座）の値。 */
const ALL_GROUPS = "0"
/**
 * 戻す先のグループの控え。途中で打ち切られても次の巡回で戻せるように、切り替える前に残し、
 * 戻し終えたら消す。中身はグループの識別子だけ。
 */
const PENDING_GROUP = join(dirname(STATE), "pending-group")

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

/** 選んでいるグループ。**MEはグループの口座しか表示せず、選択はアカウント側に保存される。** */
async function currentGroup(page) {
    const value = await page.evaluate(() => document.querySelector("#group_id_hash")?.value ?? null)
    if (value === null) throw new Error("グループの選択欄がなく、全口座の表示かを確かめられません")
    return value
}

/** 開いたうえで全口座の表示かを確かめる。絞り込まれた一覧は読まない。 */
async function openAll(page, path) {
    await open(page, path)
    if ((await currentGroup(page)) !== ALL_GROUPS) throw new Error(`${path} が全口座の表示になっていません`)
}

async function selectGroup(page, value) {
    await page.waitForTimeout(PAUSE_MS)
    const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().includes("/groups/change_group"), { timeout: 30_000 }),
        page.waitForNavigation({ waitUntil: "load", timeout: 30_000 }),
        page.locator("#group_id_hash").selectOption(value),
    ])
    const status = response.status()
    const reason = detectStop({ status, path: "", expectedPath: "", captcha: false })
    if (reason) throw new Stop(reason)
    if (status >= 400) throw new Error(`グループを選び直せませんでした (HTTP ${status})`)
}

/** 戻せていない選択。控えが無ければ null。 */
async function readPendingGroup() {
    try {
        return (await readFile(PENDING_GROUP, "utf8")) || null
    } catch (error) {
        if (error.code === "ENOENT") return null
        throw error
    }
}

/** 読む前の選択へ戻す。読んでいる間に別の端末で選び直されていたら、そのままにする。 */
async function restoreGroup(page, original) {
    if (original === ALL_GROUPS) return
    try {
        await open(page, "/accounts")
        if ((await currentGroup(page)) === ALL_GROUPS) {
            // MEで削除されたグループは戻しようがないので、控えも消す
            const exists = await page
                .locator("#group_id_hash option")
                .evaluateAll((options, value) => options.some((option) => option.value === value), original)
            if (exists) await selectGroup(page, original)
            else console.error(`${WARN_MARKER} 元のグループが見つからないため、全口座のままにします`)
        }
        await rm(PENDING_GROUP, { force: true })
    } catch (error) {
        if (error instanceof Stop) throw error
        // 読めた内容は正しいので失敗にはしない
        console.error(`${WARN_MARKER} グループの選択を元へ戻せませんでした: ${error.message.split("\n")[0]}`)
    }
}

async function readBalances(page) {
    await openAll(page, "/accounts")
    const accounts = await page.evaluate(extractAccounts)

    await openAll(page, "/bs/portfolio")
    const portfolio = {
        breakdown: await page.evaluate(extractAssetBreakdown),
        deposits: await page.evaluate(extractTables, "table.table-depo"),
        stocks: await page.evaluate(extractTables, "table.table-eq"),
        funds: await page.evaluate(extractTables, "table.table-mf"),
        // 年金とポイントは表のクラスが同じなので、区画で分ける
        pensions: await page.evaluate(extractTables, "#portfolio_det_pns table"),
        points: await page.evaluate(extractTables, "#portfolio_det_po table"),
    }

    await openAll(page, "/bs/liability")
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

/** 残高と当月・前月の明細を読む。 */
async function readAll(page) {
    const result = { balances: await readBalances(page), months: [], currentError: null, previousError: null }
    // 明細を読めなくても残高は送れるように、失敗は理由にして返す
    const failureOf = (error) => {
        if (error instanceof Stop) throw error
        return error.message.split("\n")[0]
    }

    await openAll(page, "/cf")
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

    // 明細の月送りは画面を開き直さないため、途中で別の端末がグループを選ぶと絞り込まれる。最後に確かめる
    await openAll(page, "/accounts")
    return result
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
        await open(page, "/accounts")
        const shown = await currentGroup(page)
        // 全口座のままで控えがあれば、前の巡回が戻せていない
        const original = (shown === ALL_GROUPS && (await readPendingGroup())) || shown
        if (original !== ALL_GROUPS) await writeFile(PENDING_GROUP, original, { mode: 0o600 })
        let result
        try {
            if (shown !== ALL_GROUPS) await selectGroup(page, ALL_GROUPS)
            result = await readAll(page)
        } catch (error) {
            // 停止すべき状態なら、戻すためのアクセスもしない
            if (!(error instanceof Stop)) await restoreGroup(page, original)
            throw error
        }
        await restoreGroup(page, original)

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
