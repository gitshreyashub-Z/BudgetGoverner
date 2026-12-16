# CLAUDE.md: Budget Governor

Guidance for Claude Code (and any contributor) working in this repository. **Read `SPEC.md` first.** It is the source of truth; if code and spec disagree, stop and ask.

## What this project is

Budget Governor is an OpenAI-compatible HTTP proxy that enforces per-run token and USD budgets, detects runaway agent loops, and streams live telemetry to a dashboard. It is deployed on Render's **$0 free tier (512 MB RAM)** at [https://budget-governor.onrender.com/](https://budget-governor.onrender.com/).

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
│  ├─ proxy/      # /{,<provider>/}v1/chat/completions, /v1/models, multi-provider routing, SSE pass-through, error builders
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
| `npm test` | `node --test test/**/*.test.js` |
| `npm run eval` | `node scripts/eval.js` (exits non-zero if any gate fails) |

`--env-file-if-exists` is used instead of `--env-file` so the app boots on Render, where no `.env` file exists. It requires Node 22.9 or later.

## Coding rules

### Zero external dependencies
- **No `dependencies` or `devDependencies` in `package.json`.** Ever.
- Allowed built-ins only: `node:http`, `node:crypto`, `node:dns/promises` (for `src/proxy/` SSRF validation only), `node:fs`, `node:path`, `node:url`, `node:test`, `node:assert/strict`, native `fetch`, `AbortController`.
- ESM only (`"type": "module"`, `import`/`export`, explicit `.js` extensions in relative imports).
- No build step, no transpiler, no bundler. The UI is one hand-written HTML file.

### `src/governor/` purity (strict)
- **No** imports of `node:http`, `node:https`, `node:net`, `node:dns`, `node:fs`, `node:child_process`, `node:timers`, and **no** `fetch`.
- Only `node:crypto` is allowed (SHA-256).
- **No** `Date.now()`, `setTimeout`, or `setInterval` inside governor code. Time comes from an injected `now()` function.
- Functions return plain data. They do not write logs and do not emit network or disk side effects.
- Every policy must be unit-testable with no mocks beyond the injected clock.
- Money is **integer micro-USD** internally (convert config `inputPerMTokUsd`/`outputPerMTokUsd` to integer micro-USD per million tokens at load and compute with exact integer/`BigInt` `ceil` math to avoid float drift). Convert to USD only at the edges (events, error messages, diagnostic headers).

### Security, logging, and SSRF
- **Never log, store, or emit `Authorization`, `Proxy-Authorization`, `X-Api-Key`, `x-goog-api-key`, `Cookie`/`Set-Cookie`, `?key=` query params, or any API key**: not in logs, events, snapshots, error bodies, `X-Governor-*` headers, UI payloads, or test fixtures. Hash `Authorization` if an identity fallback is needed.
- Never log full request bodies or prompts. Log run ID, model, token counts, cost, decision, status, and latency.
- Do not commit `.env`. Only `.env.example` (placeholders) is tracked.
- **SSRF protection:** `UPSTREAM_BASE_URL` and `<PROVIDER>_UPSTREAM_BASE_URL` are env-only (never overridable via `governor.config.json` or raw URL headers; `X-Upstream-Provider` only selects from allowlisted provider names). Validate at startup and before dispatch (`https:` required except `http:` on explicit `localhost`/`127.0.0.1`/`[::1]`, no credentials, block metadata/private IPs and DNS resolutions via `node:dns/promises`), and enforce `redirect: "manual"` on `fetch` (`3xx` → `502 UPSTREAM_UNAVAILABLE`).

### Memory (512 MB ceiling)
- **Every in-memory collection must have a hard cap** and an eviction rule. See `SPEC.md` §8 for exact constants (`MAX_STORED_EVENTS = 500`, `MAX_BLOCKED_EVENTS = 200`, `MAX_STORED_RUNS = 200`, `MAX_SSE_CLIENTS = 50`, `MAX_BODY_BYTES = 1_048_576` / 1 MB, `MAX_SSE_LINE_BYTES = 1_048_576` / 1 MB, `MAX_DEMO_IP_ENTRIES = 500`).
- Use `ring-buffer.js` for bounded history. Never use an unbounded array or Map for per-run, per-event, or per-IP data.
- Stream bodies through; never buffer a whole streaming response.
- Any `setInterval` must be `unref()`'d and cleaned up on shutdown.

### Errors and API behavior
- Error bodies use the OpenAI envelope `{ "error": { message, type: "budget_governor_error", code, param, run_id, details } }`.
- Codes and statuses are fixed by `SPEC.md` §3.3: `BUDGET_EXCEEDED` 402, `RATE_LIMIT_EXCEEDED` 429 (`Retry-After` ≥ 1 s), `LOOP_DETECTED` 429, `UPSTREAM_UNAVAILABLE` 502, `GOVERNOR_ERROR` 503 (plus proxy request errors `400` including `UNSUPPORTED_PROVIDER`, `401`, `404`, `405`, `413`).
- Every `/v1/chat/completions` and `/<provider>/v1/chat/completions` response includes `X-Governor-Run-Id`, `X-Governor-Provider`, `X-Governor-Spent-Usd`, and `X-Governor-Remaining-Usd`; blocked/fault responses also include `X-Governor-Block-Reason`.
- Upstream path joining strips the optional `/<provider>` and local `/v1` prefix before appending `/chat/completions` or `/models` onto the resolved provider URL (so Gemini's `/v1beta/openai` receives `/v1beta/openai/chat/completions`).
- For `stream: true`, inject `stream_options: { include_usage: true }`, fall back to deterministic char/4 estimation when `usage` is omitted (never `$0`), and on mid-stream budget cutoff abort upstream `AbortController`, record estimated spend, emit a structured SSE error event + `data: [DONE]`, and close.
- Upstream 4xx responses pass through unchanged.
- Denied calls must **not** reach upstream.

### Style and tests
- Small modules, one responsibility each. Prefer pure functions and plain objects.
- Tests use `node:test` and `node:assert/strict` with `*.test.js` filenames under `test/`. No real sleeps in unit tests; advance the injected clock.
- Integration tests and evals use the **built-in mock upstream only**. Tests must never need a real API key or network access.
- Every bug fix gets a regression test.

## Milestone checklist

Check items off as they are completed and reviewed.

### Milestone 1: `feat/foundation`
- [x] `package.json` (no dependencies; scripts `start`, `test`, `eval`)
- [x] `governor.config.json` with default limits and `modelPricing`
- [x] Config validation (`src/governor/config.js`) plus tests
- [x] `.env.example`, `.gitignore`
- [x] `render.yaml` (free plan, `/healthz`, `MOCK_UPSTREAM=true`)
- [x] `src/server/index.js` with `GET /healthz` on `process.env.PORT`
- [x] `SPEC.md` and `CLAUDE.md` reviewed and approved

### Milestone 2: `feat/governor-core`
- [x] Cost calculator (`pricing.js`) and token estimator (`tokens.js`)
- [x] Cost ledger (`ledger.js`)
- [x] Sliding-window RPM limiter (`rate-limiter.js`)
- [x] SHA-256 loop detector (`loop-detector.js`)
- [x] Policy and failure-mode logic (`policy.js`), facade (`index.js`)
- [x] Ring buffer (`ring-buffer.js`) and eviction (`MAX_STORED_RUNS = 200`, `MAX_STORED_EVENTS = 500`)
- [x] Comprehensive `node:test` suite passing
- [x] Purity check: no forbidden imports (`node:http`, `node:https`, `node:net`, `node:dns`, `node:fs`, `node:child_process`, `node:timers`, `fetch`) under `src/governor/`

### Milestone 3: `feat/proxy-and-dashboard`
- [x] Run-ID resolution (header plus fallback)
- [x] Non-streaming proxy path with OpenAI errors, `X-Governor-*` headers, and SSRF guard (`redirect: "manual"`, DNS/IP validation)
- [x] Streaming SSE pass-through with `stream_options.include_usage` injection, split-chunk parsing, deterministic estimate fallback, and mid-stream `AbortController` cutoff
- [x] `GET /v1/models`
- [x] Mock upstream (deterministic, streaming and non-streaming, fault injection)
- [x] Event hub, `GET /api/events`, `GET /api/state` (all secrets stripped)
- [x] Config hot-reload with last-good fallback
- [x] Dashboard UI (XSS-safe `textContent` rendering) with budget progress bars and blocked-call feed
- [x] Demo simulator (normal, budget, loop) with bounded IP throttle and no API key required
- [x] End-to-end integration tests passing

### Milestone 4: `feat/evals-and-docs`
- [x] `npm run eval` with gates E1 to E8 (SPEC §10)
- [x] Proxy overhead p95 < 5 ms verified
- [x] Exact cost accuracy verified
- [x] Loop, budget, and rate-limit enforcement verified on scripted runaway agents
- [x] Memory bound verified
- [x] Final `README.md` (quick start, config, error codes, Render deploy, tradeoffs)
- [x] Deployed to Render free tier; `/healthz` and demo verified ([https://budget-governor.onrender.com/](https://budget-governor.onrender.com/))

## Definition of done (every milestone)

1. `npm test` passes.
2. No third-party packages in `package.json` or `node_modules`.
3. `src/governor/` purity rules hold.
4. No secrets in code, logs, or fixtures.
5. `SPEC.md` is updated if behavior changed, and the checklist above is ticked.
