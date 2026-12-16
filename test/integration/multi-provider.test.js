import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAppServer } from '../../src/server/index.js';
import { createMockUpstream } from '../../src/server/mock-upstream.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASE_CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'governor.config.json'), 'utf8'));

const cleanupTasks = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const fn = cleanupTasks.pop();
    await fn();
  }
});

async function startTrackedMock(label) {
  const hits = [];
  const mock = createMockUpstream({ defaultModels: [`${label}-model`] });
  mock.server.on('request', (req) => {
    hits.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers }
    });
  });
  await mock.start();
  cleanupTasks.push(() => mock.stop());
  return { mock, hits };
}

function createTempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-mp-'));
  const filePath = path.join(dir, 'governor.config.json');
  fs.writeFileSync(filePath, JSON.stringify(BASE_CONFIG, null, 2), 'utf8');
  cleanupTasks.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
  return filePath;
}

describe('multi-provider routing integration', () => {
  it('auto-routes /v1/* by key prefix and model hint, and supports /<provider>/v1/* and X-Upstream-Provider', async () => {
    const gemini = await startTrackedMock('gemini');
    const openai = await startTrackedMock('openai');
    const groq = await startTrackedMock('groq');
    const openrouter = await startTrackedMock('openrouter');
    const ollama = await startTrackedMock('ollama');

    const logs = [];
    const app = createAppServer({
      configPath: createTempConfig(),
      host: '127.0.0.1',
      port: 0,
      mockUpstream: false,
      watchConfig: false,
      upstreamBaseUrl: gemini.mock.getUrl(),
      providerUrls: {
        gemini: gemini.mock.getUrl(),
        openai: openai.mock.getUrl(),
        groq: groq.mock.getUrl(),
        openrouter: openrouter.mock.getUrl(),
        ollama: ollama.mock.getUrl()
      },
      log: (level, event, fields) => logs.push({ level, event, ...fields })
    });
    cleanupTasks.push(() => app.stop());
    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1) Key-prefix auto-detection on /v1/chat/completions
    const cases = [
      { key: 'AIzaTestGeminiKey123456', expected: 'gemini', store: gemini, model: 'gemini-3.5-flash' },
      { key: 'gsk_TestGroqKey12345678', expected: 'groq', store: groq, model: 'llama-3.1-8b-instant' },
      {
        key: 'sk-or-v1-TestRouterKey123',
        expected: 'openrouter',
        store: openrouter,
        model: 'meta-llama/llama-3.1-8b-instruct:free'
      },
      { key: 'sk-proj-TestOpenAiKey123', expected: 'openai', store: openai, model: 'gpt-4o-mini' }
    ];

    for (const tc of cases) {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Run-Id': `auto-${tc.expected}`,
          Authorization: `Bearer ${tc.key}`
        },
        body: JSON.stringify({
          model: tc.model,
          messages: [{ role: 'user', content: `hello ${tc.expected}` }],
          mock_completion_tokens: 10
        })
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-governor-provider'), tc.expected);
      assert.equal(tc.store.hits.length, 1);
      assert.equal(tc.store.hits[0].headers.authorization, `Bearer ${tc.key}`);
    }

    // 2) Model-based auto-routing to local Ollama when no Authorization header is sent
    const ollamaAutoRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Run-Id': 'auto-ollama'
      },
      body: JSON.stringify({
        model: 'qwen2.5:7b',
        messages: [{ role: 'user', content: 'hello local ollama' }],
        mock_completion_tokens: 10
      })
    });
    assert.equal(ollamaAutoRes.status, 200);
    assert.equal(ollamaAutoRes.headers.get('x-governor-provider'), 'ollama');
    assert.equal(ollama.hits.length, 1);

    // 3) Explicit /<provider>/v1/chat/completions and GET /<provider>/v1/models
    const groqExplicit = await fetch(`${baseUrl}/groq/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Run-Id': 'explicit-groq',
        Authorization: 'Bearer opaque-token'
      },
      body: JSON.stringify({
        model: 'mixtral-8x7b-32768',
        messages: [{ role: 'user', content: 'explicit route' }],
        mock_completion_tokens: 8
      })
    });
    assert.equal(groqExplicit.status, 200);
    assert.equal(groqExplicit.headers.get('x-governor-provider'), 'groq');
    assert.equal(groq.hits.length, 2);

    const groqModels = await fetch(`${baseUrl}/groq/v1/models`, {
      headers: { Authorization: 'Bearer opaque-token' }
    });
    assert.equal(groqModels.status, 200);
    assert.equal(groqModels.headers.get('x-governor-provider'), 'groq');
    const groqModelsJson = await groqModels.json();
    assert.equal(groqModelsJson.data[0].id, 'groq-model');

    // 4) Explicit /ollama/v1/chat/completions without key works cleanly
    const ollamaExplicit = await fetch(`${baseUrl}/ollama/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Run-Id': 'explicit-ollama'
      },
      body: JSON.stringify({
        model: 'custom-local-model',
        messages: [{ role: 'user', content: 'explicit ollama' }],
        mock_completion_tokens: 5
      })
    });
    assert.equal(ollamaExplicit.status, 200);
    assert.equal(ollamaExplicit.headers.get('x-governor-provider'), 'ollama');
    assert.equal(ollama.hits.length, 2);

    // 5) X-Upstream-Provider header works and is stripped before forwarding upstream
    const headerRoute = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Run-Id': 'header-openrouter',
        'X-Upstream-Provider': 'openrouter',
        Authorization: 'Bearer custom-router-key'
      },
      body: JSON.stringify({
        model: 'anthropic/claude-3.5-sonnet',
        messages: [{ role: 'user', content: 'via header' }],
        mock_completion_tokens: 5
      })
    });
    assert.equal(headerRoute.status, 200);
    assert.equal(headerRoute.headers.get('x-governor-provider'), 'openrouter');
    assert.equal(openrouter.hits.length, 2);
    assert.equal(openrouter.hits[1].headers['x-upstream-provider'], undefined);

    // 6) Anthropic sk-ant-* key returns clear 400 without hitting OpenAI or leaking the secret
    const antSecret = 'sk-ant-api03-supersecret-999';
    const antRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Run-Id': 'ant-reject',
        Authorization: `Bearer ${antSecret}`
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet-latest',
        messages: [{ role: 'user', content: 'hi' }]
      })
    });
    assert.equal(antRes.status, 400);
    const antBody = await antRes.json();
    assert.equal(antBody.error.code, 'UNSUPPORTED_PROVIDER');
    assert.equal(openai.hits.length, 1, 'Anthropic key must not be forwarded to OpenAI');
    assert.equal(JSON.stringify(antBody).includes(antSecret), false);

    // 7) Unknown provider prefix -> 404, wrong method on /groq/v1/models -> 405
    const badRoute = await fetch(`${baseUrl}/bedrock/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(badRoute.status, 404);

    const badMethod = await fetch(`${baseUrl}/groq/v1/models`, { method: 'POST' });
    assert.equal(badMethod.status, 405);

    // 8) Secret hygiene across /api/state and logs
    const stateText = await (await fetch(`${baseUrl}/api/state`)).text();
    const logsText = JSON.stringify(logs);
    for (const secret of ['gsk_TestGroqKey12345678', 'sk-proj-TestOpenAiKey123', antSecret]) {
      assert.equal(stateText.includes(secret), false);
      assert.equal(logsText.includes(secret), false);
    }
  });

  it('rejects SSRF-unsafe provider URL overrides at startup', () => {
    assert.throws(
      () =>
        createAppServer({
          configPath: createTempConfig(),
          port: 0,
          mockUpstream: false,
          providerUrls: { groq: 'http://169.254.169.254/latest' },
          log: () => {}
        }),
      /http: scheme is only allowed|restricted/i
    );
  });
});
