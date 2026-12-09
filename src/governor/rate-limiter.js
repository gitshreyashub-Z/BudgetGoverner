import { MAX_STORED_RUNS } from './ledger.js';

export const RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Create a per-run sliding-window calls-per-minute rate limiter.
 * @param {{ windowMs?: number, maxRuns?: number }} [options]
 */
export function createRateLimiter({
  windowMs = RATE_LIMIT_WINDOW_MS,
  maxRuns = MAX_STORED_RUNS
} = {}) {
  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError(`windowMs must be a positive number (got ${windowMs})`);
  }
  if (!Number.isInteger(maxRuns) || maxRuns < 1) {
    throw new RangeError(`maxRuns must be an integer >= 1 (got ${maxRuns})`);
  }

  /** @type {Map<string, number[]>} */
  const windows = new Map();

  function prune(timestamps, nowMs) {
    while (timestamps.length > 0 && nowMs - timestamps[0] >= windowMs) {
      timestamps.shift();
    }
  }

  function touchRun(runId, timestamps) {
    windows.delete(runId);
    windows.set(runId, timestamps);
    while (windows.size > maxRuns) {
      const oldestKey = windows.keys().next().value;
      windows.delete(oldestKey);
    }
  }

  /**
   * Check whether a call is allowed without committing a timestamp yet.
   * @param {string} runId
   * @param {number} maxCallsPerMinute
   * @param {number} nowMs
   * @returns {{ allow: boolean, count: number, limit: number, retryAfterMs: number }}
   */
  function check(runId, maxCallsPerMinute, nowMs) {
    const timestamps = windows.get(runId);
    if (!timestamps) {
      return { allow: true, count: 0, limit: maxCallsPerMinute, retryAfterMs: 0 };
    }

    prune(timestamps, nowMs);
    if (timestamps.length === 0) {
      windows.delete(runId);
      return { allow: true, count: 0, limit: maxCallsPerMinute, retryAfterMs: 0 };
    }

    touchRun(runId, timestamps);

    if (timestamps.length >= maxCallsPerMinute) {
      // Index of oldest timestamp that must expire before count drops below maxCallsPerMinute.
      const blockingIdx = timestamps.length - maxCallsPerMinute;
      const retryAfterMs = Math.max(1, timestamps[blockingIdx] + windowMs - nowMs);
      return {
        allow: false,
        count: timestamps.length,
        limit: maxCallsPerMinute,
        retryAfterMs
      };
    }

    return {
      allow: true,
      count: timestamps.length,
      limit: maxCallsPerMinute,
      retryAfterMs: 0
    };
  }

  /**
   * Record an accepted call timestamp in the run's sliding window.
   * Bounds per-run storage to at most `maxCallsPerMinute + 1` entries.
   * @param {string} runId
   * @param {number} maxCallsPerMinute
   * @param {number} nowMs
   */
  function record(runId, maxCallsPerMinute, nowMs) {
    let timestamps = windows.get(runId);
    if (!timestamps) {
      timestamps = [];
    } else {
      prune(timestamps, nowMs);
    }

    timestamps.push(nowMs);
    const maxEntries = maxCallsPerMinute + 1;
    while (timestamps.length > maxEntries) {
      timestamps.shift();
    }

    touchRun(runId, timestamps);
  }

  /**
   * Check and record atomically for standalone rate-limit checks.
   * @param {string} runId
   * @param {number} maxCallsPerMinute
   * @param {number} nowMs
   */
  function consume(runId, maxCallsPerMinute, nowMs) {
    const result = check(runId, maxCallsPerMinute, nowMs);
    if (result.allow) {
      record(runId, maxCallsPerMinute, nowMs);
    }
    return result;
  }

  function deleteRun(runId) {
    return windows.delete(runId);
  }

  function size() {
    return windows.size;
  }

  return { check, record, consume, deleteRun, size };
}
