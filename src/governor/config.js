const FAILURE_MODES = new Set(['fail_closed', 'fail_open']);
const FORBIDDEN_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MICRO_USD_PER_USD = 1_000_000;

/**
 * Return true for plain JSON-like objects (object literal or null-prototype).
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validate a non-negative finite USD price per million tokens.
 * @param {unknown} value
 * @param {string} label
 * @param {string[]} errors
 * @returns {number | null}
 */
function validatePrice(value, label, errors) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    errors.push(`${label} must be a finite number >= 0`);
    return null;
  }
  // Ensure Milestone 2 integer micro-USD conversion will stay within safe integer bounds.
  if (!Number.isSafeInteger(Math.round(value * MICRO_USD_PER_USD))) {
    errors.push(`${label} exceeds safe micro-USD precision bounds`);
    return null;
  }
  return value;
}

/**
 * Validate and normalize the modelPricing map.
 * @param {unknown} rawPricing
 * @param {string[]} errors
 * @returns {Record<string, { inputPerMTokUsd: number, outputPerMTokUsd: number }> | null}
 */
function validateModelPricing(rawPricing, errors) {
  if (!isPlainObject(rawPricing)) {
    errors.push('modelPricing must be a plain object mapping model IDs to pricing');
    return null;
  }

  const keys = Object.keys(rawPricing);
  if (keys.length === 0) {
    errors.push('modelPricing must contain at least one model entry');
    return null;
  }

  const normalized = {};
  for (const modelId of keys) {
    if (modelId.trim().length === 0 || modelId !== modelId.trim()) {
      errors.push(`modelPricing key "${modelId}" must be a non-empty string without leading/trailing whitespace`);
      continue;
    }
    if (FORBIDDEN_MODEL_KEYS.has(modelId)) {
      errors.push(`modelPricing key "${modelId}" is reserved and not allowed`);
      continue;
    }

    const entry = rawPricing[modelId];
    if (!isPlainObject(entry)) {
      errors.push(`modelPricing["${modelId}"] must be an object`);
      continue;
    }

    const inputPerMTokUsd = validatePrice(
      entry.inputPerMTokUsd,
      `modelPricing["${modelId}"].inputPerMTokUsd`,
      errors
    );
    const outputPerMTokUsd = validatePrice(
      entry.outputPerMTokUsd,
      `modelPricing["${modelId}"].outputPerMTokUsd`,
      errors
    );

    if (inputPerMTokUsd !== null && outputPerMTokUsd !== null) {
      normalized[modelId] = { inputPerMTokUsd, outputPerMTokUsd };
    }
  }

  return normalized;
}

/**
 * Purely validate and normalize a Budget Governor configuration object.
 * @param {unknown} rawConfig
 * @returns {{ ok: true, config: object } | { ok: false, errors: string[] }}
 */
export function validateConfig(rawConfig) {
  if (!isPlainObject(rawConfig)) {
    return { ok: false, errors: ['Config root must be a plain object'] };
  }

  const errors = [];

  const { maxUsdPerRun, maxCallsPerMinute, loopThreshold, failureMode, defaultModel } = rawConfig;

  if (typeof maxUsdPerRun !== 'number' || !Number.isFinite(maxUsdPerRun) || maxUsdPerRun <= 0) {
    errors.push('maxUsdPerRun must be a finite number > 0');
  } else if (!Number.isSafeInteger(Math.round(maxUsdPerRun * MICRO_USD_PER_USD))) {
    errors.push('maxUsdPerRun exceeds safe micro-USD precision bounds');
  }

  if (typeof maxCallsPerMinute !== 'number' || !Number.isInteger(maxCallsPerMinute) || maxCallsPerMinute < 1) {
    errors.push('maxCallsPerMinute must be an integer >= 1');
  }

  if (typeof loopThreshold !== 'number' || !Number.isInteger(loopThreshold) || loopThreshold < 2) {
    errors.push('loopThreshold must be an integer >= 2');
  }

  if (typeof failureMode !== 'string' || !FAILURE_MODES.has(failureMode)) {
    errors.push('failureMode must be "fail_closed" or "fail_open"');
  }

  const normalizedPricing = validateModelPricing(rawConfig.modelPricing, errors);

  if (typeof defaultModel !== 'string' || defaultModel.trim().length === 0) {
    errors.push('defaultModel must be a non-empty string');
  } else if (FORBIDDEN_MODEL_KEYS.has(defaultModel)) {
    errors.push(`defaultModel "${defaultModel}" is reserved and not allowed`);
  } else if (normalizedPricing !== null && !Object.hasOwn(normalizedPricing, defaultModel)) {
    errors.push(`defaultModel "${defaultModel}" must exist in modelPricing`);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    config: {
      maxUsdPerRun,
      maxCallsPerMinute,
      loopThreshold,
      failureMode,
      defaultModel,
      modelPricing: normalizedPricing
    }
  };
}
