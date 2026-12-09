# Budget Governor Eval Report

- **Timestamp:** 2026-12-09T09:53:46.479Z
- **Node.js:** v24.12.0 (win32/x64)
- **Overall:** PASS (8/8 gates)

| Gate | Metric | Result | Details |
|---|---|---|---|
| E1 | Proxy overhead latency | PASS | Added p50=1.131ms, p95=1.823ms (seq p95=0.333ms), p99=3.668ms (<5ms gate) |
| E2 | Cost accuracy | PASS | Usage-reported max diff=0 uUSD; fallback diff=0.0% |
| E3 | Budget enforcement | PASS | Stopped at 402; spent=3609 uUSD (limit=2000 + lastCall=1803); upstreamHitsAfterBlock=0 |
| E4 | Loop enforcement | PASS | Prompt=[200,200,429], ToolLoop=[200,200,429], MultiStep=[200,200,200,200] |
| E5 | Rate-limit enforcement | PASS | Burst=20: allowed=15, blocked_429=5 (expected k=5) |
| E6 | Isolation | PASS | e6-bad=[200,402], e6-good=[200,200] |
| E7 | Memory bound | PASS | runs=200/200, events=500/500, blocked=200/200, RSS=92.5MB (heapUsed=11.8MB, <200MB) |
| E8 | Streaming fidelity | PASS | byteExact=true (1242B), midStreamAbortEvent=true |
