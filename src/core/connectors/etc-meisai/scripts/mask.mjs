/** 画面の部品名や属性から、番号になりうる数字の並び（4桁以上。区切りの - と空白も含む）を伏せる。 */
export function maskNumbers(text) {
    return text.normalize("NFKC").replace(/(?!(?<!\d)20\d\d年)\d(?:[\d*●-]|\s(?=\d)){3,}/g, "#")
}

/** 値を形だけにする。数字は 9、英字は A、それ以外の文字は あ（続きは1つにまとめる）。 */
export function shapeOf(value) {
    return value
        .normalize("NFKC")
        .replace(/[０-９0-9]/g, "9")
        .replace(/[A-Za-z]/g, "A")
        .replace(/[^\x20-\x7e]+/g, "あ")
}
