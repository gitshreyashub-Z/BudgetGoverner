import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDiagnosticHeaders, redactSecrets } from '../../src/proxy/errors.js';
import { AUTO_RUN_ROLLOVER_MS, createRunIdResolver } from '../../src/proxy/run-id.js';
import { createSseInspector } from '../../src/proxy/sse.js';
import {
  buildUpstreamEndpointUrl,
  isRestrictedIpAddress,
  validateUpstreamUrl
} from '../../src/proxy/upstream.js';

describe('run-id resolver', () => {
  it('validates X-Run-Id header and rejects malformed values with 400', () => {
    const resolver = createRunIdResolver();

    const valid = resolver.resolve({ headers: { 'x-run-id': 'agent_run-01:abc.xyz' } });
    assert.equal(valid.ok, true);
    assert.equal(valid.runId, 'agent_run-01:abc.xyz');
    assert.equal(valid.derived, false);

    for (const bad of ['', 'bad id', '../etc', 'x'.repeat(129)]) {
      const res = resolver.resolve({ headers: { 'x-run-id': bad } });
      assert.equal(res.ok, false);
      assert.equal(res.status, 400);
      assert.equal(res.code, 'INVALID_RUN_ID');
    }
  });

  it('derives deterministic auto- runId and rolls over after 30 minutes of inactivity', () => {
    let clock = 1000;
    const resolver = createRunIdResolver({ now: () => clock });
    const headers = { authorization: 'Bearer sk-secret-1234', 'user-agent': 'OpenAI/JS' };

    const r1 = resolver.resolve({ headers, model: 'gemini-3.5-flash-lite' });
    assert.equal(r1.ok, true);
    assert.equal(r1.derived, true);
    assert.match(r1.runId, /^auto-[0-9a-f]{12}$/);
    assert.equal(r1.runId.includes('sk-secret'), false);

    clock += 60_000;
    const r2 = resolver.resolve({ headers, model: 'gemini-3.5-flash-lite' });
    assert.equal(r2.runId, r1.runId);

    // Roll over after > 30 minutes of inactivity
    clock += AUTO_RUN_ROLLOVER_MS + 1;
    const r3 = resolver.resolve({ headers, model: 'gemini-3.5-flash-lite' });
    assert.match(r3.runId, /^auto-[0-9a-f]{12}$/);
    assert.notEqual(r3.runId, r1.runId);
  });
});

describe('secret redaction & diagnostic headers', () => {
  it('strips bearer tokens, API keys, and query keys', () => {
    const raw =
      'Failed calling https://api.example.com?key=AIzaSecretValue999 with Authorization: Bearer tok_abc.def_123, sk-proj-secret12345, and gsk_groqSecret98765';
    const clean = redactSecrets(raw, ['custom-secret-token']);
    assert.equal(clean.includes('AIzaSecretValue999'), false);
    assert.equal(clean.includes('tok_abc.def_123'), false);
    assert.equal(clean.includes('sk-proj-secret12345'), false);
    assert.equal(clean.includes('gsk_groqSecret98765'), false);
    assert.match(clean, /\[REDACTED\]/);
  });

  it('builds X-Governor-* diagnostic headers from micro-USD values', () => {
    const headers = buildDiagnosticHeaders({
      runId: 'run-42',
      spentMicroUsd: 125_000,
      limitMicroUsd: 500_000,
      blockCode: 'BUDGET_EXCEEDED'
    });
    assert.equal(headers['X-Governor-Run-Id'], 'run-42');
    assert.equal(headers['X-Governor-Spent-Usd'], '0.125000');
    assert.equal(headers['X-Governor-Remaining-Usd'], '0.375000');
    assert.equal(headers['X-Governor-Block-Reason'], 'BUDGET_EXCEEDED');
  });
});

describe('SSRF validator & upstream URL joining', () => {
  it('maps /v1/* paths directly onto UPSTREAM_BASE_URL without duplicating /v1', () => {
    assert.equal(
      buildUpstreamEndpointUrl(
        'https://generativelanguage.googleapis.com/v1beta/openai/',
        '/v1/chat/completions'
      ),
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
    );
    assert.equal(
      buildUpstreamEndpointUrl('https://api.openai.com/v1', '/v1/models'),
      'https://api.openai.com/v1/models'
    );
  });

  it('rejects insecure schemes, credentials, metadata hosts, private IPs, and DNS rebinding', async () => {
    const badUrls = [
      '',
      'file:///etc/passwd',
      'http://example.com/v1',
      'https://user:pass@api.example.com/v1',
      'https://api.example.com/v1?key=abc',
      'https://169.254.169.254/latest',
      'http://169.254.169.254/latest',
      'https://metadata.google.internal/computeMetadata',
      'https://10.0.0.5/v1',
      'https://172.16.10.1/v1',
      'https://192.168.1.50/v1',
      'https://[::ffff:169.254.169.254]/v1',
      'https://[fc00::1]/v1'
    ];
    for (const url of badUrls) {
      await assert.rejects(() => validateUpstreamUrl(url), `Expected SSRF rejection for ${url}`);
    }

    // DNS rebinding to metadata / private IP
    await assert.rejects(
      () =>
        validateUpstreamUrl('https://rebind.attacker.test/v1', {
          lookup: async () => [{ address: '169.254.169.254', family: 4 }]
        }),
      /restricted address/
    );

    // Valid public host + valid explicit loopback
    const okPublic = await validateUpstreamUrl('https://generativelanguage.googleapis.com/v1beta/openai/', {
      lookup: async () => [{ address: '142.250.1.1', family: 4 }]
    });
    assert.equal(okPublic, 'https://generativelanguage.googleapis.com/v1beta/openai');

    const okLocal = await validateUpstreamUrl('http://127.0.0.1:4567/v1');
    assert.equal(okLocal, 'http://127.0.0.1:4567/v1');
    assert.equal(isRestrictedIpAddress('127.0.0.1', { allowLoopback: false }), true);
    assert.equal(isRestrictedIpAddress('169.254.169.254', { allowLoopback: true }), true);
  });
});

describe('SSE inspector', () => {
  it('parses split UTF-8 and split JSON SSE chunks accurately', () => {
    const sse = createSseInspector();
    const frame1 =
      'data: {"choices":[{"delta":{"content":"Hello 🚀","reasoning_content":"think","tool_calls":[{"function":{"name":"f","arguments":"{}"}}]}}]}\n\n';
    const frame2 = 'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":7}}\n\ndata: [DONE]\n\n';

    const bytes = Buffer.from(frame1 + frame2, 'utf8');
    // Slice right in the middle of the multi-byte emoji and JSON lines
    for (let i = 0; i < bytes.length; i += 7) {
      const res = sse.push(bytes.subarray(i, i + 7));
      assert.equal(res.overflow, false);
    }

    const final = sse.flush();
    // "Hello 🚀" (8 UTF-16 code units) + "think" (5) + "f" (1) + "{}" (2) = 16 chars => 4 tokens
    assert.equal(final.completionChars, 16);
    assert.equal(final.estimatedCompletionTokens, 4);
    assert.deepStrictEqual(final.usage, { promptTokens: 12, completionTokens: 7 });
    assert.equal(final.sawDone, true);
  });
});
