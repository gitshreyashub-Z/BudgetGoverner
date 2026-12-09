import { countDeltaChars } from '../governor/tokens.js';

export const MAX_SSE_LINE_BYTES = 1_048_576;

/**
 * Inspect an upstream SSE byte stream incrementally without altering forwarded bytes.
 * Handles split TCP/UTF-8 chunks, multi-line `data:` payloads, usage extraction, and delta counting.
 */
export function createSseInspector() {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let lineBuffer = '';
  let dataLines = [];
  let completionChars = 0;
  let usage = null;
  let sawDone = false;
  let lineOverflowed = false;

  function processEventLines(lines) {
    if (lines.length === 0) {
      return { deltaChars: 0, sawUsage: false };
    }

    const payload = lines.join('\n').trim();
    if (!payload) {
      return { deltaChars: 0, sawUsage: false };
    }
    if (payload === '[DONE]') {
      sawDone = true;
      return { deltaChars: 0, sawUsage: false };
    }

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return { deltaChars: 0, sawUsage: false };
    }

    let deltaChars = 0;
    if (Array.isArray(parsed.choices)) {
      for (const choice of parsed.choices) {
        if (!choice || typeof choice !== 'object') continue;
        deltaChars += countDeltaChars(choice.delta);
        if (choice.message) {
          deltaChars += countDeltaChars(choice.message);
        }
        if (typeof choice.text === 'string') {
          deltaChars += choice.text.length;
        }
      }
    }
    completionChars += deltaChars;

    let sawUsage = false;
    if (parsed.usage && typeof parsed.usage === 'object') {
      const promptTokens =
        typeof parsed.usage.prompt_tokens === 'number' &&
        Number.isFinite(parsed.usage.prompt_tokens) &&
        parsed.usage.prompt_tokens >= 0
          ? Math.trunc(parsed.usage.prompt_tokens)
          : null;
      const completionTokens =
        typeof parsed.usage.completion_tokens === 'number' &&
        Number.isFinite(parsed.usage.completion_tokens) &&
        parsed.usage.completion_tokens >= 0
          ? Math.trunc(parsed.usage.completion_tokens)
          : null;

      if (promptTokens !== null || completionTokens !== null) {
        usage = {
          promptTokens: promptTokens ?? usage?.promptTokens ?? null,
          completionTokens: completionTokens ?? usage?.completionTokens ?? null
        };
        sawUsage = true;
      }
    }

    return { deltaChars, sawUsage };
  }

  function processSingleLine(rawLine) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      const eventLines = dataLines;
      dataLines = [];
      return processEventLines(eventLines);
    }

    if (line.startsWith(':')) {
      return { deltaChars: 0, sawUsage: false };
    }

    if (line.startsWith('data:')) {
      const content = line[5] === ' ' ? line.slice(6) : line.slice(5);
      dataLines.push(content);
    }
    return { deltaChars: 0, sawUsage: false };
  }

  /**
   * Feed a raw Uint8Array/Buffer chunk into the SSE inspector.
   * @param {Uint8Array} chunk
   * @returns {{ overflow: boolean, deltaChars: number, completionChars: number, completionTokensSoFar: number, sawUsage: boolean, sawDone: boolean }}
   */
  function push(chunk) {
    const text = decoder.decode(chunk, { stream: true });
    lineBuffer += text;

    let deltaChars = 0;
    let sawUsage = false;

    let newlineIdx = lineBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = lineBuffer.slice(0, newlineIdx);
      if (Buffer.byteLength(line, 'utf8') > MAX_SSE_LINE_BYTES) {
        lineOverflowed = true;
        return {
          overflow: true,
          deltaChars,
          completionChars,
          completionTokensSoFar: completionChars > 0 ? Math.ceil(completionChars / 4) : 0,
          sawUsage,
          sawDone
        };
      }
      lineBuffer = lineBuffer.slice(newlineIdx + 1);
      const res = processSingleLine(line);
      deltaChars += res.deltaChars;
      if (res.sawUsage) sawUsage = true;
      newlineIdx = lineBuffer.indexOf('\n');
    }

    if (Buffer.byteLength(lineBuffer, 'utf8') > MAX_SSE_LINE_BYTES) {
      lineOverflowed = true;
      return {
        overflow: true,
        deltaChars,
        completionChars,
        completionTokensSoFar: completionChars > 0 ? Math.ceil(completionChars / 4) : 0,
        sawUsage,
        sawDone
      };
    }

    return {
      overflow: false,
      deltaChars,
      completionChars,
      completionTokensSoFar: completionChars > 0 ? Math.ceil(completionChars / 4) : 0,
      sawUsage,
      sawDone
    };
  }

  /**
   * Flush trailing UTF-8 bytes and any partial event without trailing blank line.
   */
  function flush() {
    const tail = decoder.decode();
    if (tail) {
      lineBuffer += tail;
    }
    if (lineBuffer.length > 0 && !lineOverflowed) {
      if (Buffer.byteLength(lineBuffer, 'utf8') <= MAX_SSE_LINE_BYTES) {
        processSingleLine(lineBuffer);
      }
      lineBuffer = '';
    }
    if (dataLines.length > 0) {
      processEventLines(dataLines);
      dataLines = [];
    }
    return getResult();
  }

  function getResult() {
    return {
      completionChars,
      estimatedCompletionTokens: completionChars > 0 ? Math.ceil(completionChars / 4) : 0,
      usage,
      sawDone,
      lineOverflowed
    };
  }

  return { push, flush, getResult };
}
