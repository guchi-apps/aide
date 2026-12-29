/**
 * メールの取得元（Gmail API・IMAP）へ同時に出す数の上限（#1127）。プロセス内だけで数える。
 *
 * Morrowは一括アーカイブの前に、選んだメールの本文（最大99件）を並列で取りに来る。そのまま流すと
 * 取得元の同時アクセスの上限に当たるため、超えた分は順番を待たせる。
 */
export class Slots {
  private used = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  /** 枠を1つ取る。返した関数で空ける。`waitMs` 以内に空かなければ null。`first` は列の先頭に入る。 */
  async acquire(waitMs: number, first = false): Promise<(() => void) | null> {
    if (this.used < this.limit) {
      this.used++;
      return () => this.release();
    }
    const got = await new Promise<boolean>((resolve) => {
      const take = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(take), 1);
        resolve(false);
      }, waitMs);
      if (first) this.waiting.unshift(take);
      else this.waiting.push(take);
    });
    return got ? () => this.release() : null;
  }

  /** 空いた枠は数を減らさず、次に待っている人へそのまま渡す。 */
  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.used--;
  }
}
