import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../governor/config.js';

const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 3000;
const DEFAULT_CONFIG_PATH = './governor.config.json';
const SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * Emit structured JSON log line without secrets or request bodies.
 * @param {'info' | 'error'} level
 * @param {string} event
 * @param {Record<string, unknown>} [fields]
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
 * @param {string | number | undefined} rawPort
 * @returns {number}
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
 * @param {string} configPath
 * @returns {object}
 */
export function loadAndValidateConfig(configPath) {
  const resolvedPath = path.resolve(process.cwd(), configPath);
  let rawText;
  try {
    rawText = fs.readFileSync(resolvedPath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read config at "${resolvedPath}": ${err.message}`);
  }

  // Strip UTF-8 BOM if authored on Windows tools.
  const cleanText = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;

  let parsed;
  try {
    parsed = JSON.parse(cleanText);
  } catch (err) {
    throw new Error(`Invalid JSON in config at "${resolvedPath}": ${err.message}`);
  }

  const result = validateConfig(parsed);
  if (!result.ok) {
    throw new Error(`Invalid config at "${resolvedPath}": ${result.errors.join('; ')}`);
  }

  return result.config;
}

/**
 * Send a JSON HTTP response.
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} body
 */
function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

/**
 * Build an OpenAI-compatible error envelope for server-level responses.
 * @param {string} message
 * @param {string} code
 * @returns {object}
 */
function buildErrorEnvelope(message, code) {
  return {
    error: {
      message,
      type: 'budget_governor_error',
      code,
      param: null,
      run_id: null,
      details: null
    }
  };
}

/**
 * Create the HTTP server instance after validating startup configuration.
 * @param {object} [options]
 * @param {string} [options.configPath]
 * @param {string} [options.host]
 * @param {string | number} [options.port]
 * @param {(level: 'info' | 'error', event: string, fields?: Record<string, unknown>) => void} [options.log]
 */
export function createAppServer({
  configPath = process.env.CONFIG_PATH || DEFAULT_CONFIG_PATH,
  host = DEFAULT_HOST,
  port = process.env.PORT,
  log = defaultLog
} = {}) {
  const config = loadAndValidateConfig(configPath);
  const listenPort = parsePort(port);

  const server = http.createServer((req, res) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      sendJson(res, 400, buildErrorEnvelope('Malformed request URL.', 'INVALID_REQUEST'));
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
        buildErrorEnvelope(`Method ${req.method} is not allowed on /healthz.`, 'METHOD_NOT_ALLOWED')
      );
      return;
    }

    sendJson(res, 404, buildErrorEnvelope(`Route ${req.method} ${pathname} not found.`, 'NOT_FOUND'));
  });

  let stopPromise = null;

  /**
   * Bind and start listening on host:port.
   * @returns {Promise<{ host: string, port: number }>}
   */
  function start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr !== null ? addr.port : listenPort;
        resolve({ host, port: boundPort });
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(listenPort, host);
    });
  }

  /**
   * Gracefully close the HTTP server (idempotent).
   * @returns {Promise<void>}
   */
  function stop() {
    if (stopPromise !== null) {
      return stopPromise;
    }

    stopPromise = new Promise((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }

      const forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
      }, SHUTDOWN_TIMEOUT_MS);
      forceTimer.unref();

      server.closeIdleConnections?.();
      server.close((err) => {
        clearTimeout(forceTimer);
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });

    return stopPromise;
  }

  return { server, config, log, start, stop };
}

/**
 * Run the server process when invoked as the CLI entrypoint.
 */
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
      defaultModel: app.config.defaultModel,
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
