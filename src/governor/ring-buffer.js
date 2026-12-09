/**
 * Fixed-capacity circular buffer that grows lazily up to capacity and overwrites oldest when full.
 */
export class RingBuffer {
  #capacity;
  #items = [];
  #head = 0;
  #size = 0;

  /**
   * @param {number} capacity Positive integer capacity.
   */
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError(`RingBuffer capacity must be an integer >= 1 (got ${capacity})`);
    }
    this.#capacity = capacity;
  }

  /** @returns {number} */
  get capacity() {
    return this.#capacity;
  }

  /** @returns {number} */
  get size() {
    return this.#size;
  }

  /**
   * Append an item, overwriting the oldest item if at capacity.
   * @template T
   * @param {T} item
   * @returns {T}
   */
  push(item) {
    if (this.#items.length < this.#capacity) {
      this.#items.push(item);
      this.#size = this.#items.length;
      return item;
    }

    if (this.#size < this.#capacity) {
      const writeIdx = (this.#head + this.#size) % this.#capacity;
      this.#items[writeIdx] = item;
      this.#size += 1;
      return item;
    }

    this.#items[this.#head] = item;
    this.#head = (this.#head + 1) % this.#capacity;
    return item;
  }

  /**
   * Read item at logical index (supports negative offsets from newest).
   * @param {number} index
   * @returns {unknown}
   */
  at(index) {
    if (!Number.isInteger(index)) {
      return undefined;
    }
    const normalized = index < 0 ? this.#size + index : index;
    if (normalized < 0 || normalized >= this.#size) {
      return undefined;
    }
    return this.#items[(this.#head + normalized) % this.#items.length];
  }

  /**
   * Clear all entries and release references for GC.
   */
  clear() {
    this.#items = [];
    this.#head = 0;
    this.#size = 0;
  }

  /**
   * Resize capacity while keeping the newest entries up to newCapacity.
   * @param {number} newCapacity
   */
  resize(newCapacity) {
    if (!Number.isInteger(newCapacity) || newCapacity < 1) {
      throw new RangeError(`RingBuffer capacity must be an integer >= 1 (got ${newCapacity})`);
    }
    if (newCapacity === this.#capacity) {
      return;
    }

    const current = this.toArray();
    const kept = current.length > newCapacity ? current.slice(current.length - newCapacity) : current;

    this.#capacity = newCapacity;
    this.#items = kept;
    this.#head = 0;
    this.#size = kept.length;
  }

  /**
   * Iterate oldest-to-newest without copying.
   */
  *[Symbol.iterator]() {
    const len = this.#items.length;
    for (let i = 0; i < this.#size; i += 1) {
      yield this.#items[(this.#head + i) % len];
    }
  }

  /**
   * Export bounded oldest-to-newest array snapshot.
   * @returns {unknown[]}
   */
  toArray() {
    const len = this.#items.length;
    const out = new Array(this.#size);
    for (let i = 0; i < this.#size; i += 1) {
      out[i] = this.#items[(this.#head + i) % len];
    }
    return out;
  }
}
