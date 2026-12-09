# CLAUDE.md: Budget Governor

Guidance for Claude Code (and any contributor) working in this repository. **Read `SPEC.md` first.** It is the source of truth; if code and spec disagree, stop and ask.

## What this project is

Budget Governor is an OpenAI-compatible HTTP proxy that enforces per-run token and USD budgets, detects runaway agent loops, and streams live telemetry to a dashboard. It must deploy on Render's **$0 free tier (512 MB RAM)**.

## Working agreement

- **One milestone at a time, on its own branch.** Do not start the next milestone until the current one is reviewed.
- **Do not write source code outside the current milestone's scope** (see checklist below).
- If a requirement is ambiguous, ask instead of guessing. Open questions are tracked in `SPEC.md` §12.

## Repo structure

```
.
├─ SPEC.md  CLAUDE.md  README.md  render.yaml
├─ package.json  governor.config.json  .env.example  .gitignore
├─ src/
│  ├─ governor/   # PURE policy + accounting. No http, no fs, no timers.
│  ├─ proxy/      # /v1/chat/completions, /v1/models, SSE pass-through, error builders
│  ├─ server/     # http server, routing, config hot-reload, event hub, demo, mock upstream
│  └─ ui/         # index.html (single file: HTML + CSS + JS, no build step)
├─ test/
│  ├─ governor/   # unit tests (injected clock, no sleeps)
│  ├─ proxy/      # handler/SSE tests
│  └─ integration/# end-to-end against the mock upstream
└─ scripts/
   └─ eval.js     # deterministic benchmark/stress script
```

## npm scripts (exact)

| Command | Runs |
|---|---|
| `npm start` | `node --env-file-if-exists=.env src/server/index.js` |
| `npm test` | `node --test` (built-in runner, recursive over `test/`) |
| `npm run eval` | `node scripts/eval.js` (exits non-zero if any gate fails) |

`--env-file-if-exists` is used instead of `--env-file` so the app boots on Render, where no `.env` file exists. It requires Node 22.9 or later.

## Coding rules

### Zero external dependencies
- **No `dependencies` or `devDependencies` in `package.json`.** Ever.
- Allowed built-ins only: `node:http`, `node:crypto`, `node:fs`, `node:path`, `node:url`, `node:test`, `node:assert/strict`, native `fetch`, `AbortController`.
- ESM only (`"type": "module"`, `import`/`export`, explicit `.js` extensions in relative imports).
- No build step, no transpiler, no bundler. The UI is one hand-written HTML file.

### `src/governor/` purity (strict)
- **No** imports of `node:http`, `node:https`, `node:net`, `node:fs`, `node:child_process`, and **no** `fetch`.
- Only `node:crypto` is allowed (SHA-256).
- **No** `Date.now()`, `setTimeout`, or `setInterval` inside governor code. Time comes from an injected `now()` function.
- Functions return plain data. They do not write logs and do not emit network or disk side effects.
- Every policy must be unit-testable with no mocks beyond the injected clock.
- Money is **integer micro-USD** internally. Convert to USD only at the edges (events, error messages).

### Security and logging
- **Never log, store, or emit the `Authorization` header or any API key**: not in logs, events, snapshots, error bodies, or test fixtures. Hash it if an identity is needed.
- Never log full request bodies or prompts. Log run ID, model, token counts, cost, decision, latency.
- Do not commit `.env`. Only `.env.example` (placeholders) is tracked.

### Memory (512 MB ceiling)
- **Every in-memory collection must have a hard cap** and an eviction rule. See `SPEC.md` §8 for the caps (events 500, blocked 200, runs 500, SSE clients 50, body 1 MB).
- Use the `ring-buffer.js` helper for history. Never use an unbounded array or Map for per-run or per-event data.
- Stream bodies through; never buffer a whole streaming response.
- Any `setInterval` must be `unref()`'d and cleaned up on shutdown.

### Errors and API behavior
- Error bodies use the OpenAI envelope `{ "error": { message, type, code, param, run_id, details } }`.
- Codes and statuses are fixed by `SPEC.md` §3.3: `BUDGET_EXCEEDED` 402, `RATE_LIMIT_EXCEEDED` 429, `LOOP_DETECTED` 429, `UPSTREAM_UNAVAILABLE` 502, `GOVERNOR_ERROR` 503.
- Upstream 4xx responses pass through unchanged.
- Denied calls must **not** reach upstream.

### Style and tests
- Small modules, one responsibility each. Prefer pure functions and plain objects.
- Tests use `node:test` and `node:assert/strict`. No real sleeps in unit tests; advance the injected clock.
- Integration tests and evals use the **built-in mock upstream only**. Tests must never need a real API key or network access.
- Every bug fix gets a regression test.

## Milestone checklist

Check items off as they are completed and reviewed.

### Milestone 1: `feat/foundation`
- [ ] `package.json` (no dependencies; scripts `start`, `test`, `eval`)
- [ ] `governor.config.json` with default limits and `modelPricing`
- [ ] Config validation (`src/governor/config.js`) plus tests
- [ ] `.env.example`, `.gitignore`
- [ ] `render.yaml` (free plan, `/healthz`, `MOCK_UPSTREAM=true`)
- [ ] `src/server/index.js` with `GET /healthz` on `process.env.PORT`
- [ ] `SPEC.md` and `CLAUDE.md` reviewed and approved

### Milestone 2: `feat/governor-core`
- [ ] Cost calculator (`pricing.js`) and token estimator (`tokens.js`)
- [ ] Cost ledger (`ledger.js`)
- [ ] Sliding-window RPM limiter (`rate-limiter.js`)
- [ ] SHA-256 loop detector (`loop-detector.js`)
- [ ] Policy and failure-mode logic (`policy.js`), facade (`index.js`)
- [ ] Ring buffer and eviction
- [ ] Comprehensive `node:test` suite passing
- [ ] Purity check: no forbidden imports under `src/governor/`

### Milestone 3: `feat/proxy-and-dashboard`
- [ ] Run-ID resolution (header plus fallback)
- [ ] Non-streaming proxy path with structured errors
- [ ] Streaming SSE pass-through with usage injection, estimate fallback, mid-stream abort
- [ ] `GET /v1/models`
- [ ] Mock upstream (deterministic, streaming and non-streaming, fault injection)
- [ ] Event hub, `GET /api/events`, `GET /api/state`
- [ ] Config hot-reload with last-good fallback
- [ ] Dashboard UI with budget progress bars and blocked-call feed
- [ ] Demo simulator (normal, budget, loop) with abuse limits
- [ ] End-to-end integration tests passing

### Milestone 4: `feat/evals-and-docs`
- [ ] `npm run eval` with gates E1 to E8 (SPEC §10)
- [ ] Proxy overhead p95 < 5 ms verified
- [ ] Exact cost accuracy verified
- [ ] Loop, budget, and rate-limit enforcement verified on scripted runaway agents
- [ ] Memory bound verified
- [ ] Final `README.md` (quick start, config, error codes, Render deploy, tradeoffs)
- [ ] Deployed to Render free tier; `/healthz` and demo verified

## Definition of done (every milestone)

1. `npm test` passes.
2. No third-party packages in `package.json` or `node_modules`.
3. `src/governor/` purity rules hold.
4. No secrets in code, logs, or fixtures.
5. `SPEC.md` is updated if behavior changed, and the checklist above is ticked.
