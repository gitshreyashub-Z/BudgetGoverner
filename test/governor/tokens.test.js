import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  countDeltaChars,
  estimatePromptTokens,
  estimateResponseCompletionTokens,
  estimateTokensFromChars
} from '../../src/governor/tokens.js';

describe('tokens estimator', () => {
  it('computes ceil(chars / 4) and 0 for zero/negative/non-finite', () => {
    assert.equal(estimateTokensFromChars(0), 0);
    assert.equal(estimateTokensFromChars(-5), 0);
    assert.equal(estimateTokensFromChars(Number.NaN), 0);
    assert.equal(estimateTokensFromChars(1), 1);
    assert.equal(estimateTokensFromChars(4), 1);
    assert.equal(estimateTokensFromChars(5), 2);
  });

  it('estimates prompt tokens across string, multimodal arrays, reasoning_content, and tool_calls', () => {
    const messages = [
      { role: 'user', content: 'abcd' }, // role=4 + content=4 => 8
      {
        role: 'assistant', // 9
        content: [{ type: 'text', text: '1234' }, { type: 'image_url', image_url: { url: 'x' } }], // 4
        reasoning_content: '1234', // 4
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"a":1}' } }] // 4 + 7 = 11
      }
    ];
    // Total chars = 8 + 9 + 4 + 4 + 11 = 36 => ceil(36 / 4) = 9
    assert.equal(estimatePromptTokens(messages), 9);
    assert.equal(estimatePromptTokens([]), 0);
    assert.equal(estimatePromptTokens(null), 0);
  });

  it('counts delta chars across content, reasoning_content, and tool_calls[].function', () => {
    const delta = {
      content: 'hello', // 5
      reasoning_content: 'why', // 3
      tool_calls: [{ index: 0, function: { name: 'run', arguments: '{"x":1}' } }] // 3 + 7 = 10
    };
    assert.equal(countDeltaChars(delta), 18);
    assert.equal(estimateTokensFromChars(countDeltaChars(delta)), 5);
  });

  it('estimates non-streaming completion tokens from response choices', () => {
    const resp = {
      choices: [
        {
          message: {
            role: 'assistant',
            content: '12345678',
            tool_calls: [{ function: { name: 'fn', arguments: '{}' } }] // 2 + 2 = 4
          }
        }
      ]
    };
    // 8 + 4 = 12 chars -> 3 tokens (role on choice.message is ignored for output chars)
    assert.equal(estimateResponseCompletionTokens(resp), 3);
  });
});
