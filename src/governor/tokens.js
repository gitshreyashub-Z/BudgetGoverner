const CHARS_PER_TOKEN = 4;

/**
 * Convert character count into a deterministic token estimate (`ceil(chars / 4)`).
 * @param {number} chars
 * @returns {number}
 */
export function estimateTokensFromChars(chars) {
  if (typeof chars !== 'number' || !Number.isFinite(chars) || chars <= 0) {
    return 0;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * Count characters in a single function-call object ({ name, arguments }).
 * @param {unknown} fnCall
 * @returns {number}
 */
function countFunctionCallChars(fnCall) {
  if (!fnCall || typeof fnCall !== 'object') {
    return 0;
  }
  let chars = 0;
  if (typeof fnCall.name === 'string') {
    chars += fnCall.name.length;
  }
  if (typeof fnCall.arguments === 'string') {
    chars += fnCall.arguments.length;
  } else if (fnCall.arguments !== undefined && fnCall.arguments !== null) {
    chars += JSON.stringify(fnCall.arguments).length;
  }
  return chars;
}

/**
 * Count characters across an OpenAI `tool_calls` array.
 * @param {unknown} toolCalls
 * @returns {number}
 */
function countToolCallsChars(toolCalls) {
  if (!Array.isArray(toolCalls)) {
    return 0;
  }
  let chars = 0;
  for (const call of toolCalls) {
    if (!call || typeof call !== 'object') {
      continue;
    }
    if (call.function && typeof call.function === 'object') {
      chars += countFunctionCallChars(call.function);
    } else {
      chars += countFunctionCallChars(call);
    }
  }
  return chars;
}

/**
 * Count characters in message/part `content` (string or multimodal array).
 * @param {unknown} content
 * @returns {number}
 */
export function countContentChars(content) {
  if (typeof content === 'string') {
    return content.length;
  }
  if (!Array.isArray(content)) {
    return 0;
  }

  let chars = 0;
  for (const part of content) {
    if (typeof part === 'string') {
      chars += part.length;
      continue;
    }
    if (!part || typeof part !== 'object') {
      continue;
    }
    if (typeof part.text === 'string') {
      chars += part.text.length;
    }
    if (typeof part.input_text === 'string') {
      chars += part.input_text.length;
    }
    if (typeof part.content === 'string') {
      chars += part.content.length;
    }
    if (typeof part.refusal === 'string') {
      chars += part.refusal.length;
    }
  }
  return chars;
}

/**
 * Count characters in message/delta payload fields shared across prompts, choices, and SSE deltas.
 * @param {unknown} payload
 * @returns {number}
 */
function countBodyAndToolChars(payload) {
  if (!payload || typeof payload !== 'object') {
    return 0;
  }
  let chars = countContentChars(payload.content);
  if (typeof payload.reasoning_content === 'string') {
    chars += payload.reasoning_content.length;
  }
  if (typeof payload.refusal === 'string') {
    chars += payload.refusal.length;
  }
  chars += countToolCallsChars(payload.tool_calls);
  chars += countFunctionCallChars(payload.function_call);
  return chars;
}

/**
 * Count characters for a single chat message object.
 * @param {unknown} message
 * @returns {number}
 */
export function countMessageChars(message) {
  if (!message || typeof message !== 'object') {
    return 0;
  }
  let chars = countBodyAndToolChars(message);
  if (typeof message.role === 'string') {
    chars += message.role.length;
  }
  if (typeof message.name === 'string') {
    chars += message.name.length;
  }
  return chars;
}

/**
 * Estimate prompt token count deterministically from OpenAI `messages`.
 * @param {unknown} messages
 * @returns {number}
 */
export function estimatePromptTokens(messages) {
  if (!Array.isArray(messages)) {
    return 0;
  }
  let totalChars = 0;
  for (const message of messages) {
    totalChars += countMessageChars(message);
  }
  return estimateTokensFromChars(totalChars);
}

/**
 * Count emitted characters for a single SSE `choices[].delta` object.
 * @param {unknown} delta
 * @returns {number}
 */
export function countDeltaChars(delta) {
  return countBodyAndToolChars(delta);
}

/**
 * Estimate completion tokens from an OpenAI-compatible non-streaming JSON response body.
 * @param {unknown} responseBody
 * @returns {number}
 */
export function estimateResponseCompletionTokens(responseBody) {
  if (!responseBody || typeof responseBody !== 'object' || !Array.isArray(responseBody.choices)) {
    return 0;
  }
  let totalChars = 0;
  for (const choice of responseBody.choices) {
    if (!choice || typeof choice !== 'object') {
      continue;
    }
    totalChars += countBodyAndToolChars(choice.message);
    totalChars += countBodyAndToolChars(choice.delta);
    if (typeof choice.text === 'string') {
      totalChars += choice.text.length;
    }
  }
  return estimateTokensFromChars(totalChars);
}
