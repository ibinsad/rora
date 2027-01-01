# RORA — Local-first AI gateway and deterministic runner

Route coding agents to a local GPU, a free model or a paid provider without changing client APIs. RORA is a self-hosted **Bun + TypeScript** gateway that checks privacy, capacity and cost before dispatch. Its [runner](src/runner) applies execution policies, tracks budgets and verifies results. The controls are deterministic; model output is not.

**Need to keep a prompt on the machine?** Set `local_only: true`. If no eligible local backend is available, RORA rejects the request rather than sending it to the cloud. A free model is still remote.

[Quick start](#quick-start) · [Routing profiles](#routing-profiles) · [Release notes](CHANGELOG.md) · [Architecture](ARCHITECTURE.md)

## Quick start

Use [Bun](https://bun.sh/) (see [.bun-version](.bun-version)) and a running local backend such as LM Studio or Ollama. From the repository root:

```sh
bun install --frozen-lockfile
bun run setup -- --detailed
bun run dev
```

Choose a local backend during setup. Use the gateway address printed at startup; the examples below assume the default port. In another terminal, **inspect a route without running inference**:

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

## What changed in v0.9.2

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

## Routers, backends and providers

**Internal routing.** T0 is the principal model, T1 the local GPU, T2 free cloud and T3 the low-cost / pay-as-you-go tier. Tier and billing are distinct: T0 is not a synonym for paid. Request effort, sticky affinity, EWMA scoring and VRAM/KV estimates inform routing. Eligible streaming requests may hedge across free T2 targets only when duplication is permitted.

| Integration | How RORA uses it |
| --- | --- |
| LM Studio, Ollama and compatible local servers | Serve Chat Completions through the local adapter. Prefer numeric loopback (`127.0.0.1` or `[::1]`). |
| OpenRouter | The profile resolver classifies configured model IDs ending in `:free` as T2. Provider-side `allow_fallbacks: false` is a separate policy, not automatically injected by RORA. |
| OpenAI, DeepSeek, Groq and Gemini | Configurable cloud fallbacks through [OpenAI-compatible Chat Completions](src/adapters/routers/cloud.ts). |
| Anthropic-compatible clients | Messages is an inbound translation layer, not a native Anthropic cloud adapter. |
| OmniRoute | Optional model inventory via `/v1/models` when `OMNIROUTE_URL` is configured. Discovery alone does not enable inference routing. |

**Privacy boundary.** The [loopback guard](src/core/0-gateway/resilience.ts) also accepts `localhost`. Use numeric addresses and a trusted backend that performs inference locally: a loopback proxy can itself forward traffic. `local_only` governs inference dispatch, not every network operation on the host.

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

All four switches default to **off**. Set them in the gateway process before startup.

| Switch | Effect when set to `true` |
| --- | --- |
| `RORA_T1_QUEUE_ENABLED` | Bound and serialize waiting work for the local GPU. |
| `RORA_UNIFIED_RESOLVER` | Share profile resolution between chat and `POST /v1/plan?peek=true`. |
| `RORA_QUOTA_GUARD_ENABLED` | Enforce daily and weekly UTC caps using atomic SQLite WAL reservations. |
| `RORA_INFERENCE_METRICS` | Expose `LiveCounters` under `inferences` at `GET /v1/telemetry`. |

**Quota Guard.** Configure both `RORA_QUOTA_DAILY_MICROUSD` and `RORA_QUOTA_WEEKLY_MICROUSD`. Both default to zero, so enabling the guard without limits blocks admission. A zero cap acts as a stop switch. Exhaustion returns `429 quota_guard_blocked`. Separately, upstream 429 responses can trigger per-engine cooldown based on `Retry-After`; execution budgets limit cost and wall time.

The global ledger reserves `RORA_QUOTA_REQUEST_MICROUSD` (default `1`) once before dispatch. Retries share it. Success consumes it; failure or cancellation releases it. Cache hits without dispatch cost no units. This is a fixed admission charge, **not provider billing**. A crash can strand reservations until rollover. `RORA_QUOTA_DB` selects the database; `--db` takes precedence.

**Telemetry.** One client request may cause multiple upstream attempts. Counters separate the two, including retries, without counting translated requests twice. Plans do not increment inference counts. Local telemetry includes a read-only `quota` snapshot when enabled. Start the separate authenticated loopback dashboard with `bun run src/cli/index.ts dashboard` (default port `4010`).

## Measured on v0.9.2

[Release CI](https://github.com/ibinsad/rora/actions/runs/53138535689): **653 passed, 0 failed**. The isolated local run at `6f8eb96` used LM Studio with a resident model and `local_only`. Startup to HTTP health was **538 ms**; sampled gateway RSS was **70.7 MiB**.

| Probe | Direct | Through RORA |
| --- | ---: | ---: |
| B1 · short completion | 423 ms | 442 ms |
| B2 · first non-empty streamed text | 415 ms | 399 ms |
| B3 · four concurrent requests | 1,936 ms | 1,663 ms · **4/4 valid, zero 503s** |
| B4 · read-only plan | — | 0.525 ms |

B1/B2 are medians of six alternating pairs after warm-up. B3 is one batch per path; B4 used 30 previews. These are observations from one machine, not a speedup claim or a latency guarantee.

## Architectural inspirations and comparisons

These are design parallels, not claims of code reuse or required dependencies.

- **OpenRouter** gives clients a common model namespace. RORA adds intent profiles and distinguishes free capacity from frontier selection.
- **LiteLLM, Portkey and Bifrost** illustrate gateway patterns for protocol translation, fallback, budgets and centralized telemetry. RORA keeps the local admission ledger in SQLite.
- **RouteLLM** frames routing as a choice based on request difficulty. RORA uses effort signals and explicit eligibility rules rather than requiring a learned router.
- **OmniRoute** illustrates resilient multi-provider coordination. Its inventory integration is optional; the local gateway runs without it.

The practical difference is where the decision happens: a Bun process on the host can protect a single GPU with a FIFO, enforce a local-only route and reserve quota without a separate database service or a model-serving framework.

## Verification and limits

Run `bun run typecheck` and `bun test` for the core checks, or `bun run verify:all` for the full verification pipeline.

The tool-call registry is in memory. Restart or eviction can lose entries; untracked results fail open with a trace. Ambiguous upstream failures do not provide durable exactly-once execution. RORA is not a host sandbox.

[Contributing](CONTRIBUTING.md) · [License](LICENSE)
