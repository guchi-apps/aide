/**
 * 注文確認メールの見分け方（#1213）。`GET /api/mail/orders` が返してよいのはここに当てはまるものだけ。
 *
 * 取得元の検索は候補を減らすためだけに使い、差出人のアドレスと件名はここで必ず確かめる。
 * ネットワークに触れない純粋関数だけを置く。
 */

const ORDER_MAIL_RULES: readonly { sender: string; subject: (subject: string) => boolean }[] = [
  { sender: "auto-confirm@amazon.co.jp", subject: (s) => s.startsWith("注文済み") },
  { sender: "order@rakuten.co.jp", subject: (s) => s.includes("注文内容ご確認") },
];

export const ORDER_MAIL_SENDERS: readonly string[] = ORDER_MAIL_RULES.map((r) => r.sender);

/**
 * `From` からアドレスを1つだけ取り出す。宛先が複数・形が崩れている値は null。
 * 表示名に紛れ込ませたアドレスを採らないよう、引用符の中を捨て、末尾の `<...>` だけを認める。
 */
export function senderAddress(from: string): string | null {
  const bare = from.replace(/"(?:\\.|[^"\\])*"/g, "").trim();
  const match = /^[^<>@]*<([^<>\s,]+@[^<>\s,]+)>$/.exec(bare) ?? /^([^<>\s,"]+@[^<>\s,"]+)$/.exec(bare);
  return match ? match[1]!.toLowerCase() : null;
}

export function isOrderMail(message: { from: string; subject: string }): boolean {
  const address = senderAddress(message.from);
  return address !== null && ORDER_MAIL_RULES.some((r) => r.sender === address && r.subject(message.subject));
}
