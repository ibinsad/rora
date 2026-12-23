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