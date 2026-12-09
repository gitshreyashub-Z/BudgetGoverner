import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildPricingTable,
  calculateCostMicroUsd,
  formatMicroUsd,
  microUsdToUsd,
  usdToMicroUsd
} from '../../src/governor/pricing.js';

describe('pricing (BigInt exact micro-USD)', () => {
  const baseConfig = {
    defaultModel: 'gemini-3.5-flash-lite',
    modelPricing: {
      'gemini-3.5-flash-lite': { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 },
      'float-tricky': { inputPerMTokUsd: 0.14, outputPerMTokUsd: 0.29 },
      free: { inputPerMTokUsd: 0, outputPerMTokUsd: 0 }
    }
  };

  it('avoids IEEE-754 float drift on tricky cases like 100 * 0.14', () => {
    // In IEEE-754 float: 100 * 0.14 === 14.000000000000002, Math.ceil === 15!
    assert.equal(Math.ceil(100 * 0.14), 15);

    const table = buildPricingTable(baseConfig);
    const exact = calculateCostMicroUsd({
      pricingTable: table,
      model: 'float-tricky',
      promptTokens: 100,
      completionTokens: 0
    });
    assert.equal(exact.costMicroUsd, 14);
    assert.equal(exact.pricingFallback, false);

    // 1_000_000 input tokens at $0.14/MTok + 1_000_000 output tokens at $0.29/MTok = 430_000 µUSD
    const oneMTok = calculateCostMicroUsd({
      pricingTable: table,
      model: 'float-tricky',
      promptTokens: 1_000_000,
      completionTokens: 1_000_000
    });
    assert.equal(oneMTok.costMicroUsd, 430_000);
  });

  it('rounds fractional micro-USD up via ceiling division and returns 0 for zero tokens/rates', () => {
    const table = buildPricingTable(baseConfig);
    const oneTok = calculateCostMicroUsd({
      pricingTable: table,
      model: 'gemini-3.5-flash-lite',
      promptTokens: 1,
      completionTokens: 0
    });
    assert.equal(oneTok.costMicroUsd, 1);

    const zeroCost = calculateCostMicroUsd({
      pricingTable: table,
      model: 'free',
      promptTokens: 5000,
      completionTokens: 5000
    });
    assert.equal(zeroCost.costMicroUsd, 0);
  });

  it('supports wildcard "*" fallback before defaultModel fallback and flags pricingFallback', () => {
    const withoutWildcard = buildPricingTable(baseConfig);
    const defFallback = calculateCostMicroUsd({
      pricingTable: withoutWildcard,
      model: 'unknown-xyz',
      promptTokens: 1000,
      completionTokens: 1000
    });
    assert.equal(defFallback.pricingFallback, true);
    assert.equal(defFallback.resolvedModel, 'gemini-3.5-flash-lite');
    assert.equal(defFallback.costMicroUsd, 500); // 100 + 400

    // Prototype keys must not bypass fallback
    const protoFallback = calculateCostMicroUsd({
      pricingTable: withoutWildcard,
      model: 'toString',
      promptTokens: 1000,
      completionTokens: 0
    });
    assert.equal(protoFallback.pricingFallback, true);
    assert.equal(protoFallback.costMicroUsd, 100);

    const withWildcard = buildPricingTable({
      ...baseConfig,
      modelPricing: {
        ...baseConfig.modelPricing,
        '*': { inputPerMTokUsd: 2.0, outputPerMTokUsd: 6.0 }
      }
    });
    const starFallback = calculateCostMicroUsd({
      pricingTable: withWildcard,
      model: 'unknown-xyz',
      promptTokens: 1000,
      completionTokens: 1000
    });
    assert.equal(starFallback.pricingFallback, true);
    assert.equal(starFallback.resolvedModel, '*');
    assert.equal(starFallback.costMicroUsd, 8000);
  });

  it('converts and formats micro-USD cleanly', () => {
    assert.equal(usdToMicroUsd(0.5), 500_000);
    assert.equal(microUsdToUsd(501_200), 0.5012);
    assert.equal(formatMicroUsd(12_450), '0.012450');
    assert.equal(formatMicroUsd(0), '0.000000');
  });
});
