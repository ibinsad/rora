# RORA

Self-hosted, local-first AI gateway for coding agents and LLMs.

RORA gives you one OpenAI-compatible endpoint at `http://127.0.0.1:4000/v1` in front of your local runners (Ollama, LM Studio, Seppia, Strata, Basalt, vLLM). One command sets everything up, requests are routed Fast/Slow, PII and secrets are redacted, a semantic cache absorbs repeats, a built-in web UI lives at `/ui`, and inference parameters plus LoRA adapters are auto-tuned.

> **Why "RORA"?** Router of Routers Architecture: it coordinates multiple routers, local runners and cloud models behind a single interface, picking the fastest, cheapest or most private path per request.

**Status:** v0.5.0 — Bun + TypeScript, tests passing.

## What's in v0.5.0

- **Stream-aware `tool_call_id` registry:** bounded TTL/LRU registry that reassembles incremental SSE tool calls without buffering the whole stream.
- **Deterministic bounded in-memory anti-replay:** atomic reservations bound to the causal prefix, multi-turn history preserved, HTTP 400 traced on replay/model mismatch.
- **Canonical cache isolation:** reordered JSON keys still HIT, generation parameters stay separate (MISS), SSE and tool-calling requests are always BYPASS.
- **Isolated gateway benchmark:** `bench/gateway.ts` runs the real `src/server.ts` against a deterministic local mock upstream — 50 non-stream MISS + 50 SSE BYPASS, P95 `0.682 ms` / `0.611 ms` (gate < 15 ms), RSS peak `63.29 MB` (gate < 100 MB), `199/199` tests passing.

## Quick Start & Verification

```bash
bun run verify:all          # full test suite + gates
bun run bench/gateway.ts    # isolated gateway overhead benchmark
```

Release notes: [docs/v0.5-release.md](./docs/v0.5-release.md) — history: [CHANGELOG.md](./CHANGELOG.md).

## Quick Start (30 seconds)

```bash
git clone https://github.com/ibinsad/rora.git
cd rora
bun install
bun run setup -- --yes
bun run up -- --self-test --open
```

- Full guided config (Fast/Slow models, LLM params, security, LoRA): `bun run setup -- --detailed`
- Restore previous config backup: `bun run setup -- --restore`
- Dashboard & Playground at `http://127.0.0.1:4000/ui` (auto-falls back to the first free port, e.g. `4001`).

## Connect Your Agent or IDE

```bash
bun run connect cursor          # optional: --url, --model, --json
```

Supported clients: `cursor`, `hermes`, `open-webui`, `opencode`, `continue`, `roo-code`, `cline`, `aider`, `codex`, `claude-code`.

## What Works Today

- **Local Runner Auto-Discovery:** detects Ollama, LM Studio, Seppia, Strata, Basalt, vLLM, estimates default models on CPU/RAM and detects adapters in `.loras/`.
- **Real Alias & Fast/Slow Routing:** `rora-auto`, `rora-fast` and `rora-slow` are translated to real models (`OLLAMA_MODEL` / `RORA_SLOW_MODEL`), keeping any explicit model intact; exposes `X-Rora-Model` and `X-Rora-Variant` with `X-ControlPlane-Explain: true`.
- **Coding-Agent Ready (`/v1/chat/completions` & `/v1/responses`):** full passthrough of `tools`, `tool_choice`, `tool_calls`, `role: "tool"`, `role: "developer"`, `max_completion_tokens`, `response_format`, multimodal `content` arrays, SSE streaming and `AbortSignal`.
- **End-to-End Privacy Redaction & Context-Aware Cache:** redacts email, phone numbers, `password:`/`token=`/`secret=` and API keys across the entire history and text blocks of arrays before upstream; cache is indexed on model + temperature + full conversation with automatic bypass on `tools`. Reversible client-side PII unmasking restores the original values on the JSON response (opt out with `RORA_PRIVACY_UNMASK=false`).
- **Direct OpenAI-Compatible Cloud Routing:** `openai/`, `openrouter/`, `deepseek/`, `groq/`, `gemini/` and `rora-cloud` forward straight to the provider with a privacy hard-guard (PII never leaves for cloud), opt-in failover (`RORA_CLOUD_FALLBACK=true`), local API-key forwarding and a dynamic `GET /v1/models`.
- **Native Anthropic Endpoint:** `POST /v1/messages` (JSON, streaming SSE, `tool_use`/`tool_result`) plus `bun run connect claude-code` exporting `ANTHROPIC_BASE_URL`.
- **Atomic ParamAutoTuner Persistence:** tuner state is written via temp file + rename and outcomes are tracked by exact `variantId`, so concurrent promotions/rollbacks never misattribute latency.
- **Built-In Web Dashboard (`/ui`) & Live Param Tuning:** live Playground, P50/P95 metrics, Director HITL queue, Quick Connect and `ParamAutoTuner` champion/challenger applied live to requests (with rollback and QLoRA planner via `/admin/tuning*`).
- **Local-First Security:** loopback-only bind `127.0.0.1` (refuses `0.0.0.0` without auth), `RORA_ADMIN_TOKEN`, optional virtual keys and budgets.

## Current Scope & Roadmap

- **Runtime LoRA loading:** `.loras/` is detected and tracked in `model-profiles.yaml` and `/admin/tuning`, while dynamic loading for individual runners is planned.
- **Status:** young project (v0.5.0), designed for local use and active experimentation on coding agents.

## Known Limitations (v0.5.0)

- The `tool_call_id` registry is in-memory only: entries are lost on restart and subject to TTL expiry / LRU eviction once settled.
- Untracked tool results are fail-open with a structured `tool_call_untracked_fail_open` trace.
- No durable exactly-once guarantee on ambiguous upstream outcomes (timeout/mid-flight drop): the receipt is released for retry.
- Pending IDs pinned without expiry can only be drained by the upstream timeout; a stuck upstream can hold registry slots until the wall-time timeout fires.

## CLI Reference

| Command | Flags |
| --- | --- |
| `bun run setup` | `--yes`, `--detailed`, `--restore`, `--json` |
| `bun run up` | `--self-test`, `--open`, `--docker`, `--profile`, `--no-worker` |
| `bun run connect <agent>` | `--url`, `--model`, `--json` |
| `bun run cli doctor` | — |
| `bun run cli plan "<prompt>"` | — |
| `bun run verify:all` | — |

## API Endpoints

| Endpoint | Method | Description |
| --- | --- | --- |
| `/health` | GET | Health check and version |
| `/ui` | GET | Dashboard and playground |
| `/v1/models` | GET | OpenAI-compatible model list |
| `/v1/plan` | POST | Deterministic L0/L1 planning dry-run |
| `/v1/chat/completions` | POST | OpenAI chat completions (streaming + JSON) |
| `/v1/responses` | POST | OpenAI Responses API |
| `/admin/status` | GET | Director, HITL and breaker status |
| `/admin/traces` | GET | Recent OTLP spans |
| `/admin/hitl` | GET/POST | List or create HITL sessions |
| `/admin/director/mode` | POST | Set director mode (off/learning/autonomous) |
| `/admin/tuning` | GET | Current champion params |
| `/admin/tuning/challenger` | POST | Propose challenger params |
| `/admin/tuning/evaluate` | POST | Evaluate and promote challenger |
| `/admin/tuning/rollback` | POST | Rollback to previous champion |
| `/admin/tuning/flywheel` | GET | QLoRA flywheel plan |

Key headers: `X-ControlPlane-Explain`, `Idempotency-Key`, `X-Rora-Session-Id`, `X-Rora-Variant`.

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