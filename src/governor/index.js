import { validateConfig } from './config.js';
import { createLedger, IDLE_RUN_TTL_MS, MAX_STORED_EVENTS, MAX_STORED_RUNS } from './ledger.js';
import { createLoopDetector } from './loop-detector.js';
import { createPolicy } from './policy.js';
import { formatMicroUsd, microUsdToUsd, usdToMicroUsd } from './pricing.js';
import { RATE_LIMIT_WINDOW_MS, createRateLimiter } from './rate-limiter.js';
import { RingBuffer } from './ring-buffer.js';

export {
  IDLE_RUN_TTL_MS,
  MAX_STORED_EVENTS,
  MAX_STORED_RUNS,
  RATE_LIMIT_WINDOW_MS,
  RingBuffer,
  formatMicroUsd,
  microUsdToUsd,
  usdToMicroUsd,
  validateConfig
};

/**
 * Create a pure Budget Governor instance with injected `now()` clock.
 * @param {{ config: unknown, now: () => number, onEvent?: (evt: object) => void, components?: { ledger?: any, rateLimiter?: any, loopDetector?: any } }} options
 */
export function createGovernor({ config, now, onEvent, components = {} } = {}) {
  if (typeof now !== 'function') {
    throw new TypeError('createGovernor requires an injected now() clock function');
  }

  const validated = validateConfig(config);
  if (!validated.ok) {
    throw new Error(`Invalid governor config: ${validated.errors.join('; ')}`);
  }

  const rateLimiter = components.rateLimiter ?? createRateLimiter({ maxRuns: MAX_STORED_RUNS });
  const loopDetector = components.loopDetector ?? createLoopDetector({ maxRuns: MAX_STORED_RUNS });
  const ledger =
    components.ledger ??
    createLedger({
      maxRuns: MAX_STORED_RUNS,
      idleTtlMs: IDLE_RUN_TTL_MS,
      onEvict: (evictedRunId) => {
        rateLimiter.deleteRun(evictedRunId);
        loopDetector.deleteRun(evictedRunId);
      }
    });

  const policy = createPolicy({
    config: validated.config,
    now,
    ledger,
    rateLimiter,
    loopDetector,
    onEvent
  });

  return {
    preflight: policy.preflight,
    beginStream: policy.beginStream,
    checkStreamProgress: policy.checkStreamProgress,
    recordUsage: policy.recordUsage,
    endStream: policy.endStream,
    evictIdle: policy.evictIdle,
    snapshot: policy.snapshot,
    getRun: policy.getRun,
    getConfig: policy.getConfig,
    updateConfig: policy.updateConfig
  };
}
