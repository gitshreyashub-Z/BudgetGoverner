import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGovernor } from '../governor/index.js';
import { buildErrorBody } from '../proxy/errors.js';
import { createProxyHandler } from '../proxy/handler.js';
import { buildProviderUrls, parseProxyRoute } from '../proxy/providers.js';
import { createRunIdResolver } from '../proxy/run-id.js';
import {
  DEFAULT_UPSTREAM_BASE_URL,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  validateUpstreamUrlSyntax
} from '../proxy/upstream.js';
import { createConfigStore, loadAndValidateConfigFile } from './config-store.js';
import { createDemoRunner } from './demo.js';
import { createEventHub } from './events.js';
import { createMockUpstream } from './mock-upstream.js';

const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 3000;
const DEFAULT_CONFIG_PATH = './governor.config.json';
const DEFAULT_EVICT_INTERVAL_MS = 60_000;
const SHUTDOWN_TIMEOUT_MS = 5000;

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_PATH = path.resolve(CURRENT_DIR, '..', 'ui', 'index.html');

/**
 * Emit structured JSON log line without secrets or request bodies.
 */
function defaultLog(level, event, fields = {}) {
  const entry = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...fields
  });
  if (level === 'error') {
    process.stderr.write(`${entry}\n`);
    return;
  }
  process.stdout.write(`${entry}\n`);
}

/**
 * Parse and validate an integer TCP port (0..65535).
 */
export function parsePort(rawPort) {
  if (rawPort === undefined || rawPort === '') {
    return DEFAULT_PORT;
  }
  const normalized = String(rawPort).trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error(`Invalid PORT "${normalized}": must be an integer between 0 and 65535`);
  }
  const parsed = Number(normalized);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid PORT "${normalized}": must be an integer between 0 and 65535`);
  }
  return parsed;
}

/**
 * Read, parse, and validate governor configuration from disk.
 */
export function loadAndValidateConfig(configPath) {
  return loadAndValidateConfigFile(configPath);
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

export function createAppServer({
  configPath = process.env.CONFIG_PATH || DEFAULT_CONFIG_PATH,
  host = DEFAULT_HOST,
  port = process.env.PORT,
  upstreamBaseUrl = process.env.UPSTREAM_BASE_URL || DEFAULT_UPSTREAM_BASE_URL,
  upstreamApiKey = process.env.UPSTREAM_API_KEY || '',
  providerUrls = undefined,
  providerApiKeys = undefined,
  autoRouteProviders = process.env.AUTO_ROUTE_PROVIDERS !== 'false',
  mockUpstream = process.env.MOCK_UPSTREAM === 'true',
  demoEnabled = process.env.DEMO_ENABLED !== 'false',
  watchConfig = true,
  uiHtmlPath = DEFAULT_UI_PATH,
  evictIntervalMs = DEFAULT_EVICT_INTERVAL_MS,
  upstreamTimeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  now = () => Date.now(),
  log = defaultLog
} = {}) {
  const initialConfig = loadAndValidateConfig(configPath);
  const listenPort = parsePort(port);
  const resolvedProviderUrls = buildProviderUrls(process.env, providerUrls);
  const resolvedProviderApiKeys = {
    gemini: process.env.GEMINI_UPSTREAM_API_KEY || '',
    openai: process.env.OPENAI_UPSTREAM_API_KEY || '',
    groq: process.env.GROQ_UPSTREAM_API_KEY || '',
    openrouter: process.env.OPENROUTER_UPSTREAM_API_KEY || '',
    ...(providerApiKeys || {})
  };

  if (!mockUpstream) {
    validateUpstreamUrlSyntax(upstreamBaseUrl);
    for (const url of Object.values(resolvedProviderUrls)) {
      validateUpstreamUrlSyntax(url);
    }
  }

  let cachedUiHtml = '';
  try {
    cachedUiHtml = fs.readFileSync(uiHtmlPath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read dashboard UI at "${uiHtmlPath}": ${err.message}`);
  }

  const extraSecrets = [upstreamApiKey, ...Object.values(resolvedProviderApiKeys)].filter(
    (val) => typeof val === 'string' && val.length > 0
  );
  const events = createEventHub({ now, extraSecrets });

  const governor = createGovernor({
    config: initialConfig,
    now,
    onEvent: (evt) => {
      events.emit(evt);
    }
  });

  const configStore = createConfigStore({
    configPath,
    governor,
    events,
    log
  });

  const mockServer = createMockUpstream();
  const demoOverrides = new Map();
  const runIdResolver = createRunIdResolver({ now });

  let boundPort = 0;

  async function ensureMockUpstream() {
    if (!mockServer.getUrl()) {
      await mockServer.start();
    }
    return mockServer.getUrl();
  }

  const proxyHandler = createProxyHandler({
    governor,
    runIdResolver,
    events,
    getUpstreamConfig: () => ({
      mockUpstream,
      upstreamBaseUrl,
      upstreamApiKey,
      providerUrls: resolvedProviderUrls,
      providerApiKeys: resolvedProviderApiKeys,
      autoRouteProviders
    }),
    getMockUpstreamUrl: () => mockServer.getUrl() || '',
    demoOverrides,
    upstreamTimeoutMs,
    now,
    log
  });

  const demoRunner = createDemoRunner({
    getProxyBaseUrl: () => `http://127.0.0.1:${boundPort}`,
    ensureMockUpstream,
    demoOverrides,
    governor,
    isDemoEnabled: () => demoEnabled,
    now
  });

  let activeRequests = 0;

  const server = http.createServer((req, res) => {
    activeRequests += 1;
    let countedDown = false;
    const onRequestDone = () => {
      if (!countedDown) {
        countedDown = true;
        activeRequests = Math.max(0, activeRequests - 1);
      }
    };
    res.once('close', onRequestDone);
    res.once('finish', onRequestDone);

    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      sendJson(res, 400, buildErrorBody({ message: 'Malformed request URL.', code: 'INVALID_REQUEST' }));
      return;
    }

    if (pathname === '/') {
      if (req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(cachedUiHtml)
        });
        res.end(cachedUiHtml);
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end();
        return;
      }
      sendJson(
        res,
        405,
        buildErrorBody({
          message: `Method ${req.method} is not allowed on /.`,
          code: 'METHOD_NOT_ALLOWED'
        })
      );
      return;
    }

    if (pathname === '/healthz') {
      if (req.method === 'GET') {
        sendJson(res, 200, { status: 'ok' });
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end();
        return;
      }
      sendJson(
        res,
        405,
        buildErrorBody({
          message: `Method ${req.method} is not allowed on /healthz.`,
          code: 'METHOD_NOT_ALLOWED'
        })
      );
      return;
    }

    if (pathname === '/api/events') {
      if (req.method !== 'GET') {
        sendJson(
          res,
          405,
          buildErrorBody({
            message: `Method ${req.method} is not allowed on /api/events.`,
            code: 'METHOD_NOT_ALLOWED'
          })
        );
        return;
      }
      events.handleSse(req, res);
      return;
    }

    if (pathname === '/api/state') {
      if (req.method !== 'GET') {
        sendJson(
          res,
          405,
          buildErrorBody({
            message: `Method ${req.method} is not allowed on /api/state.`,
            code: 'METHOD_NOT_ALLOWED'
          })
        );
        return;
      }
      const hubSnap = events.getSnapshot();
      sendJson(res, 200, {
        config: governor.getConfig(),
        runs: governor.snapshot(),
        events: hubSnap.events,
        blocked: hubSnap.blocked,
        sseClients: hubSnap.sseClients,
        mockUpstream,
        demoEnabled
      });
      return;
    }

    if (pathname === '/api/demo/run') {
      if (req.method !== 'POST') {
        sendJson(
          res,
          405,
          buildErrorBody({
            message: `Method ${req.method} is not allowed on /api/demo/run.`,
            code: 'METHOD_NOT_ALLOWED'
          })
        );
        return;
      }
      void demoRunner.handleRun(req, res);
      return;
    }

    const proxyRoute = parseProxyRoute(pathname);
    if (proxyRoute) {
      if (proxyRoute.endpoint === 'chat_completions') {
        if (req.method !== 'POST') {
          sendJson(
            res,
            405,
            buildErrorBody({
              message: `Method ${req.method} is not allowed on ${pathname}.`,
              code: 'METHOD_NOT_ALLOWED'
            })
          );
          return;
        }
        void proxyHandler.handleChatCompletions(req, res, proxyRoute);
        return;
      }

      if (req.method !== 'GET') {
        sendJson(
          res,
          405,
          buildErrorBody({
            message: `Method ${req.method} is not allowed on ${pathname}.`,
            code: 'METHOD_NOT_ALLOWED'
          })
        );
        return;
      }
      void proxyHandler.handleModels(req, res, proxyRoute);
      return;
    }

    sendJson(
      res,
      404,
      buildErrorBody({
        message: `Route ${req.method} ${pathname} not found.`,
        code: 'NOT_FOUND'
      })
    );
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  let evictTimer = null;
  let stopPromise = null;

  async function start() {
    if (mockUpstream) {
      await ensureMockUpstream();
    }

    if (watchConfig) {
      configStore.startWatching();
    }

    evictTimer = setInterval(() => {
      governor.evictIdle(now());
    }, evictIntervalMs);
    evictTimer.unref();

    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        boundPort = typeof addr === 'object' && addr !== null ? addr.port : listenPort;
        resolve({ host, port: boundPort });
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(listenPort, host);
    });
  }

  function stop() {
    if (stopPromise !== null) {
      return stopPromise;
    }

    stopPromise = (async () => {
      if (evictTimer !== null) {
        clearInterval(evictTimer);
        evictTimer = null;
      }
      configStore.close();
      await demoRunner.stop();
      events.close();

      await new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }

        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
        }, SHUTDOWN_TIMEOUT_MS);
        forceTimer.unref();

        server.close((err) => {
          clearTimeout(forceTimer);
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
        server.closeIdleConnections?.();
        if (activeRequests === 0) {
          server.closeAllConnections?.();
        }
      });

      await mockServer.stop();
    })();

    return stopPromise;
  }

  return {
    server,
    config: governor.getConfig(),
    governor,
    events,
    configStore,
    mockUpstream: mockServer,
    demoRunner,
    log,
    start,
    stop
  };
}

async function main() {
  let app;
  try {
    app = createAppServer();
  } catch (err) {
    defaultLog('error', 'server.startup_failed', { reason: err.message });
    process.exitCode = 1;
    return;
  }

  const shutdown = async (signal) => {
    app.log('info', 'server.shutdown_started', { signal });
    try {
      await app.stop();
      app.log('info', 'server.shutdown_complete', { signal });
      process.exit(0);
    } catch (err) {
      app.log('error', 'server.shutdown_failed', { signal, reason: err.message });
      process.exit(1);
    }
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  try {
    const bound = await app.start();
    app.log('info', 'server.started', {
      host: bound.host,
      port: bound.port,
      defaultModel: app.governor.getConfig().defaultModel,
      mockUpstream: process.env.MOCK_UPSTREAM === 'true'
    });
  } catch (err) {
    app.log('error', 'server.listen_failed', { reason: err.message });
    process.exitCode = 1;
  }
}

const isMain =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  void main();
}
