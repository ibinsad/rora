# RORA

Self-hosted AI gateway for local and cloud LLMs.

RORA gives you one OpenAI-compatible endpoint at `http://127.0.0.1:4000/v1` in front of your local runners (Ollama, LM Studio, Seppia, Strata, Basalt, vLLM) and cloud providers. One command sets everything up, requests are routed Fast/Slow, PII and secrets are redacted, a semantic cache absorbs repeats, a built-in web UI lives at `/ui`, and inference parameters plus LoRA adapters are auto-tuned.

> **Why "RORA"?** Router of Routers Architecture: it coordinates multiple routers, local runners and cloud models behind a single interface, picking the fastest, cheapest or most private path per request.

**Status:** v0.2.0 — Bun + TypeScript, 143 tests verified.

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

## What's Included

- **Auto-Discovery for 6 Local Runners:** Ollama, LM Studio, Seppia, Strata, Basalt, vLLM + `.loras/` detection (`.safetensors`, `.gguf`, PEFT folders) and CPU/RAM sizing.
- **OpenAI-Compatible Routing:** `/v1/chat/completions` (streaming + JSON), `/v1/responses`, `/v1/models`, `/v1/plan` (dry-run), Fast/Slow path, Verifier + Cascade Recovery.
- **Built-In Web Dashboard (`/ui`):** zero-build, Live Playground, P50/P95 + Fast/Cache savings metrics, Director HITL queue, LLM Param Tuning & LoRA Flywheel card, Quick Connect in one click.
- **Self-Improving Param & LoRA Tuning:** `ParamAutoTuner` champion/challenger with param clamping, automatic rollback and QLoRA Flywheel planner via `/admin/tuning*`.
- **Privacy & Security by Default:** loopback-only bind (`127.0.0.1`, refuses `0.0.0.0` without auth), PII/secret redaction, optional virtual keys and budgets, `RORA_ADMIN_TOKEN`.
- **Modular Stack & Integrations:** Semantic Cache, Director Auto-HITL (`off`/`learning`/`autonomous`), Obsidian / Bifrost MCP / Semantic Router / OTLP Phoenix adapters.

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
- [CHANGELOG.md](./CHANGELOG.md)
- [CONTRIBUTING.md](./CONTRIBUTING.md)