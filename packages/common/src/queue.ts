// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * FIFO queue with amortized O(1) `shift()`.
 *
 * `Array.prototype.shift()` copies the backing store once the array is large
 * (V8 large object space), which makes draining a long queue quadratic.
 * This queue keeps a head index into a plain array instead and compacts the
 * consumed prefix lazily, so indexed access (`at`) stays O(1).
 */
export class FifoQueue<T> implements Iterable<T> {
  /**
   * Removed slots before `head` are `undefined`, so a removed element is not
   * kept alive. The slot type says so: scriptc traps (SC4013) at run time when
   * `undefined as T` is stored in a slot whose element is a class.
   */
  private items: (T | undefined)[] = [];
  private head = 0;
  /** Total number of elements removed from the front (for stable iteration). */
  private removed = 0;

  /**
   * @param items initial elements (copied). An array rather than any
   *   `Iterable`: iterating a generic iterable is not buildable with the
   *   Sans-I/O scriptc `--lib` build.
   */
  constructor(items?: readonly T[]) {
    if (items) {
      for (let i = 0; i < items.length; i++) this.items.push(items[i]);
    }
  }

  get length() {
    return this.items.length - this.head;
  }

  push(...items: T[]) {
    for (const item of items) this.items.push(item);
    return this.length;
  }

  /** Removes and returns the first element. */
  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const item = this.items[this.head];
    this.items[this.head] = undefined;
    this.head++;
    this.removed++;
    this.compact();
    return item;
  }

  /** Puts an element back to the front of the queue. */
  unshift(item: T) {
    this.removed--;
    if (this.head > 0) {
      this.head--;
      this.items[this.head] = item;
    } else {
      this.items.unshift(item);
    }
    return this.length;
  }

  /** First element, without removing it. */
  peek(): T | undefined {
    return this.head < this.items.length ? this.items[this.head] : undefined;
  }

  /** Last element, without removing it. */
  last(): T | undefined {
    return this.length > 0 ? this.items[this.items.length - 1] : undefined;
  }

  /** Element at `index` from the front (negative index counts from the back). */
  at(index: number): T | undefined {
    const length = this.length;
    const i = index < 0 ? length + index : index;
    if (i < 0 || i >= length) return undefined;
    return this.items[this.head + i];
  }

  findIndex(predicate: (item: T, index: number) => boolean) {
    for (let i = this.head; i < this.items.length; i++) {
      if (predicate(this.items[i] as T, i - this.head)) return i - this.head;
    }
    return -1;
  }

  /** Returns a new queue with the elements that satisfy `predicate`. */
  filter(predicate: (item: T, index: number) => boolean) {
    const queue = new FifoQueue<T>();
    for (let i = this.head; i < this.items.length; i++) {
      const item = this.items[i] as T;
      if (predicate(item, i - this.head)) queue.items.push(item);
    }
    return queue;
  }

  forEach(callback: (item: T, index: number) => void) {
    for (let i = this.head; i < this.items.length; i++) {
      callback(this.items[i] as T, i - this.head);
    }
  }

  clear() {
    this.removed += this.length;
    this.reset();
  }

  toArray(): T[] {
    return this.items.slice(this.head) as T[];
  }

  /**
   * Iterates from the front. Safe against `shift()` while iterating (e.g.
   * across an `await`): elements removed meanwhile are skipped and iteration
   * continues with the current front instead of jumping over live elements.
   */
  [Symbol.iterator]() {
    // Not a generator: scriptc --lib (Sans-I/O build) cannot lower generators.
    // Like a generator, the position is taken at the first next() (so
    // elements unshifted before iteration starts are visited), and the
    // iterator stays done once it reached the end.
    let started = false;
    let position = 0;
    let finished = false;
    return {
      next: (): IteratorResult<T, undefined> => {
        if (!started) {
          started = true;
          position = this.removed;
        }
        const index = Math.max(0, position - this.removed);
        if (finished || index >= this.length) {
          finished = true;
          return { value: undefined, done: true };
        }
        position = this.removed + index + 1;
        return { value: this.items[this.head + index] as T, done: false };
      },
    };
  }

  private reset() {
    this.items = [];
    this.head = 0;
  }

  private compact() {
    if (this.head === this.items.length) {
      this.reset();
    } else if (this.head >= 1024 && this.head * 2 >= this.items.length) {
      // Drop the consumed prefix once it dominates the backing array; each
      // element is moved at most once per compaction, so shift stays O(1) amortized.
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }
}
