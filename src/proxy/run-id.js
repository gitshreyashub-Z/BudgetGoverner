import { createHash } from 'node:crypto';

export const RUN_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const AUTO_RUN_ROLLOVER_MS = 30 * 60 * 1000;
const MAX_AUTO_RUN_BUCKETS = 200;

/**
 * Compute SHA-256 hex digest of an input string.
 * @param {string} value
 * @returns {string}
 */
function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Create a bounded run-ID resolver with X-Run-Id validation and 30-minute auto rollover.
 * @param {{ now?: () => number, rolloverMs?: number, maxEntries?: number }} [options]
 */
export function createRunIdResolver({
  now = () => Date.now(),
  rolloverMs = AUTO_RUN_ROLLOVER_MS,
  maxEntries = MAX_AUTO_RUN_BUCKETS
} = {}) {
  /** @type {Map<string, { seq: number, lastActivityAt: number }>} */
  const autoBuckets = new Map();

  function touchBucket(key, entry) {
    autoBuckets.delete(key);
    autoBuckets.set(key, entry);
    while (autoBuckets.size > maxEntries) {
      const oldest = autoBuckets.keys().next().value;
      autoBuckets.delete(oldest);
    }
  }

  /**
   * Resolve and validate `runId` from headers and model.
   * Raw Authorization is hashed immediately and never retained or returned.
   * @param {{ headers?: Record<string, string | string[] | undefined>, model?: string }} params
   * @returns {{ ok: true, runId: string, derived: boolean } | { ok: false, status: number, code: string, message: string }}
   */
  function resolve({ headers = {}, model = '' } = {}) {
    const rawHeader = headers['x-run-id'];
    if (rawHeader !== undefined) {
      const value = Array.isArray(rawHeader) ? rawHeader.join(',') : String(rawHeader);
      if (!RUN_ID_PATTERN.test(value)) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_RUN_ID',
          message:
            'Invalid X-Run-Id header: must be 1-128 characters matching [A-Za-z0-9._:-].'
        };
      }
      return { ok: true, runId: value, derived: false };
    }

    const nowMs = now();
    const rawAuth =
      typeof headers.authorization === 'string'
        ? headers.authorization
        : Array.isArray(headers.authorization)
          ? headers.authorization[0] || ''
          : '';
    const authHash = sha256Hex(rawAuth);
    const userAgent =
      typeof headers['user-agent'] === 'string'
        ? headers['user-agent']
        : Array.isArray(headers['user-agent'])
          ? headers['user-agent'][0] || ''
          : '';

    const bucketKey = sha256Hex(`${authHash}|${userAgent}|${model}`);
    let bucket = autoBuckets.get(bucketKey);

    if (!bucket) {
      bucket = { seq: 0, lastActivityAt: nowMs };
    } else if (nowMs - bucket.lastActivityAt > rolloverMs) {
      bucket = { seq: bucket.seq + 1, lastActivityAt: nowMs };
    } else {
      bucket.lastActivityAt = nowMs;
    }

    touchBucket(bucketKey, bucket);

    const suffixSource =
      bucket.seq === 0
        ? `${authHash}|${userAgent}|${model}`
        : `${authHash}|${userAgent}|${model}|${bucket.seq}`;

    return {
      ok: true,
      runId: `auto-${sha256Hex(suffixSource).slice(0, 12)}`,
      derived: true
    };
  }

  return { resolve };
}
