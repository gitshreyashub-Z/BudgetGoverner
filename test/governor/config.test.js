import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../../src/governor/config.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeValidConfig(overrides = {}) {
  return {
    maxUsdPerRun: 0.5,
    maxCallsPerMinute: 30,
    loopThreshold: 3,
    failureMode: 'fail_closed',
    defaultModel: 'gemini-3.5-flash-lite',
    modelPricing: {
      'gemini-3.5-flash-lite': { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 },
      'gemini-3.8-flash': { inputPerMTokUsd: 0.3, outputPerMTokUsd: 1.2 },
      'mock-model': { inputPerMTokUsd: 1.0, outputPerMTokUsd: 4.0 }
    },
    ...overrides
  };
}

describe('validateConfig', () => {
  it('accepts the repository governor.config.json defaults', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'governor.config.json'), 'utf8'));
    const res = validateConfig(raw);
    assert.equal(res.ok, true);
    assert.equal(res.config.defaultModel, 'gemini-3.5-flash-lite');
    assert.equal(res.config.maxUsdPerRun, 0.5);
    assert.equal(res.config.maxCallsPerMinute, 30);
    assert.equal(res.config.loopThreshold, 3);
    assert.equal(res.config.failureMode, 'fail_closed');
    assert.ok(Object.hasOwn(res.config.modelPricing, 'gemini-3.8-flash'));
    assert.ok(Object.hasOwn(res.config.modelPricing, 'gemini-4-hydrogen'));
    assert.ok(Object.hasOwn(res.config.modelPricing, 'mock-model'));
  });

  it('accepts boundary valid values including fail_open and zero-price free models', () => {
    const input = makeValidConfig({
      maxUsdPerRun: 0.000001,
      maxCallsPerMinute: 1,
      loopThreshold: 2,
      failureMode: 'fail_open',
      defaultModel: '*',
      modelPricing: {
        '*': { inputPerMTokUsd: 0, outputPerMTokUsd: 0 }
      }
    });

    const res = validateConfig(input);
    assert.equal(res.ok, true);
    assert.deepStrictEqual(res.config, input);

    // Ensure returned config is isolated from caller mutations.
    input.modelPricing['*'].inputPerMTokUsd = 99;
    assert.equal(res.config.modelPricing['*'].inputPerMTokUsd, 0);
  });

  it('rejects non-object roots', () => {
    for (const invalid of [null, undefined, [], 'str', 42, true]) {
      const res = validateConfig(invalid);
      assert.equal(res.ok, false);
      assert.ok(res.errors.length > 0);
    }
  });

  it('rejects invalid maxUsdPerRun values', () => {
    for (const val of [0, -0.1, Number.NaN, Infinity, -Infinity, '0.5', null]) {
      const res = validateConfig(makeValidConfig({ maxUsdPerRun: val }));
      assert.equal(res.ok, false, `Expected failure for maxUsdPerRun=${String(val)}`);
      assert.match(res.errors.join(' | '), /maxUsdPerRun/);
    }
  });

  it('rejects non-integer or < 1 maxCallsPerMinute values', () => {
    for (const val of [0, -5, 1.5, Number.NaN, Infinity, '30', null]) {
      const res = validateConfig(makeValidConfig({ maxCallsPerMinute: val }));
      assert.equal(res.ok, false, `Expected failure for maxCallsPerMinute=${String(val)}`);
      assert.match(res.errors.join(' | '), /maxCallsPerMinute/);
    }
  });

  it('rejects non-integer or < 2 loopThreshold values', () => {
    for (const val of [1, 0, -1, 2.5, Number.NaN, '3', null]) {
      const res = validateConfig(makeValidConfig({ loopThreshold: val }));
      assert.equal(res.ok, false, `Expected failure for loopThreshold=${String(val)}`);
      assert.match(res.errors.join(' | '), /loopThreshold/);
    }
  });

  it('rejects invalid failureMode values', () => {
    for (const val of ['allow', 'FAIL_CLOSED', '', null, 123]) {
      const res = validateConfig(makeValidConfig({ failureMode: val }));
      assert.equal(res.ok, false, `Expected failure for failureMode=${String(val)}`);
      assert.match(res.errors.join(' | '), /failureMode/);
    }
  });

  it('rejects missing, unpriced, or prototype-polluting defaultModel', () => {
    for (const val of ['', '   ', 'unknown-model', 'toString', 'constructor', null]) {
      const res = validateConfig(makeValidConfig({ defaultModel: val }));
      assert.equal(res.ok, false, `Expected failure for defaultModel=${String(val)}`);
      assert.match(res.errors.join(' | '), /defaultModel/);
    }
  });

  it('rejects invalid modelPricing maps and negative/non-finite prices', () => {
    const cases = [
      null,
      [],
      {},
      { 'gemini-3.5-flash-lite': null },
      { 'gemini-3.5-flash-lite': { inputPerMTokUsd: -0.01, outputPerMTokUsd: 0.4 } },
      { 'gemini-3.5-flash-lite': { inputPerMTokUsd: 0.1, outputPerMTokUsd: Number.NaN } },
      { 'gemini-3.5-flash-lite': { inputPerMTokUsd: Infinity, outputPerMTokUsd: 0.4 } },
      { 'gemini-3.5-flash-lite': { inputPerMTokUsd: '0.1', outputPerMTokUsd: 0.4 } },
      { ' spaced-model ': { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 } },
      JSON.parse('{"__proto__":{"inputPerMTokUsd":0.1,"outputPerMTokUsd":0.4},"gemini-3.5-flash-lite":{"inputPerMTokUsd":0.1,"outputPerMTokUsd":0.4}}')
    ];

    for (const pricing of cases) {
      const res = validateConfig(makeValidConfig({ modelPricing: pricing }));
      assert.equal(res.ok, false);
      assert.match(res.errors.join(' | '), /modelPricing/);
    }
  });

  it('enforces src/governor/config.js purity with zero forbidden imports or globals', () => {
    const source = fs.readFileSync(path.join(ROOT_DIR, 'src', 'governor', 'config.js'), 'utf8');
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
    for (const pattern of forbidden) {
      assert.doesNotMatch(source, pattern, `Forbidden API matched in config.js: ${pattern}`);
    }
  });
});
