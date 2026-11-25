/**
 * Cordis `DisposableList` — ordered list whose entries are removed via
 * the disposer returned on insertion (or {@link DisposableList.delete}).
 */
export class DisposableList<T extends object> {
  private sn = 0
  private readonly head = new Map<number, T>()
  private readonly tail = new Map<number, T>()
  private readonly weak = new WeakMap<T, number>()

  get length(): number {
    return this.head.size + this.tail.size
  }

  push(value: T): () => boolean {
    const sn = ++this.sn
    this.tail.set(sn, value)
    this.weak.set(value, sn)
    return () => this.tail.delete(sn)
  }

  unshift(value: T): () => boolean {
    const sn = -++this.sn
    this.head.set(sn, value)
    this.weak.set(value, sn)
    return () => this.head.delete(sn)
  }

  delete(value: T): boolean {
    const sn = this.weak.get(value)
    if (sn === undefined || sn === 0) {
      return false
    }
    return (sn < 0 ? this.head : this.tail).delete(sn)
  }

  clear(): Array<T> {
    const values = [...this]
    this.head.clear()
    this.tail.clear()
    return values
  }

  [Symbol.iterator](): IterableIterator<T> {
    if (this.head.size === 0) {
      return this.tail.values()
    }
    return [...this.head.values()].reverse().concat([...this.tail.values()]).values()
  }

  [Symbol.for("nodejs.util.inspect.custom")](): Array<T> {
    return [...this]
  }
}
