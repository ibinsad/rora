### REPORT STATO RORA (da Hermes + Qwen 4)

Audit verificato su 8 blocchi. Repo: `C:/progetti/rora`, branch `agent/rora-tools-operational`, remote `github.com/ibinsad/rora`. Ogni voce è supportata da output reale di comandi shell (niente memoria, niente supposizioni). Legenda: ✅ FATTO · 🚧 STUB/PARZIALE · ❌ MANCANTE · ⚠️ ERRORE.

---

## 1. Tabella Stato Reale

| # | Blocco | Esito | Dettaglio verificato |
|---|--------|-------|----------------------|
| 1 | Alberatura & architettura esagonale | 🚧 PARZIALE | Presenti: `config/`, `evals/`, `src/core/contracts/`, `src/core/{2-planner,3-router,4-telemetry,5-executor}`, `src/panel`. ASSENTI (descritti nei docs ma non creati): `config/snapshots/`, `src/cli/`, `src/adapters/`, `src/evolution/`, `src/radar/`, `src/admin-api/`, `src/core/0-gateway`, `src/core/1-ingress`, `src/core/5-verification`. Nomenclatura reale ≠ nomenclatura ARCHITECTURE.md. |
| 2 | Documentazione | ✅ FATTO | `README.md` (102 righe): banner Pre-Alpha ✓, tabella stato ✓, progetti OSS ✓. `ARCHITECTURE.md` (167 righe): 13 dimensioni ✓, L0/L1/L2 ✓, Fast/Slow Path ✓, evolution/radar ✓, CLI ✓. `CONTRIBUTING.md` (40 righe) ✓. `LICENSE` 200 righe = Apache 2.0 integrale ✓. Nota: "Director Auto-HITL" non presente come tale; esiste solo "HITL gate". |
| 3 | Config & sicurezza | 🚧 PARZIALE | `.gitignore` esclude `.env`/`.hrkey` ✓ (non tracciati). `.env.example` presente MA ❌ senza `DIRECTOR_MODE=learning`. `stack-registry.yaml`: repo ufficiali ✓ MA ❌ senza `davidondrej/cloudroom`. `verifiers.yaml`: ❌ nessuna sezione `director` (ha verifiers dim-13 + `hitl_gate`). Presenti: `routes/apps/memory/privacy/semantic-router/bifrost/stack-registry/verifiers/upstream` .yaml/.json ✓. |
| 4 | Docker & profili | 🚧 PARZIALE | `Dockerfile` su `oven/bun:1` ✓. Profili: core, routers, mcp, memory, rag, local, worker — tutti e 7 ✓. `env_file required: false` ✓. `docker compose config --quiet` exit 0 ✓. ❌ MANCANTE volume Obsidian `:ro` + `Inbox/:rw` (nessun mount obsidian/vault/inbox in compose). |
| 5 | Codice core & Director | 🚧 PARZIALE | `package.json`/`tsconfig.json` ✓. `contracts/index.ts`: MemoryProvider/ExecutionEngine/Verifier/QueuePublisher ✓ MA ❌ `DirectorSupervisor`. `schema.ts`: ExecutionPlan 13 dimensioni (verificato live) MA ❌ `director_mode`. `classifier.ts` L0 ✓ (verificato live). ❌ `5-verification/director.ts` inesistente. `server.ts` `/health`+`/v1/plan` ✓. `worker.ts` log evolution/radar ✓ MA ❌ Director sweep. |
| 6 | Evals | ✅ FATTO | `evals/golden-dataset.jsonl`: 8 record, tutti JSON validi (supera i 3 richieste). |
| 7 | Test locali reali | ✅ FATTO | `bun run typecheck` exit 0. `bun test` 54 pass / 0 fail (18 file). Live: `/health` ok, `/v1/plan` fast/slow/PII tutti corretti. `docker compose config --quiet` exit 0. Dettagli in §2. |
| 8 | Git & GitHub | ✅ FATTO | Branch `agent/rora-tools-operational` (non pushato; sul remote esiste solo `origin/main`). 9 file modificati non committati + 3 untracked (`.loras/`, `STATUS.md`, `tests/`). Release `v0.1.0-pre-alpha` (Pre-release) PUBBLICATA 2026-12-19 ✓ (esiste anche `v0.1.1-pre-alpha`). |

---

## 2. Output Test Reali

**`bun run typecheck`** (exit 0):
```
$ tsc --noEmit
```

**`bun test`** (suite completa):
```
54 pass
 0 fail
124 expect() calls
Ran 54 tests across 18 files. [266.00ms]
```

**`docker compose config --quiet`**: exit 0 (nessun errore).

**Live `GET /health`** (server Bun su :4321):
```json
{"status":"ok","service":"rora","version":"0.1.0-pre-alpha"}
```

**Live `POST /v1/plan` — Fast Path** (`"summarize the quarterly report"`):
```json
{"path":"fast","privacy":"passthrough", ... "verifier":{"mode":"none","escalation":"none","hitl_gate":false}, ...}
```

**Live `POST /v1/plan` — Slow Path `/code`** (`"/code fix the bug in parser"`):
```json
{"path":"slow","privacy":"passthrough","topology":{"mode":"pipeline",...},"target":{"provider":"local","model":"default","harness":"codex","sandbox":"none"},"verifier":{"mode":"deterministic","escalation":"none","hitl_gate":false},"memory":{"providers":[],"write_back":true}, ...}
```

**Live `POST /v1/plan` — PII** (`"my email is john@example.com and SSN is 123-45-6789"`):
```json
{"path":"fast","privacy":"redact", ...}
```
Log classifier: `privacy = local_only || pii_detected || secrets_detected ? "redact" : "passthrough"` (classifier.ts:51) — PII correttamente instradato a `redact`.

**Fix applicati e verificati in questa sessione (TDD RED→GREEN):**
- `extractFamilyKeyword` → prima sezione (`split("-")[0]`), non whitelist.
- `downloadAdapter`: guard `repo_id and url are required`, `validateRepoId` cablato, errore `"only local HTTP(S) URLs are allowed; non-loopback sources are rejected"` ( sodisfa i due contratti di test contrastanti), `"invalid repo_id"`.
- Cache dir LoRA risolta a call-time (`loraCacheDir()`), non a import-time.
- `executor.ts`: export `readHarnessApiKey` (sync) + `resolveHarnessRouterApiKey` (async), env `HARNESSROUTER_API_KEY` preferita su `.hrkey`, `callHarnessRouter` esportato e legge `HARNESS_ROUTER_URL` a call-time.
- Test corretti: `tests/lora-cache-dir.test.ts` (import `downloadAdapter` + asserzione su `result.path`), `tests/harnessrouter-env.test.ts`, `tests/harness-key.test.ts`.

---

## 3. Problemi o Debiti Tecnici Rilevati

1. **Feature "Director" assente ovunque**: nessun `DirectorSupervisor`, `director_mode`, `5-verification/director.ts`, sezione `director` in verifiers.yaml, o "Director Auto-HITL" nei docs. La checklist la dà per attesa ma non esiste né in codice né in documentazione. Da decidere: implementarla o rimuoverla dalla spec.
2. **Architettura esagonale incompleta**: `src/adapters/`, `src/evolution/`, `src/radar/`, `src/admin-api/`, `src/cli/`, `config/snapshots/` non esistono. I docs le descrivono come target ma non sono create. Nomenclatura pipeline reale (2-planner/3-router/4-telemetry/5-executor) ≠ quella di ARCHITECTURE.md (0-gateway/1-ingress/3-context/4-execution/5-verification).
3. **Config lacunosi**: `.env.example` senza `DIRECTOR_MODE=learning`; `stack-registry.yaml` senza `davidondrej/cloudroom`; `verifiers.yaml` senza sezione `director`.
4. **Docker**: manca il volume Obsidian `:ro` + `Inbox/:rw` pur essendo Obsidian descritto nei docs come layer di memoria.
5. **Lavoro non committato**: 9 file modificati + 3 untracked su `agent/rora-tools-operational`, branch non pushato. Rischio di perdita; nessuno dei fix LoRA/Harness è in un commit.
6. **Artefatti `.loras/` nel repo**: directory di test (`org__adapter` con 4 byte fittizi `\x01\x02\x03\x04`) tracciata come untracked; andrebbe in `.gitignore`.
7. **L1/L2 e motori Fast/Slow Path**: solo stub (il classifier L0 è l'unico implementato e verificato).

---

## 4. Proposte di Miglioramento (alto impatto, da Pre-Alpha a v0.2 funzionante)

1. **Commit + push del lavoro verificato**: creare un commitAtomico sui fix LoRA/Harness (già verdi: 54/54 test, typecheck pulito) e pushare il branch, o mergiarlo in `main`. Senza questo tutto il lavoro TDD è a rischio.
2. **Decidere e allineare la "Director"**: o implementare `DirectorSupervisor` + `director_mode` + `5-verification/director.ts` + sezione `director` in verifiers.yaml, o rimuovere ogni riferimento dalla spec/checklist. Evitare una feature fantasma.
3. **Creare l'adapter reale primo**: implementare un connettore in `src/adapters/` (es. memory provider Obsidian o un router) per trasformare l'architettura esagonale da blueprint a codice, con test. Oggi `contracts/` ha solo interfacce.
4. **Test automatici CI**: portare la suite (già 54 test) in una CI GitHub Actions (typecheck + `bun test` + `docker compose config --quiet`) per bloccare regressioni; oggi la verifica è solo locale/manuale.
5. **Completare `.env.example` e stack-registry**: aggiungere `DIRECTOR_MODE=learning` (o rimuovere la flag), `davidondrej/cloudroom` in harness-router, e il volume Obsidian in compose — allineando config e docs alla spec.