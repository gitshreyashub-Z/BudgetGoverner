import { MAX_STORED_EVENTS } from '../governor/ledger.js';
import { RingBuffer } from '../governor/ring-buffer.js';
import { redactSecrets, sendOpenAiError } from '../proxy/errors.js';

export const MAX_BLOCKED_EVENTS = 200;
export const MAX_SSE_CLIENTS = 50;
export const HEARTBEAT_INTERVAL_MS = 15_000;

const STRIPPED_EVENT_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'apikey',
  'api_key',
  'upstreamApiKey',
  'cookie',
  'set-cookie',
  'headers'
]);

function sanitizeValue(value, extraSecrets) {
  if (typeof value === 'string') {
    return redactSecrets(value, extraSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, extraSecrets));
  }
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (STRIPPED_EVENT_KEYS.has(k.toLowerCase()) || STRIPPED_EVENT_KEYS.has(k)) {
        continue;
      }
      out[k] = sanitizeValue(v, extraSecrets);
    }
    return out;
  }
  return value;
}

/**
 * Create bounded telemetry ring buffers and SSE fan-out hub.
 */
export function createEventHub({
  maxEvents = MAX_STORED_EVENTS,
  maxBlocked = MAX_BLOCKED_EVENTS,
  maxClients = MAX_SSE_CLIENTS,
  heartbeatMs = HEARTBEAT_INTERVAL_MS,
  now = () => Date.now(),
  extraSecrets = []
} = {}) {
  const eventsRing = new RingBuffer(maxEvents);
  const blockedRing = new RingBuffer(maxBlocked);
  /** @type {Set<import('node:http').ServerResponse>} */
  const clients = new Set();

  let nextId = 1;
  let closed = false;

  const heartbeatTimer = setInterval(() => {
    for (const client of clients) {
      if (client.writableEnded || client.destroyed) {
        clients.delete(client);
        continue;
      }
      client.write(': ping\n\n');
    }
  }, heartbeatMs);
  heartbeatTimer.unref();

  function emit(rawEvent) {
    if (closed) return null;

    const sanitized = sanitizeValue(rawEvent, extraSecrets);
    const event = {
      ...sanitized,
      id: nextId,
      ts: typeof sanitized.ts === 'number' ? sanitized.ts : now()
    };
    nextId += 1;

    eventsRing.push(event);

    if (event.type === 'call.blocked') {
      blockedRing.push({
        id: event.id,
        ts: event.ts,
        runId: event.runId ?? null,
        model: event.model ?? null,
        code: event.code ?? 'BLOCKED',
        reason: event.reason ?? ''
      });
    }

    if (clients.size > 0) {
      const frame = `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
      for (const client of clients) {
        if (client.writableEnded || client.destroyed) {
          clients.delete(client);
          continue;
        }
        client.write(frame);
      }
    }

    return event;
  }

  function handleSse(req, res) {
    if (closed || clients.size >= maxClients) {
      sendOpenAiError(res, {
        status: 503,
        code: 'SSE_LIMIT_EXCEEDED',
        message: `SSE client limit (${maxClients}) reached; try again shortly.`
      });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.write(': connected\n\n');

    let lastId = null;
    const headerLastId = req.headers['last-event-id'];
    if (typeof headerLastId === 'string' && /^\d+$/.test(headerLastId.trim())) {
      lastId = Number(headerLastId.trim());
    } else {
      try {
        const queryLastId = new URL(req.url || '/', 'http://localhost').searchParams.get('lastEventId');
        if (queryLastId && /^\d+$/.test(queryLastId.trim())) {
          lastId = Number(queryLastId.trim());
        }
      } catch {
        // Ignore malformed query string
      }
    }

    if (lastId !== null) {
      for (const evt of eventsRing) {
        if (evt.id > lastId) {
          res.write(`id: ${evt.id}\ndata: ${JSON.stringify(evt)}\n\n`);
        }
      }
    }

    clients.add(res);

    const removeClient = () => {
      clients.delete(res);
    };
    req.once('close', removeClient);
    res.once('close', removeClient);
  }

  function getSnapshot() {
    return {
      events: eventsRing.toArray(),
      blocked: blockedRing.toArray(),
      sseClients: clients.size
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatTimer);
    for (const client of clients) {
      if (!client.writableEnded && !client.destroyed) {
        client.end();
      }
    }
    clients.clear();
  }

  return {
    emit,
    handleSse,
    getSnapshot,
    close
  };
}
