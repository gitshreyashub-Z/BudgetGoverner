const MICRO_USD_PER_USD = 1_000_000;
const MICRO_USD_BIGINT = 1_000_000n;
const CEIL_OFFSET_BIGINT = 999_999n;

/**
 * Convert a USD amount to integer micro-USD.
 * @param {number} usd
 * @returns {number}
 */
export function usdToMicroUsd(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) {
    throw new TypeError(`USD amount must be a finite number (got ${usd})`);
  }
  return Math.round(usd * MICRO_USD_PER_USD);
}

/**
 * Convert integer micro-USD to numeric USD rounded to 6 decimal places.
 * @param {number} microUsd
 * @returns {number}
 */
export function microUsdToUsd(microUsd) {
  if (typeof microUsd !== 'number' || !Number.isFinite(microUsd)) {
    return 0;
  }
  return Number((Math.trunc(microUsd) / MICRO_USD_PER_USD).toFixed(6));
}

/**
 * Format integer micro-USD as an exact 6-decimal USD string without float drift.
 * @param {number} microUsd
 * @returns {string}
 */
export function formatMicroUsd(microUsd) {
  const intMicro = Number.isFinite(microUsd) ? Math.trunc(microUsd) : 0;
  const sign = intMicro < 0 ? '-' : '';
  const abs = Math.abs(intMicro);
  const whole = Math.floor(abs / MICRO_USD_PER_USD);
  const frac = String(abs % MICRO_USD_PER_USD).padStart(6, '0');
  return `${sign}${whole}.${frac}`;
}

/**
 * Pre-compile validated config pricing into integer micro-USD per million tokens.
 * @param {{ defaultModel: string, modelPricing: Record<string, { inputPerMTokUsd: number, outputPerMTokUsd: number }> }} config
 * @returns {{ defaultModel: string, models: Record<string, { inputMicroUsdPerMTok: bigint, outputMicroUsdPerMTok: bigint }> }}
 */
export function buildPricingTable(config) {
  const models = {};
  for (const [modelId, rates] of Object.entries(config.modelPricing)) {
    models[modelId] = {
      inputMicroUsdPerMTok: BigInt(usdToMicroUsd(rates.inputPerMTokUsd)),
      outputMicroUsdPerMTok: BigInt(usdToMicroUsd(rates.outputPerMTokUsd))
    };
  }
  return {
    defaultModel: config.defaultModel,
    models
  };
}

/**
 * Resolve per-token rates for a model with `*` then `defaultModel` fallback.
 * @param {ReturnType<typeof buildPricingTable>} pricingTable
 * @param {string | undefined} model
 */
export function resolveModelPricing(pricingTable, model) {
  if (typeof model === 'string' && Object.hasOwn(pricingTable.models, model)) {
    return {
      ...pricingTable.models[model],
      resolvedModel: model,
      pricingFallback: false
    };
  }

  if (Object.hasOwn(pricingTable.models, '*')) {
    return {
      ...pricingTable.models['*'],
      resolvedModel: '*',
      pricingFallback: true
    };
  }

  return {
    ...pricingTable.models[pricingTable.defaultModel],
    resolvedModel: pricingTable.defaultModel,
    pricingFallback: true
  };
}

/**
 * Normalize a token count to a non-negative integer BigInt.
 * @param {unknown} tokens
 * @returns {bigint}
 */
function toNonNegativeTokenBigInt(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) {
    return 0n;
  }
  return BigInt(Math.trunc(tokens));
}

/**
 * Compute exact integer micro-USD cost using BigInt ceiling division.
 * Avoids IEEE-754 float drift such as `100 * 0.14 === 14.000000000000002`.
 * @param {{ pricingTable: ReturnType<typeof buildPricingTable>, model?: string, promptTokens?: number, completionTokens?: number }} params
 * @returns {{ costMicroUsd: number, resolvedModel: string, pricingFallback: boolean }}
 */
export function calculateCostMicroUsd({ pricingTable, model, promptTokens = 0, completionTokens = 0 }) {
  const resolved = resolveModelPricing(pricingTable, model);
  const pTokens = toNonNegativeTokenBigInt(promptTokens);
  const cTokens = toNonNegativeTokenBigInt(completionTokens);

  const numerator =
    pTokens * resolved.inputMicroUsdPerMTok + cTokens * resolved.outputMicroUsdPerMTok;
  const costMicroUsd =
    numerator === 0n ? 0 : Number((numerator + CEIL_OFFSET_BIGINT) / MICRO_USD_BIGINT);

  return {
    costMicroUsd,
    resolvedModel: resolved.resolvedModel,
    pricingFallback: resolved.pricingFallback
  };
}
