import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RingBuffer } from '../../src/governor/ring-buffer.js';

describe('RingBuffer', () => {
  it('validates positive integer capacity', () => {
    assert.throws(() => new RingBuffer(0), RangeError);
    assert.throws(() => new RingBuffer(-3), RangeError);
    assert.throws(() => new RingBuffer(2.5), RangeError);
  });

  it('pushes, overwrites oldest on overflow, and exports ordered snapshots', () => {
    const rb = new RingBuffer(3);
    assert.equal(rb.capacity, 3);
    assert.equal(rb.size, 0);

    rb.push('a');
    rb.push('b');
    assert.deepStrictEqual(rb.toArray(), ['a', 'b']);

    rb.push('c');
    rb.push('d');
    rb.push('e');

    assert.equal(rb.size, 3);
    assert.deepStrictEqual(rb.toArray(), ['c', 'd', 'e']);
    assert.deepStrictEqual([...rb], ['c', 'd', 'e']);
    assert.equal(rb.at(0), 'c');
    assert.equal(rb.at(-1), 'e');
    assert.equal(rb.at(99), undefined);
  });

  it('resizes while preserving newest elements and supports clear()', () => {
    const rb = new RingBuffer(4);
    rb.push(1);
    rb.push(2);
    rb.push(3);
    rb.push(4);

    rb.resize(2);
    assert.equal(rb.capacity, 2);
    assert.deepStrictEqual(rb.toArray(), [3, 4]);

    rb.resize(5);
    assert.equal(rb.capacity, 5);
    rb.push(5);
    assert.deepStrictEqual(rb.toArray(), [3, 4, 5]);

    rb.clear();
    assert.equal(rb.size, 0);
    assert.deepStrictEqual(rb.toArray(), []);
  });
});
