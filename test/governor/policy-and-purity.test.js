import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGovernor, IDLE_RUN_TTL_MS, MAX_STORED_RUNS } from '../../src/governor/index.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeConfig(overrides = {}) {
  return {
    maxUsdPerRun: 0.01, // 10_000 micro-USD
    maxCallsPerMinute: 5,
    loopThreshold: 3,
    failureMode: 'fail_closed',
    defaultModel: 'mock-model',
    modelPricing: {
      'mock-model': { inputPerMTokUsd: 1.0, outputPerMTokUsd: 4.0 }
    },
    ...overrides
  };
}

describe('createGovernor & policy', () => {
  it('requires an injected now() clock function', () => {
    assert.throws(() => createGovernor({ config: makeConfig() }), TypeError);
  });

  it('enforces preflight order (rate limit -> loop -> budget) and blocks after budget exhaustion', () => {
    let clock = 1_000;
    const gov = createGovernor({
      config: makeConfig({ maxUsdPerRun: 0.001, maxCallsPerMinute: 2, loopThreshold: 2 }),
      now: () => clock
    });

    // Call 1 ('a'): allowed, spend 500 uUSD (half of 1_000 uUSD budget)
    const p1 = gov.preflight({ runId: 'r1', model: 'mock-model', messages: [{ role: 'user', content: 'a' }] });
    assert.equal(p1.allow, true);
    gov.recordUsage('r1', { model: 'mock-model', promptTokens: 0, completionTokens: 125 });

    // Call 2 ('a'): rate passes (1 < 2), loop blocks BEFORE budget!
    const pLoopFirst = gov.preflight({ runId: 'r1', model: 'mock-model', messages: [{ role: 'user', content: 'a' }] });
    assert.equal(pLoopFirst.allow, false);
    assert.equal(pLoopFirst.status, 429);
    assert.equal(pLoopFirst.code, 'LOOP_DETECTED');

    // Call 2b ('b'): allowed (rate count becomes 2), spend remaining 500 uUSD (total = 1_000 uUSD)
    const p2 = gov.preflight({ runId: 'r1', model: 'mock-model', messages: [{ role: 'user', content: 'b' }] });
    assert.equal(p2.allow, true);
    gov.recordUsage('r1', { model: 'mock-model', promptTokens: 0, completionTokens: 125 });

    // Call 3 ('b'): rate limit (2 >= 2), loop ('b' x 2), and budget (1000 >= 1000) all fail -> RATE_LIMIT_EXCEEDED wins!
    const pRateFirst = gov.preflight({ runId: 'r1', model: 'mock-model', messages: [{ role: 'user', content: 'b' }] });
    assert.equal(pRateFirst.allow, false);
    assert.equal(pRateFirst.status, 429);
    assert.equal(pRateFirst.code, 'RATE_LIMIT_EXCEEDED');

    // Advance 61s to clear rate limit -> Call 4 ('b'): loop wins over budget!
    clock += 61_000;
    const pLoopOverBudget = gov.preflight({ runId: 'r1', model: 'mock-model', messages: [{ role: 'user', content: 'b' }] });
    assert.equal(pLoopOverBudget.allow, false);
    assert.equal(pLoopOverBudget.status, 429);
    assert.equal(pLoopOverBudget.code, 'LOOP_DETECTED');

    // Call 5 ('c'): rate & loop pass -> BUDGET_EXCEEDED (402)
    const pBudget = gov.preflight({ runId: 'r1', model: 'mock-model', messages: [{ role: 'user', content: 'c' }] });
    assert.equal(pBudget.allow, false);
    assert.equal(pBudget.status, 402);
    assert.equal(pBudget.code, 'BUDGET_EXCEEDED');
    assert.equal(pBudget.remainingMicroUsd, 0);
  });

  it('prevents concurrent streams from overspending and triggers mid-stream abort', () => {
    let clock = 10_000;
    const gov = createGovernor({
      config: makeConfig({ maxUsdPerRun: 0.002 }), // 2_000 micro-USD
      now: () => clock
    });

    const pre = gov.preflight({ runId: 'stream-run', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(pre.allow, true);

    // Stream 1 reserves 1_200 uUSD in flight
    gov.beginStream('stream-run', 's1', 1200);

    // Second concurrent call estimating 900 uUSD input would push 1_200 + 900 = 2_100 > 2_000
    const pre2 = gov.preflight({
      runId: 'stream-run',
      messages: [{ role: 'user', content: 'x'.repeat(3600) }] // ~900+ tokens => ~900+ uUSD
    });
    assert.equal(pre2.allow, false);
    assert.equal(pre2.code, 'BUDGET_EXCEEDED');

    // Stream 1 progresses: 200 completion tokens ($4/MTok = 800 uUSD) -> total <= 2_000 -> continue
    const okProg = gov.checkStreamProgress('stream-run', {
      model: 'mock-model',
      promptTokens: 100, // 100 uUSD
      completionTokensSoFar: 200, // 800 uUSD => 900 uUSD
      streamId: 's1'
    });
    assert.equal(okProg.abort, false);

    // Stream 1 crosses 2_000 uUSD at 500 completion tokens (100 + 2_000 = 2_100 uUSD) -> abort mid-stream!
    const abortProg = gov.checkStreamProgress('stream-run', {
      model: 'mock-model',
      promptTokens: 100,
      completionTokensSoFar: 500,
      streamId: 's1'
    });
    assert.equal(abortProg.abort, true);
    assert.equal(abortProg.status, 402);
    assert.equal(abortProg.code, 'BUDGET_EXCEEDED');
    assert.equal(abortProg.details.abortedMidStream, true);

    gov.recordUsage('stream-run', {
      model: 'mock-model',
      promptTokens: 100,
      completionTokens: 500,
      estimated: true,
      streamId: 's1',
      aborted: true
    });
    assert.equal(gov.getRun('stream-run').inFlightMicroUsd, 0);
    assert.equal(gov.getRun('stream-run').status, 'blocked');
  });

  it('handles fail_closed (503 GOVERNOR_ERROR) vs fail_open (allow + governor.error event) on internal fault', () => {
    const events = [];
    const faultyLimiter = {
      check() {
        throw new Error('simulated internal state corruption');
      },
      record() {},
      deleteRun() {}
    };

    const closedGov = createGovernor({
      config: makeConfig({ failureMode: 'fail_closed' }),
      now: () => 5000,
      onEvent: (evt) => events.push(evt),
      components: { rateLimiter: faultyLimiter }
    });
    const closedRes = closedGov.preflight({ runId: 'r-fault', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(closedRes.allow, false);
    assert.equal(closedRes.status, 503);
    assert.equal(closedRes.code, 'GOVERNOR_ERROR');
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'governor.error');
    assert.equal(events[0].failureMode, 'fail_closed');

    const openGov = createGovernor({
      config: makeConfig({ failureMode: 'fail_open' }),
      now: () => 5000,
      onEvent: (evt) => events.push(evt),
      components: { rateLimiter: faultyLimiter }
    });
    const openRes = openGov.preflight({ runId: 'r-fault', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(openRes.allow, true);
    assert.equal(openRes.failOpen, true);
    assert.equal(events.length, 2);
    assert.equal(events[1].failureMode, 'fail_open');
  });

  it('preserves existing run ledgers across updateConfig()', () => {
    let clock = 1000;
    const gov = createGovernor({ config: makeConfig({ maxUsdPerRun: 0.01 }), now: () => clock });
    gov.preflight({ runId: 'keep-me', messages: [{ role: 'user', content: 'hello' }] });
    gov.recordUsage('keep-me', { model: 'mock-model', promptTokens: 500, completionTokens: 250 });
    const spentBefore = gov.getRun('keep-me').costMicroUsd;
    assert.equal(spentBefore, 1500);

    // Hot-swap config tightening maxUsdPerRun to 0.001 (1000 uUSD)
    gov.updateConfig(makeConfig({ maxUsdPerRun: 0.001 }));
    assert.equal(gov.getRun('keep-me').costMicroUsd, spentBefore);

    const blocked = gov.preflight({ runId: 'keep-me', messages: [{ role: 'user', content: 'next' }] });
    assert.equal(blocked.allow, false);
    assert.equal(blocked.code, 'BUDGET_EXCEEDED');
  });

  it('bounds memory at MAX_STORED_RUNS = 200 across 10,000 runs and evicts idle runs via evictIdle()', () => {
    let clock = 0;
    const gov = createGovernor({ config: makeConfig(), now: () => clock });

    for (let i = 0; i < 10_000; i += 1) {
      clock += 10;
      const runId = `stress-${i}`;
      gov.preflight({ runId, messages: [{ role: 'user', content: `msg-${i}` }] });
      gov.recordUsage(runId, { promptTokens: 10, completionTokens: 10 });
    }

    assert.equal(gov.snapshot().length, MAX_STORED_RUNS);
    assert.equal(gov.getRun('stress-0'), null);
    assert.ok(gov.getRun('stress-9999') !== null);

    // Advance past 1 hour idle TTL and confirm evictIdle clears them all
    const evicted = gov.evictIdle(clock + IDLE_RUN_TTL_MS + 1);
    assert.equal(evicted.length, MAX_STORED_RUNS);
    assert.equal(gov.snapshot().length, 0);
  });

  it('verifies strict purity across every module under src/governor/', () => {
    const govDir = path.join(ROOT_DIR, 'src', 'governor');
    const files = fs.readdirSync(govDir).filter((f) => f.endsWith('.js'));
    assert.ok(files.length >= 9, `Expected >= 9 governor modules, found ${files.length}`);

    const forbidden = [
      /node:http/,
      /node:https/,
      /node:net/,
      /node:dns/,
      /node:fs/,
      /node:child_process/,
      /node:timers/,
      /\bfetch\s*\(/,
      /\bDate\.now\s*\(/,
      /\bsetTimeout\s*\(/,
      /\bsetInterval\s*\(/
    ];

    for (const file of files) {
      const content = fs.readFileSync(path.join(govDir, file), 'utf8');
      for (const pattern of forbidden) {
        assert.doesNotMatch(content, pattern, `Forbidden pattern ${pattern} found in src/governor/${file}`);
      }
    }
  });
});
