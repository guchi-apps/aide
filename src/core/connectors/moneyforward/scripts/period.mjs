// 明細の画面を当月の期間まで動かす。画面は最後に見た月を覚えているため、開いた直後が当月とは限らない。

/** 何か月ぶんまで送り直すか。 */
const MAX_STEPS = 24

/** JSTの今日（`YYYY-MM-DD`）。 */
export function jstToday(now = new Date()) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(now)
}

/** 表示中の期間から見て今日がどちら側か。-1=前、0=期間内、1=後。 */
function sideOfToday(range, today) {
    const [from, to] = [...range.matchAll(/(\d{4})\/(\d{1,2})\/(\d{1,2})/g)].map(
        ([, y, m, d]) => `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`,
    )
    if (!from || !to) throw new Error("明細の期間を読めません")
    return today < from ? -1 : today > to ? 1 : 0
}

/**
 * `shown` の期間が今日を含むまで `step`（"prev" | "next"）で動かし、当月の明細を返す。
 * 行き過ぎる・届かないときは例外（別の月を当月として返さない）。
 */
export async function moveToCurrentPeriod(shown, today, step) {
    let cashflow = shown
    const first = sideOfToday(cashflow.range, today)
    for (let i = 0; ; i++) {
        const side = sideOfToday(cashflow.range, today)
        if (side === 0) return cashflow
        if (side !== first || i >= MAX_STEPS) throw new Error("当月の明細を表示できません")
        cashflow = await step(side > 0 ? "next" : "prev", cashflow)
        if (!cashflow) throw new Error("明細の表がありません")
    }
}
