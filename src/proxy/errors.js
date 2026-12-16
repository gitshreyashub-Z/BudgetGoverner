import { formatMicroUsd } from '../governor/pricing.js';

/**
 * Redact Bearer tokens, API keys, and query key parameters from diagnostic strings.
 * @param {unknown} text
 * @param {string[]} [extraSecrets]
 * @returns {string}
 */
export function redactSecrets(text, extraSecrets = []) {
  if (typeof text !== 'string' || text.length === 0) {
    return '';
  }

  let safe = text;
  if (/bearer\s+|[?&](?:api_?key|key|token)=|\b(?:sk-|gsk_|AIza)/i.test(text)) {
    safe = safe
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/([?&](?:api_?key|key|token)=)[^&\s"']+/gi, '$1[REDACTED]')
      .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]');
  }

  for (let i = 0; i < extraSecrets.length; i += 1) {
    const secret = extraSecrets[i];
    if (typeof secret === 'string' && secret.length >= 4 && safe.includes(secret)) {
      safe = safe.split(secret).join('[REDACTED]');
    }
  }

  return safe;
}

/**
 * Build an OpenAI-compatible Budget Governor error JSON envelope.
 */
export function buildErrorBody({
  message,
  code,
  type = 'budget_governor_error',
  param = null,
  runId = null,
  details = null,
  extraSecrets = []
}) {
  return {
    error: {
      message: redactSecrets(message, extraSecrets),
      type,
      code,
      param,
      run_id: runId ?? null,
      details
    }
  };
}

/**
 * Build mandatory `X-Governor-*` diagnostic headers from integer micro-USD state.
 */
export function buildDiagnosticHeaders({
  runId = null,
  spentMicroUsd = 0,
  limitMicroUsd = 0,
  blockCode = null,
  provider = null
} = {}) {
  const headers = {};
  if (typeof runId === 'string' && runId.length > 0) {
    headers['X-Governor-Run-Id'] = runId;
  }
  if (typeof provider === 'string' && provider.length > 0) {
    headers['X-Governor-Provider'] = provider;
  }
  const safeSpent = Number.isFinite(spentMicroUsd) ? Math.max(0, Math.trunc(spentMicroUsd)) : 0;
  const safeLimit = Number.isFinite(limitMicroUsd) ? Math.max(0, Math.trunc(limitMicroUsd)) : 0;
  const remaining = Math.max(0, safeLimit - safeSpent);

  headers['X-Governor-Spent-Usd'] = formatMicroUsd(safeSpent);
  headers['X-Governor-Remaining-Usd'] = formatMicroUsd(remaining);

  if (typeof blockCode === 'string' && blockCode.length > 0) {
    headers['X-Governor-Block-Reason'] = blockCode;
  }

  return headers;
}

/**
 * Write a structured OpenAI-style JSON error HTTP response.
 */
export function sendOpenAiError(
  res,
  {
    status,
    code,
    message,
    param = null,
    runId = null,
    details = null,
    headers = {},
    extraSecrets = []
  }
) {
  const body = buildErrorBody({ code, message, param, runId, details, extraSecrets });
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...headers
  });
  res.end(payload);
}

/**
 * Format an in-band SSE error event followed by `data: [DONE]` for mid-stream aborts.
 */
export function formatSseErrorEvent({ code, message, runId = null, details = null, extraSecrets = [] }) {
  const envelope = buildErrorBody({ code, message, runId, details, extraSecrets });
  return `data: ${JSON.stringify(envelope)}\n\ndata: [DONE]\n\n`;
}
