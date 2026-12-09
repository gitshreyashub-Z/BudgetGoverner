import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRateLimiter, RATE_LIMIT_WINDOW_MS } from '../../src/governor/rate-limiter.js';

describe('rate-limiter', () => {
  it('allows exact N calls and blocks call N+1 with accurate retryAfterMs', () => {
    const limiter = createRateLimiter();
    assert.equal(limiter.consume('run-a', 3, 1000).allow, true);
    assert.equal(limiter.consume('run-a', 3, 2000).allow, true);
    assert.equal(limiter.consume('run-a', 3, 3000).allow, true);

    const blocked = limiter.consume('run-a', 3, 5000);
    assert.equal(blocked.allow, false);
    assert.equal(blocked.retryAfterMs, 1000 + RATE_LIMIT_WINDOW_MS - 5000);
  });

  it('releases oldest slot once exactly 60,000 ms have elapsed', () => {
    const limiter = createRateLimiter();
    assert.equal(limiter.consume('run-b', 2, 10_000).allow, true);
    assert.equal(limiter.consume('run-b', 2, 20_000).allow, true);

    const stillBlocked = limiter.consume('run-b', 2, 69_999);
    assert.equal(stillBlocked.allow, false);
    assert.equal(stillBlocked.retryAfterMs, 1);

    const released = limiter.consume('run-b', 2, 70_000);
    assert.equal(released.allow, true);

    // Next call is blocked until 20_000 + 60_000 = 80_000
    const nextBlocked = limiter.consume('run-b', 2, 70_500);
    assert.equal(nextBlocked.allow, false);
    assert.equal(nextBlocked.retryAfterMs, 9500);
  });

  it('isolates runs and stays accurate if limit shrinks across hot reload', () => {
    const limiter = createRateLimiter();
    for (let i = 0; i < 5; i += 1) {
      assert.equal(limiter.consume('run-c', 10, i * 1000).allow, true);
    }
    assert.equal(limiter.consume('run-other', 2, 5000).allow, true);

    // Limit shrinks from 10 to 3; oldest of newest 3 is at t=2000 -> clears at 62_000
    const shrunk = limiter.consume('run-c', 3, 5000);
    assert.equal(shrunk.allow, false);
    assert.equal(shrunk.retryAfterMs, 57_000);
  });
});
