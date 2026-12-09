import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLedger, IDLE_RUN_TTL_MS, MAX_STORED_RUNS } from '../../src/governor/ledger.js';

describe('ledger', () => {
  it('tracks token usage, active stream reservations, and blocked counts', () => {
    const ledger = createLedger();
    ledger.beginStream('run-1', 's1', 50, 1000);
    assert.equal(ledger.getRun('run-1').inFlightMicroUsd, 50);

    ledger.updateStreamReservation('run-1', 's1', 120, 1100);
    assert.equal(ledger.getRun('run-1').inFlightMicroUsd, 120);

    const updated = ledger.recordUsage('run-1', {
      promptTokens: 100,
      completionTokens: 50,
      costMicroUsd: 150,
      nowMs: 1200,
      streamId: 's1'
    });
    assert.equal(updated.inFlightMicroUsd, 0);
    assert.equal(updated.costMicroUsd, 150);
    assert.equal(updated.calls, 1);
    assert.equal(updated.status, 'active');

    const blocked = ledger.recordBlocked('run-1', {
      nowMs: 1300,
      code: 'LOOP_DETECTED',
      reason: 'Repeated turn'
    });
    assert.equal(blocked.blockedCalls, 1);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.lastBlockCode, 'LOOP_DETECTED');
  });

  it('evicts idle runs (> 1 h) before LRU runs and stays capped at MAX_STORED_RUNS = 200', () => {
    assert.equal(MAX_STORED_RUNS, 200);
    const evicted = [];
    const ledger = createLedger({
      maxRuns: 3,
      idleTtlMs: IDLE_RUN_TTL_MS,
      onEvict: (id) => evicted.push(id)
    });

    ledger.recordUsage('r1', { costMicroUsd: 10, nowMs: 0 });
    ledger.recordUsage('r2', { costMicroUsd: 10, nowMs: IDLE_RUN_TTL_MS + 1000 });
    ledger.recordUsage('r3', { costMicroUsd: 10, nowMs: IDLE_RUN_TTL_MS + 2000 });
    // Touch r1? No, r1 is > 1 h old when r4 arrives at IDLE_RUN_TTL_MS + 3000; r2 is touched.
    ledger.touchAllowed('r2', IDLE_RUN_TTL_MS + 2500);

    ledger.recordUsage('r4', { costMicroUsd: 10, nowMs: IDLE_RUN_TTL_MS + 3000 });

    assert.equal(ledger.size(), 3);
    assert.equal(ledger.getRun('r1'), null);
    assert.ok(evicted.includes('r1'));

    // Now all 3 runs (r3, r2, r4) are recent (< 1 h); inserting r5 evicts LRU (r3).
    ledger.recordUsage('r5', { costMicroUsd: 10, nowMs: IDLE_RUN_TTL_MS + 4000 });
    assert.equal(ledger.size(), 3);
    assert.equal(ledger.getRun('r3'), null);
    assert.ok(ledger.getRun('r2') !== null);
  });

  it('enforces default MAX_STORED_RUNS = 200 across 1,000 runs', () => {
    const ledger = createLedger();
    for (let i = 0; i < 1000; i += 1) {
      ledger.recordUsage(`run-${i}`, { costMicroUsd: 1, nowMs: i * 10 });
    }
    assert.equal(ledger.size(), MAX_STORED_RUNS);
    assert.equal(ledger.snapshot().length, MAX_STORED_RUNS);
    assert.equal(ledger.getRun('run-0'), null);
    assert.ok(ledger.getRun('run-999') !== null);
  });
});
