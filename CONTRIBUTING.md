# Contributing to RORA

RORA is a pre-alpha blueprint. Contributions are welcome, but the architecture rules below are hard constraints — read them before opening a PR.

## Ground Rules

- **License:** all contributions are Apache-2.0. Do not copy code from non-commercial or proprietary sources (e.g. GemRouterFE).
- **No secrets in git.** Never commit `.env` files with real values; update `.env.example` placeholders instead.
- **Hexagonal boundary:** `src/core/` must stay pure logic + contracts. No I/O, no network calls, no Bun-specific APIs inside `src/core/`. All connectors live in `src/adapters/`.
- **Contracts first:** any new capability must extend an interface in `src/core/contracts/index.ts` before an adapter implements it.

## Contributing to `src/adapters/`

Adapters are replaceable connectors for orchestrated OSS projects (see the table in README.md). Rules:

1. An adapter implements exactly one contract from `src/core/contracts/`.
2. Adapters never import each other; composition happens at wiring time (`src/server.ts` or a future bootstrap module).
3. Every adapter ships with a config block in `config/stack-registry.yaml` (repository, license, radar thresholds) and a Docker profile entry if it runs as a sidecar.
4. Replacing an orchestrated project must not require touching `src/core/`. If it does, the contract is wrong — fix the contract first.

## Contributing to `evals/`

- Add golden cases to `evals/golden-dataset.jsonl` (one JSON object per line: input, expected routing dimensions, expected path fast/slow).
- New routing behavior without a golden case will be rejected.
- Run the benchmark suite before submitting; include the observed output in the PR description.

## Verification Gates

Run locally before opening a PR:

```sh
bun run typecheck
bun test            # when tests exist
docker compose config --quiet   # if you touched docker-compose.yml
```

## Commit Style

- Conventional commits (`feat:`, `fix:`, `docs:`, `chore:`).
- One user goal per PR; keep diffs focused.
- Describe observed verification in the PR body, not intended behavior.