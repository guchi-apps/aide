// ETC利用照会サービスへのログインとCSVの出力が、自動操作のブラウザで通るかを1回だけ確かめる（#1206）。
// **利用者が端末で実行する。** 画面の部品を番号で並べ、選ばれたものだけを操作する。
// ログインの送信は1回の実行につき1回まで。CSVは保存せず、列名と値の形だけを記録する。
// ブラウザの偽装はしない。
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { createInterface } from "node:readline/promises"
import { fileURLToPath } from "node:url"
import { loadPlaywright } from "../../zaim/scripts/playwright-loader.mjs"
import { readEtcCredentials } from "./credentials.mjs"
import { decodeCsv, parseCsv } from "./csv.mjs"
import { maskNumbers, shapeOf } from "./mask.mjs"

const START_URL = process.env.ETC_MEISAI_START_URL ?? "https://www.etc-meisai.jp/"
const REPORT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..", "data/etc-meisai/probe.txt")
const HELP = `操作:
  番号        その部品を押す
  id 番号     その欄へIDを入れる
  pw 番号     その欄へパスワードを入れる（1回だけ）
  sel 番号 n  選択欄の n 番目（0から）を選ぶ
  t           画面の文章を表示する（記録には残さない）
  r           部品を並べ直す
  q           終わる`

const trustedHost = new URL(START_URL).hostname.replace(/^www\d*\./, "")
const isTrusted = (url) => {
    const { hostname } = new URL(url)
    return hostname === trustedHost || hostname.endsWith(`.${trustedHost}`)
}

async function report(line) {
    console.log(line)
    await appendFile(REPORT, `${line}\n`)
}

/** ブラウザ側で部品の見た目と属性を取る。入力欄に入っている値は読まない。 */
function describe(element) {
    const tag = element.tagName.toLowerCase()
    const type = element.getAttribute("type") ?? ""
    const isButton = tag === "input" && ["submit", "button", "image", "reset"].includes(type)
    const text = isButton
        ? element.value || element.alt
        : tag === "input"
          ? (element.labels?.[0]?.textContent ?? element.getAttribute("placeholder"))
          : tag === "select"
            ? `${element.options.length}件: ${[...element.options].slice(0, 20).map((o) => o.textContent.trim()).join(" / ")}`
            : element.textContent.trim() || element.querySelector("img")?.alt
    const href = element.getAttribute("href")
    return {
        tag,
        type,
        id: element.id,
        name: element.getAttribute("name") ?? "",
        // クエリには識別子が入りうるので落とす
        href: href ? href.split(/[?(]/)[0] : "",
        text: (text ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
    }
}

async function listControls(page) {
    const controls = []
    for (const frame of page.frames()) {
        for (const handle of await frame.$$("a, button, input:not([type=hidden]), select")) {
            if (!(await handle.isVisible())) continue
            controls.push({ handle, frame: frame.name(), ...(await handle.evaluate(describe)) })
        }
    }
    return controls
}

/** ログイン画面なら、ID・パスワード・送信の部品を返す。1つに決まらなければ null。 */
function findLoginForm(controls) {
    const passwords = controls.filter((c) => c.tag === "input" && c.type === "password")
    if (passwords.length !== 1) return null
    const at = controls.indexOf(passwords[0])
    const user = controls.slice(0, at).findLast((c) => c.tag === "input" && ["", "text", "email"].includes(c.type))
    const submit = controls.slice(at + 1).find((c) => c.text.includes("ログイン") && !/方法|できない|お困り/.test(c.text))
    return user && submit ? { user, password: passwords[0], submit } : null
}

const label = (c) =>
    maskNumbers(
        [c.tag, c.type && `type=${c.type}`, c.id && `id=${c.id}`, c.name && `name=${c.name}`,
            c.href && `href=${c.href}`, c.frame && `frame=${c.frame}`, `「${c.text}」`]
            .filter(Boolean)
            .join(" "),
    )

async function reportCsv(download) {
    const { encoding, text } = decodeCsv(await readFile(await download.path()))
    await download.delete()
    const rows = parseCsv(text)
    // 見出しらしい行が無ければ、値を書き出さないよう形だけにする
    const headerAt = rows.findIndex((row) => row.some((cell) => cell.normalize("NFKC").includes("利用年月日")))
    await report(`CSV: 文字コード=${encoding} 全${rows.length}行 見出し=${headerAt < 0 ? "見つからない" : `${headerAt + 1}行目`}`)
    const header = headerAt < 0 ? [] : rows[headerAt]
    const body = rows.slice(headerAt + 1)
    const width = Math.max(0, ...rows.map((row) => row.length))
    for (let i = 0; i < width; i++) {
        const shapes = [...new Set(body.map((row) => shapeOf(row[i] ?? "")))].slice(0, 6)
        await report(`  列${i + 1} ${header[i] ?? "(名前なし)"}: ${shapes.map((s) => `[${s}]`).join(" ")}`)
    }
    // 日時と区間だけで1行に決まるか
    const keys = header.flatMap((name, i) => (/利用年月日|時分|IC/.test(name.normalize("NFKC")) ? [i] : []))
    const unique = new Set(body.map((row) => JSON.stringify(keys.map((i) => row[i]))))
    await report(`  日時と区間の列（${keys.map((i) => i + 1).join("・")}）で見分けられる明細: ${unique.size} / ${body.length} 件`)
}

const credentials = await readEtcCredentials()
await mkdir(dirname(REPORT), { recursive: true, mode: 0o700 })
await writeFile(REPORT, `確認日時: ${new Date().toISOString()}\n`, { mode: 0o600 })

const { chromium } = await loadPlaywright()
const browser = await chromium.launch({ headless: true })
const rl = createInterface({ input: process.stdin, output: process.stdout })
let stopped = false
/** idle: 未入力 / filled: 入力済みで未送信 / sent: 送信済み（以後は入力も送信もしない） */
let login = "idle"
try {
    const context = await browser.newContext({ locale: "ja-JP", timezoneId: "Asia/Tokyo", acceptDownloads: true })
    let page
    const pending = []
    const watch = (next) => {
        page = next
        next.on("download", (download) => pending.push(download))
        next.on("close", () => {
            if (page === next) page = context.pages().at(-1)
        })
        next.on("dialog", async (dialog) => {
            const message = maskNumbers(dialog.message())
            const answer = await rl.question(`確認の表示「${message}」 OKを押すなら y: `)
            await report(`確認の表示「${message}」→ ${answer === "y" ? "OK" : "取り消し"}`)
            await (answer === "y" ? dialog.accept() : dialog.dismiss())
        })
        next.on("response", (response) => {
            if (![403, 429].includes(response.status()) || !response.request().isNavigationRequest()) return
            stopped = true
            console.log(`HTTP ${response.status()} で遮断されました`)
        })
    }
    context.on("page", watch)
    await context.newPage()
    const first = await page.goto(START_URL, { waitUntil: "load", timeout: 60_000 })
    await report(`最初の画面: HTTP ${first?.status()}`)
    // 公開ページの「ログイン」のリンクを押すところまでは自動で進む
    const entry = page.getByRole("link", { name: "ログイン", exact: true }).first()
    if (first?.status() === 200 && (await entry.count()) > 0) {
        await report("→ 公開ページの「ログイン」を押す")
        await entry.click({ timeout: 30_000 })
    }

    let controls = []
    let relist = true
    while (!stopped) {
        if (relist) {
            await page.waitForLoadState("load", { timeout: 60_000 }).catch(() => {})
            await page.waitForTimeout(2000)
            for (const download of pending.splice(0)) await reportCsv(download)
            if (stopped) break
            // ダウンロード用に開いた窓はURLを持たないので、画面のあるページへ戻る
            page = context.pages().findLast((p) => p.url().startsWith("http")) ?? page
            const { hostname, pathname } = new URL(page.url())
            await report(`\n画面: ${hostname}${maskNumbers(pathname)} 「${maskNumbers(await page.title())}」`)
            const captcha = await page.locator('iframe[src*="recaptcha"], iframe[src*="hcaptcha"]').count()
            if (captcha > 0) await report("CAPTCHAの部品があります")
            controls = await listControls(page)
            for (const [i, c] of controls.entries()) {
                await report(`  ${i}: ${label(c)}${/CSV|明細/i.test(c.text) ? "  ★" : ""}`)
            }
            relist = false

            const form = login === "idle" ? findLoginForm(controls) : null
            if (form && isTrusted(page.url()) && isTrusted((await form.password.handle.ownerFrame()).url())) {
                const answer = await rl.question("\nログイン画面です。保存したIDとパスワードで1回だけログインするなら y、しないなら Enter: ")
                if (answer.trim().toLowerCase() === "y") {
                    await form.user.handle.fill(credentials.user)
                    await form.password.handle.fill(credentials.password)
                    await report(`→ ID=${label(form.user)} パスワード=${label(form.password)} を入力し、${label(form.submit)} を押す`)
                    login = "sent"
                    await form.submit.handle.click({ timeout: 30_000 })
                    relist = true
                    continue
                }
            }
            console.log(
                login === "sent"
                    ? "\n★の部品の番号を入れて、明細のCSVを出してください。t で画面の文章、h で操作の一覧、q で終わり"
                    : "\nログイン画面へ進む部品の番号を入れてください。t で画面の文章、h で操作の一覧、q で終わり",
            )
        }
        const [command, target, option] = (await rl.question("> ")).trim().split(/\s+/)
        if (command === "q") break
        if (command === "r") {
            relist = true
            continue
        }
        if (command === "t") {
            for (const frame of page.frames()) console.log(maskNumbers(await frame.locator("body").innerText()).slice(0, 3000))
            continue
        }
        const isClick = /^\d+$/.test(command)
        const control = controls[Number(isClick ? command : target)]
        if (!control || !(isClick || ["id", "pw", "sel"].includes(command))) {
            console.log(HELP)
            continue
        }
        try {
            if (command === "id" || command === "pw") {
                const frame = await control.handle.ownerFrame()
                if (!isTrusted(page.url()) || !isTrusted(frame.url())) {
                    console.log("ETC利用照会サービスの画面ではないため入力しません")
                    continue
                }
                if (login === "sent") {
                    console.log("ログインの送信は1回だけです。入力しません")
                    continue
                }
                await control.handle.fill(command === "id" ? credentials.user : credentials.password)
                if (command === "pw") login = "filled"
                await report(`→ ${command === "id" ? "ID" : "パスワード"}を ${label(control)} へ入力`)
            } else if (command === "sel") {
                await control.handle.selectOption({ index: Number(option) })
                await report(`→ ${label(control)} の ${option} 番目を選択`)
                relist = true
            } else {
                await report(`→ ${label(control)} を押す${login === "filled" ? "（ログインの送信）" : ""}`)
                if (login === "filled") login = "sent"
                await control.handle.click({ timeout: 30_000 })
                relist = true
            }
        } catch (error) {
            // 例外の2行目以降には操作の詳細（入力値）が載りうるので出さない
            await report(`操作できませんでした: ${maskNumbers(String(error.message).split("\n")[0])}`)
            relist = true
        }
    }
    if (stopped) await report("アクセスが遮断されたため終わりました。続けて実行しないでください")
} catch (error) {
    await report(`止まりました: ${maskNumbers(String(error.message).split("\n")[0])}`)
    process.exitCode = 1
} finally {
    rl.close()
    await browser.close()
    console.log(`記録: ${REPORT}`)
}
