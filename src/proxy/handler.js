import { randomUUID } from 'node:crypto';
import { estimateResponseCompletionTokens } from '../governor/tokens.js';
import {
  buildDiagnosticHeaders,
  formatSseErrorEvent,
  redactSecrets,
  sendOpenAiError
} from './errors.js';
import { createSseInspector } from './sse.js';
import { DEFAULT_PROVIDER_URLS, resolveProviderTarget } from './providers.js';
import {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  buildUpstreamHeaders,
  fetchUpstream,
  filterUpstreamResponseHeaders
} from './upstream.js';

export const MAX_BODY_BYTES = 1_048_576;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read and parse a JSON request body bounded by `MAX_BODY_BYTES`.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<{ ok: true, body: any } | { ok: false, status: number, code: string, message: string }>}
 */
export async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      req.destroy?.();
      return {
        ok: false,
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: `Request body exceeds maximum size of ${maxBytes} bytes.`
      };
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString('utf8');
  try {
    return { ok: true, body: JSON.parse(rawText) };
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Request body must be valid JSON.'
    };
  }
}

function writeChunkWithDrain(res, chunk) {
  if (res.writableEnded || res.destroyed) {
    return Promise.resolve();
  }
  const canContinue = res.write(chunk);
  if (canContinue) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onDone = () => {
      res.off('drain', onDone);
      res.off('close', onDone);
      resolve();
    };
    res.once('drain', onDone);
    res.once('close', onDone);
  });
}

function parseNonNegativeInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : null;
}

/**
 * Create HTTP handlers for `/v1/chat/completions` and `/v1/models`.
 */
export function createProxyHandler({
  governor,
  runIdResolver,
  events,
  getUpstreamConfig,
  getMockUpstreamUrl,
  demoOverrides = new Map(),
  upstreamTimeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  now = () => Date.now(),
  log = () => {}
}) {
  function resolveTargets(
    runId,
    { routeProvider = null, headerProvider = undefined, incomingAuthHeader = '', model = '' } = {}
  ) {
    const cfg = getUpstreamConfig();
    const demoOverride = runId ? demoOverrides.get(runId) : undefined;
    return resolveProviderTarget({
      routeProvider,
      headerProvider,
      incomingAuthHeader,
      model,
      mockUpstream: cfg.mockUpstream,
      mockUpstreamUrl: getMockUpstreamUrl(),
      demoOverride,
      upstreamBaseUrl: cfg.upstreamBaseUrl,
      upstreamApiKey: cfg.upstreamApiKey || '',
      providerUrls: cfg.providerUrls || DEFAULT_PROVIDER_URLS,
      providerApiKeys: cfg.providerApiKeys || {},
      autoRouteProviders: cfg.autoRouteProviders !== false
    });
  }

  function emitRunUpdated(runId) {
    const run = governor.getRun(runId);
    if (run) {
      events?.emit({ type: 'run.updated', runId, run });
    }
  }

  async function handleModels(req, res, route = { routeProvider: null }) {
    const targets = resolveTargets(null, {
      routeProvider: route?.routeProvider ?? null,
      headerProvider: req.headers['x-upstream-provider'],
      incomingAuthHeader: req.headers.authorization
    });
    if (!targets.ok) {
      sendOpenAiError(res, {
        status: targets.status,
        code: targets.code,
        message: targets.message,
        extraSecrets: targets.extraSecrets
      });
      return;
    }

    const canQueryUpstream =
      targets.useMock || !targets.requiresApiKey || targets.hasIncomingAuth || Boolean(targets.serverApiKey);
    const headers = buildUpstreamHeaders({
      incomingHeaders: req.headers,
      upstreamApiKey: targets.useMock ? '' : targets.serverApiKey
    });

    const clientController = new AbortController();
    let responseDone = false;
    const onResClose = () => {
      if (!responseDone) clientController.abort('CLIENT_DISCONNECTED');
    };
    res.once('close', onResClose);

    try {
      if (canQueryUpstream) {
        const { response, cleanup } = await fetchUpstream({
          baseUrl: targets.baseUrl,
          incomingPath: '/v1/models',
          method: 'GET',
          headers,
          timeoutMs: Math.min(upstreamTimeoutMs, 10_000),
          clientSignal: clientController.signal
        });
        try {
          if (response.ok) {
            const payload = Buffer.from(await response.arrayBuffer());
            const outHeaders = filterUpstreamResponseHeaders(response.headers);
            outHeaders['content-type'] =
              outHeaders['content-type'] || 'application/json; charset=utf-8';
            outHeaders['content-length'] = String(payload.length);
            outHeaders['X-Governor-Provider'] = targets.provider;
            responseDone = true;
            res.writeHead(response.status, outHeaders);
            res.end(payload);
            return;
          }
          await response.body?.cancel?.().catch(() => {});
        } finally {
          cleanup();
        }
      }
    } catch {
      // Fall back to static model list from governor.config.json below.
    } finally {
      res.off('close', onResClose);
    }

    const govConfig = governor.getConfig();
    const models = Object.keys(govConfig.modelPricing)
      .filter((id) => id !== '*')
      .map((id) => ({
        id,
        object: 'model',
        created: 0,
        owned_by: 'budget-governor'
      }));
    const fallbackBody = JSON.stringify({ object: 'list', data: models });
    responseDone = true;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(fallbackBody),
      'X-Governor-Provider': targets.provider
    });
    res.end(fallbackBody);
  }

  async function handleChatCompletions(req, res, route = { routeProvider: null }) {
    const startMs = now();
    const parsedBody = await readJsonBody(req, MAX_BODY_BYTES);
    if (!parsedBody.ok) {
      sendOpenAiError(res, {
        status: parsedBody.status,
        code: parsedBody.code,
        message: parsedBody.message
      });
      return;
    }

    const body = parsedBody.body;
    if (!isPlainObject(body) || !Array.isArray(body.messages) || body.messages.length === 0) {
      sendOpenAiError(res, {
        status: 400,
        code: 'INVALID_REQUEST',
        message: 'Request body must be a JSON object with a non-empty messages array.',
        param: 'messages'
      });
      return;
    }

    const govConfig = governor.getConfig();
    const effectiveModel =
      typeof body.model === 'string' && body.model.trim().length > 0
        ? body.model.trim()
        : govConfig.defaultModel;

    const runResult = runIdResolver.resolve({ headers: req.headers, model: effectiveModel });
    if (!runResult.ok) {
      sendOpenAiError(res, {
        status: runResult.status,
        code: runResult.code,
        message: runResult.message
      });
      return;
    }

    const runId = runResult.runId;
    const targets = resolveTargets(runId, {
      routeProvider: route?.routeProvider ?? null,
      headerProvider: req.headers['x-upstream-provider'],
      incomingAuthHeader: req.headers.authorization,
      model: effectiveModel
    });

    if (!targets.ok) {
      const diag = buildDiagnosticHeaders({
        runId,
        spentMicroUsd: 0,
        limitMicroUsd: Math.round(govConfig.maxUsdPerRun * 1_000_000),
        blockCode: targets.code
      });
      sendOpenAiError(res, {
        status: targets.status,
        code: targets.code,
        message: targets.message,
        runId,
        headers: diag,
        extraSecrets: targets.extraSecrets
      });
      return;
    }

    if (!targets.useMock && targets.requiresApiKey && !targets.hasIncomingAuth && !targets.serverApiKey) {
      const diag = buildDiagnosticHeaders({
        runId,
        spentMicroUsd: 0,
        limitMicroUsd: Math.round(govConfig.maxUsdPerRun * 1_000_000),
        blockCode: 'MISSING_API_KEY',
        provider: targets.provider
      });
      sendOpenAiError(res, {
        status: 401,
        code: 'MISSING_API_KEY',
        message: `Missing Authorization Bearer API key for provider "${targets.provider}" and no matching server API key configured.`,
        runId,
        headers: diag,
        extraSecrets: targets.extraSecrets
      });
      return;
    }

    const wasNewRun = governor.getRun(runId) === null;
    const maxTokens = body.max_completion_tokens ?? body.max_tokens;
    const preflight = governor.preflight({
      runId,
      model: effectiveModel,
      messages: body.messages,
      maxTokens,
      budgetOverrideMicroUsd: targets.budgetOverrideMicroUsd
    });

    if (!preflight.allow) {
      events?.emit({
        type: 'call.blocked',
        runId,
        provider: targets.provider,
        model: preflight.model || effectiveModel,
        code: preflight.code,
        reason: preflight.message,
        status: preflight.status,
        spentMicroUsd: preflight.spentMicroUsd ?? 0,
        limitMicroUsd: preflight.limitMicroUsd ?? 0
      });
      emitRunUpdated(runId);

      const diag = buildDiagnosticHeaders({
        runId,
        spentMicroUsd: preflight.spentMicroUsd ?? 0,
        limitMicroUsd: preflight.limitMicroUsd ?? 0,
        blockCode: preflight.code,
        provider: targets.provider
      });
      if (preflight.code === 'RATE_LIMIT_EXCEEDED' && typeof preflight.retryAfterMs === 'number') {
        diag['Retry-After'] = String(Math.max(1, Math.ceil(preflight.retryAfterMs / 1000)));
      }

      log('info', 'proxy.call_blocked', {
        runId,
        provider: targets.provider,
        model: preflight.model || effectiveModel,
        code: preflight.code,
        status: preflight.status,
        latencyMs: now() - startMs
      });

      sendOpenAiError(res, {
        status: preflight.status,
        code: preflight.code,
        message: preflight.message,
        runId,
        details: preflight.details ?? null,
        headers: diag,
        extraSecrets: targets.extraSecrets
      });
      return;
    }

    if (wasNewRun) {
      events?.emit({ type: 'run.started', runId, model: preflight.model, provider: targets.provider });
    }
    events?.emit({
      type: 'call.allowed',
      runId,
      provider: targets.provider,
      model: preflight.model,
      stream: body.stream === true,
      pricingFallback: Boolean(preflight.pricingFallback),
      estimatedPromptTokens: preflight.estimate?.promptTokens ?? 0
    });
    if (wasNewRun) {
      emitRunUpdated(runId);
    }

    const clientController = new AbortController();
    let responseCompleted = false;
    const onClientClose = () => {
      if (!responseCompleted) {
        clientController.abort('CLIENT_DISCONNECTED');
      }
    };
    res.once('close', onClientClose);

    try {
      if (body.stream === true) {
        await handleStreamingCall({
          req,
          res,
          body,
          runId,
          preflight,
          targets,
          clientController,
          startMs,
          markCompleted: () => {
            responseCompleted = true;
          }
        });
      } else {
        await handleNonStreamingCall({
          req,
          res,
          body,
          runId,
          preflight,
          targets,
          clientController,
          startMs,
          markCompleted: () => {
            responseCompleted = true;
          }
        });
      }
    } finally {
      res.off('close', onClientClose);
    }
  }

  async function handleNonStreamingCall({
    req,
    res,
    body,
    runId,
    preflight,
    targets,
    clientController,
    startMs,
    markCompleted
  }) {
    const upstreamHeaders = buildUpstreamHeaders({
      incomingHeaders: req.headers,
      upstreamApiKey: targets.serverApiKey
    });

    let upstream;
    try {
      upstream = await fetchUpstream({
        baseUrl: targets.baseUrl,
        incomingPath: '/v1/chat/completions',
        method: 'POST',
        headers: upstreamHeaders,
        body: JSON.stringify(body),
        timeoutMs: upstreamTimeoutMs,
        clientSignal: clientController.signal
      });
    } catch (err) {
      if (clientController.signal.aborted) {
        return;
      }
      const message = redactSecrets(
        `Upstream request failed: ${err instanceof Error ? err.message : String(err)}`,
        targets.extraSecrets
      );
      events?.emit({
        type: 'call.blocked',
        runId,
        provider: targets.provider,
        model: preflight.model,
        code: 'UPSTREAM_UNAVAILABLE',
        reason: message,
        status: 502
      });
      emitRunUpdated(runId);
      const diag = buildDiagnosticHeaders({
        runId,
        spentMicroUsd: preflight.spentMicroUsd,
        limitMicroUsd: preflight.limitMicroUsd,
        blockCode: 'UPSTREAM_UNAVAILABLE',
        provider: targets.provider
      });
      markCompleted();
      sendOpenAiError(res, {
        status: 502,
        code: 'UPSTREAM_UNAVAILABLE',
        message,
        runId,
        details: err?.upstreamStatus ? { upstreamStatus: err.upstreamStatus } : null,
        headers: diag,
        extraSecrets: targets.extraSecrets
      });
      return;
    }

    const { response, cleanup } = upstream;
    try {
      if (response.status >= 500) {
        await response.body?.cancel?.().catch(() => {});
        const message = `Upstream returned HTTP ${response.status}.`;
        events?.emit({
          type: 'call.blocked',
          runId,
          provider: targets.provider,
          model: preflight.model,
          code: 'UPSTREAM_UNAVAILABLE',
          reason: message,
          status: 502
        });
        emitRunUpdated(runId);
        const diag = buildDiagnosticHeaders({
          runId,
          spentMicroUsd: preflight.spentMicroUsd,
          limitMicroUsd: preflight.limitMicroUsd,
          blockCode: 'UPSTREAM_UNAVAILABLE',
          provider: targets.provider
        });
        markCompleted();
        sendOpenAiError(res, {
          status: 502,
          code: 'UPSTREAM_UNAVAILABLE',
          message,
          runId,
          details: { upstreamStatus: response.status },
          headers: diag,
          extraSecrets: targets.extraSecrets
        });
        return;
      }

      const rawBuffer = Buffer.from(await response.arrayBuffer());
      const respHeaders = filterUpstreamResponseHeaders(response.headers);
      respHeaders['content-length'] = String(rawBuffer.length);

      if (response.status >= 400) {
        const diag = buildDiagnosticHeaders({
          runId,
          spentMicroUsd: preflight.spentMicroUsd,
          limitMicroUsd: preflight.limitMicroUsd,
          provider: targets.provider
        });
        markCompleted();
        res.writeHead(response.status, { ...respHeaders, ...diag });
        res.end(rawBuffer);
        return;
      }

      let parsedJson = null;
      try {
        parsedJson = JSON.parse(rawBuffer.toString('utf8'));
      } catch {
        parsedJson = null;
      }

      const usage = parsedJson?.usage;
      const reportedPrompt = parseNonNegativeInt(usage?.prompt_tokens);
      const reportedCompletion = parseNonNegativeInt(usage?.completion_tokens);
      const promptTokens = reportedPrompt ?? preflight.estimate.promptTokens;
      const completionTokens = reportedCompletion ?? estimateResponseCompletionTokens(parsedJson);
      const estimated = reportedPrompt === null || reportedCompletion === null;

      const recorded = governor.recordUsage(runId, {
        model: preflight.model,
        promptTokens,
        completionTokens,
        estimated
      });

      events?.emit({
        type: 'call.completed',
        runId,
        provider: targets.provider,
        model: recorded.model,
        promptTokens: recorded.promptTokens,
        completionTokens: recorded.completionTokens,
        costMicroUsd: recorded.costMicroUsd,
        estimated: recorded.estimated,
        pricingFallback: recorded.pricingFallback
      });
      emitRunUpdated(runId);

      log('info', 'proxy.call_completed', {
        runId,
        provider: targets.provider,
        model: recorded.model,
        promptTokens: recorded.promptTokens,
        completionTokens: recorded.completionTokens,
        costMicroUsd: recorded.costMicroUsd,
        estimated: recorded.estimated,
        status: response.status,
        latencyMs: now() - startMs
      });

      const diag = buildDiagnosticHeaders({
        runId,
        spentMicroUsd: recorded.totalSpentMicroUsd,
        limitMicroUsd: recorded.limitMicroUsd,
        provider: targets.provider
      });
      markCompleted();
      res.writeHead(response.status, { ...respHeaders, ...diag });
      res.end(rawBuffer);
    } finally {
      cleanup();
    }
  }

  async function handleStreamingCall({
    req,
    res,
    body,
    runId,
    preflight,
    targets,
    clientController,
    startMs,
    markCompleted
  }) {
    const streamId = randomUUID();
    const upstreamPayload = {
      ...body,
      stream_options: {
        ...(isPlainObject(body.stream_options) ? body.stream_options : {}),
        include_usage: true
      }
    };

    const upstreamHeaders = buildUpstreamHeaders({
      incomingHeaders: req.headers,
      upstreamApiKey: targets.serverApiKey
    });

    governor.beginStream(
      runId,
      streamId,
      preflight.estimate.inputMicroUsd,
      targets.budgetOverrideMicroUsd
    );

    let upstream;
    try {
      upstream = await fetchUpstream({
        baseUrl: targets.baseUrl,
        incomingPath: '/v1/chat/completions',
        method: 'POST',
        headers: upstreamHeaders,
        body: JSON.stringify(upstreamPayload),
        timeoutMs: upstreamTimeoutMs,
        clientSignal: clientController.signal
      });
    } catch (err) {
      governor.endStream(runId, streamId);
      if (clientController.signal.aborted) {
        return;
      }
      const message = redactSecrets(
        `Upstream streaming connection failed: ${err instanceof Error ? err.message : String(err)}`,
        targets.extraSecrets
      );
      events?.emit({
        type: 'call.blocked',
        runId,
        provider: targets.provider,
        model: preflight.model,
        code: 'UPSTREAM_UNAVAILABLE',
        reason: message,
        status: 502
      });
      emitRunUpdated(runId);
      const diag = buildDiagnosticHeaders({
        runId,
        spentMicroUsd: preflight.spentMicroUsd,
        limitMicroUsd: preflight.limitMicroUsd,
        blockCode: 'UPSTREAM_UNAVAILABLE',
        provider: targets.provider
      });
      markCompleted();
      sendOpenAiError(res, {
        status: 502,
        code: 'UPSTREAM_UNAVAILABLE',
        message,
        runId,
        details: err?.upstreamStatus ? { upstreamStatus: err.upstreamStatus } : null,
        headers: diag,
        extraSecrets: targets.extraSecrets
      });
      return;
    }

    const { response, abortUpstream, cleanup } = upstream;
    try {
      if (response.status >= 500 || !response.body) {
        governor.endStream(runId, streamId);
        await response.body?.cancel?.().catch(() => {});
        const message = `Upstream returned HTTP ${response.status}.`;
        events?.emit({
          type: 'call.blocked',
          runId,
          provider: targets.provider,
          model: preflight.model,
          code: 'UPSTREAM_UNAVAILABLE',
          reason: message,
          status: 502
        });
        emitRunUpdated(runId);
        const diag = buildDiagnosticHeaders({
          runId,
          spentMicroUsd: preflight.spentMicroUsd,
          limitMicroUsd: preflight.limitMicroUsd,
          blockCode: 'UPSTREAM_UNAVAILABLE',
          provider: targets.provider
        });
        markCompleted();
        sendOpenAiError(res, {
          status: 502,
          code: 'UPSTREAM_UNAVAILABLE',
          message,
          runId,
          details: { upstreamStatus: response.status },
          headers: diag,
          extraSecrets: targets.extraSecrets
        });
        return;
      }

      if (response.status >= 400) {
        governor.endStream(runId, streamId);
        const rawBuffer = Buffer.from(await response.arrayBuffer());
        const respHeaders = filterUpstreamResponseHeaders(response.headers);
        respHeaders['content-length'] = String(rawBuffer.length);
        const diag = buildDiagnosticHeaders({
          runId,
          spentMicroUsd: preflight.spentMicroUsd,
          limitMicroUsd: preflight.limitMicroUsd,
          provider: targets.provider
        });
        markCompleted();
        res.writeHead(response.status, { ...respHeaders, ...diag });
        res.end(rawBuffer);
        return;
      }

      const preHeaders = {
        ...filterUpstreamResponseHeaders(response.headers),
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        ...buildDiagnosticHeaders({
          runId,
          spentMicroUsd: preflight.spentMicroUsd,
          limitMicroUsd: preflight.limitMicroUsd,
          provider: targets.provider
        })
      };
      res.writeHead(200, preHeaders);

      const reader = response.body.getReader();
      const sse = createSseInspector();
      let abortedMidStream = false;
      let streamErrorCode = null;
      let streamErrorMessage = null;
      let clientDisconnected = false;

      try {
        while (true) {
          if (clientController.signal.aborted) {
            clientDisconnected = true;
            abortUpstream('CLIENT_DISCONNECTED');
            await reader.cancel('CLIENT_DISCONNECTED').catch(() => {});
            break;
          }

          const { done, value } = await reader.read();
          if (done) {
            break;
          }

          const inspect = sse.push(value);
          if (inspect.overflow) {
            streamErrorCode = 'UPSTREAM_UNAVAILABLE';
            streamErrorMessage = 'Upstream SSE line exceeded 1 MB safety limit.';
            abortUpstream('SSE_LINE_TOO_LARGE');
            await reader.cancel('SSE_LINE_TOO_LARGE').catch(() => {});
            break;
          }

          if (inspect.deltaChars > 0) {
            const prog = governor.checkStreamProgress(runId, {
              model: preflight.model,
              promptTokens: preflight.estimate.promptTokens,
              completionTokensSoFar: inspect.completionTokensSoFar,
              streamId,
              budgetOverrideMicroUsd: targets.budgetOverrideMicroUsd
            });

            if (prog.abort) {
              abortedMidStream = true;
              abortUpstream(prog.code);
              await reader.cancel(prog.code).catch(() => {});

              const recorded = governor.recordUsage(runId, {
                model: preflight.model,
                promptTokens: preflight.estimate.promptTokens,
                completionTokens: inspect.completionTokensSoFar,
                estimated: true,
                streamId,
                aborted: true,
                blockCode: prog.code,
                blockReason: prog.message
              });

              events?.emit({
                type: 'call.blocked',
                runId,
                provider: targets.provider,
                model: recorded.model,
                code: prog.code,
                reason: prog.message,
                status: prog.status,
                abortedMidStream: true,
                spentMicroUsd: recorded.totalSpentMicroUsd,
                limitMicroUsd: recorded.limitMicroUsd
              });
              emitRunUpdated(runId);

              const sseErr = formatSseErrorEvent({
                code: prog.code,
                message: prog.message,
                runId,
                details: prog.details,
                extraSecrets: targets.extraSecrets
              });
              await writeChunkWithDrain(res, sseErr);
              markCompleted();
              if (!res.writableEnded) res.end();
              break;
            }
          }

          await writeChunkWithDrain(res, value);
        }
      } catch (err) {
        if (clientController.signal.aborted) {
          clientDisconnected = true;
        } else {
          streamErrorCode = 'UPSTREAM_UNAVAILABLE';
          streamErrorMessage = redactSecrets(
            `Upstream stream interrupted: ${err instanceof Error ? err.message : String(err)}`,
            targets.extraSecrets
          );
        }
      }

      if (abortedMidStream) {
        return;
      }

      const sseResult = sse.flush();
      const reportedPrompt = sseResult.usage?.promptTokens ?? null;
      const reportedCompletion = sseResult.usage?.completionTokens ?? null;

      const promptTokens = reportedPrompt ?? preflight.estimate.promptTokens;
      const completionTokens = reportedCompletion ?? sseResult.estimatedCompletionTokens;
      const estimated =
        clientDisconnected ||
        streamErrorCode !== null ||
        reportedPrompt === null ||
        reportedCompletion === null;

      if (streamErrorCode) {
        const recorded = governor.recordUsage(runId, {
          model: preflight.model,
          promptTokens,
          completionTokens,
          estimated: true,
          streamId,
          aborted: true,
          blockCode: streamErrorCode,
          blockReason: streamErrorMessage
        });

        events?.emit({
          type: 'call.blocked',
          runId,
          provider: targets.provider,
          model: recorded.model,
          code: streamErrorCode,
          reason: streamErrorMessage,
          status: 502,
          abortedMidStream: true
        });
        emitRunUpdated(runId);

        if (!res.writableEnded && !res.destroyed) {
          await writeChunkWithDrain(
            res,
            formatSseErrorEvent({
              code: streamErrorCode,
              message: streamErrorMessage,
              runId,
              extraSecrets: targets.extraSecrets
            })
          );
          markCompleted();
          res.end();
        }
        return;
      }

      const recorded = governor.recordUsage(runId, {
        model: preflight.model,
        promptTokens,
        completionTokens,
        estimated,
        streamId
      });

      events?.emit({
        type: 'call.completed',
        runId,
        provider: targets.provider,
        model: recorded.model,
        promptTokens: recorded.promptTokens,
        completionTokens: recorded.completionTokens,
        costMicroUsd: recorded.costMicroUsd,
        estimated: recorded.estimated,
        clientDisconnected,
        pricingFallback: recorded.pricingFallback
      });
      emitRunUpdated(runId);

      log('info', 'proxy.stream_completed', {
        runId,
        provider: targets.provider,
        model: recorded.model,
        promptTokens: recorded.promptTokens,
        completionTokens: recorded.completionTokens,
        costMicroUsd: recorded.costMicroUsd,
        estimated: recorded.estimated,
        clientDisconnected,
        latencyMs: now() - startMs
      });

      markCompleted();
      if (clientDisconnected) {
        if (!res.destroyed) res.destroy();
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } finally {
      cleanup();
    }
  }

  return {
    handleChatCompletions,
    handleModels
  };
}
