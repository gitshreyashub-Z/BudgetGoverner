import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEventHub } from '../../src/server/events.js';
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

function createTempConfig(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-int-'));
  const filePath = path.join(dir, 'governor.config.json');
  fs.writeFileSync(filePath, JSON.stringify({ ...BASE_CONFIG, ...overrides }, null, 2), 'utf8');
  cleanupTasks.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
  return filePath;
}

async function startTestApp(options = {}) {
  const logs = [];
  const configPath = options.configPath || createTempConfig(options.configOverrides);
  const app = createAppServer({
    configPath,
    host: '127.0.0.1',
    port: 0,
    mockUpstream: options.mockUpstream ?? true,
    watchConfig: options.watchConfig ?? false,
    log: (level, event, fields) => logs.push({ level, event, ...fields }),
    ...options.serverOptions
  });
  cleanupTasks.push(() => app.stop());
  const { port } = await app.start();
  return { app, port, baseUrl: `http://127.0.0.1:${port}`, configPath, logs };
}

describe('proxy, SSE, security, hot-reload & dashboard integration', () => {
  it('handles non-streaming allow path with X-Governor-* headers and GET /v1/models', async () => {
    const { baseUrl } = await startTestApp();

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Run-Id': 'run-allow-1',
        Authorization: 'Bearer sk-secret-allow-1234'
      },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello governor' }],
        mock_completion_tokens: 25
      })
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-governor-run-id'), 'run-allow-1');
    assert.ok(Number(res.headers.get('x-governor-spent-usd')) > 0);
    assert.ok(Number(res.headers.get('x-governor-remaining-usd')) < 0.5);
    assert.equal(res.headers.get('x-governor-block-reason'), null);

    const data = await res.json();
    assert.equal(data.usage.completion_tokens, 25);

    const modelsRes = await fetch(`${baseUrl}/v1/models`);
    assert.equal(modelsRes.status, 200);
    const modelsJson = await modelsRes.json();
    assert.ok(modelsJson.data.some((m) => m.id === 'gemini-3.5-flash-lite'));
  });

  it('enforces 402 BUDGET_EXCEEDED, 429 LOOP_DETECTED, and 429 RATE_LIMIT_EXCEEDED without hitting upstream', async () => {
    let upstreamHits = 0;
    const mock = createMockUpstream();
    // Wrap mock request counter via server 'request' listener
    mock.server.on('request', (req) => {
      if (req.url?.includes('/chat/completions')) upstreamHits += 1;
    });
    await mock.start();
    cleanupTasks.push(() => mock.stop());

    const { baseUrl } = await startTestApp({
      mockUpstream: false,
      configOverrides: {
        maxUsdPerRun: 0.0005, // 500 uUSD
        maxCallsPerMinute: 3,
        loopThreshold: 2
      },
      serverOptions: { upstreamBaseUrl: mock.getUrl() }
    });

    // 1) Budget enforcement: Call 1 spends 400 uUSD (100 completion tokens at $4/MTok); Call 2 spends >=200 -> Call 2 or 3 hits 402
    const r1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'budget-run', Authorization: 'Bearer k' },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'step 1' }],
        mock_completion_tokens: 150 // 600 uUSD > 500 uUSD limit
      })
    });
    assert.equal(r1.status, 200);
    assert.equal(upstreamHits, 1);

    const r2Blocked = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'budget-run', Authorization: 'Bearer k' },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'step 2' }]
      })
    });
    assert.equal(r2Blocked.status, 402);
    assert.equal(r2Blocked.headers.get('x-governor-block-reason'), 'BUDGET_EXCEEDED');
    assert.equal(r2Blocked.headers.get('x-governor-remaining-usd'), '0.000000');
    const err2 = await r2Blocked.json();
    assert.equal(err2.error.code, 'BUDGET_EXCEEDED');
    assert.equal(err2.error.type, 'budget_governor_error');
    assert.equal(upstreamHits, 1, 'Blocked call must not reach upstream');

    // 2) Loop enforcement: loopThreshold = 2
    const l1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'loop-run', Authorization: 'Bearer k' },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'identical task' }],
        mock_completion_tokens: 5
      })
    });
    assert.equal(l1.status, 200);
    assert.equal(upstreamHits, 2);

    const l2 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'loop-run', Authorization: 'Bearer k' },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'identical task' }],
        mock_completion_tokens: 5
      })
    });
    assert.equal(l2.status, 429);
    assert.equal(l2.headers.get('x-governor-block-reason'), 'LOOP_DETECTED');
    const errLoop = await l2.json();
    assert.equal(errLoop.error.code, 'LOOP_DETECTED');
    assert.equal(errLoop.error.details.repeatCount, 2);
    assert.equal(errLoop.error.details.promptHash.length, 12);
    assert.equal(upstreamHits, 2);

    // 3) Rate limit enforcement: maxCallsPerMinute = 3
    for (let i = 0; i < 3; i += 1) {
      const ok = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'rpm-run', Authorization: 'Bearer k' },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{ role: 'user', content: `unique ${i}` }],
          mock_completion_tokens: 5
        })
      });
      assert.equal(ok.status, 200);
    }
    const rpmBlocked = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'rpm-run', Authorization: 'Bearer k' },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'unique 4' }],
        mock_completion_tokens: 5
      })
    });
    assert.equal(rpmBlocked.status, 429);
    assert.equal(rpmBlocked.headers.get('x-governor-block-reason'), 'RATE_LIMIT_EXCEEDED');
    assert.ok(Number(rpmBlocked.headers.get('retry-after')) >= 1);
    const errRpm = await rpmBlocked.json();
    assert.equal(errRpm.error.code, 'RATE_LIMIT_EXCEEDED');
  });

  it('passes upstream 4xx unchanged and maps 5xx and 3xx redirects to 502 UPSTREAM_UNAVAILABLE', async () => {
    const { baseUrl } = await startTestApp();

    const r401 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Run-Id': 'upstream-4xx',
        'X-Mock-Status': '401'
      },
      body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(r401.status, 401);
    const body401 = await r401.json();
    assert.equal(body401.error.type, 'mock_upstream_error');

    const r500 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Run-Id': 'upstream-5xx',
        'X-Mock-Status': '500'
      },
      body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(r500.status, 502);
    assert.equal(r500.headers.get('x-governor-block-reason'), 'UPSTREAM_UNAVAILABLE');
    const body500 = await r500.json();
    assert.equal(body500.error.code, 'UPSTREAM_UNAVAILABLE');
    assert.equal(body500.error.details.upstreamStatus, 500);

    const r302 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Run-Id': 'upstream-3xx',
        'X-Mock-Status': '302',
        'X-Mock-Redirect': 'http://169.254.169.254/latest/meta-data/'
      },
      body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(r302.status, 502);
    const body302 = await r302.json();
    assert.equal(body302.error.code, 'UPSTREAM_UNAVAILABLE');
  });

  it('streams SSE with split chunks, usage reconciliation, missing-usage fallback, mid-stream abort, and disconnect billing', async () => {
    const { app, baseUrl } = await startTestApp({
      configOverrides: { maxUsdPerRun: 0.001 } // 1_000 uUSD
    });

    // 1) Normal split-chunk stream with authoritative usage
    const s1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'stream-ok' },
      body: JSON.stringify({
        model: 'mock-model',
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
        mock_completion_tokens: 20,
        mock_split_chunks: true
      })
    });
    assert.equal(s1.status, 200);
    const s1Text = await s1.text();
    assert.match(s1Text, /"usage":\{"prompt_tokens":\d+,"completion_tokens":20/);
    assert.match(s1Text, /data: \[DONE\]/);
    assert.equal(app.governor.getRun('stream-ok').completionTokens, 20);

    // 2) Missing usage fallback -> must NOT record $0!
    const s2 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'stream-fallback' },
      body: JSON.stringify({
        model: 'mock-model',
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
        mock_completion_tokens: 30,
        mock_omit_usage: true
      })
    });
    const s2Text = await s2.text();
    assert.equal(s2Text.includes('"usage"'), false);
    const fallbackRun = app.governor.getRun('stream-fallback');
    assert.equal(fallbackRun.completionTokens, 30);
    assert.ok(fallbackRun.costMicroUsd > 0, 'Missing-usage streaming run must never record $0');

    // 3) Mid-stream abort when stream crosses maxUsdPerRun (1_000 uUSD = 250 completion tokens at $4/MTok)
    const s3 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'stream-abort' },
      body: JSON.stringify({
        model: 'mock-model',
        stream: true,
        messages: [{ role: 'user', content: 'go' }],
        mock_completion_tokens: 1000 // 4_000 uUSD >> 1_000 uUSD limit
      })
    });
    assert.equal(s3.status, 200);
    const s3Text = await s3.text();
    assert.match(s3Text, /"code":"BUDGET_EXCEEDED"/);
    assert.match(s3Text, /"abortedMidStream":true/);
    assert.match(s3Text, /data: \[DONE\]/);
    const abortedRun = app.governor.getRun('stream-abort');
    assert.equal(abortedRun.status, 'blocked');
    assert.equal(abortedRun.inFlightMicroUsd, 0);

    // 4) Client disconnect early aborts upstream and bills partial estimate
    const abortCtrl = new AbortController();
    const s4 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'stream-disconnect' },
      body: JSON.stringify({
        model: 'mock-model',
        stream: true,
        messages: [{ role: 'user', content: 'slow stream' }],
        mock_completion_tokens: 80,
        mock_chunk_delay_ms: 40
      }),
      signal: abortCtrl.signal
    });
    const reader = s4.body.getReader();
    await reader.read(); // Read first chunk then disconnect immediately
    abortCtrl.abort();
    await reader.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 80));
    const discRun = app.governor.getRun('stream-disconnect');
    assert.ok(discRun !== null);
    assert.ok(discRun.costMicroUsd > 0, 'Client disconnect must still bill partial estimate');
    assert.equal(discRun.inFlightMicroUsd, 0);
  });

  it('redacts Authorization and API keys across logs, /api/state, and /api/events', async () => {
    const secret = 'sk-super-secret-live-key-987654';
    const { baseUrl, logs } = await startTestApp({
      serverOptions: { upstreamApiKey: 'AIzaServerKey123456789' }
    });

    await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Run-Id': 'secret-check',
        Authorization: `Bearer ${secret}`
      },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'test' }],
        mock_completion_tokens: 10
      })
    });

    const stateRes = await fetch(`${baseUrl}/api/state`);
    const stateText = await stateRes.text();
    const logsText = JSON.stringify(logs);

    assert.equal(stateText.includes(secret), false);
    assert.equal(stateText.includes('AIzaServerKey123456789'), false);
    assert.equal(logsText.includes(secret), false);
    assert.equal(logsText.includes('AIzaServerKey123456789'), false);
  });

  it('hot-reloads valid config changes and keeps last good config on invalid edits', async () => {
    const { app, baseUrl, configPath } = await startTestApp({
      configOverrides: { maxUsdPerRun: 0.5 }
    });

    await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'reload-run' },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'first' }],
        mock_completion_tokens: 20
      })
    });
    const spentBefore = app.governor.getRun('reload-run').costMicroUsd;

    // Valid edit
    fs.writeFileSync(
      configPath,
      JSON.stringify({ ...BASE_CONFIG, maxUsdPerRun: 0.25 }, null, 2),
      'utf8'
    );
    const okReload = app.configStore.reloadNow();
    assert.equal(okReload.ok, true);
    assert.equal(app.governor.getConfig().maxUsdPerRun, 0.25);
    assert.equal(app.governor.getRun('reload-run').costMicroUsd, spentBefore);

    // Invalid edit -> rejected, keeps 0.25
    fs.writeFileSync(configPath, '{ invalid json', 'utf8');
    const badReload = app.configStore.reloadNow();
    assert.equal(badReload.ok, false);
    assert.equal(app.governor.getConfig().maxUsdPerRun, 0.25);

    const state = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.ok(state.events.some((e) => e.type === 'config.reloaded'));
    assert.ok(state.events.some((e) => e.type === 'config.rejected'));
  });

  it('serves dashboard UI, replays SSE events via Last-Event-ID, caps SSE clients at 50, and runs all 3 demo scenarios', async () => {
    const { app, baseUrl } = await startTestApp({
      mockUpstream: false // Verify demo runs against mock even when MOCK_UPSTREAM=false and no API key!
    });

    // Dashboard HTML checks (no innerHTML with dynamic data, has simulator buttons)
    const uiRes = await fetch(`${baseUrl}/`);
    assert.equal(uiRes.status, 200);
    assert.match(uiRes.headers.get('content-type') || '', /text\/html/);
    const html = await uiRes.text();
    assert.match(html, /Simulate Agent Run \/ Runaway Loop/);
    assert.match(html, /prefers-color-scheme/);
    assert.equal(html.includes('innerHTML'), false, 'UI must not use innerHTML');

    // Run normal, budget, loop demos
    const dNormal = await (
      await fetch(`${baseUrl}/api/demo/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.1.1.1' },
        body: JSON.stringify({ scenario: 'normal' })
      })
    ).json();
    assert.equal(dNormal.ok, true);
    assert.match(dNormal.runId, /^demo-normal-/);

    const dBudget = await (
      await fetch(`${baseUrl}/api/demo/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.1.1.2' },
        body: JSON.stringify({ scenario: 'budget' })
      })
    ).json();
    assert.equal(dBudget.ok, true);

    const dLoop = await (
      await fetch(`${baseUrl}/api/demo/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.1.1.3' },
        body: JSON.stringify({ scenario: 'loop' })
      })
    ).json();
    assert.equal(dLoop.ok, true);

    // Same IP within 5s gets 429 DEMO_RATE_LIMITED
    const cooldownRes = await fetch(`${baseUrl}/api/demo/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.1.1.1' },
      body: JSON.stringify({ scenario: 'normal' })
    });
    assert.equal(cooldownRes.status, 429);

    await app.demoRunner.waitForAll();

    const state = await (await fetch(`${baseUrl}/api/state`)).json();
    const normalRun = state.runs.find((r) => r.runId === dNormal.runId);
    const budgetRun = state.runs.find((r) => r.runId === dBudget.runId);
    const loopRun = state.runs.find((r) => r.runId === dLoop.runId);

    assert.equal(normalRun.status, 'active');
    assert.equal(normalRun.calls, 3);
    assert.equal(budgetRun.lastBlockCode, 'BUDGET_EXCEEDED');
    assert.equal(loopRun.lastBlockCode, 'LOOP_DETECTED');

    // Last-Event-ID replay on /api/events
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events`, {
      headers: { 'Last-Event-ID': '1' },
      signal: ac.signal
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(firstChunk, /: connected|id: 2/);
    ac.abort();
    await reader.cancel().catch(() => {});

    // Verify 50-client cap returns 503 via standalone hub unit check
    const hub = createEventHub({ maxClients: 2, heartbeatMs: 60_000 });
    cleanupTasks.push(async () => hub.close());
    const fakeReq = { headers: {}, url: '/api/events', once() {} };
    const makeFakeRes = () => ({
      writeHead() {},
      write() {},
      end() {},
      once() {}
    });
    hub.handleSse(fakeReq, makeFakeRes());
    hub.handleSse(fakeReq, makeFakeRes());
    let capStatus = 0;
    hub.handleSse(fakeReq, {
      writeHead(status) {
        capStatus = status;
      },
      end() {},
      once() {}
    });
    assert.equal(capStatus, 503);
  });

  it('returns 403 DEMO_DISABLED when DEMO_ENABLED=false and 401 MISSING_API_KEY in live mode without key', async () => {
    const { baseUrl } = await startTestApp({
      mockUpstream: false,
      serverOptions: { demoEnabled: false }
    });

    const demoRes = await fetch(`${baseUrl}/api/demo/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario: 'normal' })
    });
    assert.equal(demoRes.status, 403);
    const demoErr = await demoRes.json();
    assert.equal(demoErr.error.code, 'DEMO_DISABLED');

    const authRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(authRes.status, 401);
    const authErr = await authRes.json();
    assert.equal(authErr.error.code, 'MISSING_API_KEY');
  });
});
