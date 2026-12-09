import { randomBytes } from 'node:crypto';
import { sendOpenAiError } from '../proxy/errors.js';
import { readJsonBody } from '../proxy/handler.js';

export const MAX_CONCURRENT_DEMOS = 3;
export const DEMO_IP_COOLDOWN_MS = 5000;
export const MAX_DEMO_IP_ENTRIES = 500;
export const MAX_DEMO_CALLS = 25;

const IP_ENTRY_TTL_MS = 60_000;
const SCENARIOS = new Set(['normal', 'budget', 'loop']);

function extractClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim().length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

/**
 * Create the server-side demo runner calling the real `/v1/chat/completions` proxy path.
 */
export function createDemoRunner({
  getProxyBaseUrl,
  ensureMockUpstream,
  demoOverrides,
  governor,
  isDemoEnabled = () => process.env.DEMO_ENABLED !== 'false',
  now = () => Date.now()
}) {
  /** @type {Map<string, number>} */
  const ipLastRunAt = new Map();
  /** @type {Set<Promise<void>>} */
  const activeRuns = new Set();
  const stopController = new AbortController();

  function recordIpAndCheckCooldown(ip, nowMs) {
    for (const [k, ts] of ipLastRunAt.entries()) {
      if (nowMs - ts > IP_ENTRY_TTL_MS) {
        ipLastRunAt.delete(k);
      }
    }

    const lastTs = ipLastRunAt.get(ip);
    if (lastTs !== undefined && nowMs - lastTs < DEMO_IP_COOLDOWN_MS) {
      return {
        allow: false,
        retryAfterMs: DEMO_IP_COOLDOWN_MS - (nowMs - lastTs)
      };
    }

    while (ipLastRunAt.size >= MAX_DEMO_IP_ENTRIES) {
      const oldestIp = ipLastRunAt.keys().next().value;
      ipLastRunAt.delete(oldestIp);
    }
    ipLastRunAt.delete(ip);
    ipLastRunAt.set(ip, nowMs);
    return { allow: true, retryAfterMs: 0 };
  }

  async function executeScenario(runId, scenario) {
    await ensureMockUpstream();
    const proxyUrl = `${getProxyBaseUrl()}/v1/chat/completions`;
    const cfg = governor.getConfig();

    try {
      if (scenario === 'normal') {
        const prompts = [
          'Summarize repository architecture',
          'List configuration validation checks',
          'Generate healthcheck verification plan'
        ];
        for (let i = 0; i < Math.min(prompts.length, MAX_DEMO_CALLS); i += 1) {
          if (stopController.signal.aborted) break;
          await fetch(proxyUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Run-Id': runId
            },
            body: JSON.stringify({
              model: 'mock-model',
              messages: [{ role: 'user', content: prompts[i] }],
              mock_completion_tokens: 40
            }),
            signal: stopController.signal
          }).catch(() => {});
        }
        return;
      }

      if (scenario === 'budget') {
        for (let i = 0; i < MAX_DEMO_CALLS; i += 1) {
          if (stopController.signal.aborted) break;
          const res = await fetch(proxyUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Run-Id': runId
            },
            body: JSON.stringify({
              model: 'mock-model',
              messages: [{ role: 'user', content: `Generate verbose report section #${i + 1}` }],
              mock_completion_tokens: 400
            }),
            signal: stopController.signal
          }).catch(() => null);
          if (!res || res.status === 402) break;
        }
        return;
      }

      if (scenario === 'loop') {
        const calls = Math.min(cfg.loopThreshold + 1, MAX_DEMO_CALLS);
        for (let i = 0; i < calls; i += 1) {
          if (stopController.signal.aborted) break;
          const res = await fetch(proxyUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Run-Id': runId
            },
            body: JSON.stringify({
              model: 'mock-model',
              messages: [
                { role: 'system', content: 'You are a debugging assistant.' },
                { role: 'user', content: 'Read missing_config.json and fix syntax error' }
              ],
              mock_completion_tokens: 20
            }),
            signal: stopController.signal
          }).catch(() => null);
          if (!res || res.status === 429) break;
        }
      }
    } finally {
      demoOverrides.delete(runId);
    }
  }

  async function handleRun(req, res) {
    if (!isDemoEnabled()) {
      sendOpenAiError(res, {
        status: 403,
        code: 'DEMO_DISABLED',
        message: 'Demo simulator is disabled on this server.'
      });
      return;
    }

    const parsed = await readJsonBody(req, 16_384);
    if (!parsed.ok) {
      sendOpenAiError(res, {
        status: parsed.status,
        code: parsed.code,
        message: parsed.message
      });
      return;
    }

    const scenario = parsed.body?.scenario;
    if (typeof scenario !== 'string' || !SCENARIOS.has(scenario)) {
      sendOpenAiError(res, {
        status: 400,
        code: 'INVALID_REQUEST',
        message: 'scenario must be one of "normal", "budget", or "loop".',
        param: 'scenario'
      });
      return;
    }

    if (activeRuns.size >= MAX_CONCURRENT_DEMOS) {
      sendOpenAiError(res, {
        status: 429,
        code: 'DEMO_RATE_LIMITED',
        message: `Maximum concurrent demo runs (${MAX_CONCURRENT_DEMOS}) reached; please wait.`
      });
      return;
    }

    const ipCheck = recordIpAndCheckCooldown(extractClientIp(req), now());
    if (!ipCheck.allow) {
      const retrySec = Math.max(1, Math.ceil(ipCheck.retryAfterMs / 1000));
      sendOpenAiError(res, {
        status: 429,
        code: 'DEMO_RATE_LIMITED',
        message: `Please wait ${retrySec}s before starting another demo from this IP.`,
        headers: { 'Retry-After': String(retrySec) }
      });
      return;
    }

    const runId = `demo-${scenario}-${randomBytes(4).toString('hex')}`;
    const budgetMicroUsd =
      scenario === 'normal' ? 10_000 : scenario === 'budget' ? 2_500 : 50_000;

    // Internal-only bounded map: ensure demoRuns <= 50 entries even under unexpected failures.
    while (demoOverrides.size >= 50) {
      const oldest = demoOverrides.keys().next().value;
      demoOverrides.delete(oldest);
    }
    demoOverrides.set(runId, { budgetMicroUsd, useMock: true });

    const task = executeScenario(runId, scenario).finally(() => {
      activeRuns.delete(task);
    });
    activeRuns.add(task);

    const payload = JSON.stringify({ ok: true, runId, scenario });
    res.writeHead(202, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload)
    });
    res.end(payload);
  }

  async function waitForAll() {
    await Promise.allSettled([...activeRuns]);
  }

  async function stop() {
    stopController.abort('SERVER_SHUTDOWN');
    await waitForAll();
  }

  return {
    handleRun,
    waitForAll,
    stop,
    getActiveCount: () => activeRuns.size,
    getIpCacheSize: () => ipLastRunAt.size
  };
}
