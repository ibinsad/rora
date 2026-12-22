# RORA — Self-Hosted AI Control Plane & Router of Routers

> **v0.2.0** — operational end-to-end control plane: OpenAI-compatible gateway, L0/L1 routing, privacy redaction, semantic cache, Director Auto-HITL supervisor, MCP and memory adapters, 123+ verified tests, live E2E smoke suite.

RORA is a self-hosted AI control plane: one OpenAI-compatible endpoint that routes requests through a deterministic L0/L1 funnel, privacy redaction, semantic cache, model/harness routing, MCP tool filtering, memory adapters and a Director Auto-HITL supervisor. Fast Path (System 1) and Slow Path (System 2) execution engines share the same contracts, with circuit-breakers, cascade verifier recovery, OTLP tracing and live smoke validation.

## Implementation Status

| Component | State |
| --- | --- |
| Gateway auth/budget/idempotency/session pinning | ✅ Operativo |
| Privacy redaction (emails, keys, SSN, bearer tokens) | ✅ Operativo |
| Semantic cache LRU TTL 10min soglia 0.92 | ✅ Operativo |
| L0 deterministic classifier + L1 escalation | ✅ Operativo |
| `/v1/chat/completions` streaming + JSON | ✅ Operativo |
| `/v1/responses` OpenAI Responses API | ✅ Operativo |
| `/v1/models` OpenAI model list | ✅ Operativo |
| `/v1/plan` dry-run planner | ✅ Operativo |
| Director Auto-HITL Supervisor + `/admin/*` | ✅ Operativo |
| Verifier deterministico + cascade recovery | ✅ Operativo |
| Adapters Obsidian/Bifrost/Ollama/SemanticRouter/OTLP | ✅ Operativo |
| Evolution & Radar engines | ✅ Operativo |
| CLI `rora doctor/init/plan` | ✅ Operativo |
| Evals & live E2E smoke suite | ✅ Operativo |
| L2 LLM decomposition & DAG planner | 🚧 Pianificato |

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
| `/admin/hitl` | GET/POST | List or create HITL sessions |
| `/admin/hitl/:id/resolve` | POST | Resolve HITL session |
| `/admin/director/lessons` | GET/POST | List or upsert director lessons |
| `/admin/director/lessons/:id` | PATCH | Update director lesson |
| `/admin/director/mode` | POST | Set director mode (off/learning/autonomous) |
| `/admin/director/sweep` | POST | Run one director sweep |
| `/admin/radar/audit` | GET | Audit stack registry licenses |
| `/admin/traces` | GET | Recent OTLP spans |
| `/admin/snapshots` | GET/POST | Config snapshot list/create |

Supported headers: `X-ControlPlane-Explain`, `Idempotency-Key`, `X-Rora-Session-Id`, `X-Rora-Cache`, `X-Rora-Key`, `Authorization: Bearer <token>`.

## Orchestrated OSS Projects

| Layer | Project | Repository | License |
| --- | --- | --- | --- |
| Semantic Router | vLLM Semantic Router | `vllm-project/semantic-router` | Apache-2.0 |
| Harness Router | HarnessRouter | `harnessrouter/harnessrouter` | Apache-2.0 |
| Director (Auto-HITL) | Cloudroom | `davidondrej/cloudroom` | Apache-2.0 |
| MCP Gateway | Bifrost | `maximhq/bifrost` | Apache-2.0 |
| Memory & Second Brain | Graphiti | `zepai/graphiti` | Apache-2.0 |
| Memory & Second Brain | OpenViking (L0/L1/L2) | `openviking/openviking` | Apache-2.0 |
| Memory & Second Brain | Honcho (Plastic Labs) | `plastic-labs/honcho` | MIT |
| Memory & Second Brain | Obsidian vault (local) | local vault, read-only + Inbox write | — |
| Ingestion & Reranking | Docling | `docling-project/docling-serve` | MIT |
| Ingestion & Reranking | TEI BGE-Reranker | `huggingface/text-embeddings-inference` | MIT |
| Local Inference | Ollama | `ollama/ollama` | MIT |
| Local Inference / Multi-LoRA | vLLM | `vllm-project/vllm` | Apache-2.0 |
| Observability | Phoenix | `Arize-ai/phoenix` | MIT (core) |

Monitored candidates (tracked by `radar/`, not deployed): `metrum-ai/router`, `ruvnet/metaharness`, `ulab-uiuc/LLMRouter`, `agentgateway/agentgateway`.

## Quick Start

```sh
bun install && bun run setup -- --yes && bun run up -- --self-test
bun run setup -- --detailed
bun run up
bun run connect cursor
bun run setup -- --restore
bun run plan "classify this support ticket"
```

```sh
curl -s http://localhost:4000/health
curl -s -X POST http://localhost:4000/v1/plan -H 'Content-Type: application/json' -d '{"prompt":"summarize the quarterly report","app_id":"chat"}'
curl -s -X POST http://localhost:4000/v1/chat/completions -H 'Content-Type: application/json' -d '{"model":"rora-auto","messages":[{"role":"user","content":"hello"}],"stream":false}'
curl -s -X POST http://localhost:4000/v1/responses -H 'Content-Type: application/json' -d '{"model":"rora-auto","input":"hello"}'
```

## Docker Profiles

| Profile | Services |
| --- | --- |
| `core` | control-plane, redis, phoenix |
| `routers` | semantic-router, harness-router |
| `mcp` | bifrost |
| `memory` (optional self-hosted) | graphiti |
| `rag` | docling, tei-reranker |
| `local` | ollama, vllm-lora |
| `worker` | rora-worker |

## Architecture & Docs

- [ARCHITECTURE.md](./ARCHITECTURE.md) — full technical specification.
- [CHANGELOG.md](./CHANGELOG.md) — release history.
- [CONTRIBUTING.md](./CONTRIBUTING.md) — adapter and eval contribution rules.