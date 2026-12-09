import { createHash } from 'node:crypto';
import { MAX_STORED_RUNS } from './ledger.js';
import { RingBuffer } from './ring-buffer.js';

/**
 * Collapse surrounding and internal whitespace runs into single spaces.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeWhitespace(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value.trim().replace(/\s+/g, ' ');
}

/**
 * Extract normalized text from string or OpenAI multimodal content array.
 * @param {unknown} content
 * @returns {string}
 */
function normalizeContent(content) {
  if (typeof content === 'string') {
    return normalizeWhitespace(content);
  }
  if (!Array.isArray(content)) {
    return '';
  }

  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      const normalized = normalizeWhitespace(part);
      if (normalized) parts.push(normalized);
      continue;
    }
    if (!part || typeof part !== 'object') {
      continue;
    }
    const textVal =
      typeof part.text === 'string'
        ? part.text
        : typeof part.input_text === 'string'
          ? part.input_text
          : typeof part.content === 'string'
            ? part.content
            : '';
    const normalized = normalizeWhitespace(textVal);
    if (normalized) {
      parts.push(normalized);
    }
  }
  return normalizeWhitespace(parts.join(' '));
}

/**
 * Normalize arguments payload (string or object) with collapsed whitespace.
 * @param {unknown} args
 * @returns {string}
 */
function normalizeArguments(args) {
  if (typeof args === 'string') {
    return normalizeWhitespace(args);
  }
  if (args === undefined || args === null) {
    return '';
  }
  return normalizeWhitespace(JSON.stringify(args));
}

/**
 * Normalize assistant `tool_calls` while stripping ephemeral `id` fields.
 * @param {unknown} toolCalls
 * @returns {Array<{ type: string, name: string, arguments: string }>}
 */
function normalizeToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return [];
  }
  return toolCalls.map((call) => ({
    type: typeof call?.type === 'string' ? call.type : 'function',
    name: normalizeWhitespace(call?.function?.name ?? call?.name ?? ''),
    arguments: normalizeArguments(call?.function?.arguments ?? call?.arguments)
  }));
}

/**
 * Normalize a single chat message while stripping volatile IDs (`id`, `tool_call_id`).
 * @param {unknown} message
 */
function normalizeMessage(message) {
  if (!message || typeof message !== 'object') {
    return { role: '', name: '', content: '', toolCalls: [], functionCall: null };
  }
  const fnCall =
    message.function_call && typeof message.function_call === 'object'
      ? {
          name: normalizeWhitespace(message.function_call.name ?? ''),
          arguments: normalizeArguments(message.function_call.arguments)
        }
      : null;

  return {
    role: typeof message.role === 'string' ? message.role : '',
    name: typeof message.name === 'string' ? normalizeWhitespace(message.name) : '',
    content: normalizeContent(message.content),
    toolCalls: normalizeToolCalls(message.tool_calls),
    functionCall: fnCall
  };
}

/**
 * Extract the effective tail turn per SPEC §3.2 so growing error histories still match
 * stuck loops while system prompts alone never false-positive.
 * @param {unknown} messages
 */
export function extractNormalizedTailTurn(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return [];
  }

  const nonSystem = messages.filter(
    (msg) => msg && typeof msg === 'object' && msg.role !== 'system' && msg.role !== 'developer'
  );
  const scope = nonSystem.length > 0 ? nonSystem : messages;

  const lastIdx = scope.length - 1;
  const last = scope[lastIdx];

  if (last && typeof last === 'object' && last.role === 'tool') {
    let firstToolIdx = lastIdx;
    while (firstToolIdx > 0 && scope[firstToolIdx - 1]?.role === 'tool') {
      firstToolIdx -= 1;
    }

    const trailingTools = scope.slice(firstToolIdx).map(normalizeMessage);
    const preceding = firstToolIdx > 0 ? scope[firstToolIdx - 1] : null;
    if (
      preceding &&
      preceding.role === 'assistant' &&
      ((Array.isArray(preceding.tool_calls) && preceding.tool_calls.length > 0) ||
        preceding.function_call)
    ) {
      const assistantToolsOnly = {
        role: 'assistant',
        name: '',
        content: '',
        toolCalls: normalizeToolCalls(preceding.tool_calls),
        functionCall: preceding.function_call
          ? {
              name: normalizeWhitespace(preceding.function_call.name ?? ''),
              arguments: normalizeArguments(preceding.function_call.arguments)
            }
          : null
      };
      return [assistantToolsOnly, ...trailingTools];
    }

    return trailingTools;
  }

  return [normalizeMessage(last)];
}

/**
 * Compute SHA-256 hex digest for `{ model, payload }`.
 * @param {string} model
 * @param {unknown} payload
 * @returns {string}
 */
function sha256Payload(model, payload) {
  return createHash('sha256')
    .update(JSON.stringify({ model: typeof model === 'string' ? model : '', payload }))
    .digest('hex');
}

/**
 * Count consecutive matching hashes backwards from the newest entry in a RingBuffer.
 * @param {RingBuffer} ring
 * @param {string} hash
 * @returns {number}
 */
function countTrailingMatches(ring, hash) {
  let matches = 0;
  for (let i = ring.size - 1; i >= 0; i -= 1) {
    if (ring.at(i) !== hash) {
      break;
    }
    matches += 1;
  }
  return matches;
}

/**
 * Create a per-run SHA-256 loop detector bounded by `MAX_STORED_RUNS`.
 * @param {{ maxRuns?: number }} [options]
 */
export function createLoopDetector({ maxRuns = MAX_STORED_RUNS } = {}) {
  if (!Number.isInteger(maxRuns) || maxRuns < 1) {
    throw new RangeError(`maxRuns must be an integer >= 1 (got ${maxRuns})`);
  }

  /** @type {Map<string, { turnRing: RingBuffer, fullRing: RingBuffer }>} */
  const history = new Map();

  function touchRun(runId, state) {
    history.delete(runId);
    history.set(runId, state);
    while (history.size > maxRuns) {
      const oldestKey = history.keys().next().value;
      history.delete(oldestKey);
    }
  }

  function computeHashes(model, messages) {
    const tailTurn = extractNormalizedTailTurn(messages);
    const fullMessages = Array.isArray(messages) ? messages.map(normalizeMessage) : [];
    return {
      turnHash: sha256Payload(model, tailTurn),
      fullHash: sha256Payload(model, fullMessages)
    };
  }

  /**
   * Check whether the incoming turn triggers LOOP_DETECTED without mutating history.
   * @param {string} runId
   * @param {{ model?: string, messages?: unknown, threshold: number }} params
   */
  function check(runId, { model = '', messages = [], threshold }) {
    const hashes = computeHashes(model, messages);
    const state = history.get(runId);
    const neededPreviousMatches = threshold - 1;

    if (!state) {
      return {
        allow: true,
        hashes,
        promptHash: hashes.turnHash.slice(0, 12)
      };
    }

    state.turnRing.resize(threshold);
    state.fullRing.resize(threshold);
    touchRun(runId, state);

    const turnMatches = countTrailingMatches(state.turnRing, hashes.turnHash);
    const fullMatches = countTrailingMatches(state.fullRing, hashes.fullHash);

    if (turnMatches >= neededPreviousMatches || fullMatches >= neededPreviousMatches) {
      const matchedHash = turnMatches >= neededPreviousMatches ? hashes.turnHash : hashes.fullHash;
      return {
        allow: false,
        repeatCount: threshold,
        promptHash: matchedHash.slice(0, 12),
        hashes
      };
    }

    return {
      allow: true,
      hashes,
      promptHash: hashes.turnHash.slice(0, 12)
    };
  }

  /**
   * Commit allowed turn hashes into the run's bounded RingBuffers.
   * Blocked turns intentionally do not call this so they never overwrite the streak.
   * @param {string} runId
   * @param {{ hashes: { turnHash: string, fullHash: string }, threshold: number }} params
   */
  function record(runId, { hashes, threshold }) {
    let state = history.get(runId);
    if (!state) {
      state = {
        turnRing: new RingBuffer(threshold),
        fullRing: new RingBuffer(threshold)
      };
    } else {
      state.turnRing.resize(threshold);
      state.fullRing.resize(threshold);
    }

    state.turnRing.push(hashes.turnHash);
    state.fullRing.push(hashes.fullHash);
    touchRun(runId, state);
  }

  /**
   * Check and commit if allowed (convenience for standalone unit testing).
   * @param {string} runId
   * @param {{ model?: string, messages?: unknown, threshold: number }} params
   */
  function checkAndRecord(runId, params) {
    const result = check(runId, params);
    if (result.allow) {
      record(runId, { hashes: result.hashes, threshold: params.threshold });
    }
    return result;
  }

  function deleteRun(runId) {
    return history.delete(runId);
  }

  function size() {
    return history.size;
  }

  return { computeHashes, check, record, checkAndRecord, deleteRun, size };
}
