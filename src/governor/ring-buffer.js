/**
 * Fixed-capacity circular buffer that overwrites the oldest entry when full.
 */
export class RingBuffer {
  #capacity;
  #items;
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
    this.#items = new Array(capacity);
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
    return this.#items[(this.#head + normalized) % this.#capacity];
  }

  /**
   * Clear all entries and release references for GC.
   */
  clear() {
    this.#items.fill(undefined);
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
    this.#items = new Array(newCapacity);
    this.#head = 0;
    this.#size = 0;

    for (const item of kept) {
      this.push(item);
    }
  }

  /**
   * Iterate oldest-to-newest without copying.
   */
  *[Symbol.iterator]() {
    for (let i = 0; i < this.#size; i += 1) {
      yield this.#items[(this.#head + i) % this.#capacity];
    }
  }

  /**
   * Export bounded oldest-to-newest array snapshot.
   * @returns {unknown[]}
   */
  toArray() {
    const out = new Array(this.#size);
    for (let i = 0; i < this.#size; i += 1) {
      out[i] = this.#items[(this.#head + i) % this.#capacity];
    }
    return out;
  }
}
