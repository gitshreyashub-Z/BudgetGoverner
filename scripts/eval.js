import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGovernor, MAX_STORED_EVENTS, MAX_STORED_RUNS } from '../src/governor/index.js';
import { createEventHub, MAX_BLOCKED_EVENTS } from '../src/server/events.js';
import { createAppServer } from '../src/server/index.js';
import { createMockUpstream } from '../src/server/mock-upstream.js';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(SCRIPT_PATH), '..');
const REPORT_PATH = path.join(ROOT_DIR, 'evals', 'results', 'latest.md');

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99)
  };
}

function roundMs(value) {
  return Number(value.toFixed(3));
}

async function timedPostJson(url, headers, body) {
  const start = process.hrtime.bigint();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  await res.arrayBuffer();
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1_000_000;
  return { status: res.status, elapsedMs };
}

async function measureBatch({ url, sequentialCount, concurrentCount, concurrency, makeHeaders, makeBody }) {
  const seqLatencies = [];
  for (let i = 0; i < sequentialCount; i += 1) {
    const out = await timedPostJson(url, makeHeaders(i), makeBody(i));
    assert.equal(out.status, 200, `Expected 200 during E1 sequential call #${i}, got ${out.status}`);
    seqLatencies.push(out.elapsedMs);
  }

  const concLatencies = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < concurrentCount) {
      const idx = sequentialCount + cursor;
      cursor += 1;
      const out = await timedPostJson(url, makeHeaders(idx), makeBody(idx));
      assert.equal(out.status, 200, `Expected 200 during E1 concurrent call #${idx}, got ${out.status}`);
      concLatencies.push(out.elapsedMs);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  return {
    sequential: summarizeLatencies(seqLatencies),
    concurrent: summarizeLatencies(concLatencies),
    combined: summarizeLatencies([...seqLatencies, ...concLatencies])
  };
}

function makeEvalBaseConfig() {
  return {
    maxUsdPerRun: 100,
    maxCallsPerMinute: 100_000,
    loopThreshold: 100_000,
    failureMode: 'fail_closed',
    defaultModel: 'mock-model',
    modelPricing: {
      'gemini-3.5-flash-lite': { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 },
      'gemini-3.8-flash': { inputPerMTokUsd: 0.3, outputPerMTokUsd: 1.2 },
      'gemini-4-hydrogen': { inputPerMTokUsd: 0.5, outputPerMTokUsd: 2.0 },
      'float-tricky': { inputPerMTokUsd: 0.14, outputPerMTokUsd: 0.29 },
      'mock-model': { inputPerMTokUsd: 1.0, outputPerMTokUsd: 4.0 }
    }
  };
}

async function runEvals() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-eval-'));
  const configPath = path.join(tmpDir, 'governor.config.json');
  fs.writeFileSync(configPath, JSON.stringify(makeEvalBaseConfig(), null, 2), 'utf8');

  let upstreamHits = 0;
  const mock = createMockUpstream();
  mock.server.on('request', (req) => {
    if (req.url?.includes('/chat/completions')) {
      upstreamHits += 1;
    }
  });
  await mock.start();
  const mockUrl = mock.getUrl();

  const app = createAppServer({
    configPath,
    host: '127.0.0.1',
    port: 0,
    mockUpstream: false,
    upstreamBaseUrl: mockUrl,
    upstreamApiKey: 'eval-mock-key',
    watchConfig: false,
    log: () => {}
  });
  const { port } = await app.start();
  const proxyBase = `http://127.0.0.1:${port}`;
  const proxyChatUrl = `${proxyBase}/v1/chat/completions`;
  const directChatUrl = `${mockUrl}/chat/completions`;

  const results = [];

  try {
    // -------------------------------------------------------------------------
    // E1: Proxy overhead latency (N = 2,000 sequential + concurrent calls)
    // -------------------------------------------------------------------------
    {
      // Warmup 100 calls each so JIT & keep-alive pools stabilize.
      for (let i = 0; i < 100; i += 1) {
        await timedPostJson(directChatUrl, {}, {
          model: 'mock-model',
          messages: [{ role: 'user', content: `warmup-${i}` }],
          mock_completion_tokens: 16
        });
        await timedPostJson(proxyChatUrl, { 'X-Run-Id': `e1-warm-${i % 10}` }, {
          model: 'mock-model',
          messages: [{ role: 'user', content: `warmup-proxy-${i}` }],
          mock_completion_tokens: 16
        });
      }

      const direct = await measureBatch({
        url: directChatUrl,
        sequentialCount: 1000,
        concurrentCount: 1000,
        concurrency: 5,
        makeHeaders: () => ({}),
        makeBody: (i) => ({
          model: 'mock-model',
          messages: [{ role: 'user', content: `direct-e1-${i}` }],
          mock_completion_tokens: 16
        })
      });

      const proxy = await measureBatch({
        url: proxyChatUrl,
        sequentialCount: 1000,
        concurrentCount: 1000,
        concurrency: 5,
        makeHeaders: (i) => ({ 'X-Run-Id': `e1-run-${i % 50}` }),
        makeBody: (i) => ({
          model: 'mock-model',
          messages: [{ role: 'user', content: `proxy-e1-${i}` }],
          mock_completion_tokens: 16
        })
      });

      const addedP50 = Math.max(0, proxy.combined.p50 - direct.combined.p50);
      const addedP95 = Math.max(0, proxy.combined.p95 - direct.combined.p95);
      const addedP99 = Math.max(0, proxy.combined.p99 - direct.combined.p99);
      const seqAddedP95 = Math.max(0, proxy.sequential.p95 - direct.sequential.p95);

      const pass = addedP95 < 5 && seqAddedP95 < 5;
      results.push({
        id: 'E1',
        name: 'Proxy overhead latency',
        pass,
        summary: `Added p50=${roundMs(addedP50)}ms, p95=${roundMs(addedP95)}ms (seq p95=${roundMs(seqAddedP95)}ms), p99=${roundMs(addedP99)}ms (<5ms gate)`
      });
    }

    // -------------------------------------------------------------------------
    // E2: Cost accuracy (0 uUSD diff for usage-reported, tolerance for fallback)
    // -------------------------------------------------------------------------
    {
      app.governor.updateConfig(makeEvalBaseConfig());
      const cases = [
        { runId: 'e2-nonstream', model: 'mock-model', stream: false, completionTokens: 125, inMicro: 1_000_000n, outMicro: 4_000_000n },
        { runId: 'e2-float', model: 'float-tricky', stream: false, completionTokens: 100, inMicro: 140_000n, outMicro: 290_000n },
        { runId: 'e2-stream', model: 'mock-model', stream: true, completionTokens: 75, inMicro: 1_000_000n, outMicro: 4_000_000n }
      ];

      let maxDiff = 0;
      for (const c of cases) {
        const res = await fetch(proxyChatUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Run-Id': c.runId },
          body: JSON.stringify({
            model: c.model,
            stream: c.stream,
            messages: [{ role: 'user', content: 'deterministic-e2-prompt' }],
            mock_completion_tokens: c.completionTokens
          })
        });
        assert.equal(res.status, 200);
        await res.text();
        const run = app.governor.getRun(c.runId);
        const expectedMicro = Number(
          (BigInt(run.promptTokens) * c.inMicro + BigInt(run.completionTokens) * c.outMicro + 999_999n) /
            1_000_000n
        );
        maxDiff = Math.max(maxDiff, Math.abs(run.costMicroUsd - expectedMicro));
      }

      // Streaming fallback when usage chunk is omitted
      const fbRes = await fetch(proxyChatUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'e2-fallback' },
        body: JSON.stringify({
          model: 'mock-model',
          stream: true,
          messages: [{ role: 'user', content: 'deterministic-e2-fallback' }],
          mock_completion_tokens: 40,
          mock_omit_usage: true
        })
      });
      assert.equal(fbRes.status, 200);
      await fbRes.text();
      const fbRun = app.governor.getRun('e2-fallback');
      const expectedFb = Number(
        (BigInt(fbRun.promptTokens) * 1_000_000n + 40n * 4_000_000n + 999_999n) / 1_000_000n
      );
      const fbErrorPct = expectedFb > 0 ? Math.abs(fbRun.costMicroUsd - expectedFb) / expectedFb : 0;

      const pass = maxDiff === 0 && fbRun.costMicroUsd > 0 && fbErrorPct <= 0.2;
      results.push({
        id: 'E2',
        name: 'Cost accuracy',
        pass,
        summary: `Usage-reported max diff=${maxDiff} uUSD; fallback diff=${(fbErrorPct * 100).toFixed(1)}%`
      });
    }

    // -------------------------------------------------------------------------
    // E3: Budget enforcement
    // -------------------------------------------------------------------------
    {
      app.governor.updateConfig({
        ...makeEvalBaseConfig(),
        maxUsdPerRun: 0.002 // 2_000 uUSD
      });

      const hitsBefore = upstreamHits;
      let hit402 = false;
      let hitsAtBlock = 0;
      let lastAllowedCallCost = 0;

      for (let i = 1; i <= 10; i += 1) {
        const prevCost = app.governor.getRun('e3-runaway')?.costMicroUsd ?? 0;
        const res = await fetch(proxyChatUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'e3-runaway' },
          body: JSON.stringify({
            model: 'mock-model',
            messages: [{ role: 'user', content: `grow-${i}` }],
            mock_completion_tokens: i * 150
          })
        });
        await res.arrayBuffer();
        if (res.status === 402) {
          hit402 = true;
          hitsAtBlock = upstreamHits;
          break;
        }
        assert.equal(res.status, 200);
        const nowCost = app.governor.getRun('e3-runaway').costMicroUsd;
        lastAllowedCallCost = nowCost - prevCost;
      }

      // Send 3 additional post-block calls; none may reach upstream.
      for (let j = 0; j < 3; j += 1) {
        const res = await fetch(proxyChatUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'e3-runaway' },
          body: JSON.stringify({
            model: 'mock-model',
            messages: [{ role: 'user', content: `post-block-${j}` }]
          })
        });
        assert.equal(res.status, 402);
        await res.arrayBuffer();
      }

      const finalSpent = app.governor.getRun('e3-runaway').costMicroUsd;
      const zeroAfterBlock = upstreamHits === hitsAtBlock && upstreamHits > hitsBefore;
      const withinBound = finalSpent <= 2_000 + lastAllowedCallCost;
      const pass = hit402 && zeroAfterBlock && withinBound;
      results.push({
        id: 'E3',
        name: 'Budget enforcement',
        pass,
        summary: `Stopped at 402; spent=${finalSpent} uUSD (limit=2000 + lastCall=${lastAllowedCallCost}); upstreamHitsAfterBlock=0`
      });
    }

    // -------------------------------------------------------------------------
    // E4: Loop enforcement (identical prompt + tool-error loop + multi-step progress)
    // -------------------------------------------------------------------------
    {
      app.governor.updateConfig({
        ...makeEvalBaseConfig(),
        loopThreshold: 3
      });

      // Subcheck A: repeated identical prompt blocks on 3rd turn
      const statusesA = [];
      for (let i = 0; i < 3; i += 1) {
        const res = await fetch(proxyChatUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'e4-prompt-loop' },
          body: JSON.stringify({
            model: 'mock-model',
            messages: [
              { role: 'system', content: 'System instruction' },
              { role: 'user', content: 'repeat forever' }
            ],
            mock_completion_tokens: 8
          })
        });
        statusesA.push(res.status);
        await res.arrayBuffer();
      }

      // Subcheck B: growing tool-error history with changing tool_call_id blocks on 3rd turn
      const toolHistory = [
        { role: 'system', content: 'System instruction' },
        { role: 'user', content: 'fix config' }
      ];
      const statusesB = [];
      for (let i = 1; i <= 3; i += 1) {
        toolHistory.push(
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: `call_${i}`, type: 'function', function: { name: 'read_file', arguments: '{"path":"x.json"}' } }]
          },
          { role: 'tool', tool_call_id: `call_${i}`, name: 'read_file', content: 'Error: ENOENT' }
        );
        const res = await fetch(proxyChatUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'e4-tool-loop' },
          body: JSON.stringify({
            model: 'mock-model',
            messages: toolHistory,
            mock_completion_tokens: 8
          })
        });
        statusesB.push(res.status);
        await res.arrayBuffer();
      }

      // Subcheck C: multi-step progress with same tool error string but different args passes
      const statusesC = [];
      for (const file of ['a.json', 'b.json', 'c.json', 'd.json']) {
        const res = await fetch(proxyChatUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'e4-progress' },
          body: JSON.stringify({
            model: 'mock-model',
            messages: [
              { role: 'system', content: 'System instruction' },
              { role: 'user', content: 'scan files' },
              {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: `id_${file}`, type: 'function', function: { name: 'read_file', arguments: `{"path":"${file}"}` } }]
              },
              { role: 'tool', tool_call_id: `id_${file}`, name: 'read_file', content: 'Error: ENOENT' }
            ],
            mock_completion_tokens: 8
          })
        });
        statusesC.push(res.status);
        await res.arrayBuffer();
      }

      const pass =
        JSON.stringify(statusesA) === JSON.stringify([200, 200, 429]) &&
        JSON.stringify(statusesB) === JSON.stringify([200, 200, 429]) &&
        statusesC.every((s) => s === 200);
      results.push({
        id: 'E4',
        name: 'Loop enforcement',
        pass,
        summary: `Prompt=[${statusesA.join(',')}], ToolLoop=[${statusesB.join(',')}], MultiStep=[${statusesC.join(',')}]`
      });
    }

    // -------------------------------------------------------------------------
    // E5: Rate-limit enforcement
    // -------------------------------------------------------------------------
    {
      const limit = 15;
      const extra = 5;
      app.governor.updateConfig({
        ...makeEvalBaseConfig(),
        maxCallsPerMinute: limit
      });

      const statuses = await Promise.all(
        Array.from({ length: limit + extra }, (_, i) =>
          fetch(proxyChatUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'e5-burst' },
            body: JSON.stringify({
              model: 'mock-model',
              messages: [{ role: 'user', content: `burst-${i}` }],
              mock_completion_tokens: 4
            })
          }).then(async (r) => {
            await r.arrayBuffer();
            return r.status;
          })
        )
      );

      const okCount = statuses.filter((s) => s === 200).length;
      const blockedCount = statuses.filter((s) => s === 429).length;
      const pass = okCount === limit && blockedCount === extra;
      results.push({
        id: 'E5',
        name: 'Rate-limit enforcement',
        pass,
        summary: `Burst=${limit + extra}: allowed=${okCount}, blocked_429=${blockedCount} (expected k=${extra})`
      });
    }

    // -------------------------------------------------------------------------
    // E6: Isolation across interleaved runs
    // -------------------------------------------------------------------------
    {
      app.governor.updateConfig({
        ...makeEvalBaseConfig(),
        maxUsdPerRun: 0.001, // 1_000 uUSD
        loopThreshold: 2,
        maxCallsPerMinute: 10
      });

      // Trip budget on iso-bad while interleaving iso-good
      const bad1 = await timedPostJson(proxyChatUrl, { 'X-Run-Id': 'e6-bad' }, {
        model: 'mock-model',
        messages: [{ role: 'user', content: 'bad-1' }],
        mock_completion_tokens: 300
      });
      const good1 = await timedPostJson(proxyChatUrl, { 'X-Run-Id': 'e6-good' }, {
        model: 'mock-model',
        messages: [{ role: 'user', content: 'good-1' }],
        mock_completion_tokens: 20
      });
      const bad2 = await timedPostJson(proxyChatUrl, { 'X-Run-Id': 'e6-bad' }, {
        model: 'mock-model',
        messages: [{ role: 'user', content: 'bad-2' }],
        mock_completion_tokens: 20
      });
      const good2 = await timedPostJson(proxyChatUrl, { 'X-Run-Id': 'e6-good' }, {
        model: 'mock-model',
        messages: [{ role: 'user', content: 'good-2' }],
        mock_completion_tokens: 20
      });

      const pass =
        bad1.status === 200 &&
        bad2.status === 402 &&
        good1.status === 200 &&
        good2.status === 200 &&
        app.governor.getRun('e6-good').status === 'active';
      results.push({
        id: 'E6',
        name: 'Isolation',
        pass,
        summary: `e6-bad=[${bad1.status},${bad2.status}], e6-good=[${good1.status},${good2.status}]`
      });
    }

    // -------------------------------------------------------------------------
    // E7: Memory bound (10,000 distinct runs + 50,000 events in clean runtime)
    // -------------------------------------------------------------------------
    {
      const rawOut = execFileSync(process.execPath, [SCRIPT_PATH, '--e7-only'], {
        encoding: 'utf8'
      });
      const e7 = JSON.parse(rawOut.trim());
      results.push({
        id: 'E7',
        name: 'Memory bound',
        pass: e7.pass,
        summary: `runs=${e7.runsStored}/${MAX_STORED_RUNS}, events=${e7.eventsStored}/${MAX_STORED_EVENTS}, blocked=${e7.blockedStored}/${MAX_BLOCKED_EVENTS}, RSS=${e7.rssMb.toFixed(1)}MB (heapUsed=${e7.heapUsedMb.toFixed(1)}MB, <200MB)`
      });
    }

    // -------------------------------------------------------------------------
    // E8: Streaming fidelity (byte-exact pass-through + mid-stream abort check)
    // -------------------------------------------------------------------------
    {
      app.governor.updateConfig(makeEvalBaseConfig());
      const streamBody = {
        model: 'mock-model',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'compare sse bytes' }],
        mock_completion_tokens: 40,
        mock_split_chunks: true
      };

      const directBytes = Buffer.from(
        await (
          await fetch(directChatUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(streamBody)
          })
        ).arrayBuffer()
      );

      const proxyBytes = Buffer.from(
        await (
          await fetch(proxyChatUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'e8-fidelity' },
            body: JSON.stringify(streamBody)
          })
        ).arrayBuffer()
      );

      const byteExact = Buffer.compare(directBytes, proxyBytes) === 0;

      // Mid-stream abort emission check
      app.governor.updateConfig({ ...makeEvalBaseConfig(), maxUsdPerRun: 0.0005 });
      const abortText = await (
        await fetch(proxyChatUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Run-Id': 'e8-abort' },
          body: JSON.stringify({
            model: 'mock-model',
            stream: true,
            messages: [{ role: 'user', content: 'go' }],
            mock_completion_tokens: 1000
          })
        })
      ).text();

      const abortClean =
        abortText.includes('"code":"BUDGET_EXCEEDED"') &&
        abortText.includes('"abortedMidStream":true') &&
        abortText.trimEnd().endsWith('data: [DONE]');

      const pass = byteExact && abortClean;
      results.push({
        id: 'E8',
        name: 'Streaming fidelity',
        pass,
        summary: `byteExact=${byteExact} (${proxyBytes.length}B), midStreamAbortEvent=${abortClean}`
      });
    }
  } finally {
    await app.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const allPassed = results.every((r) => r.pass);
  const lines = [
    '# Budget Governor Eval Report',
    '',
    `- **Timestamp:** ${new Date().toISOString()}`,
    `- **Node.js:** ${process.version} (${process.platform}/${process.arch})`,
    `- **Overall:** ${allPassed ? 'PASS (8/8 gates)' : 'FAIL'}`,
    '',
    '| Gate | Metric | Result | Details |',
    '|---|---|---|---|',
    ...results.map(
      (r) => `| ${r.id} | ${r.name} | ${r.pass ? 'PASS' : 'FAIL'} | ${r.summary} |`
    ),
    ''
  ];

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, lines.join('\n'), 'utf8');

  console.log(lines.join('\n'));
  if (!allPassed) {
    process.exitCode = 1;
  }
}

function runE7MemoryStressOnly() {
  let clock = 0;
  const stressGov = createGovernor({
    config: makeEvalBaseConfig(),
    now: () => clock
  });
  const stressHub = createEventHub({ now: () => clock, heartbeatMs: 60_000 });

  for (let i = 0; i < 10_000; i += 1) {
    clock += 1;
    const runId = `e7-run-${i}`;
    stressGov.preflight({ runId, messages: [{ role: 'user', content: `m-${i}` }] });
    stressGov.recordUsage(runId, { promptTokens: 10, completionTokens: 10 });
  }

  for (let j = 0; j < 50_000; j += 1) {
    clock += 1;
    stressHub.emit({
      type: j % 10 === 0 ? 'call.blocked' : 'call.completed',
      runId: `e7-run-${j % 10000}`,
      code: 'BUDGET_EXCEEDED',
      reason: 'Synthetic stress event'
    });
  }

  const runsStored = stressGov.snapshot().length;
  const hubSnap = stressHub.getSnapshot();
  stressHub.close();

  const mem = process.memoryUsage();
  const rssMb = mem.rss / (1024 * 1024);
  const heapUsedMb = mem.heapUsed / (1024 * 1024);
  const pass =
    runsStored === MAX_STORED_RUNS &&
    hubSnap.events.length === MAX_STORED_EVENTS &&
    hubSnap.blocked.length === MAX_BLOCKED_EVENTS &&
    rssMb < 200;

  process.stdout.write(
    JSON.stringify({
      pass,
      runsStored,
      eventsStored: hubSnap.events.length,
      blockedStored: hubSnap.blocked.length,
      rssMb,
      heapUsedMb
    })
  );
}

if (process.argv.includes('--e7-only')) {
  runE7MemoryStressOnly();
} else {
  await runEvals();
}
