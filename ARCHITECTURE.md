# RORA Architecture — v0.9.0

> ⚠️ **Status: blueprint + shipped core.** This document is the authoritative *blueprint* of the Router of Routers Architecture. Implemented as of v0.9.0: gateway HTTP surface (`/health`, `/v1/plan`, `/v1/chat/completions`, `/v1/telemetry`, `/admin/*`, `/ui`), planner + router core (`src/core/2-planner`, `3-router`), local runner orchestration (`src/runner/`), audit bundle + privacy receipt, separate authenticated dashboard (`src/dashboard/`) and CLI bootstrap (`src/cli/`). Hexagonal adapters, evolution/radar workers, `/v1/responses` and `WS /live` remain planned targets (see README "Implementation Status").

Technical specification of the Router of Routers Architecture (RORA), a self-hosted AI Control Plane. This document is the authoritative blueprint; `config/stack-registry.yaml`, `docker-compose.yml` and this file must stay in sync with the repository list below.

## 1. Vision and Guiding Principle

RORA is a self-hosted AI Control Plane exposing a single OpenAI-compatible endpoint. It orchestrates:

- **Inference routers and models**: vLLM Semantic Router, Ollama, vLLM Multi-LoRA, cloud providers.
- **Agentic harness routers**: HarnessRouter for Codex, Claude Code, OpenCode, Aider, Computer Use + Harness Memory Protocol.
- **MCP gateway**: Bifrost for dynamic tool filtering.
- **Unified memory / Second Brain layers**: Obsidian (local vault), OpenViking L0/L1/L2, Honcho, Graphiti.
- **AI self-evolution** (`src/evolution/`) and **infrastructure self-evolution** (`radar/` with sandboxed benchmarks and GitOps PRs).

Hexagonal architecture: strict separation between `src/core/` (pure logic + `contracts/`) and `src/adapters/` (replaceable connectors). RORA does not reimplement commodity infrastructure; it orchestrates OSS projects (Apache 2.0 / MIT) that remain replaceable over time (Strangler Fig pattern).

### 1.1 Official GitHub repositories

These exact repositories are used in `config/stack-registry.yaml`, `docker-compose.yml` and this document:

| Role | Repository | License |
| --- | --- | --- |
| Semantic Router | `vllm-project/semantic-router` | Apache-2.0 |
| Harness Router | `harnessrouter/harnessrouter` (alternative: `davidondrej/cloudroom`, native Hermes support + Director pattern) | Apache-2.0 |
| Director (Auto-HITL) | `davidondrej/cloudroom` | Apache-2.0 |
| MCP Gateway | `maximhq/bifrost` (monitored alternative: `agentgateway/agentgateway`) | Apache-2.0 |
| Memory — Graphiti | `zepai/graphiti` | MIT |
| Memory — OpenViking | `openviking/openviking` | Apache-2.0 |
| Memory — Honcho | Plastic Labs Honcho | MIT |
| Memory — Obsidian | local vault (read-only + Inbox write) | — |
| Ingestion — Docling | `docling-project/docling-serve` | Apache-2.0 / MIT |
| Reranking — TEI BGE-Reranker | `huggingface/text-embeddings-inference` | Apache-2.0 |
| Local inference | `ollama/ollama` | MIT |
| Multi-LoRA inference | `vllm-project/vllm` | Apache-2.0 |
| Observability | `Arize-ai/phoenix` | Elastic License 2.0 (monitored by radar) |

Monitored candidates tracked by `radar/`: `metrum-ai/router`, `ruvnet/metaharness`, `ulab-uiuc/LLMRouter`.

## 2. API and Admin Endpoints (`src/server.ts` & `src/admin-api/`)

Operational in v0.9.0:

- `GET /health` — liveness probe, returns `{ status, service, version }`.
- `POST /v1/plan` — dry-run of the planner; supports header `X-ControlPlane-Explain: true` to include per-dimension decision traces; `X-Rora-Plan-Peak: true` for pure peek (no state mutation).
- `POST /v1/chat/completions` — OpenAI-compatible chat endpoint backed by Fast/Slow Path engines (sticky router, EWMA, hedging, cascade, VRAM guard).
- `GET /v1/telemetry` — read-only in-memory aggregates (gpu, providers, routing, costs) behind local peer/Host guard.
- `/admin/*` (in `src/admin-api/`): HITL approval, Shadow Eval dashboard, radar upgrade approval, quota overrides, tuning & flywheel.
- `GET /` and `GET /ui` — embedded control-plane UI behind local guard.

Planned (not yet implemented):

- `POST /v1/responses` — Responses API surface.
- `WS /live` — streaming audio/multimodal channel.

## 3. Performance: Fast Path vs Slow Path + L0/L1/L2 Funnel

### The funnel

| Tier | Latency budget | Mechanism |
| --- | --- | --- |
| L0 Deterministic | < 1 ms | linear regex without backtracking (RE2) / Aho-Corasick and heuristics: exact cache hit, PII/secrets detection, `/code` and `@vault` commands, attachments, prompt length |
| L1 Local decisional model | 2–15 ms | decision tree (LightGBM/XGBoost) over metadata (remaining budget, turn index, recent provider latency, stack traces) + in-RAM ONNX classifier (MiniLM/ModernBERT) |
| L2 Decisional LLM | 150–400 ms | only on the ambiguous 10–15% of requests (L1 confidence < 0.75) or DAG decomposition |

### Fast Path (System 1, < 20–50 ms overhead)

Skips Decomposer, GraphRAG, Reranker and blocking Verifier; direct SSE passthrough to the provider stream.

### Slow Path (System 2, 300–800 ms + execution)

Parallel memory fan-out, GraphRAG + cross-encoder reranker, MCP tool filtering, Harness/Topology selection, Verifier + Cascade recovery. Emits immediate SSE status events to cut perceived latency while the pipeline runs.

### Resilience guarantees (anti-bottleneck)

- Timeout budgets (150–250 ms) with `Promise.allSettled` + circuit-breaker.
- Zero CPU-bound work in the Bun event loop: sidecar containers, Bun Workers or BullMQ.
- Connection pooling (HTTP keep-alive) toward providers and microservices.
- Speculative prefetching: L0 starts reading a light profile while L1 classifies.
- Immediate `AbortSignal` propagation to all downstream processes.
- Per-session version pinning to preserve prompt caching in multi-turn chats.
- Hard kill-switch per request: `max_steps`, `max_wall_time_ms`, `max_cost_usd`.
- Idempotency and request coalescing on Redis.

## 4. The 13 Routing Dimensions (`ExecutionPlan`)

The `ExecutionPlan` (Zod schema in `src/core/2-planner/schema.ts`) carries all routing decisions:

| # | Dimension | Stage / field |
| --- | --- | --- |
| 1 | Auth, virtual keys, grants & daily budgets | `0-gateway` |
| 2 | Semantic cache at ingress | `1-ingress` (`cache_hit`) |
| 3 | Privacy & data sensitivity (PII redaction or `local_only: true`) | `1-ingress` (`privacy`) |
| 4 | Modality & ingestion (complex PDFs → Docling/Vision, simple → fast parser, audio → local STT vs `/live`) | `1-ingress` (`modality`) |
| 5 | Query transformation & decomposition (passthrough, rewrite, DAG) | `2-planner` (`decomposition`) |
| 6 | Memory routing (Obsidian `:ro` + `Inbox/:rw`, OpenViking L0/L1/L2, Honcho, Graphiti) | `3-context` (`memory`) |
| 7 | GraphRAG, cross-encoder reranker (TEI/BGE-Reranker) & context compression | `3-context` (`rag`) |
| 8 | In-context learning (1–3 few-shot examples + procedural memory from harness trajectories) | `3-context` (`icl`) |
| 9 | Tool & MCP routing (filter to 3–5 tools via Bifrost) | `3-context` (`mcp_tools`) |
| 10 | Prompt formatting & caching (XML/MD/JSON, anti lost-in-the-middle, static prefixes first) | `3-context` (`prompt_formatting`) |
| 11 | Topology & reasoning budget (single-shot, pipeline, map-reduce, best-of-N, critic-refiner; `reasoning_effort`, decoding/constrained decoding) | `4-execution` (`topology`, `reasoning_budget`) |
| 12 | Model / Multi-LoRA / Harness + sandbox routing (none, ephemeral Docker, local, headless browser) | `4-execution` (`target`, `sandbox`) |
| 13 | Verifier, cascade recovery & HITL gate (deterministic for code/JSON vs async semantic for text; escalation to frontier with output+error; pause on Redis `session-store` for human confirmation) | `5-verification` (`verifier`) |

## 5. Self-Evolution (Workers on Redis/BullMQ) and Quality

### `src/evolution/`

- Memory write-back, including successful harness trajectories.
- Dataset flywheel (ICL / LoRA).
- Prompt evolution: `pattern-extractor` + crossover, `sanitizer` against prompt injection, `shadow-bandit` Champion vs Challenger.

### `src/radar/`

- `scout`: discovers candidate OSS projects and models.
- `auditor`: license and security audit.
- `benchmarker`: ephemeral isolated sandbox without secrets/vault + draft adapter generation via harness + benchmark on `evals/golden-dataset.jsonl`.
- `promoter`: GitOps PR; auto-merge only for safe minor patches.
- `model-catalog-sync`: regenerates `config/models.generated.json`.
- Canary rollout (5% → 25% → 100%) and `rollback-watchdog` with atomic restore from `config/snapshots/`.

### `evals/`

- `golden-dataset.jsonl` — golden routing cases.
- `routing-bench.ts` — routing accuracy benchmark.
- `prompt-regression.ts` — prompt regression suite.
- `chaos-resilience.ts` — fault injection.

## 6. Bootstrap CLI (Implemented subset)

- `rora doctor` — layer diagnostics and Obsidian permission checks (implemented).
- `rora status`, `rora explain`, `rora run`, `rora job resume`, `rora dashboard` — implemented (runner, explainability, bounded jobs, authenticated dashboard).
- `rora init`, `rora up` — planned (hardware detection + Docker profile bootstrap).

Intentional security limits: installing Docker/GPU drivers, entering external API keys, and confirming local paths (`OBSIDIAN_VAULT_PATH`, `WORKSPACES_PATH`) remain manual operator actions.

## Flow Diagrams (textual)

### Request funnel

```
client ──► 0-gateway (auth, virtual key, budget)
        ──► 1-ingress  L0: cache hit? PII? /code? @vault? attachments? length?
              │  confidence ≥ 0.75 and simple
              ▼
        Fast Path ──► SSE passthrough ──► provider stream ──► client
              │  ambiguous (conf < 0.75) or complex
              ▼
        L1 local model (2–15 ms) ──► still ambiguous? ──► L2 LLM (150–400 ms)
              │
              ▼
        Slow Path: memory fan-out ∥ GraphRAG+rerank ∥ MCP filter ∥ topology
              │  immediate SSE status events while pipeline runs
              ▼
        5-verification: deterministic verifier → cascade recovery → HITL gate
```

### Director (Auto-HITL Supervisor)

The Director decides whether a step pauses for human confirmation, driven by learned lessons (`config/director-lessons.yaml`) and the mode in `config/verifiers.yaml` (`off` | `learning` | `autonomous`, `min_confidence_autonomous: 0.85`). Stub implementation: `src/core/5-verification/director.ts` (`LocalDirectorSupervisor`); the worker logs the sweep loop (`DIRECTOR_MODE`). Reference implementation upstream: `davidondrej/cloudroom`.

### Hexagonal layering

```
src/core/contracts/   ← pure interfaces (MemoryProvider, ExecutionEngine, Verifier, QueuePublisher)
src/core/0-gateway … 5-verification ← pure routing logic + Zod schemas
src/adapters/*         ← replaceable connectors (routers, memory, tools, observability)
src/server.ts          ← HTTP surface only; no business logic
```

Current implementation directories map onto the target layers as: `2-planner` → planner (dimension 5) + L0 ingress heuristics; `3-router` → routing/model selection; `4-telemetry` → observability adapters; `5-executor` → execution engines. The remaining target layers (`0-gateway`, `1-ingress`, `3-context`, `4-execution`, `5-verification`, `adapters/*`, `evolution/`, `radar/`, `admin-api/`, `cli/`, `config/snapshots/`) exist as scaffold directories.

### Strangler Fig replacement loop (radar)

```
scout → auditor → benchmarker (sandbox, golden dataset) → promoter (GitOps PR)
   → canary 5% → 25% → 100% → rollback-watchdog (atomic restore from config/snapshots/)
```