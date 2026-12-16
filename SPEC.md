# Budget Governor: Specification

> Status: **Ready for final approval.** Audited against infrastructure, streaming, security, and free-tier constraints. Implementation starts only after go-ahead for Milestone 1.

## 1. Product Summary

Budget Governor is an OpenAI-compatible HTTP proxy that sits between an agent and OpenAI-compatible LLM APIs (Gemini, OpenAI, Groq, OpenRouter, and local Ollama). With a single base-URL change (`OPENAI_BASE_URL=http://localhost:3000/v1` or `http://localhost:3000/<provider>/v1`) it:

- enforces a **per-run USD budget** and a **per-run calls-per-minute limit**,
- detects **runaway agent loops** (the same prompt repeated N times),
- returns **structured OpenAI-style errors** that agent harnesses can catch,
- streams **live telemetry** to a zero-build dashboard, including a one-click demo that needs no API key.

A **run** is one agent execution, identified by the `X-Run-Id` request header (or a derived fallback, see §5.2).

### Non-goals (v1)

- Multi-tenant auth, user accounts, or billing.
- Persistence across restarts (all state is in memory by design).
- Horizontal scale-out (documented as a tradeoff in §9, not built).
- Endpoints other than `POST /{,<provider>/}v1/chat/completions` and `GET /{,<provider>/}v1/models` (no `/v1/embeddings`, `/v1/responses`, or native Anthropic `/v1/messages` translation; `sk-ant-*` keys return `400 UNSUPPORTED_PROVIDER`).
- Exact tokenization. Estimates use a heuristic; upstream-reported usage is authoritative whenever available.

---

## 2. Hard Constraints ($0 Free-Tier and Zero-Bloat Stack)

### 2.1 Zero paid infrastructure and zero third-party packages

- **Runtime:** Node.js 22+, ESM only (`"type": "module"`).
- **Allowed:** built-in modules only: `node:http`, `node:crypto`, `node:dns/promises` (for `src/proxy/` SSRF validation only), `node:fs`, `node:path`, `node:url`, `node:test`, `node:assert/strict`, native `fetch`, `AbortController`, `--env-file-if-exists`.
- **Forbidden:** any `dependencies` or `devDependencies` in `package.json`. No bundler, no transpiler, no UI framework.
- **Why:** fast cold start and RAM well under Render's 512 MB free-tier ceiling.

Env-file note: `npm start` uses `--env-file-if-exists=.env` (Node 22.9+) so the process still boots on Render, where configuration comes from dashboard env vars and no `.env` file exists. Plain `--env-file=.env` exits with an error when the file is missing.

### 2.2 Upstream compatibility and $0 live testing

- Any OpenAI-compatible upstream via `UPSTREAM_BASE_URL` or allowlisted per-provider overrides (`GEMINI_UPSTREAM_BASE_URL`, `OPENAI_UPSTREAM_BASE_URL`, `GROQ_UPSTREAM_BASE_URL`, `OPENROUTER_UPSTREAM_BASE_URL`, `OLLAMA_UPSTREAM_BASE_URL`; all env-only and validated against SSRF rules in §7.2).
- **Default upstream:** `https://generativelanguage.googleapis.com/v1beta/openai` (Gemini's OpenAI-compatible endpoint). When `AUTO_ROUTE_PROVIDERS=true` and `UPSTREAM_BASE_URL` uses a built-in provider URL, `/v1/*` auto-routes by Bearer key prefix (`sk-or-*`, `gsk_*`, `AIza*`, `sk-*`, `ollama`) or conservative model hint, or callers can select a provider via `/<provider>/v1/*` or `X-Upstream-Provider`.
- **Path joining rule:** Upstream base URLs already include their API version prefix (e.g. `/v1beta/openai` for Gemini, `/v1` for OpenAI, `/openai/v1` for Groq). The proxy strips `/<provider>` (if present) and `/v1`, then maps incoming routes directly: `POST /{,<provider>/}v1/chat/completions` → `${resolvedBaseUrl}/chat/completions`, `GET /{,<provider>/}v1/models` → `${resolvedBaseUrl}/models`.
- **Free-tier models listed in the default pricing table:** `gemini-3.5-flash-lite` (default), `gemini-3.8-flash`, `gemini-4-hydrogen`.
- **Built-in mock upstream** (`MOCK_UPSTREAM=true`, or `/api/demo/run`): a local, deterministic OpenAI-compatible server. Tests, evals, and the dashboard's demo simulator all run at **$0 with zero quota burn**.
- Model IDs and prices in `governor.config.json` are **editable data, not code**. They must be verified against the provider's current docs before any real-money use.

### 2.3 Hosting on Render's free Web Service tier

- Binds `process.env.PORT` on `0.0.0.0`.
- `GET /healthz` returns `200 {"status":"ok"}` with no upstream call.
- All in-memory structures are **bounded** (see §8). A long-running process must not grow without limit.
- `render.yaml` sets plan `free`, `healthCheckPath: /healthz`, `startCommand: npm start`, `DEMO_ENABLED="true"`, and `MOCK_UPSTREAM="false"` for live BYOK multi-provider forwarding (while the dashboard demo simulator still uses the internal `$0` mock).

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
│  │  ├─ handler.js      # /v1/chat/completions, /v1/models, /<provider>/v1/*
│  │  ├─ providers.js    # multi-provider allowlist, key-prefix & model routing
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

**Purity rule:** zero imports of `node:http`, `node:https`, `node:net`, `node:dns`, `node:fs`, `node:child_process`, `node:timers`, `fetch`, `Date.now()`, `setTimeout`, or `setInterval`. The only allowed built-in is `node:crypto` (hashing). Time is **injected** (`now: () => ms`) so every policy is deterministic under test.

**Facade:**

```js
const gov = createGovernor({ config, now });

gov.preflight({ runId, model, messages, maxTokens, budgetOverrideMicroUsd })
  // -> { allow: true, estimate, remainingMicroUsd, spentMicroUsd }
  // -> { allow: false, status, code, message, details, spentMicroUsd, remainingMicroUsd }

gov.beginStream(runId, streamId, estimatedInputMicroUsd)
gov.checkStreamProgress(runId, { model, promptTokens, completionTokensSoFar, streamId })
  // -> { abort: false } | { abort: true, code: 'BUDGET_EXCEEDED', ... }
gov.recordUsage(runId, { model, promptTokens, completionTokens, estimated, streamId })
gov.endStream(runId, streamId)
gov.evictIdle(nowMs)    // enforces MAX_STORED_RUNS = 200 and idle TTL
gov.snapshot()          // all runs, bounded
gov.getRun(runId)
gov.updateConfig(cfg)   // atomic swap; keeps existing ledgers
```

**Components:**

| Component | Behavior |
|---|---|
| **Cost calculator** | Converts `inputPerMTokUsd` and `outputPerMTokUsd` once at config load into integer micro-USD per million tokens (`microUsdPerMTok = Math.round(usdPerMTok * 1_000_000)`), then computes `ceil((promptTokens * inputMicroUsdPerMTok + completionTokens * outputMicroUsdPerMTok) / 1_000_000)` using exact integer (`BigInt`) math so JS float drift never causes off-by-1 µUSD errors. Unknown model: use `modelPricing["*"]` if present, else `defaultModel` pricing, and flag `pricingFallback: true` on the event. |
| **Cost ledger** | Per run: `promptTokens`, `completionTokens`, `costMicroUsd`, `inFlightMicroUsd`, `calls`, `blockedCalls`, `startedAt`, `lastActivityAt`, `status` (`"active" \| "blocked" \| "idle"`). Bounded to `MAX_STORED_RUNS = 200`; idle runs evicted (§8). |
| **Sliding-window rate limiter** | Per run, a deque of call timestamps in the last 60,000 ms (bounded to `maxCallsPerMinute + 1`). Allow if count < `maxCallsPerMinute`. On block, report `retryAfterMs` (when the oldest timestamp leaves the window). |
| **Loop detector** | Hashes `model` + normalized **last turn signature** (SHA-256). Hashing the full `messages` array would never match when an agent appends an error each turn, while hashing only `system` would false-positive on turn `loopThreshold`. Therefore: strip `system`/`developer` messages (unless no non-system messages exist); if the last message is `role: "tool"`, concatenate the immediately preceding `assistant` message's normalized `tool_calls` (`name` + normalized `arguments`, stripping ephemeral `tool_call_id`/`id`) plus all trailing consecutive `tool` messages (`role`, `name`, normalized `content`); otherwise normalize the last message (`role`, text content, and `tool_calls` without `id`). Normalize text by trimming, collapsing `\s+` to one space, and extracting text blocks from content arrays. Keep the last `loopThreshold` hashes per run (`RingBuffer`); block with `LOOP_DETECTED` when the incoming hash matches the previous `loopThreshold - 1` consecutive hashes (i.e., blocked on the `loopThreshold`-th identical turn). A different hash resets the streak, and a blocked call does not overwrite the streak or block a genuinely different next turn. |
| **Failure-mode policy** | `fail_closed`: if the governor throws internally, reject (`503 GOVERNOR_ERROR`). `fail_open`: log the error, skip enforcement, forward the call, and emit a `governor.error` event. Failure mode governs *governor* faults. Upstream outages always return `UPSTREAM_UNAVAILABLE`. |

**Preflight order** (cheapest and most deterministic first): rate limit, loop, budget. Budget check: block if `spentMicroUsd + inFlightMicroUsd + estimatedInputMicroUsd > limitMicroUsd`. The output side is enforced mid-stream and after the response (§3.3).

### 3.3 `src/proxy/`: HTTP and SSE pass-through

**Endpoints & OpenAI SDK Compatibility**
- `POST /v1/chat/completions` and `POST /<provider>/v1/chat/completions`: accept standard OpenAI SDK JSON requests (`model`, `messages`, optional `max_tokens` / `max_completion_tokens`, `stream: true`, `stream_options: { include_usage: true }`) and headers (`Authorization: Bearer ...`, `Content-Type: application/json`, optional `X-Run-Id`, optional `X-Upstream-Provider`). Supported `<provider>` prefixes: `gemini`, `openai`, `groq`, `openrouter`, `ollama`.
- `GET /v1/models` and `GET /<provider>/v1/models`: forwarded to the resolved provider's `/models` endpoint, with a static fallback list built from `modelPricing` keys if upstream fails.
- On `/v1/*` with the default upstream and `AUTO_ROUTE_PROVIDERS=true`, requests auto-route by Bearer key prefix (`sk-or-` → `openrouter`, `gsk_` → `groq`, `AIza` → `gemini`, `sk-` → `openai`, `ollama` → `ollama`; `sk-ant-` fails fast with `400 UNSUPPORTED_PROVIDER`) or conservative model hints (`gemini-*`, `gpt-*`, `name:tag` for Ollama).
- Other methods on `/v1/*` or `/<provider>/v1/*` return `405 METHOD_NOT_ALLOWED`; unknown routes return `404 NOT_FOUND` — both using the OpenAI error envelope.

**Request flow**
1. Read and parse JSON body once (cap at `MAX_BODY_BYTES = 1_048_576` bytes; larger returns `413 PAYLOAD_TOO_LARGE`; malformed JSON or missing `messages` array returns `400 INVALID_REQUEST`).
2. Resolve `runId` (§5.2) and `model` (`body.model || defaultModel`); extract `maxTokens = body.max_completion_tokens ?? body.max_tokens`.
3. Validate auth presence: when `MOCK_UPSTREAM !== "true"` and neither request `Authorization` nor `UPSTREAM_API_KEY` is present, return `401 MISSING_API_KEY` without contacting upstream.
4. `governor.preflight(...)`. On deny, return the structured error + diagnostic headers **without contacting upstream**.
5. Forward to `${UPSTREAM_BASE_URL}/chat/completions` with `redirect: "manual"`, a bounded timeout, and an `AbortController` tied to client disconnect. Strip hop-by-hop headers (`Host`, `Connection`, `Keep-Alive`, `Transfer-Encoding`, `Content-Length`) and set `Accept-Encoding: identity` (also strip `Content-Encoding` / `Content-Length` from proxied responses after `fetch` decompression). Reject `3xx` upstream redirects as `502 UPSTREAM_UNAVAILABLE` (SSRF guard).
6. Non-streaming: read upstream JSON, if `2xx` call `recordUsage` with `usage` (falling back per-field to deterministic `tokens.js` estimates if `usage` or fields are missing so `$0` is never recorded for non-empty responses), attach diagnostic headers, and return the body unchanged. Upstream `4xx` responses (e.g. bad key, invalid model) pass through unchanged.
7. Streaming: see below.

**Diagnostic headers**
Every `/v1/chat/completions` response includes:
- `X-Governor-Run-Id`: resolved run ID
- `X-Governor-Provider`: resolved target provider (`gemini`, `openai`, `groq`, `openrouter`, `ollama`, `custom`, or `mock`)
- `X-Governor-Spent-Usd`: formatted run spend in USD (e.g. `"0.012450"`, derived from integer micro-USD)
- `X-Governor-Remaining-Usd`: `max(0, limitUsd - spentUsd)` formatted in USD
- `X-Governor-Block-Reason`: present on all blocked/fault responses (`402`, `429`, `502`, `503`), equal to `error.code` (e.g. `BUDGET_EXCEEDED`, `RATE_LIMIT_EXCEEDED`, `LOOP_DETECTED`, `UPSTREAM_UNAVAILABLE`, `GOVERNOR_ERROR`)

For non-streaming `200` responses, spend headers reflect post-call updated spend. For streaming `200` responses (headers flush before chunks), spend headers reflect pre-stream ledger spend.

**Streaming (SSE pass-through)**
- Forward each upstream chunk to the client as it arrives (`Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`). The parser in `sse.js` only *inspects* a side copy via an incremental UTF-8 `TextDecoder({ stream: true })` and line buffer (`MAX_SSE_LINE_BYTES = 1_048_576`) so JSON payloads split across TCP chunks never break parsing.
- If `body.stream === true`, the proxy merges `stream_options: { ...(body.stream_options || {}), include_usage: true }` into the upstream payload so compliant upstreams emit the final `usage` chunk.
- Before streaming starts, call `governor.beginStream(runId, streamId, estimatedInputMicroUsd)`. While streaming, accumulate delta character counts across `choices[].delta.content`, `choices[].delta.reasoning_content`, and `choices[].delta.tool_calls[].function.{name, arguments}` (`estimatedCompletionTokens = chars > 0 ? Math.ceil(chars / 4) : 0`), and call `checkStreamProgress` on each parsed delta chunk.
- **Mid-stream budget cutoff:** If `checkStreamProgress` returns `{ abort: true }`, the proxy immediately stops forwarding further chunks (suppressing the overflowing chunk), calls `upstreamAbortController.abort("BUDGET_EXCEEDED")`, records estimated usage up to cutoff (`estimated: true`) and clears the active stream reservation, emits `call.blocked` (`BUDGET_EXCEEDED`), writes one final structured SSE error event:
  `data: {"error":{"message":"...","type":"budget_governor_error","code":"BUDGET_EXCEEDED","param":null,"run_id":"...","details":{"spentUsd":...,"limitUsd":...,"abortedMidStream":true}}}`
  followed by `data: [DONE]`, and closes the response. (HTTP status stays `200` because headers already flushed; the in-band SSE error event is the signal.)
- **Authoritative usage vs fallback:** If any SSE `data:` JSON chunk contains `usage` (`prompt_tokens`, `completion_tokens`), `recordUsage` records it (`estimated: false`, falling back per-field if a field is omitted). If the stream ends (`[DONE]` or EOF) without `usage`, `recordUsage` records `(estimatedPromptTokens, estimatedCompletionTokens, estimated: true)` — guaranteeing streaming runs never record `$0` when tokens were processed.
- **Client disconnect / upstream mid-stream fault:** If the client closes the connection early, abort `upstreamAbortController` and record partial estimated usage (`estimated: true`) so clients cannot dodge budget accounting by dropping the socket. If upstream fails/times out mid-stream after headers flush, record partial estimated usage, emit an SSE error event (`code: "UPSTREAM_UNAVAILABLE"`) + `data: [DONE]`, and close.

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
| `BUDGET_EXCEEDED` | **402** | Run spend plus estimate over `maxUsdPerRun` (fails fast without OpenAI SDK `429` auto-retry loops) | `X-Governor-Block-Reason`, `details.spentUsd`, `limitUsd` |
| `RATE_LIMIT_EXCEEDED` | **429** | More than `maxCallsPerMinute` in 60 s | `X-Governor-Block-Reason`, `Retry-After` (integer seconds ≥ 1) |
| `LOOP_DETECTED` | **429** | Same turn hash `loopThreshold` times in a row | `X-Governor-Block-Reason`, `details.repeatCount`, `promptHash` (first 12 hex chars) |
| `UPSTREAM_UNAVAILABLE` | **502** | Upstream timeout, network error, `3xx` redirect, or `5xx` | `X-Governor-Block-Reason`, `details.upstreamStatus` if known |
| `GOVERNOR_ERROR` | **503** | Internal governor fault under `fail_closed` | `X-Governor-Block-Reason` |
| `INVALID_REQUEST` / `INVALID_RUN_ID` | **400** | Malformed JSON, missing `messages`, or invalid `X-Run-Id` | Standard OpenAI error JSON |
| `UNSUPPORTED_PROVIDER` | **400** | Invalid `X-Upstream-Provider` or `sk-ant-*` key | Standard OpenAI error JSON |
| `MISSING_API_KEY` | **401** | Live mode with neither `Authorization` nor matching server key (`ollama` excepted) | Standard OpenAI error JSON |
| `NOT_FOUND` / `METHOD_NOT_ALLOWED` | **404** / **405** | Unsupported route or HTTP method | Standard OpenAI error JSON |
| `PAYLOAD_TOO_LARGE` | **413** | Request body exceeds `MAX_BODY_BYTES` (1 MB) | Standard OpenAI error JSON |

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
| `UPSTREAM_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta/openai` | Default env-only upstream base URL (validated against SSRF rules; custom non-default URLs keep `/v1/*` pinned to that URL) |
| `UPSTREAM_API_KEY` | unset | Optional server-managed key (env-only, see §9.5; never cross-injected into another provider when key prefix conflicts) |
| `AUTO_ROUTE_PROVIDERS` | `true` | Auto-route `/v1/*` by key prefix and model hints when using built-in provider URLs |
| `<PROVIDER>_UPSTREAM_BASE_URL` | built-in defaults | Optional env-only URL overrides for `GEMINI`, `OPENAI`, `GROQ`, `OPENROUTER`, or `OLLAMA` (`http://localhost:11434/v1`) |
| `<PROVIDER>_UPSTREAM_API_KEY` | unset | Optional per-provider server key fallback (`GEMINI`, `OPENAI`, `GROQ`, `OPENROUTER`) |
| `MOCK_UPSTREAM` | `false` locally and in `render.yaml` | Route all upstream traffic to the built-in mock (set `true` for a mock-only proxy) |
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
- The hub keeps the last `MAX_STORED_EVENTS = 500` events in a ring buffer and supports `Last-Event-ID` replay on reconnect.
- A heartbeat comment (`: ping`) is sent every 15 s. At most `MAX_SSE_CLIENTS = 50` concurrent SSE clients; extra connections get `503`.

### 6.3 UI (single file, no build)
- **Active runs table:** run ID, status, calls, tokens, USD spent, and a **budget progress bar** (green below 70%, amber 70 to 90%, red above 90%).
- **Totals:** cumulative tokens and USD across runs.
- **Blocked calls feed:** timestamp, run, code, and the exact reason.
- **Config panel:** read-only display of the live config, with a "reloaded" flash on change.
- **"Simulate Agent Run / Runaway Loop" panel:** three buttons: *Normal run*, *Budget-exceeded run*, *Loop-detected block*. Each triggers the server-side demo scenario even when no live API key is configured; results appear live in the tables above.
- **XSS safety:** all dynamic fields (`runId`, `code`, `reason`, `model`) must be inserted via `textContent` / DOM properties — never `innerHTML`.
- Theme: dark/light via `prefers-color-scheme`. Must work with JavaScript `EventSource` reconnects.

### 6.4 Demo simulator
- Runs **server-side** against the built-in mock upstream, regardless of `UPSTREAM_BASE_URL` or whether an API key is configured, so visitors need **no API key** and spend nothing.
- Uses real proxy code paths (calls its own `/v1/chat/completions`), so the dashboard shows genuine governor decisions.
- Run IDs are generated as `demo-<scenario>-<8hex>`. Demo scenarios use a fixed small per-run budget registered in an internal server-only `demoOverrides` map (bounded, cleared on finish/eviction, and never exposed or settable via public HTTP headers).
- Scenarios: `normal` (several calls, completes under budget), `budget` (calls with large mock completions until a 402), `loop` (identical prompt repeated until `LOOP_DETECTED`).
- Abuse limits: max 3 concurrent demo runs, 1 new demo per IP per 5 s (`MAX_DEMO_IP_ENTRIES = 500` bounded map with TTL pruning), each demo capped at 25 calls. When `DEMO_ENABLED=false`, `POST /api/demo/run` returns `403 DEMO_DISABLED`.

### 6.5 Mock upstream
Deterministic OpenAI-compatible server: `POST /v1/chat/completions` (streaming and non-streaming), `GET /v1/models`. Token counts derive from request content (e.g. `ceil(chars/4)` for prompt) and from an optional `X-Mock-Completion-Tokens` header or `mock_completion_tokens` body field, so tests can assert **exact** expected costs. Supports injecting latency, 5xx errors, and omitting the usage chunk for fallback testing.

---

## 7. Security, Secret Hygiene, and SSRF Rules

### 7.1 Secret and log hygiene
- **Never log, store, or emit** `Authorization`, `Proxy-Authorization`, `X-Api-Key`, `x-goog-api-key`, `Cookie`/`Set-Cookie`, API keys, query `?key=` params, or full request/prompt bodies.
- Server logs contain only `runId`, `model`, token counts, cost, decision, status, and latency.
- Incoming `Authorization` is forwarded only to the validated upstream and is stripped from all stored logs, telemetry events, `/api/state` snapshots, error bodies, `X-Governor-*` headers, and UI payloads.
- If server-managed `UPSTREAM_API_KEY` is used, any occurrence of that secret is scrubbed before emitting diagnostic messages or logs.
- Dashboard endpoints expose no secrets; `governor.config.json` holds pricing and limits only.

### 7.2 Upstream SSRF prevention
- `UPSTREAM_BASE_URL` and `<PROVIDER>_UPSTREAM_BASE_URL` may **only** be set via environment variable (never via `governor.config.json`, request headers, or query params); `X-Upstream-Provider` and `/<provider>/v1/*` only select from the built-in allowlist (`gemini`, `openai`, `groq`, `openrouter`, `ollama`).
- Validated at startup (when `MOCK_UPSTREAM !== "true"`) and prior to upstream requests:
  - Must parse as a valid `URL` with no embedded `username`/`password`, query string, or fragment.
  - Scheme must be `https:`; `http:` is permitted **only** for explicit loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) for local dev/testing.
  - Reject cloud metadata hosts (`metadata.google.internal`, `metadata.goog`) and private/link-local/unspecified IP ranges (`0.0.0.0/8`, `10.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`, `fe80::/10`, and `127.0.0.0/8`/`::1` when reached via non-loopback hostnames).
  - For non-loopback hostnames, resolve A/AAAA records via `node:dns/promises` (`dns.lookup(..., { all: true })`) and reject if any resolved address falls into those restricted ranges (blocking DNS-rebinding/internal probing).
  - Upstream `fetch` calls enforce `redirect: "manual"`; any `3xx` redirect is aborted and mapped to `502 UPSTREAM_UNAVAILABLE` so redirects cannot pivot to metadata endpoints or leak credentials.

---

## 8. Memory Bounds (512 MB Budget)

| Structure | Constant / Cap | Eviction |
|---|---|---|
| Telemetry event ring buffer | `MAX_STORED_EVENTS = 500` | Overwrite oldest |
| Blocked-calls ring buffer | `MAX_BLOCKED_EVENTS = 200` | Overwrite oldest |
| Tracked runs | `MAX_STORED_RUNS = 200` | Evict idle (> 1 h) first, then LRU |
| Per-run rate-limit timestamps | `maxCallsPerMinute + 1` | Drop timestamps older than 60 s |
| Per-run loop hash history | `loopThreshold` entries | Shift oldest |
| Request body | `MAX_BODY_BYTES = 1_048_576` (1 MB) | `413 PAYLOAD_TOO_LARGE` |
| SSE parser line buffer | `MAX_SSE_LINE_BYTES = 1_048_576` (1 MB) | Abort stream (`502`) |
| SSE clients | `MAX_SSE_CLIENTS = 50` | `503` beyond cap |
| Demo IP throttle map | `MAX_DEMO_IP_ENTRIES = 500` | Prune expired (> 60 s), evict oldest |
| Demo concurrency | 3 concurrent runs | Reject extras with `429` |

Eviction runs on a single `setInterval` (in `src/server/`, unref'd), which calls into the pure governor (`governor.evictIdle(nowMs)`). The eval script also records `process.memoryUsage().rss` after a stress run and asserts it stays well below the cap.

---

## 9. Engineering Tradeoffs

### 9.1 Hot-path proxy latency overhead
A proxy adds a hop to every LLM call. LLM latency is typically hundreds of ms to seconds, so the budget is **< 5 ms p95 added overhead** (measured against calling the mock upstream directly).
- **Decisions:** all governor work is synchronous in-memory per call (Map lookups, tail-only turn extraction + one SHA-256 over a short normalized string); no disk or network I/O on the hot path; the request JSON is parsed once; the non-streaming response body is forwarded as-is; streaming chunks are written through immediately and parsed on the side.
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
- **Done when:** all governor tests pass and a static check confirms **no forbidden imports** (`node:http`, `node:https`, `node:net`, `node:dns`, `node:fs`, `node:child_process`, `node:timers`, `fetch`) under `src/governor/`.
- **Test cases (non-exhaustive):** exact integer micro-USD cost for known token counts (including float-tricky values like `100 * 0.14`); unknown-model fallback; limit at exactly N calls and N+1; window slide releases a call after 60 s; loop blocks on the Nth identical turn (including trailing `tool_calls` + `tool` error turns with varying `tool_call_id`s), passes genuine multi-step progress (varying tool arguments or user queries), and resets on a different turn; whitespace-normalized prompts hash identically; `fail_open` vs `fail_closed` on injected fault; config swap preserves ledgers; eviction caps (`MAX_STORED_RUNS = 200`, `MAX_STORED_EVENTS = 500`).

### Milestone 3: `feat/proxy-and-dashboard`
- Proxy (streaming and non-streaming), error contract, `X-Governor-*` diagnostic headers, run-ID resolution, SSRF startup/redirect validation
- Event hub, `/api/events`, `/api/state`, dashboard UI (with XSS-safe rendering), mock upstream, demo simulator
- **Integration tests** against the mock upstream: allow path with diagnostic headers; 402/429 with correct codes, `X-Governor-Block-Reason`, `Retry-After`, and no upstream call; OpenAI `stream_options.include_usage` injection; streaming pass-through byte fidelity (including split-chunk JSON); mid-stream abort (`BUDGET_EXCEEDED` SSE error + `[DONE]`); usage-chunk reconciliation; deterministic fallback estimate when usage is absent (never `$0`); upstream 5xx / 3xx redirect maps to `UPSTREAM_UNAVAILABLE`; client-disconnect aborts upstream and bills partial estimate; `Authorization` / API keys never appear in logs, events, or UI state; SSRF validator blocks metadata/private IPs and invalid schemes.
- **Done when:** the demo's three scenarios produce the expected dashboard events with no API key.

### Milestone 4: `feat/evals-and-docs`
- `npm run eval` (`scripts/eval.js`): deterministic, seeded, mock upstream only, exits non-zero on any failed gate.
- Final `README.md`: quick start, `OPENAI_BASE_URL` usage, config reference, error codes, deploy-to-Render steps, tradeoffs summary.

**Eval gates**

| # | Metric | Method | Gate |
|---|---|---|---|
| E1 | **Proxy overhead latency** | N = 2,000 sequential and concurrent non-streaming calls, proxy vs direct-to-mock, mock latency fixed | p95 added latency **< 5 ms** (report p50/p95/p99) |
| E2 | **Cost accuracy** | Scripted runs with known mock token counts; compare ledger to hand-computed micro-USD | **Exact match** (0 µUSD difference) for usage-reported calls; documented ±tolerance for estimated streams |
| E3 | **Budget enforcement** | Scripted runaway agent with growing completions | Run stops with `402`; final spend ≤ limit plus one call's worth; no upstream call after block |
| E4 | **Loop enforcement** | Scripted agent repeating one prompt (and tool-error loop with varying `tool_call_id`s) | Blocked exactly on the `loopThreshold`-th identical turn; multi-step progress passes |
| E5 | **Rate-limit enforcement** | Burst of `maxCallsPerMinute + k` calls | Exactly `k` calls get `429` |
| E6 | **Isolation** | Interleaved runs | One run's block never affects another |
| E7 | **Memory bound** | 10,000 distinct run IDs plus 50,000 events | RSS stays below an asserted ceiling (e.g. 200 MB); structures stay at their caps |
| E8 | **Streaming fidelity** | Compare client-received bytes vs mock output | Identical (with `stream_options.include_usage: true`), except the intentional mid-stream abort event |

---

## 11. Acceptance Criteria (v1 complete)

1. `OPENAI_BASE_URL=http://localhost:3000/v1` is the only change an OpenAI-SDK agent needs.
2. All five enforcement/fault paths (`BUDGET_EXCEEDED`, `RATE_LIMIT_EXCEEDED`, `LOOP_DETECTED`, `UPSTREAM_UNAVAILABLE`, `GOVERNOR_ERROR`) return the documented status, OpenAI error JSON envelope, `error.code`, and `X-Governor-*` diagnostic headers.
3. `npm test` and `npm run eval` pass with **zero** third-party packages installed.
4. The dashboard shows live runs, spend, budget bars, and block reasons, and the demo panel works with no API key.
5. Editing `governor.config.json` changes limits without a restart.
6. The deployed Render free-tier instance responds on `/healthz` and runs the demo at $0.

---

## 12. Open Questions for Review

1. **Model IDs and pricing:** `gemini-3.5-flash-lite`, `gemini-3.8-flash`, and `gemini-4-hydrogen` use placeholder prices in `governor.config.json`. Supply real prices before any live non-mock billing enforcement.
2. **Pre-flight budget check:** confirmed as `spentMicroUsd + inFlightMicroUsd + estimatedInputMicroUsd > limitMicroUsd` (does not pre-reserve `max_tokens` output so generous `max_tokens` doesn't falsely block short turns; mid-stream cancellation guards output). Let me know if you prefer strict `max_tokens` reservation instead.
3. **Render default:** `render.yaml` sets `MOCK_UPSTREAM="false"` (and `UPSTREAM_API_KEY` unset) so the deployed proxy supports live BYOK multi-provider forwarding while `/api/demo/run` still runs at `$0` against the internal mock. Flip `MOCK_UPSTREAM=true` in Render's Environment tab if you want a mock-only deployment.
