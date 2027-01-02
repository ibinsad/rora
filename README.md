# RORA

**One endpoint for coding agents. Decide where a prompt may go before choosing a model.**

[![Version](https://img.shields.io/badge/version-v0.9.2-2854c5)](https://github.com/ibinsad/rora/releases/tag/v0.9.2) [![Bun](https://img.shields.io/badge/Bun-1.4.0-171717)](.bun-version) [![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](tsconfig.json) [![CI](https://github.com/ibinsad/rora/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ibinsad/rora/actions/workflows/ci.yml) [![License](https://img.shields.io/badge/license-Apache--2.0-536878)](LICENSE)

[Quick start](#quick-start) · [Request path](#request-path) · [Integrations](#integrations) · [Profiles](#routing-profiles) · [Controls](#admission-and-observability) · [Benchmarks](#benchmarks) · [Design references](#design-references) · [Verification](#verification-and-limits)

## Why RORA

RORA is a local-first, privacy-hardened AI routing gateway and deterministic runner built with Bun and TypeScript. Keep private code on a workstation, let a second request wait for a busy GPU, or route eligible work to a free or paid provider. The client can keep the same API. The policy determines which targets are allowed.

> **Local is a boundary, not a price.** Send `local_only: true` to fail closed rather than fall back to cloud inference. Prefer a trusted backend on numeric loopback. The [URL guard](src/core/0-gateway/resilience.ts) also accepts `localhost`. A local proxy can forward traffic itself; this is not a host-wide network sandbox.

## Quick start

Use [Bun](https://bun.sh/) (see [.bun-version](.bun-version)) and a running local backend such as LM Studio or Ollama. From the repository root:

```sh
bun install --frozen-lockfile
bun run src/cli/index.ts init
bun run setup -- --detailed
bun run dev
```

`rora init` previews configuration; `--write` opts into writing it. Choose a local backend during setup. With the gateway running, use `rora status` for health and `rora doctor` for diagnostics. From a checkout, replace `rora` with `bun run src/cli/index.ts`.

Use the gateway address printed at startup; the examples below assume the default port. In another terminal, **inspect a route without running inference**:

```sh
curl -sS 'http://127.0.0.1:4000/v1/plan?peek=true' \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"Explain a binary search","local_only":true}'
```

Then send a local chat request:

```sh
curl -sS http://127.0.0.1:4000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"rora-fast","local_only":true,"messages":[{"role":"user","content":"Explain binary search in two sentences."}]}'
```

Use `GET /health` to check the version and `GET /v1/models` to inspect model IDs. A read-only plan is a snapshot, not a reservation: the gateway checks capacity again at dispatch.

## Request path

| Stage | Decision | Implementation |
| --- | --- | --- |
| 1 · Plan | Classify effort and enforce privacy before considering cost. | [Gateway](src/server.ts) |
| 2 · Select | Filter by profile, readiness and capabilities. Sticky routing favors continuity; VRAM and KV-cache estimates constrain local choices. | [Tier router](src/core/3-router/tier-router.ts) · [GPU guard](src/core/3-router/gpu-guard.ts) |
| 3 · Admit | Check capacity and reserve quota before dispatch. Peek performs read-only checks without claiming a slot or charging quota. | [T1 queue](src/core/3-router/t1-concurrency.ts) · [Quota Guard](src/core/quota/quota-guard.ts) |
| 4 · Dispatch | Eligible free T2 streams can race when duplication is permitted. A cancelled losing hedge is censored, not scored as a failure. | [Hedging](src/core/3-router/hedge.ts) · [EWMA](src/core/3-router/ewma-scorer.ts) |
| 5 · Observe | Count requests separately from upstream attempts. | [LiveCounters](src/core/4-telemetry/live-counters.ts) |

**For jobs that must survive a restart**, the [runner](src/runner) maintains a durable journal. A monotonically increasing fencing token prevents a stale worker from committing changes after another worker acquires the job. The [store](src/runner/store.ts) tracks spent and reserved amounts in integer micro-USD. These deterministic controls do not make model output deterministic or guarantee exactly-once upstream execution.

### New in v0.9.2

On a single GPU, a second request can arrive while the first is still generating. The optional **bounded T1 FIFO** lets it wait instead of immediately returning `503 local_only_t1_busy`. A full queue or an expired wait can still reject work. The queue never grants permission to use a remote model.

The release also adds three profiles, shared resolution for chat and plan previews, atomic admission quotas, separate client and upstream counters, and cleanup primitives for stale runner budget reservations.

### Protocol coverage

The [3 × 3 test matrix](tests/commit11-protocol-matrix.test.ts) checks three client APIs against three behaviors: JSON responses, SSE streaming and routing headers. It does not imply nine native provider adapters.

| Client API | POST endpoint |
| --- | --- |
| OpenAI Chat Completions | `/v1/chat/completions` |
| OpenAI Responses | `/v1/responses` |
| Anthropic Messages | `/v1/messages` |

Responses translation normalizes observed `usage` in JSON and SSE. A translated stream can finish at `[DONE]`; a client cancellation is not a successful completion. Missing upstream usage is not proof of zero cost.

## Integrations

The table distinguishes a callable backend from a client protocol, a model inventory and a tool gateway. A model listed by another router is not necessarily a native RORA provider.

| Category | Router, provider or backend | Support in v0.9.2 |
| --- | --- | --- |
| Internal routing | RORA | T0 principal, T1 local GPU, T2 free cloud, T3 low-cost / pay-as-you-go. T0 describes a role, not a price. |
| Local inference | LM Studio | [Loaded model inventory](src/core/3-router/model-inventory.ts) and local OpenAI-compatible inference. |
| Local inference | Ollama | [Local engine](src/adapters/routers/ollama.ts) using the OpenAI-compatible endpoint. |
| Local inference | Other compatible servers | The [adapter](src/adapters/routers/openai-compat.ts) requires Chat Completions compatibility. Use numeric loopback for local traffic. |
| External router | vLLM Semantic Router | [Optional inference engine](src/adapters/routers/semantic-router.ts) configured via `SEMANTIC_ROUTER_URL`. |
| Aggregator | OpenRouter | Configured `:free` IDs are classified as free. Provider-side `allow_fallbacks: false` is not automatically injected. |
| Aggregator | OmniRoute | Opt-in `/v1/models` polling via `OMNIROUTE_URL`. Inventory discovery alone does not enable dispatch. |
| Tool gateway | Bifrost | Optional slow-path [MCP tool filtering](src/adapters/tools/bifrost.ts) via `BIFROST_URL`, not a chat provider. |
| Direct cloud | OpenAI, DeepSeek, Groq, Google Gemini | [Named cloud targets](src/adapters/routers/cloud.ts) use OpenAI-compatible Chat Completions, not four separate native protocols. |
| Client compatibility | Anthropic Messages | [Inbound translation](src/adapters/anthropic-translate.ts), not direct Anthropic dispatch. |
| Discovery only | xAI, Hugging Face | [Setup](src/cli/setup.ts) recognizes xAI configuration. The [LoRA scanner](src/core/3-router/lora-scanner.ts) searches Hugging Face for adapters. Neither is a named cloud completion target. |

## Routing profiles

Use a profile as the request's `model` to express intent. The [selector](src/core/3-router/profile-selector.ts) filters eligible targets; publishing an ID does not guarantee a matching model is configured or ready.

| Profile | Selection rule |
| --- | --- |
| `rora:auto` | Prefer local, free, then included capacity. Paid use requires explicit admission. |
| `rora:local` | Require local billing and force `local_only`. |
| `rora:fast` | Local or zero-cost free cloud. Not a privacy guarantee. |
| `rora:code` | Require both tool support and JSON Schema support. |
| `rora:autofrontier` | Principal T0 only; no downgrade. |
| `rora:autofrontiergpu` | Local GPU T1 only; force `local_only`. |
| `rora:autofrontierfree` | Free T2 only, with a zero cost cap. |
| `rora:verify` | Exclude the writer's family using the required `X-Rora-Exclude-Family` header. |
| `rora:verifyhq` | Paid targets only. |

The three published legacy aliases are `rora-auto`, `rora-fast` and `rora-slow`. They retain tier-router semantics. In particular, `rora-fast` selects T1, while `rora:fast` can use free cloud. These IDs are distinct from the fast/slow generation presets created by setup.

## Admission and observability

These switches default to **off**. Set them in the gateway process before startup.

| Switch | Effect when set to `true` |
| --- | --- |
| `RORA_T1_QUEUE_ENABLED` | Bound and serialize waiting work for the local GPU. |
| `RORA_UNIFIED_RESOLVER` | Expose resolved routing details on `POST /v1/plan?peek=true`. Chat enforces published profile restrictions regardless of this flag. |
| `RORA_QUOTA_GUARD_ENABLED` | Enforce daily and weekly UTC caps using atomic SQLite WAL reservations. |
| `RORA_INFERENCE_METRICS` | Expose `LiveCounters` under `inferences` at `GET /v1/telemetry`. |
| `RORA_CLOUD_FALLBACK` | Permit configured cloud fallback on eligible non-private requests. Not a global ban on explicit cloud routes when off. |
| `RORA_AUTH_REQUIRED` | Require gateway authentication. Separate from dashboard authentication. |

**Quota Guard.** Configure both `RORA_QUOTA_DAILY_MICROUSD` and `RORA_QUOTA_WEEKLY_MICROUSD`. Both default to zero, so enabling the guard without limits blocks admission. A zero cap acts as a stop switch. Exhaustion returns `429 quota_guard_blocked`. Separately, upstream 429 responses can trigger per-engine cooldown based on `Retry-After`; execution budgets limit cost and wall time.

The global ledger reserves `RORA_QUOTA_REQUEST_MICROUSD` (default `1`) once before dispatch. Retries share it. Success consumes it; failure or cancellation releases it. Cache hits without dispatch cost no units. This is a fixed admission charge, **not provider billing**. A crash can strand reservations until rollover. `RORA_QUOTA_DB` selects the database; `--db` takes precedence.

**Telemetry.** One client request may cause multiple upstream attempts. Counters separate the two, including retries, without counting translated requests twice. Plans do not increment inference counts. Local telemetry includes a read-only `quota` snapshot when enabled. Start the separate authenticated loopback dashboard with `bun run src/cli/index.ts dashboard` (default port `4010`).

## Benchmarks

[Release CI](https://github.com/ibinsad/rora/actions/runs/53138535689): **653/653 passed, 0 failed**. The isolated local run at `6f8eb96` used LM Studio with a resident model and `local_only`. Startup to HTTP health was **538 ms**; peak sampled gateway RSS was **70.72 MiB** (25 ms sampling).

| Probe | Direct | Through RORA |
| --- | ---: | ---: |
| Mock · controls off | Baseline | +0.421 ms |
| Mock · controls on | Baseline | +1.873 ms |
| B1 · short completion | 423 ms | 442 ms |
| B2 · first non-empty streamed text | 415 ms | 399 ms |
| B3 · four concurrent requests | 1,936 ms | 1,663 ms · **4/4 valid, zero 503s** |
| B4 · read-only plan | — | 0.525 ms |

Mock overhead is median HTTP latency through RORA minus the direct mock median. The four controls toggled together were queueing, unified resolution, quotas and inference metrics. This does not isolate the cost of any one control.

B1/B2 are medians of six alternating pairs after warm-up. B3 is one batch per path; B4 used 30 previews. These are observations from one machine, not a speedup claim or a latency guarantee.

## Design references

The [architecture blueprint](ARCHITECTURE.md) names components and candidates. The comparisons below explain design ideas, not a claim that RORA copied code or that every project influenced its history.

| Project | Architectural idea | How RORA applies or compares with it |
| --- | --- | --- |
| OpenRouter | One model namespace across providers | Profiles express intent independently of a provider ID; free and frontier selection are distinct. |
| OmniRoute | Multi-provider coordination | Optional discovery feeds an inventory; RORA retains its own admission policy. |
| vLLM Semantic Router | Delegate model selection to a routing engine | RORA can call a semantic router while retaining local privacy checks. |
| Bifrost | Centralize access to tools | The slow path narrows the available tool set before inference. |
| LiteLLM | Common API and fallback policy | RORA translates client requests and limits fallback by privacy and budget. |
| Portkey | Observe traffic at the gateway | Counters distinguish client requests from upstream attempts. |
| RouteLLM | Match model choice to request difficulty | Effort and eligibility rules guide tier selection without requiring a learned router. |
| HarnessRouter / Cloudroom | Harness selection and human oversight | Blueprint references for agent orchestration, not shipped inference adapters. |
| AgentGateway | Alternative tool gateway | Monitored alternative in the blueprint; the implemented tool filter uses Bifrost. |
| `metrum-ai/router`, `ruvnet/metaharness`, `ulab-uiuc/LLMRouter` | Routing and harness research | Listed for evaluation only. No adopted mechanism is attributed to these projects. |

> **What makes RORA different?** A single Bun gateway can reject a remote route, queue work for one GPU and reserve quota in SQLite before sending the prompt. No separate quota service or embedded inference framework is required. The runner adds a durable job budget when a task spans multiple requests.

## Verification and limits

Run `bun run typecheck` and `bun test` for the core checks, or `bun run verify:all` for the full verification pipeline.

The tool-call registry is in memory. Restart or eviction can lose entries; untracked results fail open with a trace. Ambiguous upstream failures do not provide durable exactly-once execution. RORA is not a host sandbox.

[Architecture](ARCHITECTURE.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [License](LICENSE)
