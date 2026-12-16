import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_PROVIDER_URLS,
  detectProviderFromApiKey,
  detectProviderFromModel,
  parseProxyRoute,
  resolveProviderTarget
} from '../../src/proxy/providers.js';

describe('multi-provider routing helpers', () => {
  it('parses /v1/* and /<provider>/v1/* routes and rejects unsupported prefixes', () => {
    assert.deepStrictEqual(parseProxyRoute('/v1/chat/completions'), {
      routeProvider: null,
      endpoint: 'chat_completions',
      openAiPath: '/v1/chat/completions'
    });
    assert.deepStrictEqual(parseProxyRoute('/v1/models'), {
      routeProvider: null,
      endpoint: 'models',
      openAiPath: '/v1/models'
    });

    for (const provider of ['gemini', 'openai', 'groq', 'openrouter', 'ollama']) {
      assert.deepStrictEqual(parseProxyRoute(`/${provider}/v1/chat/completions`), {
        routeProvider: provider,
        endpoint: 'chat_completions',
        openAiPath: '/v1/chat/completions'
      });
      assert.deepStrictEqual(parseProxyRoute(`/${provider}/v1/models`), {
        routeProvider: provider,
        endpoint: 'models',
        openAiPath: '/v1/models'
      });
    }

    assert.equal(parseProxyRoute('/anthropic/v1/chat/completions'), null);
    assert.equal(parseProxyRoute('/unknown/v1/models'), null);
    assert.equal(parseProxyRoute('/groq/v2/chat/completions'), null);
  });

  it('detects provider from API key prefixes with specificity over sk-', () => {
    assert.deepStrictEqual(detectProviderFromApiKey('AIzaSyFakeGeminiKey1234'), { provider: 'gemini' });
    assert.deepStrictEqual(detectProviderFromApiKey('gsk_FakeGroqKey12345'), { provider: 'groq' });
    assert.deepStrictEqual(detectProviderFromApiKey('sk-or-v1-FakeOpenRouter'), {
      provider: 'openrouter'
    });
    assert.deepStrictEqual(detectProviderFromApiKey('sk-proj-FakeOpenAiKey'), { provider: 'openai' });
    assert.deepStrictEqual(detectProviderFromApiKey('sk-legacyFakeOpenAiKey'), { provider: 'openai' });
    assert.deepStrictEqual(detectProviderFromApiKey('ollama'), { provider: 'ollama' });

    const anthropic = detectProviderFromApiKey('sk-ant-api03-secret');
    assert.equal(anthropic?.provider, null);
    assert.equal(anthropic?.unsupported, 'anthropic');

    assert.equal(detectProviderFromApiKey('custom-unrecognized-key'), null);
    assert.equal(detectProviderFromApiKey(''), null);
  });

  it('conservatively detects provider from model names without breaking OpenRouter slash IDs', () => {
    assert.equal(detectProviderFromModel('gemini-3.5-flash'), 'gemini');
    assert.equal(detectProviderFromModel('gpt-4o-mini'), 'openai');
    assert.equal(detectProviderFromModel('o3-mini'), 'openai');
    assert.equal(detectProviderFromModel('qwen2.5:7b'), 'ollama');
    assert.equal(detectProviderFromModel('llama3.2:latest'), 'ollama');

    // Must not misclassify OpenRouter slash-prefixed or :free tags
    assert.equal(detectProviderFromModel('openai/gpt-4o'), null);
    assert.equal(detectProviderFromModel('meta-llama/llama-3.1-8b-instruct:free'), null);
    assert.equal(detectProviderFromModel('mock-model'), null);
  });

  it('resolves provider targets, respects custom upstreamBaseUrl, and prevents cross-key leakage', () => {
    // 1) Auto-detection on default upstreamBaseUrl
    const groqTarget = resolveProviderTarget({
      incomingAuthHeader: 'Bearer gsk_test123456',
      model: 'llama-3.1-8b-instant'
    });
    assert.equal(groqTarget.ok, true);
    assert.equal(groqTarget.provider, 'groq');
    assert.equal(groqTarget.baseUrl, DEFAULT_PROVIDER_URLS.groq);
    assert.equal(groqTarget.requiresApiKey, true);

    // 2) Route prefix overrides key/model detection
    const explicitOpenAi = resolveProviderTarget({
      routeProvider: 'openai',
      incomingAuthHeader: 'Bearer custom-token',
      model: 'gemini-3.5-flash'
    });
    assert.equal(explicitOpenAi.ok, true);
    assert.equal(explicitOpenAi.provider, 'openai');
    assert.equal(explicitOpenAi.baseUrl, DEFAULT_PROVIDER_URLS.openai);

    // 3) Ollama does not require API key
    const ollamaNoKey = resolveProviderTarget({
      routeProvider: 'ollama',
      model: 'qwen2.5:7b'
    });
    assert.equal(ollamaNoKey.ok, true);
    assert.equal(ollamaNoKey.provider, 'ollama');
    assert.equal(ollamaNoKey.requiresApiKey, false);

    // 4) Custom upstreamBaseUrl keeps plain /v1/* pointed to custom server even with sk- key
    const customTarget = resolveProviderTarget({
      upstreamBaseUrl: 'http://127.0.0.1:9999/v1',
      incomingAuthHeader: 'Bearer sk-test-custom-1234',
      model: 'gpt-4o'
    });
    assert.equal(customTarget.ok, true);
    assert.equal(customTarget.provider, 'custom');
    assert.equal(customTarget.baseUrl, 'http://127.0.0.1:9999/v1');

    // 5) Server UPSTREAM_API_KEY for Gemini must NOT leak onto explicit /groq/v1
    const noCrossLeak = resolveProviderTarget({
      routeProvider: 'groq',
      upstreamApiKey: 'AIzaGeminiServerKey1234'
    });
    assert.equal(noCrossLeak.ok, true);
    assert.equal(noCrossLeak.provider, 'groq');
    assert.equal(noCrossLeak.serverApiKey, '');

    // 6) Invalid or conflicting X-Upstream-Provider rejected cleanly
    const badHeader = resolveProviderTarget({ headerProvider: 'bedrock' });
    assert.equal(badHeader.ok, false);
    assert.equal(badHeader.status, 400);
    assert.equal(badHeader.code, 'UNSUPPORTED_PROVIDER');

    const conflict = resolveProviderTarget({
      routeProvider: 'groq',
      headerProvider: 'openai'
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.status, 400);
    assert.equal(conflict.code, 'INVALID_REQUEST');
  });
});
