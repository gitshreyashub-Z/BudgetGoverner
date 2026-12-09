# Budget Governor: Specification

> Status: **Draft for review.** No source code exists yet. Implementation starts only after this spec is approved.

## 1. Product Summary

Budget Governor is an OpenAI-compatible HTTP proxy that sits between an agent and an LLM API. With a single base-URL change (`OPENAI_BASE_URL=http://localhost:3000/v1`) it:

- enforces a **per-run USD budget** and a **per-run calls-per-minute limit**,
- detects **runaway agent loops** (the same prompt repeated N times),
- returns **structured OpenAI-style errors** that agent harnesses can catch,
- streams **live telemetry** to a zero-build dashboard, including a one-click demo that needs no API key.

A **run** is one agent execution, identified by the `X-Run-Id` request header (or a derived fallback, see §5.2).

### Non-goals (v1)

- Multi-tenant auth, user accounts, or billing.
- Persistence across restarts (all state is in memory by design).
- Horizontal scale-out (documented as a tradeoff in §9, not built).
- Endpoints other than `POST /v1/chat/completions` and `GET /v1/models`.
- Exact tokenization. Estimates use a heuristic; upstream-reported usage is authoritative whenever available.

---

## 2. Hard Constraints ($0 Free-Tier and Zero-Bloat Stack)

### 2.1 Zero paid infrastructure and zero third-party packages

- **Runtime:** Node.js 22+, ESM only (`"type": "module"`).
- **Allowed:** built-in modules only: `node:http`, `node:crypto`, `node:fs`, `node:path`, `node:url`, `node:test`, `node:assert/strict`, native `fetch`, `AbortController`, `--env-file`.
- **Forbidden:** any `dependencies` or `devDependencies` in `package.json`. No bundler, no transpiler, no UI framework.
- **Why:** fast cold start and RAM well under Render's 512 MB free-tier ceiling.

Env-file note: `npm start` uses `--env-file-if-exists=.env` (Node 22.9+) so the process still boots on Render, where configuration comes from dashboard env vars and no `.env` file exists. Plain `--env-file=.env` exits with an error when the file is missing.

### 2.2 Upstream compatibility and $0 live testing

- Any OpenAI-compatible upstream via `UPSTREAM_BASE_URL`.
- **Default upstream:** `https://generativelanguage.googleapis.com/v1beta/openai` (Gemini's OpenAI-compatible endpoint).
- **Free-tier models listed in the default pricing table:** `gemini-3.5-flash-lite`, `gemini-3.8-flash`, `gemini-4-hydrogen`.
- **Built-in mock upstream** (`MOCK_UPSTREAM=true`): a local, deterministic OpenAI-compatible server. Tests, evals, the public demo, and the Render deployment can all run at **$0 with zero quota burn**.
- Model IDs and prices in `governor.config.json` are **editable data, not code**. They must be verified against the provider's current docs before any real-money use.

### 2.3 Hosting on Render's free Web Service tier

- Binds `process.env.PORT` on `0.0.0.0`.
- `GET /healthz` returns `200 {"status":"ok"}` with no upstream call.
- All in-memory structures are **bounded** (see §8). A long-running process must not grow without limit.
- `render.yaml` sets plan `free`, `healthCheckPath: /healthz`, `startCommand: npm start`, and `MOCK_UPSTREAM=true` by default so the public demo costs nothing.

---

## 3. Architecture and Separation of Concerns

```
Agent ──HTTP──▶ src/proxy ──▶ src/governor (pure decisions)
                   │                 ▲
                   ▼                 │ events
              upstream LLM      src/server (HTTP shell, config, SSE hub)
              or mock                │
                                     ▼
                              src/ui dashboard
```

### 3.1 Repository layout

```
.
├─ SPEC.md  CLAUDE.md  README.md  render.yaml
├─ package.json  governor.config.json  .env.example  .gitignore
├─ src/
│  ├─ governor/          # PURE: no http, no fs, no timers, no Date.now()
│  │  ├─ index.js        # createGovernor() facade
│  │  ├─ config.js       # validateConfig(obj) -> {ok, config|errors}
│  │  ├─ pricing.js      # cost calculator (integer micro-USD)
│  │  ├─ tokens.js       # token estimation heuristics
│  │  ├─ ledger.js       # per-run cost/token accounting
│  │  ├─ rate-limiter.js # sliding-window calls/minute per run
│  │  ├─ loop-detector.js# SHA-256 prompt-hash repeat detector
│  │  ├─ policy.js       # preflight decision + failure-mode logic
│  │  └─ ring-buffer.js  # fixed-capacity buffer
│  ├─ proxy/
│  │  ├─ handler.js      # /v1/chat/completions, /v1/models
│  │  ├─ run-id.js       # X-Run-Id extraction and fallback derivation
│  │  ├─ upstream.js     # fetch to upstream, abort handling
│  │  ├─ sse.js          # SSE line parser and usage extraction
│  │  └─ errors.js       # OpenAI-style error builders
│  ├─ server/
│  │  ├─ index.js        # http.createServer, routing, PORT, shutdown
│  │  ├─ config-store.js # reads and hot-reloads governor.config.json
│  │  ├─ events.js       # event ring buffer and SSE fan-out hub
│  │  ├─ demo.js         # demo scenario runner
│  │  └─ mock-upstream.js# deterministic OpenAI-compatible mock
│  └─ ui/
│     └─ index.html      # single file: HTML + CSS + JS, no build step
├─ test/
│  ├─ governor/  proxy/  integration/
└─ scripts/
   └─ eval.js            # `npm run eval`
```

### 3.2 `src/governor/`: pure policy and accounting engine

**Purity rule:** zero imports of `node:http`, `node:fs`, `node:net`, or timers. The only allowed built-in is `node:crypto` (hashing). Time is **injected** (`now: () => ms`) so every policy is deterministic under test.

**Facade:**

```js
const gov = createGovernor({ config, now });

gov.preflight({ runId, model, messages, maxTokens })
  // -> { allow: true, estimate }
  // -> { allow: false, status, code, message, details }

gov.recordUsage(runId, { model, promptTokens, completionTokens, estimated })
gov.checkStreamProgress(runId, { model, promptTokens, completionTokensSoFar })
  // -> { abort: false } | { abort: true, code: 'BUDGET_EXCEEDED', ... }
gov.snapshot()          // all runs, bounded
gov.getRun(runId)
gov.updateConfig(cfg)   // atomic swap; keeps existing ledgers
```

**Components:**

| Component | Behavior |
|---|---|
| **Cost calculator** | `cost = ceil(promptTokens × inputPricePerMTok + completionTokens × outputPricePerMTok)` in **integer micro-USD**, so there is no float drift in the ledger. Unknown model: use `modelPricing["*"]` if present, else the `defaultModel` pricing, and flag `pricingFallback: true` on the event. |
| **Cost ledger** | Per run: `promptTokens`, `completionTokens`, `costMicroUsd`, `calls`, `blockedCalls`, `startedAt`, `lastActivityAt`, `status`. Idle runs are evicted (§8). |
| **Sliding-window rate limiter** | Per run, a deque of call timestamps in the last 60,000 ms. Allow if count < `maxCallsPerMinute`. On block, report `retryAfterMs` (when the oldest timestamp leaves the window). |
| **Loop detector** | Normalize the last turn (trim, collapse whitespace, include role, tool name and arguments), then SHA-256 it with the model name. Keep the last `loopThreshold` hashes per run. If the newest `loopThreshold` consecutive hashes are identical, block with `LOOP_DETECTED`. A different hash resets the streak. Also hashes the full normalized message array to catch full-context repeats. |
| **Failure-mode policy** | `fail_closed`: if the governor throws internally, reject (`503 GOVERNOR_ERROR`). `fail_open`: log the error, skip enforcement, forward the call, and emit a `governor.error` event. Failure mode governs *governor* faults. Upstream outages always return `UPSTREAM_UNAVAILABLE`. |

**Preflight order** (cheapest and most deterministic first): rate limit, loop, budget. Budget check: block if `spent + estimatedInputCost > maxUsdPerRun`. The output side is enforced mid-stream and after the response (§3.3).

### 3.3 `src/proxy/`: HTTP and SSE pass-through

**Endpoints**
- `POST /v1/chat/completions`: `stream: false` and `stream: true`.
- `GET /v1/models`: forwarded to upstream, with a static fallback list built from `modelPricing` keys if upstream fails.

**Request flow**
1. Parse JSON body once (cap body at 1 MB; larger returns `413`).
2. Resolve `runId` (§5.2). Resolve `model` (`body.model` or `defaultModel`).
3. `governor.preflight(...)`. On deny, return the structured error **without contacting upstream**.
4. Forward to upstream with a bounded timeout and an `AbortController` tied to client disconnect.
5. Non-streaming: read the upstream JSON, call `recordUsage` with `usage` (or an estimate if missing), return the body unchanged.
6. Streaming: see below.

**Streaming (SSE pass-through)**
- Forward each upstream chunk to the client as it arrives. The parser only *reads* the stream, it does not buffer or re-emit it.
- If `stream_options.include_usage` is absent, the proxy **injects** `{"include_usage": true}` into the upstream request, so the final chunk carries authoritative usage.
- While streaming, the proxy keeps a running estimate (`chars / 4` over `delta.content` and tool-call argument deltas) and calls `checkStreamProgress` periodically.
- If the estimate crosses the budget, the proxy **aborts the upstream request**, writes one final SSE event containing an error object with `code: "BUDGET_EXCEEDED"`, then `data: [DONE]`, and closes. Headers are already sent, so the status stays `200`; the in-band error event is the signal.
- When the real `usage` chunk arrives, it replaces the estimate (ledger is corrected, `estimated: false`).
- If the stream ends or aborts without usage, the estimate is recorded with `estimated: true`.

**Error contract** (OpenAI-compatible envelope)

```json
{
  "error": {
    "message": "Run 'abc' exceeded its budget of $0.50 (spent $0.5012).",
    "type": "budget_governor_error",
    "code": "BUDGET_EXCEEDED",
    "param": null,
    "run_id": "abc",
    "details": { "spentUsd": 0.5012, "limitUsd": 0.5 }
  }
}
```

| `error.code` | HTTP | Trigger | Extra |
|---|---|---|---|
| `BUDGET_EXCEEDED` | **402** | Run spend plus estimate over `maxUsdPerRun` | `details.spentUsd`, `limitUsd` |
| `RATE_LIMIT_EXCEEDED` | **429** | More than `maxCallsPerMinute` in 60 s | `Retry-After` header (seconds) |
| `LOOP_DETECTED` | **429** | Same prompt hash `loopThreshold` times in a row | `details.repeatCount`, `promptHash` (first 12 hex chars) |
| `UPSTREAM_UNAVAILABLE` | **502** | Upstream timeout, network error, or 5xx | `details.upstreamStatus` if known |
| `GOVERNOR_ERROR` | **503** | Internal governor fault under `fail_closed` | none |

Upstream 4xx responses (bad key, invalid request) are passed through **unchanged**, not wrapped.

---

## 4. Configuration: `governor.config.json`

One file, editable live. Defaults:

```json
{
  "maxUsdPerRun": 0.5,
  "maxCallsPerMinute": 30,
  "loopThreshold": 3,
  "failureMode": "fail_closed",
  "defaultModel": "gemini-3.5-flash-lite",
  "modelPricing": {
    "gemini-3.5-flash-lite": { "inputPerMTokUsd": 0.10, "outputPerMTokUsd": 0.40 },
    "gemini-3.8-flash":      { "inputPerMTokUsd": 0.30, "outputPerMTokUsd": 1.20 },
    "gemini-4-hydrogen":     { "inputPerMTokUsd": 0.50, "outputPerMTokUsd": 2.00 },
    "mock-model":            { "inputPerMTokUsd": 1.00, "outputPerMTokUsd": 4.00 }
  }
}
```

The prices above are **placeholders** for tests and demos. Verify them against current provider pricing before relying on them.

**Hot reload:** `config-store.js` watches the file (`fs.watch` with ~200 ms debounce), parses it, and validates it with the pure `validateConfig`. A valid change is swapped in atomically via `governor.updateConfig` and emits `config.reloaded`. An invalid change **keeps the last good config** and emits `config.rejected` with the validation errors. Target: any limit change takes effect in **under 60 seconds** (typically under 1 s). Existing run ledgers are preserved across reloads.

**Validation rules:** `maxUsdPerRun > 0`; `maxCallsPerMinute` is an integer ≥ 1; `loopThreshold` is an integer ≥ 2; `failureMode` is `"fail_closed"` or `"fail_open"`; `defaultModel` exists in `modelPricing`; all prices are finite and ≥ 0.

**Environment variables** (`.env.example`)

| Var | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Listen port (Render sets this) |
| `UPSTREAM_BASE_URL` | Gemini OpenAI-compat URL | Upstream base |
| `UPSTREAM_API_KEY` | unset | Optional server-managed key (see §9.5) |
| `MOCK_UPSTREAM` | `false` locally, `true` on Render | Route all upstream traffic to the built-in mock |
| `CONFIG_PATH` | `./governor.config.json` | Config file location |
| `DEMO_ENABLED` | `true` | Enable `/api/demo/*` |

---

## 5. Run Identity

### 5.1 `X-Run-Id`
Agents send `X-Run-Id: <string>` (1 to 128 chars, `[A-Za-z0-9._:-]`). Invalid values return `400`.

### 5.2 Fallback derivation
If the header is absent, derive `runId = "auto-" + first 12 hex of SHA-256(authHash | userAgent | model)`, where `authHash` is a SHA-256 of the `Authorization` header (the raw header is never stored or logged). A derived run **rolls over after 30 minutes of inactivity**, so a long-lived client does not stay permanently over budget. Documented limitation: two agents sharing a key, user agent, and model collapse into one run, so `X-Run-Id` is recommended.

---

## 6. Dashboard and Telemetry

### 6.1 Endpoints (`src/server/`)

| Route | Purpose |
|---|---|
| `GET /` | Serves `src/ui/index.html` (read once at startup, cached) |
| `GET /healthz` | Liveness |
| `GET /api/events` | SSE stream of telemetry events |
| `GET /api/state` | JSON snapshot: config, runs, recent blocks (used for the initial paint) |
| `POST /api/demo/run` | Body `{ "scenario": "normal" \| "budget" \| "loop" }` starts a simulated run |

### 6.2 Event stream
Event types: `run.started`, `call.allowed`, `call.completed`, `call.blocked`, `run.updated`, `governor.error`, `config.reloaded`, `config.rejected`.

- Each event has a monotonic `id`, a timestamp, and a `runId` where relevant.
- `call.blocked` carries `code` and a human-readable `reason` (exact block reason).
- The hub keeps the last **500** events in a ring buffer and supports `Last-Event-ID` replay on reconnect.
- A heartbeat comment (`: ping`) is sent every 15 s. At most **50** concurrent SSE clients; extra connections get `503`.

### 6.3 UI (single file, no build)
- **Active runs table:** run ID, status, calls, tokens, USD spent, and a **budget progress bar** (green below 70%, amber 70 to 90%, red above 90%).
- **Totals:** cumulative tokens and USD across runs.
- **Blocked calls feed:** timestamp, run, code, and the exact reason.
- **Config panel:** read-only display of the live config, with a "reloaded" flash on change.
- **"Simulate Agent Run / Runaway Loop" panel:** three buttons: *Normal run*, *Budget-exceeded run*, *Loop-detected block*. Each triggers the server-side demo scenario; results appear live in the tables above.
- Theme: dark/light via `prefers-color-scheme`. Must work with JavaScript `EventSource` reconnects.

### 6.4 Demo simulator
- Runs **server-side** against the built-in mock upstream, regardless of `UPSTREAM_BASE_URL`, so visitors need **no API key** and spend nothing.
- Uses real proxy code paths (calls its own `/v1/chat/completions`), so the dashboard shows genuine governor decisions.
- Run IDs are prefixed `demo-`. Demo scenarios use a fixed small per-run budget through an **internal override** available only to the demo runner (never via a public header).
- Scenarios: `normal` (several calls, completes under budget), `budget` (calls with large mock completions until a 402), `loop` (identical prompt repeated until `LOOP_DETECTED`).
- Abuse limits: max 3 concurrent demo runs, 1 new demo per IP per 5 s, each demo capped at 25 calls.

### 6.5 Mock upstream
Deterministic OpenAI-compatible server: `POST /v1/chat/completions` (streaming and non-streaming), `GET /v1/models`. Token counts derive from request content (e.g. `ceil(chars/4)` for prompt) and from an optional `X-Mock-Completion-Tokens` header or `mock_completion_tokens` body field, so tests can assert **exact** expected costs. Supports injecting latency, 5xx errors, and omitting the usage chunk for fallback testing.

---

## 7. Logging and Security Rules

- **Never log** the `Authorization` header, API keys, or full request bodies. Logs contain run ID, model, token counts, cost, decision, and latency only.
- The `Authorization` header is forwarded to upstream but is never written to any event, snapshot, error body, or log line.
- Error details never echo upstream credentials.
- Dashboard endpoints expose no secrets. Config contains pricing and limits only.

---

## 8. Memory Bounds (512 MB Budget)

| Structure | Cap | Eviction |
|---|---|---|
| Telemetry event ring buffer | 500 events | Overwrite oldest |
| Blocked-calls ring buffer | 200 entries | Overwrite oldest |
| Tracked runs | 500 | Evict idle (> 1 h) first, then LRU |
| Per-run rate-limit timestamps | `maxCallsPerMinute + 1` | Drop timestamps older than 60 s |
| Per-run loop hash history | `loopThreshold` entries | Shift oldest |
| Request body | 1 MB | `413` |
| SSE clients | 50 | `503` beyond cap |
| Demo concurrency | 3 runs | Reject extras with `429` |

Eviction runs on a single `setInterval` (in `src/server/`, unref'd), which calls into the pure governor (`governor.evictIdle(nowMs)`). The eval script also records `process.memoryUsage().rss` after a stress run and asserts it stays well below the cap.

---

## 9. Engineering Tradeoffs

### 9.1 Hot-path proxy latency overhead
A proxy adds a hop to every LLM call. LLM latency is typically hundreds of ms to seconds, so the budget is **< 5 ms p95 added overhead** (measured against calling the mock upstream directly).
- **Decisions:** all governor work is synchronous in-memory O(1) per call (Map lookups, one SHA-256 over a short normalized string); no disk or network I/O on the hot path; the request JSON is parsed once; the non-streaming response body is forwarded as-is; streaming chunks are written through immediately and parsed on the side.
- **Cost accepted:** an extra TCP hop and JSON parse. Mitigated with keep-alive connections to upstream.

### 9.2 Streaming token accounting
Streaming responses do not reveal token usage until the end (if at all).
- **Primary:** inject `stream_options.include_usage = true`, giving authoritative counts in the final chunk. Not every OpenAI-compatible upstream honors it.
- **Fallback:** heuristic `ceil(chars / 4)` over generated deltas plus the prompt estimate. Marked `estimated: true`.
- **Mid-stream cancellation:** abort the upstream request when the running estimate crosses budget, so the agent stops being billed for tokens it will not receive. Tradeoff: the estimate can be off by roughly ±20%, so enforcement may trigger slightly early or late. We bias toward cancelling on the estimate and then **reconcile** the ledger when real usage is available. A cancelled stream may never deliver a usage chunk, so reconciliation is not always possible, and the run is then billed on the estimate.

### 9.3 Fail-open vs fail-closed
- **`fail_closed` (default):** if the governor itself faults, block the call (`503 GOVERNOR_ERROR`). Guarantees the budget is never silently bypassed, at the cost of availability.
- **`fail_open`:** forward the call unmetered and emit `governor.error`. Preserves agent uptime, at the cost of possible overspend.
- **Scope:** this setting covers governor faults and unparseable-state conditions. An **upstream outage** always yields `502 UPSTREAM_UNAVAILABLE` in both modes, since the proxy cannot fabricate a response. If the *proxy process itself* is down, clients fail at the network level; the client-side choice (bypass the proxy or not) is the real fail-open/closed decision there, and the README documents it.

### 9.4 In-memory counters vs Redis (horizontal scale-out)
- **Chosen:** in-memory `Map`s and ring buffers. Zero dependencies, sub-microsecond access, fits the $0 constraint.
- **Limits:** state is lost on restart or redeploy (and Render free instances sleep when idle). A second instance would have an independent view of each run, so budgets could be exceeded by up to N× across N instances.
- **Scale-out path (not built):** move ledger and rate-limit state to Redis and make the check-and-increment atomic with a Lua script (`EVAL`: read spend, compare to limit, `INCRBY`, set TTL in one step); use a sorted set (`ZADD`/`ZREMRANGEBYSCORE`/`ZCARD`) for the sliding window; or use consistent hashing on `runId` so each run is pinned to one instance. The pure `src/governor/` interface is designed so a Redis-backed ledger can replace the in-memory one without touching `src/proxy/`.

### 9.5 Key management
- **Default: BYOK pass-through.** The client's `Authorization` header is forwarded upstream untouched. The proxy holds no secrets, has a minimal blast radius, and each user pays from their own quota. Downside: the proxy cannot rotate keys, and run identity via key hash is weaker.
- **Optional: server-managed key.** If `UPSTREAM_API_KEY` is set and the client sends no `Authorization`, the proxy injects the server key. Simple for demos and single-team use, but the key now lives in proxy env/memory, the proxy becomes a spending gateway, and any caller can spend that key's quota (so it needs caller auth and per-caller limits, which are out of scope for v1).
- **Production alternative (not built):** a key vault (KMS or secrets manager) with per-tenant virtual keys, so the proxy issues its own tokens and maps them to upstream keys.
- **Invariant in all modes:** keys are never logged or exposed in events.

---

## 10. Roadmap and Eval Plan

Each milestone is a branch, merged only after review.

### Milestone 1: `feat/foundation`
- `package.json` (zero dependencies, `"type": "module"`, scripts `start`, `test`, `eval`)
- `governor.config.json`, config validation, pricing table
- `SPEC.md`, `CLAUDE.md`, `.env.example`, `.gitignore`
- `render.yaml`
- Minimal `src/server/index.js`: `GET /healthz`, `process.env.PORT`
- **Done when:** `npm start` serves `/healthz`; config validation tests pass.

### Milestone 2: `feat/governor-core`
- `src/governor/`: cost calculator, ledger, sliding-window RPM limiter, SHA-256 loop detector, failure-mode policy, ring buffer
- `node:test` suite, with injected clock (no real sleeps)
- **Done when:** all governor tests pass and a static check confirms **no `node:http` / `node:fs` imports** under `src/governor/`.
- **Test cases (non-exhaustive):** exact cost for known token counts; unknown-model fallback; limit at exactly N calls and N+1; window slide releases a call after 60 s; loop blocks on the Nth identical turn and resets on a different one; whitespace-normalized prompts hash identically; `fail_open` vs `fail_closed` on injected fault; config swap preserves ledgers; eviction caps.

### Milestone 3: `feat/proxy-and-dashboard`
- Proxy (streaming and non-streaming), error contract, run-ID resolution
- Event hub, `/api/events`, `/api/state`, dashboard UI, mock upstream, demo simulator
- **Integration tests** against the mock upstream: allow path; 402/429 with correct codes and no upstream call; streaming pass-through byte fidelity; mid-stream abort; usage-chunk reconciliation; fallback estimate when usage is absent; upstream 5xx maps to `UPSTREAM_UNAVAILABLE`; client-disconnect aborts upstream; `Authorization` never appears in logs or events.
- **Done when:** the demo's three scenarios produce the expected dashboard events.

### Milestone 4: `feat/evals-and-docs`
- `npm run eval` (`scripts/eval.js`): deterministic, seeded, mock upstream only, exits non-zero on any failed gate.
- Final `README.md`: quick start, `OPENAI_BASE_URL` usage, config reference, error codes, deploy-to-Render steps, tradeoffs summary.

**Eval gates**

| # | Metric | Method | Gate |
|---|---|---|---|
| E1 | **Proxy overhead latency** | N = 2,000 sequential and concurrent non-streaming calls, proxy vs direct-to-mock, mock latency fixed | p95 added latency **< 5 ms** (report p50/p95/p99) |
| E2 | **Cost accuracy** | Scripted runs with known mock token counts; compare ledger to hand-computed micro-USD | **Exact match** (0 µUSD difference) for usage-reported calls; documented ±tolerance for estimated streams |
| E3 | **Budget enforcement** | Scripted runaway agent with growing completions | Run stops with `402`; final spend ≤ limit plus one call's worth; no upstream call after block |
| E4 | **Loop enforcement** | Scripted agent repeating one prompt | Blocked exactly at the `loopThreshold`-th repeat |
| E5 | **Rate-limit enforcement** | Burst of `maxCallsPerMinute + k` calls | Exactly `k` calls get `429` |
| E6 | **Isolation** | Interleaved runs | One run's block never affects another |
| E7 | **Memory bound** | 10,000 distinct run IDs plus 50,000 events | RSS stays below an asserted ceiling (e.g. 200 MB); structures stay at their caps |
| E8 | **Streaming fidelity** | Compare client-received bytes vs mock output | Identical, except the intentional mid-stream abort event |

---

## 11. Acceptance Criteria (v1 complete)

1. `OPENAI_BASE_URL=http://localhost:3000/v1` is the only change an OpenAI-SDK agent needs.
2. All four enforcement paths (`BUDGET_EXCEEDED`, `RATE_LIMIT_EXCEEDED`, `LOOP_DETECTED`, `UPSTREAM_UNAVAILABLE`) return the documented status and `error.code`.
3. `npm test` and `npm run eval` pass with **zero** third-party packages installed.
4. The dashboard shows live runs, spend, budget bars, and block reasons, and the demo panel works with no API key.
5. Editing `governor.config.json` changes limits without a restart.
6. The deployed Render free-tier instance responds on `/healthz` and runs the demo at $0.

---

## 12. Open Questions for Review

1. **Extra error code:** the spec adds `GOVERNOR_ERROR` (503) for `fail_closed` internal faults. Your list had four codes; is a fifth acceptable?
2. **Loop status code:** `LOOP_DETECTED` is currently **429**. Would you prefer a different status?
3. **Model IDs and pricing:** `gemini-3.8-flash` and `gemini-4-hydrogen` are used as given; the prices are placeholders. Please supply real prices if you want accuracy for live (non-mock) use.
4. **Pre-flight budget check:** currently `spent + estimatedInputCost > limit`. Should it also reserve `max_tokens` worth of output cost (stricter, but may block calls that would have fit)?
5. **Render default:** `render.yaml` defaults to `MOCK_UPSTREAM=true`. Confirm you want the public deployment to be mock-only until you flip it.
