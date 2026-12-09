import { validateConfig } from './config.js';
import {
  buildPricingTable,
  calculateCostMicroUsd,
  formatMicroUsd,
  microUsdToUsd,
  usdToMicroUsd
} from './pricing.js';
import { estimatePromptTokens } from './tokens.js';

/**
 * Create the pure policy coordinator over pricing, ledger, rate limiter, and loop detector.
 * @param {{ config: object, now: () => number, ledger: any, rateLimiter: any, loopDetector: any, onEvent?: (evt: object) => void }} deps
 */
export function createPolicy({ config, now, ledger, rateLimiter, loopDetector, onEvent }) {
  let currentConfig = config;
  let pricingTable = buildPricingTable(config);

  function resolveModel(model) {
    return typeof model === 'string' && model.trim().length > 0
      ? model.trim()
      : currentConfig.defaultModel;
  }

  function resolveLimitMicroUsd(runId, budgetOverrideMicroUsd) {
    if (
      typeof budgetOverrideMicroUsd === 'number' &&
      Number.isInteger(budgetOverrideMicroUsd) &&
      budgetOverrideMicroUsd > 0
    ) {
      return budgetOverrideMicroUsd;
    }
    const existing = ledger.getRun(runId);
    if (existing && existing.limitOverrideMicroUsd !== null) {
      return existing.limitOverrideMicroUsd;
    }
    return usdToMicroUsd(currentConfig.maxUsdPerRun);
  }

  function remainingFrom(limitMicroUsd, spentMicroUsd) {
    return Math.max(0, limitMicroUsd - spentMicroUsd);
  }

  function emitGovernorError(runId, err, nowMs) {
    try {
      onEvent?.({
        type: 'governor.error',
        runId: runId ?? null,
        ts: nowMs,
        failureMode: currentConfig.failureMode,
        message: err instanceof Error ? err.message : String(err)
      });
    } catch {
      // Event observers must never crash policy fallback handling.
    }
  }

  /**
   * Run preflight checks in deterministic cheapest-first order: rate limit -> loop -> budget.
   */
  function preflight({ runId, model, messages = [], maxTokens, budgetOverrideMicroUsd } = {}) {
    const nowMs = now();
    const override =
      typeof budgetOverrideMicroUsd === 'number' &&
      Number.isInteger(budgetOverrideMicroUsd) &&
      budgetOverrideMicroUsd > 0
        ? budgetOverrideMicroUsd
        : null;

    try {
      if (typeof runId !== 'string' || runId.length === 0) {
        throw new Error('preflight requires a non-empty string runId');
      }

      const effectiveModel = resolveModel(model);
      const limitMicroUsd = resolveLimitMicroUsd(runId, override);
      const promptTokens = estimatePromptTokens(messages);
      const inputCost = calculateCostMicroUsd({
        pricingTable,
        model: effectiveModel,
        promptTokens,
        completionTokens: 0
      });

      const existing = ledger.getRun(runId);
      const spentMicroUsd = existing?.costMicroUsd ?? 0;
      const inFlightMicroUsd = existing?.inFlightMicroUsd ?? 0;
      const remainingMicroUsd = remainingFrom(limitMicroUsd, spentMicroUsd);
      const estimate = {
        promptTokens,
        inputMicroUsd: inputCost.costMicroUsd,
        maxTokens: typeof maxTokens === 'number' ? maxTokens : null
      };

      const rateCheck = rateLimiter.check(runId, currentConfig.maxCallsPerMinute, nowMs);
      if (!rateCheck.allow) {
        const message = `Run '${runId}' exceeded rate limit of ${currentConfig.maxCallsPerMinute} calls per minute.`;
        ledger.recordBlocked(runId, {
          nowMs,
          code: 'RATE_LIMIT_EXCEEDED',
          reason: message,
          limitOverrideMicroUsd: override
        });
        return {
          allow: false,
          status: 429,
          code: 'RATE_LIMIT_EXCEEDED',
          message,
          retryAfterMs: rateCheck.retryAfterMs,
          details: {
            retryAfterMs: rateCheck.retryAfterMs,
            limitPerMinute: currentConfig.maxCallsPerMinute,
            callsInWindow: rateCheck.count
          },
          model: inputCost.resolvedModel,
          pricingFallback: inputCost.pricingFallback,
          estimate,
          spentMicroUsd,
          remainingMicroUsd,
          limitMicroUsd
        };
      }

      const loopCheck = loopDetector.check(runId, {
        model: effectiveModel,
        messages,
        threshold: currentConfig.loopThreshold
      });
      if (!loopCheck.allow) {
        const message = `Run '${runId}' detected a runaway loop (${loopCheck.repeatCount} identical turns, hash ${loopCheck.promptHash}).`;
        ledger.recordBlocked(runId, {
          nowMs,
          code: 'LOOP_DETECTED',
          reason: message,
          limitOverrideMicroUsd: override
        });
        return {
          allow: false,
          status: 429,
          code: 'LOOP_DETECTED',
          message,
          details: {
            repeatCount: loopCheck.repeatCount,
            promptHash: loopCheck.promptHash
          },
          model: inputCost.resolvedModel,
          pricingFallback: inputCost.pricingFallback,
          estimate,
          spentMicroUsd,
          remainingMicroUsd,
          limitMicroUsd
        };
      }

      const projectedMicroUsd = spentMicroUsd + inFlightMicroUsd + inputCost.costMicroUsd;
      if (spentMicroUsd >= limitMicroUsd || projectedMicroUsd > limitMicroUsd) {
        const message = `Run '${runId}' exceeded its budget of $${formatMicroUsd(limitMicroUsd)} (spent $${formatMicroUsd(spentMicroUsd)}).`;
        ledger.recordBlocked(runId, {
          nowMs,
          code: 'BUDGET_EXCEEDED',
          reason: message,
          limitOverrideMicroUsd: override
        });
        return {
          allow: false,
          status: 402,
          code: 'BUDGET_EXCEEDED',
          message,
          details: {
            spentUsd: microUsdToUsd(spentMicroUsd),
            limitUsd: microUsdToUsd(limitMicroUsd),
            estimatedInputUsd: microUsdToUsd(inputCost.costMicroUsd)
          },
          model: inputCost.resolvedModel,
          pricingFallback: inputCost.pricingFallback,
          estimate,
          spentMicroUsd,
          remainingMicroUsd,
          limitMicroUsd
        };
      }

      rateLimiter.record(runId, currentConfig.maxCallsPerMinute, nowMs);
      loopDetector.record(runId, {
        hashes: loopCheck.hashes,
        threshold: currentConfig.loopThreshold
      });
      ledger.touchAllowed(runId, nowMs, override);

      return {
        allow: true,
        model: inputCost.resolvedModel,
        pricingFallback: inputCost.pricingFallback,
        estimate,
        spentMicroUsd,
        remainingMicroUsd,
        limitMicroUsd
      };
    } catch (err) {
      emitGovernorError(runId, err, nowMs);
      if (currentConfig.failureMode === 'fail_open') {
        const fallbackLimit = usdToMicroUsd(currentConfig.maxUsdPerRun);
        return {
          allow: true,
          failOpen: true,
          governorError: err instanceof Error ? err.message : String(err),
          model: resolveModel(model),
          pricingFallback: false,
          estimate: { promptTokens: 0, inputMicroUsd: 0, maxTokens: null },
          spentMicroUsd: 0,
          remainingMicroUsd: fallbackLimit,
          limitMicroUsd: fallbackLimit
        };
      }
      return {
        allow: false,
        status: 503,
        code: 'GOVERNOR_ERROR',
        message: 'Budget governor encountered an internal error under fail_closed policy.',
        details: null,
        spentMicroUsd: 0,
        remainingMicroUsd: 0,
        limitMicroUsd: usdToMicroUsd(currentConfig.maxUsdPerRun)
      };
    }
  }

  /**
   * Register an in-flight stream reservation for a run.
   */
  function beginStream(runId, streamId, estimatedInputMicroUsd = 0, budgetOverrideMicroUsd = null) {
    const override =
      typeof budgetOverrideMicroUsd === 'number' &&
      Number.isInteger(budgetOverrideMicroUsd) &&
      budgetOverrideMicroUsd > 0
        ? budgetOverrideMicroUsd
        : null;
    return ledger.beginStream(runId, streamId, estimatedInputMicroUsd, now(), override);
  }

  /**
   * Check whether a streaming response has crossed `maxUsdPerRun` mid-stream.
   */
  function checkStreamProgress(
    runId,
    { model, promptTokens = 0, completionTokensSoFar = 0, streamId, budgetOverrideMicroUsd } = {}
  ) {
    const nowMs = now();
    try {
      const effectiveModel = resolveModel(model);
      const limitMicroUsd = resolveLimitMicroUsd(runId, budgetOverrideMicroUsd);
      const cost = calculateCostMicroUsd({
        pricingTable,
        model: effectiveModel,
        promptTokens,
        completionTokens: completionTokensSoFar
      });

      const run = ledger.getRun(runId);
      const spentMicroUsd = run?.costMicroUsd ?? 0;
      const currentReservation = streamId ? ledger.getStreamReservation(runId, streamId) : 0;
      const otherInFlight = Math.max(0, (run?.inFlightMicroUsd ?? 0) - currentReservation);
      const projectedMicroUsd = spentMicroUsd + otherInFlight + cost.costMicroUsd;

      if (projectedMicroUsd > limitMicroUsd) {
        const projectedSpent = spentMicroUsd + cost.costMicroUsd;
        return {
          abort: true,
          status: 402,
          code: 'BUDGET_EXCEEDED',
          message: `Run '${runId}' exceeded its budget of $${formatMicroUsd(limitMicroUsd)} mid-stream (projected $${formatMicroUsd(projectedSpent)}).`,
          details: {
            spentUsd: microUsdToUsd(projectedSpent),
            limitUsd: microUsdToUsd(limitMicroUsd),
            abortedMidStream: true
          },
          spentMicroUsd,
          estimatedStreamMicroUsd: cost.costMicroUsd,
          limitMicroUsd
        };
      }

      if (streamId !== undefined && streamId !== null) {
        ledger.updateStreamReservation(runId, streamId, cost.costMicroUsd, nowMs);
      }

      return {
        abort: false,
        estimatedStreamMicroUsd: cost.costMicroUsd,
        projectedMicroUsd,
        limitMicroUsd
      };
    } catch (err) {
      emitGovernorError(runId, err, nowMs);
      if (currentConfig.failureMode === 'fail_open') {
        return {
          abort: false,
          failOpen: true,
          governorError: err instanceof Error ? err.message : String(err)
        };
      }
      return {
        abort: true,
        status: 503,
        code: 'GOVERNOR_ERROR',
        message: 'Budget governor encountered an internal error mid-stream under fail_closed policy.',
        details: null
      };
    }
  }

  /**
   * Commit final or estimated token usage and cost for a completed or aborted call.
   */
  function recordUsage(
    runId,
    {
      model,
      promptTokens = 0,
      completionTokens = 0,
      estimated = false,
      streamId,
      aborted = false,
      blockCode = null,
      blockReason = null
    } = {}
  ) {
    const effectiveModel = resolveModel(model);
    const cost = calculateCostMicroUsd({
      pricingTable,
      model: effectiveModel,
      promptTokens,
      completionTokens
    });

    const updatedRun = ledger.recordUsage(runId, {
      promptTokens,
      completionTokens,
      costMicroUsd: cost.costMicroUsd,
      nowMs: now(),
      streamId,
      aborted,
      blockCode,
      blockReason
    });

    const limitMicroUsd = resolveLimitMicroUsd(runId, null);
    const remainingMicroUsd = remainingFrom(limitMicroUsd, updatedRun.costMicroUsd);

    return {
      runId,
      model: cost.resolvedModel,
      pricingFallback: cost.pricingFallback,
      promptTokens,
      completionTokens,
      costMicroUsd: cost.costMicroUsd,
      estimated: Boolean(estimated),
      totalSpentMicroUsd: updatedRun.costMicroUsd,
      remainingMicroUsd,
      limitMicroUsd,
      run: updatedRun
    };
  }

  function endStream(runId, streamId) {
    ledger.endStream(runId, streamId);
  }

  function evictIdle(nowMs = now()) {
    return ledger.evictIdle(nowMs);
  }

  function snapshot() {
    return ledger.snapshot();
  }

  function getRun(runId) {
    return ledger.getRun(runId);
  }

  function getConfig() {
    return currentConfig;
  }

  /**
   * Atomically validate and swap active config while preserving existing run ledgers.
   * @param {unknown} nextRawConfig
   */
  function updateConfig(nextRawConfig) {
    const validated = validateConfig(nextRawConfig);
    if (!validated.ok) {
      throw new Error(`Invalid governor config: ${validated.errors.join('; ')}`);
    }
    currentConfig = validated.config;
    pricingTable = buildPricingTable(validated.config);
    return currentConfig;
  }

  return {
    preflight,
    beginStream,
    checkStreamProgress,
    recordUsage,
    endStream,
    evictIdle,
    snapshot,
    getRun,
    getConfig,
    updateConfig
  };
}
