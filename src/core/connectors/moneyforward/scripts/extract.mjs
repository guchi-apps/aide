// ブラウザの中で動く関数。**`page.evaluate` へ渡すので、それぞれ外の変数を参照しない。**
// ここは画面の文字列を抜き出すだけで、数値化と欠けの判定は `../parse.ts` が持つ。

/** 一覧表（見出し＋行）を、見出し名で引ける形にする。表が無ければ空配列。 */
export function extractTables(selector) {
    const text = (el) => (el?.textContent ?? "").replace(/\s+/g, " ").trim()
    return [...document.querySelectorAll(selector)].map((table) => {
        const rows = [...table.querySelectorAll("tr")]
        const head = rows.find((r) => r.querySelector("th") && !r.querySelector("td"))
        return {
            headers: head ? [...head.querySelectorAll("th")].map((th) => text(th).replace(/\s/g, "")) : [],
            rows: rows
                .filter((r) => r !== head && r.querySelector("td"))
                .map((r) =>
                    [...r.children].map((cell) => ({
                        text: text(cell),
                        restricted: cell.classList.contains("restrict-premium-text"),
                    })),
                ),
        }
    })
}

/** `/accounts`。表が無ければ null。 */
export function extractAccounts() {
    const text = (el) => (el?.textContent ?? "").replace(/\s+/g, " ").trim()
    const table = document.querySelector("#account-table")
    if (!table) return null
    return [...table.querySelectorAll("tr")]
        .filter((r) => r.querySelector("td"))
        .map((r) => {
            const service = r.querySelector("td.service")
            return {
                name: text(service?.querySelector("a")) || text(service),
                updated: [...r.querySelectorAll("td.created p")].map(text),
                status: text(r.querySelector("td.account-status span")),
            }
        })
}

/** `/bs/portfolio` の資産の内訳（分類ごとの金額）。行が欠けていないかの照合に使う。 */
export function extractAssetBreakdown() {
    return [...document.querySelectorAll("section.bs-total-assets table tr")]
        .filter((r) => r.querySelector("td"))
        .map((r) => (r.querySelector("td")?.textContent ?? "").trim())
}

/** `/bs/liability` の区画があるか（負債が0件なら表が無くてもよい）。 */
export function hasLiabilitySection() {
    return document.querySelector("section.bs-liability") !== null
}

/** `/cf` の明細表と期間の見出し。表が無ければ null。 */
export function extractCashflow() {
    const text = (el) => (el?.textContent ?? "").replace(/\s+/g, " ").trim()
    const ownText = (el) =>
        [...el.childNodes]
            .filter((n) => n.nodeType === 3)
            .map((n) => n.textContent)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim()
    const table = document.querySelector("#cf-detail-table")
    if (!table) return null
    const rows = [...table.querySelectorAll("tbody > tr")].map((r) => {
        const cells = r.querySelectorAll(":scope > td")
        const account = cells[4]
        const box = account?.querySelector(".transfer_account_box")
        const select = account?.querySelector(":scope > select, :scope > form > select")
        const memo = cells[7]?.querySelector("input.v_memo")
        // 口座の補足表示。ツールチップの初期化前は title のまま。振替の行は口座番号が入りうるので読まない
        const tip = box ? null : account?.matches("[data-original-title], [title]") ? account : account?.querySelector("[data-original-title], [title]:not(option)")
        return {
            id: r.id,
            excluded: r.classList.contains("mf-grayout"),
            date: text(cells[1]?.querySelector("span")),
            content: text(cells[2]),
            amount: text(cells[3]?.querySelector("span.offset")),
            account: !account ? "" : select ? text(select.selectedOptions[0]) : box ? ownText(account) : text(account),
            transferAccount: box ? text(box.querySelector("a") ?? box) : null,
            accountTitle: (tip?.getAttribute("data-original-title") || tip?.getAttribute("title") || "").replace(/\s+/g, " ").trim(),
            category: text(cells[5]?.querySelector("a.v_l_ctg")),
            genre: text(cells[6]?.querySelector("a.v_m_ctg")),
            memo: (memo?.value ?? text(cells[7]?.querySelector(".noform span"))).trim(),
        }
    })
    return { range: text(document.querySelector(".fc-header-title")), rows }
}
