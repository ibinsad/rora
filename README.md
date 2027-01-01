# RORA — Self-hosted AI Control Plane (Alpha)

Self-hosted, local-first OpenAI-compatible AI gateway for coding agents and LLMs. One command sets everything up, requests are routed Fast/Slow, PII and secrets are redacted, a semantic cache absorbs repeats, and inference parameters plus LoRA adapters are auto-tuned.

**Status:** v0.9.0 — Bun + TypeScript, tests passing.

## Why Put RORA in Your AI Stack?

RORA coordinates multiple routers, local runners and cloud models behind a single interface, picking the fastest, cheapest or most private path per request. It gives you **one OpenAI-compatible endpoint at `http://127.0.0.1:4000/v1`** in front of your local runners (Ollama, LM Studio, Seppia, Strata, Basalt, vLLM), with automatic model discovery, adapter tracking in `.loras/`, and dynamic `/v1/models` lookup.

### Value for You

- **Local Runner Auto-Discovery** — detects Ollama, LM Studio, Seppia, Strata, Basalt, vLLM, estimates default models on CPU/RAM and tracks adapters in `.loras/`.
- **Real Alias & Fast/Slow Routing** — `rora-auto`, `rora-fast` and `rora-slow` translated to real models (`OLLAMA_MODEL` / `RORA_SLOW_MODEL`), keeping any explicit model intact; exposes `X-Rora-Model` and `X-Rora-Variant` with `X-ControlPlane-Explain: true`.
- **Coding-Agent Ready** — full passthrough of `tools`, `tool_choice`, `tool_calls`, `role:"tool"`, `role:"developer"`, `max_completion_tokens`, response format, multimodal arrays, SSE streaming and `AbortSignal`.
- **Privacy Redaction & Context-Aware Cache** — end-to-end PII unmasking across history and text blocks before upstream; cache indexed by model + temperature + conversation with automatic bypass on `tools`. Reversible client-side unmasking restores original values (`RORA_PRIVACY_UNMASK=false`).
- **Direct OpenAI-Compatible Cloud Routing** — forward straight to providers (`openai/`, `openrouter/`, `deepseek/`, `groq/`, `gemini/`, `rora-cloud`) with a privacy hard-guard (PII never leaves for cloud), opt-in failover (`RORA_CLOUD_FALLBACK=true`), local API-key forwarding and dynamic `/v1/models`.
- **Native Anthropic Endpoint** — `POST /v1/messages` (JSON, streaming SSE, `tool_use`/`tool_result`) plus `bun run connect claude-code` exporting `ANTHROPIC_BASE_URL`.
- **Automatic ParamAutoTuner Persistence** — tuner state written via temp file + rename; outcomes tracked by exact `variantId` so concurrent promotions/rollbacks never misattribute latency.
- **Built-In Web Dashboard (`/ui`) & Live Param Tuning** — live Playground, P50/P95 metrics, Director HITL queue, Quick Connect and `ParamAutoTuner` champion/challenger applied live to requests (with rollback and QLoRA flywheel planner).

## Current Scope & Roadmap

- **Runtime LoRA loading** — `.loras/` detected and tracked in `model-profiles.yaml` and `src/core/3-router/config-snapshot.ts`; clean checkout works without local profile file.
- **Effort tiers** — reasoning effort levels `none | low | medium | high | xhigh | max`; tier router maps principal/pinned/downgrade decisions accordingly.
- **Free-tier hedging** — budget reservation in **`microusd`** with fail-safe terminal states `BLOCKED (uncertain_outcome)`, `BUDGET_EXHAUSTED`, `TIMEOUT`, `ABORTED`; no blind retries.
- **Non-stream cascade validated against JSON Schema** — verifier-cascade tests pass deterministically.
- **Hot-reload LKG** — last-known-good generation swap for the verified pair (routingHash || profilesHash); identical generation = idempotent no-op; slow reload can never replace newer snapshot.
- **Roadmap (v0.9.1)** — extensible custom profiles via YAML + hot-reload LKG; currently experimental.

## Optional HTTP controls (v0.9.2)

All four switches default to off. Set `RORA_T1_QUEUE_ENABLED=true` for bounded FIFO admission and `RORA_UNIFIED_RESOLVER=true` for shared routing decisions. Profile availability depends on target eligibility.

- `RORA_QUOTA_GUARD_ENABLED=true`: set both `RORA_QUOTA_DAILY_MICROUSD` and `RORA_QUOTA_WEEKLY_MICROUSD` (nonnegative integers, default 0, fail closed). `RORA_QUOTA_DB` defaults to `rora-quota.sqlite` in the working directory; server `--db PATH` overrides it. The global UTC ledger reserves a fixed `RORA_QUOTA_REQUEST_MICROUSD` (positive integer, default 1) before first dispatch. Retries share the reservation. Success consumes it; failure or stream cancellation releases it. Cache hits without dispatch are free. This is an admission tariff, not metered provider billing. A hard crash can leave reservations until window rollover.
- Exhaustion returns `429 quota_guard_blocked`. `POST /v1/plan?peek=true` reports the reason without reserving. Local `GET /v1/telemetry` exposes `quota` when enabled.
- `RORA_INFERENCE_METRICS=true`: telemetry adds `inferences`. Chat, Responses and Messages count once per client request; actual dispatches count separately, including retries. Plans do not increment inference counters.

## Known Limitations (v0.9.0)

- The `tool_call_id` registry is in-memory only: entries lost on restart and subject to TTL/LRU eviction once settled.
- Untracked tool results are fail-open with structured `tool_call_untracked_fail_open` trace.
- No durable exactly-once guarantee on ambiguous upstream outcomes (timeout/mid-flight drop): receipt released for retry.
- Pending IDs pinned without expiry can only be drained by upstream timeout; stuck upstream may hold registry slots until wall-time timeout fires.
- **What RORA is not**: not a SaaS multi-tenant proxy, not a full OS replacement, does not require external DBs, and does not substitute for host-level sandbox when absent on the target machine.

## Quick Start & Verification

```bash
git clone https://github.com/ibinsad/rora.git
cd rora
bun install
bun run setup -- --yes          # full guided config (Fast/Slow models, LLM params, security, LoRA)
bun run up -- --self-test --open   # zero-config launch, self-test, interactive UI
```

- Full guided config: `bun run setup -- --detailed`
- Restore previous config backup: `bun run setup -- --restore`
- Dashboard & Playground at `http://127.0.0.1:4000/ui` (auto-falls back to first free port, e.g. `4001`).
- Local environment check: `bun run doctor`

```bash
# 1. Clean checkout + frozen deps
bun install --frozen-lockfile

# 2. Full test suite
bun test              # expects 603/603 PASS (0 fail, 0 skipped) on Windows and Linux ubuntu-latest

# 3. Read-only environment check
rora doctor
```

## Connect Your Agent or IDE

```bash
bun run connect <agent> [--url <url>] [--model <model>] [--key <key>]
```

Supported clients: `cursor`, `hermes`, `open-webui`, `opencode`, `continue`, `roo-code`, `cline`, `aider`, `codex`, `claude-code`.

## What Works Today

- **Local Runner Auto-Discovery** — detects Ollama, LM Studio, Seppia, Strata, Basalt, vLLM, estimates default models on CPU/RAM and detects adapters in `.loras/`.
- **Real Alias & Fast/Slow Routing** — `rora-auto`, `rora-fast` and `rora-slow` translated to real models (`OLLAMA_MODEL` / `RORA_SLOW_MODEL`); exposes `X-Rora-Model` and `X-Rora-Variant` with `X-ControlPlane-Explain: true`.
- **Coding-Agent Ready** (`/v1/chat/completions` & `/v1/responses`): full passthrough of tools/call/tool_choice/response_format/multimodal content arrays, SSE streaming and `AbortSignal`.
- **End-to-End Privacy Redaction & Context-Aware Cache** — reversible client-side PII unmasking.
- **Direct OpenAI-Compatible Cloud Routing** — forward straight to provider with privacy hard-guard, opt-in failover, local API-key forwarding and dynamic `/v1/models`.
- **Zero-config setup** — `bun run setup` with `--yes`, `--detailed`, `--restore`, auto-discovery of 6 local runners, hardware sizing and `.loras/` detection.
- **Live E2E Smoke Suite** — `bun run scripts/smoke-e2e.ts` green; `verify:all` script covers typecheck + tests + gates.

## Docker Compose (optional)

```bash
bun run up -- --docker --profile core
bun run up -- --docker --profile worker
bun run up -- --docker --profile mcp
bun run up -- --docker --profile routers
```

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md)
- [docs/v0.5-release.md](./docs/v0.5-release.md)
- [CHANGELOG.md](./CHANGELOG.md)
- [CONTRIBUTING.md](./CONTRIBUTING.md)

---

## Release Notes (v0.9.0)

Release notes: https://github.com/ibinsad/rora/releases/tag/v0.9.0
