/** CSVのバイト列を文字列にする。UTF-8として正しければUTF-8、そうでなければShift_JISとして読む。 */
export function decodeCsv(bytes) {
    try {
        return { encoding: "utf-8", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }
    } catch {
        return { encoding: "shift_jis", text: new TextDecoder("shift_jis", { fatal: true }).decode(bytes) }
    }
}

/** 引用符・引用符内の改行に対応したCSVの読み取り。空行は捨てる。 */
export function parseCsv(text) {
    const rows = []
    let row = []
    let cell = ""
    let quoted = false
    const endRow = () => {
        row.push(cell)
        if (row.some((value) => value.trim() !== "")) rows.push(row)
        row = []
        cell = ""
    }
    for (let i = 0; i < text.length; i++) {
        const ch = text[i]
        if (quoted) {
            if (ch !== '"') cell += ch
            else if (text[i + 1] === '"') {
                cell += '"'
                i++
            } else quoted = false
        } else if (ch === '"') quoted = true
        else if (ch === ",") {
            row.push(cell)
            cell = ""
        } else if (ch === "\n") endRow()
        else if (ch !== "\r") cell += ch
    }
    if (quoted) throw new Error("CSVの引用符が閉じていません")
    endRow()
    return rows
}

/** 取り込みに使う列。並びはそのまま `pickUsageRows` の結果の並び。 */
const COLUMNS = [
    "利用年月日(自)",
    "時分(自)",
    "利用年月日(至)",
    "時分(至)",
    "利用IC(自)",
    "利用IC(至)",
    // 通行料金から還元額を差し引いた、実際に請求される額
    "後納料金",
]

/**
 * 使う列だけを取り出す。**カード番号・車両番号はここで捨て、スクリプトの外へ出さない。**
 * 見出しが想定と違えば例外（列がずれた値を明細として渡さないため）。
 */
export function pickUsageRows(rows) {
    const header = (rows[0] ?? []).map((name) => name.normalize("NFKC").replace(/\s+/g, ""))
    const indexes = COLUMNS.map((name) => {
        const at = header.indexOf(name)
        if (at < 0 || at !== header.lastIndexOf(name)) throw new Error("CSVの列が想定と違います")
        return at
    })
    return rows.slice(1).map((row) => {
        if (row.length !== header.length) throw new Error("CSVの列の数がそろっていません")
        return indexes.map((at) => row[at].trim())
    })
}
