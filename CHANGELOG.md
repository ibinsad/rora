## [0.9.4] - 2027-01-02

### Added
- `/v1/telemetry` `upstream`: connect/TTFB/pre-TTFT percentiles per hashed target and model, stream mode and prompt band; p99 is flagged indicative under 1000 samples.
- `shadow_failover` routing block (hot reload, off by default): counts hypothetical stage timeouts and false positives without changing dispatch, quota, breaker or sticky state.
- Context Cliff Guard (#18): optional `context_limits` routing map (physical model id to tokens). When the estimated prompt, tools and client `max_tokens` exceed the selected model's limit, the request gets `400 context_length_exceeded` before quota admission or any upstream call; fallbacks that cannot fit are dropped. Identical cached responses are still served.
- RPM/TPM pacing (#35): optional `pacing` routing block (`window_ms`, `max_wait_ms`, `limits` keyed by `provider` or `provider/model`; hot reload, off by default). Requests queue FIFO per limit before T1, quota and dispatch. With `X-Rora-Overflow-Policy: reject`, or when the wait cannot fit, they get `429 pacing_rejected` / `pacing_timeout` with `Retry-After`; an estimate above the whole TPM limit gets `400 pacing_request_too_large`. Client abort and the background kill switch leave no slot behind.
- Per-session loop breaker (#2): optional `session_breaker` routing block (`threshold` >= 3, `window_ms`; off by default). When a transcript ends with the same tool cycle (calls, arguments and results, up to four cycles per repetition) repeated at least `threshold` times, that app-scoped `X-Rora-Session-Id` gets `429 session_loop_detected` for one window. Resent requests add no evidence. `/v1/telemetry` adds aggregate `session_breaker` counters while enabled.

### Known limitations
- The token estimate uses `cl100k_base` and is within ±10% of `tiktoken` reference counts only. Against a local Qwen model it ranged from -25% (code) to +92% (Japanese), so do not enable `context_limits` for Qwen until a model-family tokenizer is available.
- Per-message framing and non-text parts are approximated; server-side default `max_tokens` is not reserved.
- Pacing state is in memory and per process. TPM uses the same estimate as above; it is corrected with reported usage for non-streaming responses and for streams that send a usage event within a single chunk.
- The loop breaker only sees tool cycles present in the transcript: repeated plain-text answers and clients that do not send `X-Rora-Session-Id` are not covered.

## [0.9.3] - 2027-01-02

### Added
- Record a bounded routing decision receipt in chat traces, distinguishing selection, first attempt and final target. Plan peek does not create inference traces.
- Opt-in read-only Prometheus text surface at `GET /metrics` (`RORA_PROMETHEUS=1`), rendered from existing in-process counters with allowlisted low-cardinality labels.
- Bounded background kill switch via `POST /admin/kill-switch` (pause/resume background class only).
- `X-Rora-Overflow-Policy: reject` narrows saturation handling to rejection; unknown or ambiguous values fail before dispatch.
- Chaos and fault-injection coverage for stream stalls, malformed frames, truncated EOF and abort races, plus `evals/chaos-resilience.ts` breaker and drain probes.
- `docs/ROADMAP.md`: v0.9.4 candidates (deferred P1, Fast Failover Deterministico, P2) with evidence gates.

### Fixed
- Honor the `privacy: "local_only"` chat field as well as `local_only: true`, matching plan preview.
- Enforce published chat profile restrictions even when `RORA_UNIFIED_RESOLVER` is off. A missing required capability returns `503 no_compatible_target` without dispatch; the flag only gates additional preview fields.

## [0.9.2] - 2027-01-01

### Added
- Optional bounded T1 queue and shared profile resolver for chat and plan peek.
- Profiles `rora:local`, `rora:fast` and `rora:verifyhq`.
- Opt-in SQLite admission quota with HTTP 429 on exhaustion and read-only snapshots.
- Opt-in inference counters separate client requests from upstream attempts.
- Runner primitives for stale budget reservation cleanup.

### Fixed
- Normalize observed Responses usage for JSON and SSE.

## [0.9.1] - 2026-12-31

### Added
- CLI `--version`/`-v` prints the package version.
- `rora init` and `rora connect` agent snippets now default to model `rora:auto` instead of the legacy alias `rora-auto`.
- `rora doctor` reports real per-file statuses (`ok` / `missing` / `corrupt`) for the four required configs instead of an empty list.

### Changed
- Version bumped to `0.9.1`; `GET /health` reports the package version.

### Fixed
- `BifrostAdapter.listTools`: real `AbortSignal.timeout(200)` combined with the caller signal on `fetch`; `{}` and `{"tools":"invalid"}` upstream bodies yield an empty tool list instead of a `TypeError`.
- `ModelInventory.poll`: OmniRoute `200` with `{}` (no `data`/`models` array) preserves the previous cache with a warning; `{"data":[]}` clears the cache normally.
- OpenAI-compat engine non-stream chat: upstream body `{}` without a valid `choices` array returns `502` instead of a fake `200`.

## [0.9.0] - 2026-12-30

### Added
- Local runner: policy-gated bounded jobs (`rora run`, `rora job resume`, `rora status`, `rora explain`), pure peek `POST /v1/plan`, audit bundle + privacy receipt on every terminal state, presets (`fix-tests`, `refactor-safe`, `audit-readonly`).
- Telemetry: read-only `GET /v1/telemetry` (gpu, providers, routing, costs) with bounded live counters; local peer/Host guards on telemetry, detailed plan, admin, `/` and `/ui`.
- Separate authenticated dashboard (`rora dashboard`, 127.0.0.1:4010): one-shot bootstrap secret with Windows ACL verification, RAM sessions, CSRF + exact Host/Origin on mutations, telemetry proxy, jobs list, SHA-256-verified bundle reader, persisted abort.
- Version bumped to `0.9.0`; README status and scope updated.

## [0.5.0] - 2026-12-27

### Added
- `ToolRegistry` (B1): stream-aware `tool_call_id` registry with TTL/LRU, atomic batch publication for JSON+SSE, ID validation, cancel/error/truncation traces and telemetry. Invalid IDs, duplicates at `[DONE]`, and EOF on a first incomplete event never publish.
- Anti-replay (B2): deterministic `registry.reserve(...)` validates the whole tool batch without `await`, binds receipts to the causal prefix (model + resolved history via `canonicalCacheKey` digest), keeps `phase: "pending"` entries immune to TTL/LRU until `finish("resolved"|"retry")`, and answers replays with `400 {code:"tool_call_replay", trace_id}`. Untracked tools stay fail-open (`tool_call_untracked_fail_open`), 503/504/502 release the receipt.
- Cache isolation (B3): canonical generation keys — reordered JSON keys are still HIT, array order is preserved, every generation parameter changes the exact key, SSE and tool requests are always `BYPASS` and never served from cache.
- Gateway overhead benchmark (B4): `bench/gateway.ts` isolated harness running the real `src/server.ts` gateway against a deterministic local mock upstream — warm-up excluded, 50 non-stream MISS + 50 SSE multi-chunk BYPASS, upstream_calls_measured == 100, P95 per path and aggregate < 15 ms, RSS max < 100 MB. Observed: nonstream P95 0.68 ms, SSE P95 0.61 ms, aggregate P95 0.65 ms, RSS peak 63.29 MB.
- Release notes `docs/v0.5-release.md`, version bumped to `0.5.0`, README status and health-endpoint contract updated.

## [0.3.0] - 2026-12-23

### Added
- Step 1: direct OpenAI-compatible cloud routing (`openai/`, `openrouter/`, `deepseek/`, `groq/`, `gemini/`, `rora-cloud`) with privacy hard-guard, opt-in failover, local API-key forwarding and dynamic `GET /v1/models`.
- Step 2: native Anthropic `POST /v1/messages` (JSON, SSE, tools) and `rora connect claude-code` (`ANTHROPIC_BASE_URL`).
- Step 3: reversible PII unmasking (`RORA_PRIVACY_UNMASK`) and atomic ParamAutoTuner persistence with exact `variantId` tracking.

## [0.2.2] - 2026-12-23

### Fixed
- P0 end-to-end fixes: real `rora-auto`/`rora-fast`/`rora-slow` translation, privacy redaction 1:1 on phones/credentials/content arrays, context-aware cache with bypass on tools, full passthrough of `tools`/`tool_calls`/SSE/`max_completion_tokens`, live ParamAutoTuner injection and 8 new integration tests (151/151 green).

## [0.2.1] - 2026-12-22

### Added
- Zero-config setup: `bun run setup` with `--yes`, `--detailed`, `--restore`, auto-discovery of 6 local runners, hardware sizing and `.loras/` discovery.
- `bun run up` launcher: loopback-only `127.0.0.1` bind, auto-port fallback, `--self-test`, `--open`, Docker profiles.
- Client profiles via `bun run connect` for 10 agents/IDEs.
- Zero-build Web dashboard `GET /ui` with Live Playground, P50/P95 KPIs, HITL queue and the LLM Param Tuning & LoRA Flywheel card.
- Live `ParamAutoTuner` on `/v1/chat/completions` (`X-Rora-Variant`), `/admin/tuning*` API and QLoRA Flywheel planner.
- Full verification: 143 tests passing, evals and E2E smoke green.

## [0.2.0] - 2026-12-22

### Added
- OTLP observability adapter and trace ring buffer
- OpenAI compatibility `/v1/models` and `/v1/responses`
- Live E2E smoke suite and `verify:all` script
- Auto-HITL supervisor, admin API and gateway auth/budget
- L1 classifier, semantic cache, session pinning and cascade verifier
- Evolution and radar engines plus `rora` CLI