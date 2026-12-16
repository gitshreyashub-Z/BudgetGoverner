import dns from 'node:dns/promises';

export const DEFAULT_UPSTREAM_BASE_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai';
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000;

const EXPLICIT_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  '169.254.169.254'
]);

const PROXY_INTERNAL_REQUEST_HEADERS = new Set(['x-upstream-provider']);

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'upgrade',
  'proxy-connection',
  'proxy-authorization',
  'cookie',
  'te',
  'trailer',
  'accept-encoding'
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'content-encoding',
  'set-cookie',
  'upgrade',
  'proxy-connection',
  'te',
  'trailer'
]);

/**
 * Parse dotted-quad IPv4 into 4 octets, or null if not valid dotted IPv4.
 * @param {string} ip
 * @returns {number[] | null}
 */
function parseIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
    octets.push(n);
  }
  return octets;
}

/**
 * Parse IPv6 address into 8 16-bit integer groups, or null if not IPv6.
 * Supports `::` compression and IPv4-mapped tails like `::ffff:169.254.169.254`.
 * @param {string} raw
 * @returns {number[] | null}
 */
function parseIpv6(raw) {
  let addr = raw.toLowerCase();
  if (addr.startsWith('[') && addr.endsWith(']')) {
    addr = addr.slice(1, -1);
  }
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) {
    addr = addr.slice(0, zoneIdx);
  }
  if (!addr.includes(':')) {
    return null;
  }

  const dblParts = addr.split('::');
  if (dblParts.length > 2) {
    return null;
  }

  const parseSegmentList = (segStr) => {
    if (!segStr) return [];
    const tokens = segStr.split(':');
    const nums = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4(tok);
        if (!ipv4) return null;
        nums.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        nums.push(Number.parseInt(tok, 16));
      }
    }
    return nums;
  };

  const head = parseSegmentList(dblParts[0]);
  if (head === null) return null;

  if (dblParts.length === 1) {
    return head.length === 8 ? head : null;
  }

  const tail = parseSegmentList(dblParts[1]);
  if (tail === null) return null;

  const missing = 8 - head.length - tail.length;
  if (missing < 1) {
    return null;
  }

  return [...head, ...new Array(missing).fill(0), ...tail];
}

/**
 * Return true if IPv4 octets fall in restricted private/metadata/loopback ranges.
 * @param {number[]} octets
 * @param {{ allowLoopback?: boolean }} [options]
 */
function isRestrictedIpv4(octets, { allowLoopback = false } = {}) {
  const [a, b] = octets;
  // Cloud metadata / link-local 169.254.0.0/16 is ALWAYS blocked.
  if (a === 169 && b === 254) return true;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 127) return !allowLoopback; // 127.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

/**
 * Return true if an IPv4 or IPv6 literal falls into a restricted SSRF range.
 * @param {string} ip
 * @param {{ allowLoopback?: boolean }} [options]
 */
export function isRestrictedIpAddress(ip, { allowLoopback = false } = {}) {
  const v4 = parseIpv4(ip);
  if (v4) {
    return isRestrictedIpv4(v4, { allowLoopback });
  }

  const v6 = parseIpv6(ip);
  if (!v6) {
    return false;
  }

  const allZero = v6.every((g) => g === 0);
  if (allZero) return true; // :: unspecified

  const isLoopbackV6 = v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1;
  if (isLoopbackV6) return !allowLoopback;

  // IPv4-mapped ::ffff:a.b.c.d (0:0:0:0:0:ffff:xxxx:yyyy) or ::a.b.c.d
  const isV4Mapped =
    v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff;
  if (isV4Mapped) {
    const mappedV4 = [v6[6] >> 8, v6[6] & 0xff, v6[7] >> 8, v6[7] & 0xff];
    return isRestrictedIpv4(mappedV4, { allowLoopback });
  }

  // Unique local fc00::/7
  if ((v6[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((v6[0] & 0xffc0) === 0xfe80) return true;
  // Multicast ff00::/8
  if ((v6[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Synchronously validate `UPSTREAM_BASE_URL` syntax, scheme, credentials, and literal IPs/hosts.
 * @param {string} rawUrl
 * @returns {{ normalizedUrl: string, hostname: string, isExplicitLoopback: boolean, isIpLiteral: boolean }}
 */
export function validateUpstreamUrlSyntax(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('UPSTREAM_BASE_URL must be a non-empty URL');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (err) {
    throw new Error(`Invalid UPSTREAM_BASE_URL: ${err.message}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('UPSTREAM_BASE_URL must not contain embedded credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('UPSTREAM_BASE_URL must not contain query parameters or fragments');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    throw new Error('UPSTREAM_BASE_URL must include a hostname');
  }

  const isExplicitLoopback = EXPLICIT_LOOPBACK_HOSTS.has(hostname);

  if (parsed.protocol === 'http:') {
    if (!isExplicitLoopback) {
      throw new Error(
        `Insecure http: scheme is only allowed for explicit loopback hosts (got "${hostname}")`
      );
    }
  } else if (parsed.protocol !== 'https:') {
    throw new Error(`Unsupported UPSTREAM_BASE_URL scheme "${parsed.protocol}"`);
  }

  if (BLOCKED_METADATA_HOSTS.has(hostname) || hostname.endsWith('.internal')) {
    throw new Error(`Blocked restricted upstream host "${hostname}"`);
  }

  const isIpLiteral = parseIpv4(hostname) !== null || parseIpv6(hostname) !== null;
  if (isIpLiteral && isRestrictedIpAddress(hostname, { allowLoopback: isExplicitLoopback })) {
    throw new Error(`Blocked restricted upstream IP "${hostname}"`);
  }

  return {
    normalizedUrl: parsed.toString().replace(/\/+$/, ''),
    hostname,
    isExplicitLoopback,
    isIpLiteral
  };
}

const URL_CACHE_TTL_MS = 30_000;
const validatedUrlCache = new Map();

/**
 * Validate `UPSTREAM_BASE_URL` against §7.2 SSRF rules (syntax + DNS rebinding checks).
 * @param {string} rawUrl
 * @param {{ lookup?: typeof dns.lookup }} [options]
 * @returns {Promise<string>} Normalized base URL without trailing slash.
 */
export async function validateUpstreamUrl(rawUrl, { lookup } = {}) {
  if (!lookup) {
    const cached = validatedUrlCache.get(rawUrl);
    if (cached && Date.now() - cached.ts < URL_CACHE_TTL_MS) {
      return cached.normalizedUrl;
    }
  }

  const { normalizedUrl, hostname, isExplicitLoopback, isIpLiteral } =
    validateUpstreamUrlSyntax(rawUrl);

  const dnsLookup = lookup ?? dns.lookup;
  if (!isIpLiteral && !isExplicitLoopback) {
    let records;
    try {
      records = await dnsLookup(hostname, { all: true });
    } catch (err) {
      throw new Error(`Upstream DNS resolution failed for "${hostname}": ${err.message}`);
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`Upstream hostname "${hostname}" resolved to no addresses`);
    }
    for (const record of records) {
      if (isRestrictedIpAddress(record.address, { allowLoopback: false })) {
        throw new Error(
          `Blocked upstream "${hostname}" resolving to restricted address "${record.address}"`
        );
      }
    }
  }

  if (!lookup) {
    while (validatedUrlCache.size >= 16) {
      const oldest = validatedUrlCache.keys().next().value;
      validatedUrlCache.delete(oldest);
    }
    validatedUrlCache.set(rawUrl, { normalizedUrl, ts: Date.now() });
  }

  return normalizedUrl;
}

/**
 * Map incoming `/v1/*` path directly onto `UPSTREAM_BASE_URL` (e.g. `/v1beta/openai/chat/completions`).
 * @param {string} validatedBaseUrl
 * @param {string} incomingPath
 * @returns {string}
 */
export function buildUpstreamEndpointUrl(validatedBaseUrl, incomingPath) {
  const stripped = incomingPath.startsWith('/v1/')
    ? incomingPath.slice(3)
    : incomingPath === '/v1'
      ? ''
      : incomingPath;
  const suffix = stripped.startsWith('/') ? stripped : `/${stripped}`;
  return `${validatedBaseUrl.replace(/\/+$/, '')}${suffix}`;
}

/**
 * Build sanitized outbound request headers (stripping hop-by-hop headers and applying auth policy).
 */
export function buildUpstreamHeaders({ incomingHeaders = {}, upstreamApiKey = '' } = {}) {
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(incomingHeaders)) {
    if (rawVal === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_REQUEST_HEADERS.has(key) || PROXY_INTERNAL_REQUEST_HEADERS.has(key)) continue;
    out[key] = Array.isArray(rawVal) ? rawVal.join(', ') : String(rawVal);
  }

  out['accept-encoding'] = 'identity';
  out['content-type'] = 'application/json';

  if (!out.authorization && typeof upstreamApiKey === 'string' && upstreamApiKey.length > 0) {
    out.authorization = `Bearer ${upstreamApiKey}`;
  }

  return out;
}

/**
 * Filter response headers from upstream, stripping hop-by-hop and encoding headers.
 * @param {Headers} headers
 * @returns {Record<string, string>}
 */
export function filterUpstreamResponseHeaders(headers) {
  const out = {};
  for (const [key, value] of headers.entries()) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Fetch upstream with redirect='manual', bounded timeout, and client-disconnect AbortController.
 */
export async function fetchUpstream({
  baseUrl,
  incomingPath,
  method = 'POST',
  headers = {},
  body = undefined,
  timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  clientSignal,
  fetchImpl = fetch,
  lookup = dns.lookup
}) {
  const validatedBase = await validateUpstreamUrl(baseUrl, { lookup });
  const targetUrl = buildUpstreamEndpointUrl(validatedBase, incomingPath);

  const controller = new AbortController();
  let timedOut = false;

  const onClientAbort = () => {
    controller.abort(clientSignal?.reason ?? 'CLIENT_DISCONNECTED');
  };

  if (clientSignal) {
    if (clientSignal.aborted) {
      controller.abort(clientSignal.reason ?? 'CLIENT_DISCONNECTED');
    } else {
      clientSignal.addEventListener('abort', onClientAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort('UPSTREAM_TIMEOUT');
  }, timeoutMs);
  timer.unref();

  const cleanup = () => {
    clearTimeout(timer);
    if (clientSignal) {
      clientSignal.removeEventListener('abort', onClientAbort);
    }
  };

  try {
    const response = await fetchImpl(targetUrl, {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: controller.signal
    });

    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel?.().catch(() => {});
      const err = new Error(`Upstream attempted redirect (${response.status}), blocked by SSRF guard`);
      err.code = 'UPSTREAM_REDIRECT_BLOCKED';
      err.upstreamStatus = response.status;
      throw err;
    }

    return {
      response,
      abortUpstream: (reason) => controller.abort(reason),
      cleanup,
      wasTimedOut: () => timedOut
    };
  } catch (err) {
    cleanup();
    if (timedOut) {
      const timeoutErr = new Error(`Upstream request timed out after ${timeoutMs} ms`);
      timeoutErr.code = 'UPSTREAM_TIMEOUT';
      throw timeoutErr;
    }
    throw err;
  }
}
