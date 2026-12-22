# RORA — Router of Routers Architecture

> ⚠️ **Pre-Alpha (v0.1.0-pre-alpha)** — Experimental architecture & core stub. Not yet tested in production.
>
> ⚠️ **ARCHITECTURE.md and this README are a specification (blueprint), not an implementation.** Only the L0 deterministic funnel, `/health`, `/v1/plan` dry-run planner, core contracts and modular Docker profiles exist as runnable code. Everything else described below (Fast/Slow Path engines, semantic router, memory providers, admin API, evolution/radar workers, CLI bootstrap) is a planned target, not shipped code.

RORA is a self-hosted AI Control Plane: a single OpenAI-compatible endpoint that orchestrates inference routers, agentic harnesses, MCP tool gateways, unified memory layers, and self-evolution workers behind one deterministic routing funnel.

## Implementation Status

| Component | State |
| --- | --- |
| `GET /health` | ✅ Ready |
| `POST /v1/plan` (dry-run planner) | ✅ Ready |
| L0 deterministic classifier (`src/core/2-planner/classifier.ts`) | ✅ Ready |
| ExecutionPlan Zod schema (`src/core/2-planner/schema.ts`) | ✅ Ready |
| Core contracts (`src/core/contracts/index.ts`) | ✅ Ready (interfaces only) |
| Director (Auto-HITL Supervisor) stub (`src/core/5-verification/director.ts`) | 🚧 Stub |
| Obsidian memory adapter (`src/adapters/memory/obsidian.ts`) | ✅ Ready |
| CI workflow (`.github/workflows/ci.yml`) | ✅ Ready |
| Async worker stub (`src/worker.ts`) | 🚧 Stub / Planned |
| `POST /v1/chat/completions`, `POST /v1/responses` | 🚧 Stub / Planned |
| `WS /live` (streaming audio/multimodal) | 🚧 Stub / Planned |
| `/admin/*` (HITL approval, Shadow Eval dashboard, radar upgrades, quota overrides) | 🚧 Stub / Planned |
| L1 decisional model (LightGBM/XGBoost + ONNX MiniLM/ModernBERT) | 🚧 Stub / Planned |
| L2 LLM decomposition & DAG planner | 🚧 Stub / Planned |
| Fast Path / Slow Path execution engines | 🚧 Stub / Planned |
| `src/evolution/` (memory write-back, dataset flywheel, prompt evolution) | 🚧 Stub / Planned |
| `src/radar/` (scout, auditor, benchmarker, promoter, canary, rollback-watchdog) | 🚧 Stub / Planned |
| CLI bootstrap (`rora init`, `rora up`, `rora doctor`) | 🚧 Stub / Planned |

## Orchestrated OSS Projects

RORA does not reimplement commodity infrastructure. It orchestrates replaceable OSS projects (Strangler Fig pattern). Exact repositories are pinned in `config/stack-registry.yaml`.

| Layer | Project | Repository | License |
| --- | --- | --- | --- |
| Semantic Router | vLLM Semantic Router | `vllm-project/semantic-router` | Apache-2.0 |
| Harness Router | HarnessRouter | `harnessrouter/harnessrouter` | Apache-2.0 |
| Director (Auto-HITL) | `davidondrej/cloudroom` | Apache-2.0 |
| MCP Gateway | Bifrost | `maximhq/bifrost` | Apache-2.0 |
| Memory & Second Brain | Graphiti | `zepai/graphiti` | MIT |
| Memory & Second Brain | OpenViking (L0/L1/L2) | `openviking/openviking` | Apache-2.0 |
| Memory & Second Brain | Honcho (Plastic Labs) | Plastic Labs Honcho | MIT |
| Memory & Second Brain | Obsidian vault (local) | local vault, read-only + Inbox write | — |
| Ingestion & Reranking | Docling | `docling-project/docling-serve` | Apache-2.0 / MIT |
| Ingestion & Reranking | TEI BGE-Reranker | `huggingface/text-embeddings-inference` | Apache-2.0 |
| Local Inference | Ollama | `ollama/ollama` | MIT |
| Local Inference / Multi-LoRA | vLLM | `vllm-project/vllm` | Apache-2.0 |
| Observability | Phoenix | `Arize-ai/phoenix` | Elastic License 2.0 (monitored by radar) |

Monitored candidates (tracked by `radar/`, not deployed): `metrum-ai/router`, `ruvnet/metaharness`, `ulab-uiuc/LLMRouter`, `agentgateway/agentgateway`.

## Fast Path vs Slow Path

| | Fast Path (System 1) | Slow Path (System 2) |
| --- | --- | --- |
| Overhead budget | < 20–50 ms | 300–800 ms + execution |
| Trigger | L0/L1 confidence ≥ 0.75, simple query | ambiguous (L1 conf < 0.75), coding/harness, DAG decomposition |
| Skips | Decomposer, GraphRAG, Reranker, blocking Verifier | — |
| Streaming | direct SSE passthrough | immediate SSE status events to cut perceived latency |
| Memory | exact cache hit only | parallel memory fan-out (Obsidian `:ro` + Inbox `/:rw`, OpenViking L0/L1/L2, Honcho, Graphiti) |
| Verification | none blocking | deterministic verifier for code/JSON, async semantic for text, cascade recovery, HITL gate |

Resilience guarantees: timeout budgets (150–250 ms) with `Promise.allSettled` + circuit-breaker; zero CPU-bound work in the Bun event loop (sidecar containers, Bun Workers or BullMQ); HTTP keep-alive connection pooling to providers and microservices; speculative prefetching (L0 reads a light profile while L1 classifies); immediate `AbortSignal` propagation downstream; per-session version pinning to preserve prompt caching; hard kill-switch per request (`max_steps`, `max_wall_time_ms`, `max_cost_usd`); idempotency and request coalescing on Redis.

## Docker Profiles

| Profile | Services |
| --- | --- |
| `core` | control-plane, redis, phoenix |
| `routers` | semantic-router, harness-router |
| `mcp` | bifrost |
| `memory` (optional self-hosted) | openviking, graphiti, honcho (commented) |
| `rag` | docling, tei-reranker |
| `local` | ollama, vllm-lora |
| `worker` | rora-worker (`bun run src/worker.ts`) |

## Quick Start

```sh
# 1. Install dependencies (requires Bun >= 1)
bun install

# 2. Run the control plane locally
bun run dev            # or: bun run start

# 3. Bring up the core profile
docker compose --profile core up -d

# 4. Probe it
curl http://localhost:4000/health

curl -s -X POST http://localhost:4000/v1/plan \
  -H 'Content-Type: application/json' \
  -H 'X-ControlPlane-Explain: true' \
  -d '{"prompt": "summarize the quarterly report", "app_id": "chat"}'

# Worker (evolution + radar stubs)
docker compose --profile worker up -d rora-worker
```

## Roadmap

1. **Phase 1 — Pre-Alpha core (this release):** deterministic L0 funnel, `/health`, `/v1/plan` dry-run planner, contracts, modular Docker profiles, documentation blueprint.
2. **Phase 2 — Alpha:** Fast Path execution engine with SSE passthrough, Redis-backed idempotency/coalescing, L1 ONNX classifier in RAM, admin API (HITL approval), Phoenix tracing end-to-end.
3. **Phase 3 — Beta:** Slow Path full pipeline (GraphRAG + reranker + MCP filtering + verifier cascade), evolution workers on BullMQ, radar GitOps promotion with canary rollout and rollback-watchdog, CLI bootstrap (`rora init` / `up` / `doctor`).

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full technical specification and [CONTRIBUTING.md](./CONTRIBUTING.md) for adapter and eval contribution rules.