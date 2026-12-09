export const MAX_STORED_RUNS = 200;
export const MAX_STORED_EVENTS = 500;
export const IDLE_RUN_TTL_MS = 60 * 60 * 1000;

/**
 * Recompute total in-flight micro-USD from active streams map.
 * @param {Map<string, number>} activeStreams
 * @returns {number}
 */
function sumInFlight(activeStreams) {
  let total = 0;
  for (const amount of activeStreams.values()) {
    total += amount;
  }
  return total;
}

/**
 * Build a safe read-only view of a run ledger entry without internal Maps.
 * @param {object} run
 * @returns {object}
 */
function toPublicRun(run) {
  return {
    runId: run.runId,
    promptTokens: run.promptTokens,
    completionTokens: run.completionTokens,
    costMicroUsd: run.costMicroUsd,
    inFlightMicroUsd: run.inFlightMicroUsd,
    calls: run.calls,
    blockedCalls: run.blockedCalls,
    startedAt: run.startedAt,
    lastActivityAt: run.lastActivityAt,
    status: run.status,
    limitOverrideMicroUsd: run.limitOverrideMicroUsd,
    lastBlockCode: run.lastBlockCode,
    lastBlockReason: run.lastBlockReason
  };
}

/**
 * Create a bounded per-run cost/token ledger with idle-first then LRU eviction.
 * @param {{ maxRuns?: number, idleTtlMs?: number, onEvict?: (runId: string) => void }} [options]
 */
export function createLedger({
  maxRuns = MAX_STORED_RUNS,
  idleTtlMs = IDLE_RUN_TTL_MS,
  onEvict
} = {}) {
  if (!Number.isInteger(maxRuns) || maxRuns < 1) {
    throw new RangeError(`maxRuns must be an integer >= 1 (got ${maxRuns})`);
  }
  if (typeof idleTtlMs !== 'number' || !Number.isFinite(idleTtlMs) || idleTtlMs < 0) {
    throw new RangeError(`idleTtlMs must be a finite number >= 0 (got ${idleTtlMs})`);
  }

  /** @type {Map<string, any>} */
  const runs = new Map();

  function deleteRunEntry(runId) {
    if (runs.delete(runId)) {
      onEvict?.(runId);
      return true;
    }
    return false;
  }

  function touch(run, nowMs) {
    run.lastActivityAt = nowMs;
    runs.delete(run.runId);
    runs.set(run.runId, run);
  }

  /**
   * Evict runs idle longer than idleTtlMs, then trim oldest LRU if over maxRuns.
   * @param {number} nowMs
   * @returns {string[]} Evicted run IDs
   */
  function evictIdle(nowMs) {
    const evicted = [];

    for (const [runId, run] of runs.entries()) {
      if (run.activeStreams.size === 0 && nowMs - run.lastActivityAt > idleTtlMs) {
        deleteRunEntry(runId);
        evicted.push(runId);
      }
    }

    while (runs.size > maxRuns) {
      const victimId = findLruVictim();
      if (victimId === null) break;
      deleteRunEntry(victimId);
      evicted.push(victimId);
    }

    return evicted;
  }

  function findLruVictim() {
    let fallbackId = null;
    for (const [runId, run] of runs.entries()) {
      if (fallbackId === null) {
        fallbackId = runId;
      }
      if (run.activeStreams.size === 0) {
        return runId;
      }
    }
    return fallbackId;
  }

  function ensureRun(runId, nowMs, limitOverrideMicroUsd = null) {
    const existing = runs.get(runId);
    if (existing) {
      touch(existing, nowMs);
      if (limitOverrideMicroUsd !== null && existing.limitOverrideMicroUsd === null) {
        existing.limitOverrideMicroUsd = limitOverrideMicroUsd;
      }
      return existing;
    }

    if (runs.size >= maxRuns) {
      evictIdle(nowMs);
      while (runs.size >= maxRuns) {
        const victimId = findLruVictim();
        if (victimId === null) break;
        deleteRunEntry(victimId);
      }
    }

    const entry = {
      runId,
      promptTokens: 0,
      completionTokens: 0,
      costMicroUsd: 0,
      inFlightMicroUsd: 0,
      calls: 0,
      blockedCalls: 0,
      startedAt: nowMs,
      lastActivityAt: nowMs,
      status: 'active',
      limitOverrideMicroUsd,
      lastBlockCode: null,
      lastBlockReason: null,
      activeStreams: new Map()
    };
    runs.set(runId, entry);
    return entry;
  }

  function getRun(runId) {
    const run = runs.get(runId);
    return run ? toPublicRun(run) : null;
  }

  function touchAllowed(runId, nowMs, limitOverrideMicroUsd = null) {
    const run = ensureRun(runId, nowMs, limitOverrideMicroUsd);
    run.status = 'active';
    return toPublicRun(run);
  }

  function recordBlocked(runId, { nowMs, code, reason, limitOverrideMicroUsd = null }) {
    const run = ensureRun(runId, nowMs, limitOverrideMicroUsd);
    run.blockedCalls += 1;
    run.status = 'blocked';
    run.lastBlockCode = code || null;
    run.lastBlockReason = reason || null;
    return toPublicRun(run);
  }

  function beginStream(runId, streamId, estimatedInputMicroUsd = 0, nowMs, limitOverrideMicroUsd = null) {
    const run = ensureRun(runId, nowMs, limitOverrideMicroUsd);
    const amount = Math.max(0, Math.trunc(estimatedInputMicroUsd));
    run.activeStreams.set(streamId, amount);
    run.inFlightMicroUsd = sumInFlight(run.activeStreams);
    run.status = 'active';
    return toPublicRun(run);
  }

  function updateStreamReservation(runId, streamId, estimatedStreamMicroUsd, nowMs) {
    const run = runs.get(runId);
    if (!run || !run.activeStreams.has(streamId)) {
      return 0;
    }
    const prev = run.activeStreams.get(streamId) ?? 0;
    const next = Math.max(prev, Math.max(0, Math.trunc(estimatedStreamMicroUsd)));
    run.activeStreams.set(streamId, next);
    run.inFlightMicroUsd = sumInFlight(run.activeStreams);
    touch(run, nowMs);
    return next;
  }

  function getStreamReservation(runId, streamId) {
    const run = runs.get(runId);
    if (!run || !streamId) {
      return 0;
    }
    return run.activeStreams.get(streamId) ?? 0;
  }

  function endStream(runId, streamId) {
    const run = runs.get(runId);
    if (!run) {
      return;
    }
    if (run.activeStreams.delete(streamId)) {
      run.inFlightMicroUsd = sumInFlight(run.activeStreams);
    }
  }

  function recordUsage(
    runId,
    {
      promptTokens = 0,
      completionTokens = 0,
      costMicroUsd = 0,
      nowMs,
      streamId,
      aborted = false,
      blockCode = null,
      blockReason = null
    }
  ) {
    const run = ensureRun(runId, nowMs);
    if (streamId !== undefined && streamId !== null) {
      run.activeStreams.delete(streamId);
      run.inFlightMicroUsd = sumInFlight(run.activeStreams);
    }

    run.promptTokens += Math.max(0, Math.trunc(promptTokens));
    run.completionTokens += Math.max(0, Math.trunc(completionTokens));
    run.costMicroUsd += Math.max(0, Math.trunc(costMicroUsd));
    run.calls += 1;

    if (aborted) {
      run.blockedCalls += 1;
      run.status = 'blocked';
      run.lastBlockCode = blockCode || 'BUDGET_EXCEEDED';
      run.lastBlockReason = blockReason || null;
    } else {
      run.status = 'active';
    }

    return toPublicRun(run);
  }

  function snapshot() {
    const out = [];
    for (const run of runs.values()) {
      out.push(toPublicRun(run));
    }
    return out;
  }

  function size() {
    return runs.size;
  }

  return {
    getRun,
    touchAllowed,
    recordBlocked,
    beginStream,
    updateStreamReservation,
    getStreamReservation,
    endStream,
    recordUsage,
    evictIdle,
    snapshot,
    size
  };
}
