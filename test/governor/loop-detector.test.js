import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLoopDetector } from '../../src/governor/loop-detector.js';

describe('loop-detector', () => {
  it('hashes whitespace-normalized user prompts identically and blocks on Nth turn', () => {
    const detector = createLoopDetector();
    const sys = { role: 'system', content: 'You are a helpful agent.' };

    const c1 = detector.checkAndRecord('r1', {
      model: 'gemini-3.5-flash-lite',
      messages: [sys, { role: 'user', content: 'fix   bug   now' }],
      threshold: 3
    });
    const c2 = detector.checkAndRecord('r1', {
      model: 'gemini-3.5-flash-lite',
      messages: [sys, { role: 'user', content: '  fix\n\tbug now  ' }],
      threshold: 3
    });
    const c3 = detector.checkAndRecord('r1', {
      model: 'gemini-3.5-flash-lite',
      messages: [sys, { role: 'user', content: 'fix bug now' }],
      threshold: 3
    });

    assert.equal(c1.allow, true);
    assert.equal(c2.allow, true);
    assert.equal(c3.allow, false);
    assert.equal(c3.repeatCount, 3);
    assert.equal(c3.promptHash.length, 12);
  });

  it('catches growing tool-error loops even with changing tool_call_id values', () => {
    const detector = createLoopDetector();
    const history = [
      { role: 'system', content: 'Agent system prompt' },
      { role: 'user', content: 'Inspect config' }
    ];

    // Turn 1: assistant calls read_file("missing.json"), tool returns ENOENT
    history.push(
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_111', type: 'function', function: { name: 'read_file', arguments: '{"path":"missing.json"}' } }]
      },
      { role: 'tool', tool_call_id: 'call_111', name: 'read_file', content: 'Error: ENOENT' }
    );
    assert.equal(
      detector.checkAndRecord('r-tool', { model: 'gemini-3.5-flash-lite', messages: history, threshold: 3 }).allow,
      true
    );

    // Turn 2: history grows and tool_call_id changes to call_222
    history.push(
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_222', type: 'function', function: { name: 'read_file', arguments: '{"path":"missing.json"}' } }]
      },
      { role: 'tool', tool_call_id: 'call_222', name: 'read_file', content: 'Error: ENOENT' }
    );
    assert.equal(
      detector.checkAndRecord('r-tool', { model: 'gemini-3.5-flash-lite', messages: history, threshold: 3 }).allow,
      true
    );

    // Turn 3: history grows again and tool_call_id changes to call_333 -> blocked!
    history.push(
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_333', type: 'function', function: { name: 'read_file', arguments: '{"path":"missing.json"}' } }]
      },
      { role: 'tool', tool_call_id: 'call_333', name: 'read_file', content: 'Error: ENOENT' }
    );
    const blocked = detector.checkAndRecord('r-tool', {
      model: 'gemini-3.5-flash-lite',
      messages: history,
      threshold: 3
    });
    assert.equal(blocked.allow, false);
    assert.equal(blocked.repeatCount, 3);
  });

  it('does NOT false-positive on constant system prompt or multi-step tool progress with same error text', () => {
    const detector = createLoopDetector();
    const sys = { role: 'system', content: 'Constant system instructions' };

    for (const file of ['a.json', 'b.json', 'c.json', 'd.json']) {
      const res = detector.checkAndRecord('r-progress', {
        model: 'gemini-3.5-flash-lite',
        messages: [
          sys,
          { role: 'user', content: 'Find config' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: `id_${file}`, type: 'function', function: { name: 'read_file', arguments: `{"path":"${file}"}` } }]
          },
          { role: 'tool', tool_call_id: `id_${file}`, name: 'read_file', content: 'Error: ENOENT' }
        ],
        threshold: 3
      });
      assert.equal(res.allow, true, `Multi-step call for ${file} should pass`);
    }
  });

  it('keeps blocking repeated stuck turns without overwriting streak and resets on a new turn', () => {
    const detector = createLoopDetector();
    const stuck = [{ role: 'user', content: 'repeat me' }];
    const fresh = [{ role: 'user', content: 'try something else' }];

    assert.equal(detector.checkAndRecord('r-reset', { model: 'm', messages: stuck, threshold: 3 }).allow, true);
    assert.equal(detector.checkAndRecord('r-reset', { model: 'm', messages: stuck, threshold: 3 }).allow, true);
    assert.equal(detector.checkAndRecord('r-reset', { model: 'm', messages: stuck, threshold: 3 }).allow, false);
    // 4th repeat stays blocked because 3rd blocked call did not overwrite streak
    assert.equal(detector.checkAndRecord('r-reset', { model: 'm', messages: stuck, threshold: 3 }).allow, false);

    // Genuinely different turn resets streak
    assert.equal(detector.checkAndRecord('r-reset', { model: 'm', messages: fresh, threshold: 3 }).allow, true);
    // Sending old turn once now starts a fresh streak of 1
    assert.equal(detector.checkAndRecord('r-reset', { model: 'm', messages: stuck, threshold: 3 }).allow, true);
  });

  it('separates hashes by model name', () => {
    const detector = createLoopDetector();
    const messages = [{ role: 'user', content: 'same prompt' }];
    assert.equal(detector.checkAndRecord('r-m', { model: 'model-a', messages, threshold: 2 }).allow, true);
    assert.equal(detector.checkAndRecord('r-m', { model: 'model-b', messages, threshold: 2 }).allow, true);
  });
});
