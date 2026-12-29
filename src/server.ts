import { normalizeProviderPayload, resolveReasoningEffort, resolveSampling, gateEffort, gateSampling, checkMaxTokens, type EffortGateResult, type EffortContract } from "./core/3-router/param-normalizer";
import { readSsePrefix } from "./core/3-router/sse-pre-ttft";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { classifyL0, detectL0, type PlanRequest } from "./core/2-planner/classifier";
import type { DirectorMode } from "./core/contracts";
import { recordTrace, getTraces, pushSnapshot, getSnapshots, type TraceStep } from "./core/4-telemetry/store";
import { runEvals } from "./core/4-telemetry/evals";
import { listModels, suggestSwitch, selectExecutionModels } from "./core/3-router/lmstudio";
import { ModelInventory } from "./core/3-router/model-inventory";
import { resolveTierSynchronous, type TierName, type TierRouteResult, type TierResolveOpts, type GpuState } from "./core/3-router/tier-router";
import { type ProfileContract } from "./core/3-router/models";
import { createNormalizingReader, needsReasoningRewrite, separateNonStreamReasoning } from "./core/3-router/sse-normalizer";
import { GpuGuard, type GpuSnapshot } from "./core/3-router/gpu-guard";
import { executePlan, redactSensitiveText } from "./core/5-executor/executor";
import { T1ConcurrencyGuard, type T1Lease } from "./core/3-router/t1-concurrency";
import { assertLoopbackUrl } from "./core/0-gateway/resilience"; // Added for egress guard - REMOVE LATER
import { scanLocalModels, findAdaptersForKeyword, downloadAdapter, extractFamilyKeyword } from "./core/3-router/lora-scanner";
import {
  PROFILE_IDS,
  LEGACY_ALIAS_IDS,
  normalizeProfileRequest,
  canonicalExcludeFamily,
  selectTarget,
  familyOf,
  type ProfileId,
  type SelectableTarget,
  type SelectionQuery,
} from "./core/3-router/profile-selector";
import { OpRegistry } from "./core/0-gateway/op-registry";
import { ConfigSnapshotStore } from "./core/3-router/config-snapshot";
import { redactSensitiveData, unmaskCompletion } from "./core/1-ingress/privacy";
import { CircuitBreaker, createRequestAbortSignal } from "./core/0-gateway/resilience";
import { RateLimitCooldown } from "./core/0-gateway/rate-limit-cooldown";
import { GatewayAuthBudget, loadApps, type AppGrant } from "./core/0-gateway/auth-budget";
import { IdempotencyCache } from "./core/0-gateway/idempotency";
import { SessionPinStore } from "./core/0-gateway/session-pin";
import { SemanticCache } from "./core/1-ingress/semantic-cache";
import { canonicalCacheKey } from "./cache/canonicalKey";
import { BifrostAdapter } from "./adapters/tools/bifrost";
import { executeWithCascade, verifyResponse } from "./core/5-verification/verifier";
import { classifyL1 } from "./core/2-planner/l1-classifier";
import { ollamaEngine } from "./adapters/routers/ollama";
import { anthropicToOpenAiRequest, openAiToAnthropicResponse, openAiSseToAnthropicSse } from "./adapters/anthropic-translate";
import type { ChatEngine, ChatMessage } from "./adapters/routers/openai-compat";
import { buildModelsUrl, resolveLocalApiKey } from "./adapters/routers/openai-compat";
import { semanticRouterEngine } from "./adapters/routers/semantic-router";
import {
  resolveCloudTarget,
  createCloudEngine,
  getCloudFallbacks,
  listConfiguredCloudProviders,
  isFailoverEligibleError,
} from "./adapters/routers/cloud";
import { ObsidianMemoryProvider } from "./adapters/memory/obsidian";
import { TelemetryExporter, newSpan } from "./adapters/observability/otel";
import { createAdminRoutes } from "./admin-api/routes";
import { LocalDirectorSupervisor } from "./core/5-verification/director";
import { FileHitlStore, type HitlSessionStore } from "./core/5-verification/hitl-store";
import { renderDashboardHtml } from "./panel/dashboard";
import { ParamAutoTuner } from "./evolution/param-tuner";

const PlanRequestSchema = z.object({
  prompt: z.string().min(1),
  app_id: z.string().optional(),
  local_only: z.boolean().optional(),
});

const ChatRequestSchema = z.object({
  model: z.string().optional(),
  messages: z.array(z.object({ role: z.string(), content: z.union([z.string(), z.array(z.record(z.string(), z.unknown())), z.null()]).optional() }).passthrough()).min(1),
  stream: z.boolean().optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  max_tokens: z.number().int().positive().optional(),
  max_completion_tokens: z.number().int().positive().optional(),
  tools: z.array(z.record(z.string(), z.unknown())).optional(),
  tool_choice: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  parallel_tool_calls: z.boolean().optional(),
  response_format: z.record(z.string(), z.unknown()).optional(),
  stream_options: z.record(z.string(), z.unknown()).optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  seed: z.number().optional(),
  reasoning_effort: z.string().optional(),
  reasoning: z.record(z.string(),z.unknown()).optional(),
  presence_penalty: z.number().optional(),
  frequency_penalty: z.number().optional(),
  app_id: z.string().optional(),
  local_only: z.boolean().optional(),
  user: z.string().optional(),
});

const ResponsesRequestSchema = z.object({
  model: z.string().optional(),
  input: z.union([z.string().min(1), z.array(z.object({ role: z.string(), content: z.string() })).min(1)]),
  instructions: z.string().optional(),
  temperature: z.number().optional(),
  max_output_tokens: z.number().int().positive().optional(),
  app_id: z.string().optional(),
  local_only: z.boolean().optional(),
});

const VAULT_RE = /(^|\s)@vault(\s|$)/i;

export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: string }).text === "string")
      .map((b) => (b as { text: string }).text)
      .join("\n");
  }
  return "";
}

export function redactMessageContent(content: unknown): unknown {
  if (typeof content === "string") return redactSensitiveData(content).redactedText;
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (b && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: string }).text === "string") {
        return { ...(b as object), text: redactSensitiveData((b as { text: string }).text).redactedText };
      }
      return b;
    });
  }
  return content;
}

/**
 * Redact text and accumulate placeholder -> original mappings into `map`,
 * renaming placeholders with a progressive sequence so two turns never collide.
 */
export function redactIntoPlaceholders(content: unknown, map: Record<string, string>, seq: () => number): unknown {
  if (typeof content === "string") {
    const r = redactSensitiveData(content);
    let text = r.redactedText;
    for (const [ph, val] of Object.entries(r.placeholders)) {
      const unique = `${ph}_${seq()}`;
      text = text.split(ph).join(unique);
      map[unique] = val;
    }
    return text;
  }
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (b && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: string }).text === "string") {
        return { ...(b as object), text: redactIntoPlaceholders((b as { text: string }).text, map, seq) };
      }
      return b;
    });
  }
  return content;
}

const STARTED_AT = Date.now();

export function resolveUpstreamModel(requestedModel: string | undefined, routePath: "fast" | "medium" | "slow", env: Record<string, string | undefined> = process.env): string {
  const m = (requestedModel ?? "").trim();
  if (!m || m === "rora-auto") {
    return routePath === "slow" ? (env.RORA_SLOW_MODEL || env.OLLAMA_MODEL || "qwen2.5:7b").trim() : (env.OLLAMA_MODEL || "qwen2.5:7b").trim();
  }
  if (m === "rora-fast") return (env.OLLAMA_MODEL || "qwen2.5:7b").trim();
  if (m === "rora-slow") return (env.RORA_SLOW_MODEL || env.OLLAMA_MODEL || "qwen2.5:7b").trim();
  return m;
}

/**
 * Candidate set for profile routing (Commit 4): targets the server can
 * actually dispatch to right now. Metadata that cannot be proven (context
 * window) is declared unknown (0) so the selector can exclude it when a
 * concrete demand exists. Capabilities are credited ONLY when the surface
 * really supports them (local OpenAI-compatible engines: tools + json_schema).
 */
function buildSelectableTargets(params: {
  principalModel: string;
  localModel: string;
  principalProvider: string;
  gpuState: GpuState;
}): SelectableTarget[] {
  const targets: SelectableTarget[] = [];
  const principalLocal = ["ollama", "lmstudio", "local", "gpu"].includes(params.principalProvider);
  // T0 principal.
  targets.push({
    id: params.principalModel,
    tier: 0,
    family: familyOf(params.principalModel),
    billing: principalLocal ? "local" : "payg",
    maxCostUsd: principalLocal ? 0 : Number.POSITIVE_INFINITY,
    capabilities: principalLocal ? ["tools", "json_schema"] : [],
    privacy: principalLocal ? "local_only" : "none",
    ready: principalLocal ? params.gpuState === "IDLE" : true,
    contextWindowTokens: 0,
  });
  // T1 local GPU view (same local model may serve both tiers).
  targets.push({
    id: params.localModel && params.localModel !== params.principalModel ? params.localModel : params.principalModel,
    tier: 1,
    family: familyOf(params.localModel && params.localModel !== params.principalModel ? params.localModel : params.principalModel),
    billing: "local",
    maxCostUsd: 0,
    capabilities: ["tools", "json_schema"],
    privacy: "local_only",
    ready: params.gpuState === "IDLE",
    contextWindowTokens: 0,
  });
  // T2 free cloud / T3 payg cloud (only when configured).
  for (const fb of getCloudFallbacks()) {
    const free = fb.model.endsWith(":free");
    targets.push({
      id: fb.model,
      tier: free ? 2 : 3,
      family: familyOf(fb.model),
      billing: free ? "free" : "payg",
      maxCostUsd: free ? 0 : Number.POSITIVE_INFINITY,
      capabilities: [],
      privacy: "none",
      ready: true,
      contextWindowTokens: 0,
    });
  }
  return targets;
}

/**
 * Winning-target diagnostics (post-failover). X-Rora-Estimated-Cost-Usd is
 * emitted ONLY on non-stream responses with complete data (usage tokens from
 * the upstream response + profile pricing): no placeholder zeroes, no fake
 * compliance. Incomplete data -> header omitted.
 */
function emitProfileDiagnostics(
  c: { header: (name: string, value: string) => void },
  selectedProfile: { id: ProfileId; target: SelectableTarget } | null,
  finalModelId: string,
  stream: boolean,
  finalJson: unknown | null,
  pricing?: { input_per_mtok: number; cached_input_per_mtok?: number; output_per_mtok: number },
): void {
  if (!selectedProfile) return;
  c.header("X-Rora-Selected-Profile", headerSafe(selectedProfile.id));
  c.header("X-Rora-Selected-Target", headerSafe(finalModelId));
  c.header("X-Rora-Selected-Family", headerSafe(familyOf(finalModelId)));
  if (stream || !pricing || !finalJson) return;
  const usage = (finalJson as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown } } }).usage;
  const prompt = usage?.prompt_tokens;
  const completion = usage?.completion_tokens;
  if (typeof prompt !== "number" || typeof completion !== "number") return;
  const cachedRaw = usage?.prompt_tokens_details?.cached_tokens;
  const cachedTokens = typeof cachedRaw === "number" ? Math.max(0, Math.min(cachedRaw, prompt)) : 0;
  const costUsd = ((prompt - cachedTokens) * pricing.input_per_mtok
    + cachedTokens * (pricing.cached_input_per_mtok ?? pricing.input_per_mtok)
    + completion * pricing.output_per_mtok) / 1e6;
  c.header("X-Rora-Estimated-Cost-Usd", costUsd.toFixed(6));
}

import { ToolRegistry, ToolEvents, completionIds } from "./tool-registry";

export interface AppDeps {
  toolRegistry?: ToolRegistry;
  ollama?: ChatEngine;
  semanticRouter?: ChatEngine;
  obsidianVaultPath?: string;
  upstreamTimeoutMs?: number;
  preTtftTimeoutMs?: number;
  maxPreTtftBytes?: number;
  streamIdleTimeoutMs?: number;
  maxInFlightTotal?: number;
  hitlStore?: HitlSessionStore;
  director?: LocalDirectorSupervisor;
  apps?: AppGrant[];
  bifrost?: BifrostAdapter;
  fallbackEngine?: ChatEngine;
  snapshotsDir?: string;
  telemetry?: TelemetryExporter;
  paramTuner?: ParamAutoTuner;
  gpuGuard?: GpuGuard;
  t1Guard?: T1ConcurrencyGuard;
  /** v0.6.1: per-app 429 cooldown. Fresh instance per createApp call — never global. */
  rateLimitCooldown?: RateLimitCooldown;
  /** v0.6.2: planner override for tests — defaults to the real classifyL0.
   * @internal — never wired from env, headers, or HTTP bodies. */
  classify?: typeof classifyL0;
  /** Commit 5: injectable canonical semantic cache for zero-access tests.
   * Same interface subset the relay uses (get/set). @internal */
  cache?: { get(key: string): { value: unknown; similarity?: number }; set(key: string, value: unknown): void };
}

const PACKAGE_VERSION = (JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf-8")) as { version: string }).version;

/** v0.6.2: HTTP header values must be printable ASCII. Router route reasons use
 * "→"/"→" for readability, so any header emission goes through this sanitizer.
 * Control chars (incl. CR/LF/NUL) collapse to spaces; unknown non-ASCII
 * becomes "?" so the substitution stays visible; the /u flag keeps surrogate
 * pairs a single unit. @internal — exported for unit tests only. */
export function headerSafe(value: string): string {
  return value
    .replace(/[\x00-\x1F\x7F]/g, " ")
    .replace(/[^\x20-\x7E]/gu, (ch) => (ch === "→" || ch === "→" ? "->" : "?"))
    .replace(/ {2,}/g, " ")
    .trim();
}

export function createApp(deps: AppDeps = {}) {
  const app = new Hono();
  const maxInFlight = Math.max(0, Math.floor(deps.maxInFlightTotal ?? 64));
  let inFlight = 0;
  const breakers = new Map<string, CircuitBreaker>();

  const director = deps.director ?? new LocalDirectorSupervisor((process.env.DIRECTOR_MODE ?? "learning") as DirectorMode);
  if (!deps.director) director.loadLessons(process.env.DIRECTOR_LESSONS_PATH ?? join(process.cwd(), "config", "director-lessons.yaml"));
  const store = deps.hitlStore ?? new FileHitlStore();
  const apps = deps.apps ?? loadApps();
  const authBudget = new GatewayAuthBudget(apps, process.env.RORA_AUTH_REQUIRED === "true");
  const registry = deps.toolRegistry ?? new ToolRegistry();
  const idem = new IdempotencyCache();
  const cache = deps.cache ?? new SemanticCache(256, 600_000, 0.92, false);
  const sessionPins = new SessionPinStore();
  const telemetry = deps.telemetry ?? new TelemetryExporter();
  const classify = deps.classify ?? classifyL0;
  const liveModelsCache = new Map<string, { at: number; ids: string[] }>();
  let tunerRequestSeq = 0;

  function recordSpan(name: string, attributes: Record<string, string | number | boolean>, durationMs: number): void {
    const span = newSpan(name, attributes);
    span.durationMs = Math.round(durationMs * 100) / 100;
    telemetry.record(span);
  }

  const getBreaker = (name: string) => {
    let b = breakers.get(name);
    if (!b) { b = new CircuitBreaker(3, 5000); breakers.set(name, b); }
    return b;
  };

  async function runPipeline(input: { prompt: string; messages: { role: string; content: string }[]; model?: string; temperature?: number; max_tokens?: number; app_id?: string; local_only?: boolean }): Promise<Response> {
    const runPipelineT0 = performance.now();
    const auth = authBudget.validate(input.app_id, undefined, undefined);
    if (!auth.ok) return new Response(JSON.stringify({ error: auth.error }), { status: auth.status, headers: { "content-type": "application/json" } });
    const budget = authBudget.budgetCheck(input.app_id);
    if (!budget.ok) return new Response(JSON.stringify({ error: budget.error }), { status: budget.status, headers: { "content-type": "application/json" } });

    let plan = classify({ prompt: input.prompt, app_id: input.app_id, local_only: input.local_only });
    const l1 = classifyL1(plan, input.prompt, input.messages.length);
    if (l1.recommendedPath !== plan.path) plan = { ...plan, path: l1.recommendedPath };

    let messages = input.messages;
    if (plan.privacy === "redact") {
      messages = messages.map((m) => ({ ...m, content: redactSensitiveData(m.content).redactedText }));
    }

    const vaultPath = deps.obsidianVaultPath ?? process.env.OBSIDIAN_VAULT_PATH;
    if (VAULT_RE.test(input.prompt) && vaultPath) {
      const provider = new ObsidianMemoryProvider(vaultPath);
      const query = input.prompt.replace(VAULT_RE, " ").trim() || input.prompt;
      const searchP = provider.search(query).catch(() => [] as { path: string; excerpt: string }[]);
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const delayP = new Promise<null>((resolve) => {
        watchdog = setTimeout(() => resolve(null), 200);
        watchdog.unref?.();
      });
      const winner = await Promise.race([
        searchP.then((v) => ({ ok: true as const, v })),
        delayP.then(() => ({ ok: false as const })),
      ]).finally(() => clearTimeout(watchdog));
      if (winner.ok && winner.v.length > 0) {
        messages = [{ role: "system", content: `Vault context:\n${winner.v.map((h) => h.excerpt).join("\n")}` }, ...messages];
      }
    }

    const useSemantic = Boolean(process.env.SEMANTIC_ROUTER_URL) && plan.privacy !== "redact" && !input.local_only;
    const engine = useSemantic ? deps.semanticRouter ?? semanticRouterEngine : deps.ollama ?? ollamaEngine;

    if (plan.path === "slow") {
      const bifrost = deps.bifrost ?? (process.env.BIFROST_URL ? new BifrostAdapter() : undefined);
      if (bifrost) {
        const tools = await bifrost.filterTools(input.prompt, 5).catch(() => [] as unknown[]);
        plan = { ...plan, mcp_tools: { allowed_tools: (tools as { name: string }[]).map((t) => t.name), filter_mode: "allowlist" } };
      }
    }

    let breaker = breakers.get(engine.name);
    if (!breaker) {
      breaker = new CircuitBreaker(3, 5000);
      breakers.set(engine.name, breaker);
    }
    if (!breaker.allow()) {
      return new Response(JSON.stringify({ error: { message: `circuit open for ${engine.name}`, type: "upstream_error", code: "circuit_open" } }), { status: 503, headers: { "content-type": "application/json" } });
    }

    const abort = createRequestAbortSignal(undefined, deps.upstreamTimeoutMs ?? plan.kill_switch.max_wall_time_ms);
    const upstreamReq = { model: input.model, messages, temperature: input.temperature, max_tokens: input.max_tokens };
    try {
      const completion = await engine.chat(upstreamReq, abort.signal);
      abort.dispose();
      breaker.recordSuccess();
      let final = completion;
      const verifyMode = plan.verifier.mode;
      const fallback = deps.fallbackEngine;
      if (verifyMode === "deterministic" && fallback) {
        const cascade = await executeWithCascade(
          async () => completion.choices?.[0]?.message?.content ?? "",
          async () => (await fallback.chat(upstreamReq, abort.signal)).choices?.[0]?.message?.content ?? "",
          (content) => verifyResponse(content, verifyMode),
        );
        final = { ...completion, choices: [{ index: 0, message: { role: "assistant", content: cascade }, finish_reason: "stop" }] };
      }
      paramTuner.recordOutcome("champion", { verifierPassed: true, latencyMs: Math.round(performance.now() - runPipelineT0) });
      return new Response(JSON.stringify(final), { status: 200, headers: { "content-type": "application/json" } });
    } catch (e) {
      abort.dispose();
      breaker.recordFailure();
      const msg = String(e);
      const upstreamMatch = msg.match(/upstream (\d{3})/);
      const status = msg.includes("timed out") ? 504 : upstreamMatch ? Number(upstreamMatch[1]) : 502;
      const code = status === 504 ? "upstream_timeout" : upstreamMatch ? "upstream_error" : "upstream_unavailable";
      return new Response(JSON.stringify({ error: { message: msg, type: "upstream_error", code } }), { status, headers: { "content-type": "application/json" } });
    }
  }

  const envFallback = {
    temperature: Number(process.env.RORA_LLM_TEMPERATURE ?? 0.5),
    top_p: Number(process.env.RORA_LLM_TOP_P ?? 0.9),
    min_p: 0,
    repeat_penalty: 1.1,
    num_ctx: Number(process.env.RORA_LLM_NUM_CTX ?? 4096),
    max_tokens: Number(process.env.RORA_LLM_MAX_TOKENS ?? 2048),
    lora_adapter: null,
  };
  const paramTuner = deps.paramTuner ?? ParamAutoTuner.loadState(process.env.RORA_TUNER_STATE_FILE ?? join(process.cwd(), "config", "param-tuner.json"), envFallback);
  const gpuGuard = deps.gpuGuard ?? new GpuGuard({});
  const t1Guard = deps.t1Guard ?? new T1ConcurrencyGuard({});
  // v0.6.1: per-app 429 cooldown (Retry-After). Zero-I/O, monotonic clock.
  const rateCooldown = deps.rateLimitCooldown ?? new RateLimitCooldown();

  const inventory = new ModelInventory({});
  inventory.start();

  app.route("/admin", createAdminRoutes({ director, store, breakerStates: () => [...breakers.entries()].map(([name, cb]) => ({ name, state: cb.state })), snapshotsDir: deps.snapshotsDir, telemetry, paramTuner, routing: { recommendations: () => inventory.recommendations(), apply: (id) => inventory.apply(id), dismiss: (id) => inventory.dismiss(id) } }));

  app.get("/health", (c) =>
    c.json({ status: "ok", service: "rora", version: PACKAGE_VERSION })
  );

  // ---- E4: Gateway <-> Runner contract surface (read-only discovery, RAM-only receipts) ----
  const opRegistry = new OpRegistry();
  let contractStore: ConfigSnapshotStore | null = null;
  let lastGeneration: string | null = null;
  const activeContract = (): { version: 1; generation: string } => {
    if (!contractStore) {
      const cwd = process.cwd();
      contractStore = new ConfigSnapshotStore({
        routingPath: join(cwd, "config", "routing.yaml"),
        profilesPath: join(cwd, "config", "model-profiles.yaml"),
      });
    }
    const r = contractStore.reload();
    // Last-known-good: a failed reload never changes the active generation.
    if (r.ok) {
      lastGeneration = r.snapshot.generation;
      return { version: 1, generation: lastGeneration };
    }
    return { version: 1, generation: lastGeneration ?? "bootstrap" };
  };
  app.get("/v1/contract", (c) => {
    const contract = activeContract();
    return c.json({ version: contract.version, generation: contract.generation });
  });
  app.get("/v1/ops/:opId", (c) => {
    const receipt = opRegistry.get(c.req.param("opId"));
    if (!receipt) return c.json({ error: { message: "op not found", type: "invalid_request_error", code: "op_not_found" } }, 404);
    return c.json(receipt);
  });

  app.get("/v1/models", async (c) => {
    const data: Array<{ id: string; object: "model"; created: number; owned_by: string }> = [];
    const models = [...LEGACY_ALIAS_IDS, ...PROFILE_IDS];
    for (const id of models) {
      data.push({ id, object: "model", created: Math.floor(STARTED_AT / 1000), owned_by: "rora" });
    }
    const cloudProviders = listConfiguredCloudProviders();
    if (cloudProviders.length > 0) {
      data.push({ id: "rora-cloud", object: "model", created: Math.floor(STARTED_AT / 1000), owned_by: "rora" });
    }
    if (!deps.ollama && (process.env.OLLAMA_URL ?? "http://127.0.0.1:11434").trim().toLowerCase() !== "none") {
      const cacheKey = process.env.OLLAMA_URL?.trim() ?? "http://127.0.0.1:11434";
      const cached = liveModelsCache.get(cacheKey);
      if (cached && performance.now() - cached.at < 15_000) {
        for (const id of cached.ids) {
          data.push({ id, object: "model", created: Math.floor(STARTED_AT / 1000), owned_by: "local-runner" });
        }
      } else {
        const abortCtrl = new AbortController();
        const timer = setTimeout(() => abortCtrl.abort(), 200);
        try {
          const url = buildModelsUrl(cacheKey);
          const key = resolveLocalApiKey();
          const res = await fetch(url, {
            headers: { authorization: key ? `Bearer ${key}` : "" },
            signal: abortCtrl.signal,
          });
          if (res.ok) {
            const json = (await res.json()) as { data?: unknown[] };
            if (Array.isArray(json?.data)) {
              const ids = json.data.map((m: unknown) => String((m as { id?: string })?.id ?? "").trim()).filter((id) => id !== "");
              if (liveModelsCache.size > 20) liveModelsCache.clear();
              liveModelsCache.set(cacheKey, { at: performance.now(), ids });
              for (const id of ids) {
                data.push({ id, object: "model", created: Math.floor(STARTED_AT / 1000), owned_by: "local-runner" });
              }
            }
          }
        } catch {
          // swallow all errors silently
        } finally {
          clearTimeout(timer);
        }
      }
    }
    const seen = new Set<string>();
    const dedup = data.filter((m) => !seen.has(m.id) && seen.add(m.id));
    return c.json({ object: "list", data: dedup });
  });

  app.post("/v1/plan", async (c) => {
    const t0 = performance.now();
    let body: PlanRequest;
    try {
      const raw = await c.req.json();
      if (typeof raw?.prompt !== "string") throw new Error("missing prompt");
      const flags = z.object({ local_only: z.boolean().optional(), privacy: z.enum(["local_only", "redact", "passthrough", "zdr"]).optional() }).parse(raw);
      body = { ...(raw as PlanRequest), local_only: flags.local_only || flags.privacy === "local_only" };
    } catch {
      return c.json({ error: "invalid_body", detail: "expected JSON with string field 'prompt'" }, 400);
    }

    const plan = classify(body);
    const latency = Math.round((performance.now() - t0) * 100) / 100;
    const signals = detectL0(body.prompt);

    // Build trace steps from actual execution.
    const steps: TraceStep[] = [
      { name: "intake", detail: `prompt length=${body.prompt.length}`, status: "ok", ms: 0 },
      {
        name: "L0 classify",
        detail: Object.entries(signals).filter(([, v]) => v).map(([k]) => k).join(", ") || "no signals",
        status: "ok",
        ms: 0,
      },
      {
        name: "privacy gate",
        detail: `mode=${plan.privacy} (pii=${signals.pii_detected}, secrets=${signals.secrets_detected})`,
        status: "ok",
        ms: 0,
      },
      {
        name: "path select",
        detail: `${plan.path} (heavy=${signals.code_command || signals.vault_command || signals.coding_intent ? "yes" : "no"}, prep=${signals.long_prompt || signals.attachment ? "yes" : "no"})`,
        status: "ok",
        ms: 0,
      },
      {
        name: "route target",
        detail: `provider=${plan.target.provider} model=${plan.target.model} harness=${plan.target.harness}`,
        status: "ok",
        ms: 0,
      },
      { name: "emit response", detail: "200 OK", status: "ok", ms: latency },
    ];

    const rec = recordTrace((plan.privacy !== "passthrough" ? redactSensitiveText(body.prompt) : body.prompt).slice(0, 80), plan.path, plan.privacy, latency, null, steps);
        recordSpan("post_v1_plan", { "rora.path": plan.path, "rora.privacy": plan.privacy, "http.status_code": 200 }, latency);

    const explain = c.req.header("X-ControlPlane-Explain") === "true";
    if (explain) {
      return c.json({ plan, explain: true });
    }
    return c.json(plan);
  });

  // --- OpenAI-compatible chat completions (Sprint 1) ---

  app.post("/v1/chat/completions", async (c) => {
    const t0 = performance.now();
    const traceId = crypto.randomUUID();
    const steps: TraceStep[] = ["ingress","privacy","planner","router","cache","executor","verifier","telemetry"].map(name => ({name,detail:"",status:"skipped",ms:0}));
    let active = steps[0]!, since = t0;
    function stage(name:string) {
      const now = performance.now();
      active.ms += now-since;
      active.status = "ok";
      active = steps.find(step => step.name === name)!;
      since = now;
    }
    let path:"fast"|"medium"|"slow"|null = null;
    let privacy = "unknown", cacheStatus = "BYPASS";
    let traceError: string | null = null;
    // ---- E4 per-attempt contract state (opt-in via request headers) ----
    const e4ContractVersion = c.req.header("X-Rora-Contract-Version");
    const e4ExpectedGeneration = c.req.header("X-Rora-Expected-Generation");
    const e4MaxCostMicrousd = c.req.header("X-Rora-Max-Cost-Microusd");
    const e4OpId = c.req.header("X-Rora-Op-Id");
    let e4OpRegistered = false;
    const handle = async ():Promise<Response> => {
    const rawBody = await c.req.json();
    let body: z.infer<typeof ChatRequestSchema>;
    try {
      body = ChatRequestSchema.parse(rawBody);
    } catch {
      return c.json({ error: { message: "invalid_body", type: "invalid_request_error", code: "invalid_body" } }, 400);
    }

    const effortResolution = resolveReasoningEffort(rawBody as Record<string, unknown>);
    if (!effortResolution.ok) {
      return c.json({ error: { message: effortResolution.message, type: "invalid_request_error", code: effortResolution.code } }, 400);
    }
    const requestedEffort: string | null = effortResolution.effort ?? null;

    const maxTokensCheck = checkMaxTokens(rawBody as Record<string, unknown>);
    if (!maxTokensCheck.ok) {
      return c.json({ error: { message: maxTokensCheck.message, type: "invalid_request_error", code: "max_tokens_conflict" } }, 400);
    }

    const auth = authBudget.validate(body.app_id, c.req.header("authorization"), c.req.header("x-rora-key"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const budget = authBudget.budgetCheck(body.app_id);
    if (!budget.ok) return c.json({ error: budget.error }, budget.status);

    // ---- E4 per-attempt contract enforcement (only when headers are present) ----
    if (e4ContractVersion !== undefined && e4ContractVersion !== "1") {
      return c.json({ error: { message: `unsupported X-Rora-Contract-Version ${e4ContractVersion}; expected 1`, type: "invalid_request_error", code: "contract_version_mismatch" } }, 400);
    }
    if (e4ExpectedGeneration !== undefined) {
      const contract = activeContract();
      if (e4ExpectedGeneration !== contract.generation) {
        return c.json({ error: { message: "X-Rora-Expected-Generation does not match the active configuration generation", type: "invalid_request_error", code: "generation_conflict", active_generation: contract.generation } }, 409);
      }
    }
    if (e4OpId !== undefined) {
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(e4OpId)) {
        return c.json({ error: { message: "invalid X-Rora-Op-Id; expected ^[A-Za-z0-9._-]{1,128}$", type: "invalid_request_error", code: "invalid_op_id" } }, 400);
      }
      const e4Fingerprint = createHash("sha256").update(JSON.stringify({
        model: body.model ?? null,
        messages: body.messages,
        stream: body.stream ?? false,
        max_cost_microusd: e4MaxCostMicrousd ?? null,
      })).digest("hex");
      const begun = opRegistry.begin(e4OpId, e4Fingerprint);
      if (!begun.ok) {
        if (begun.reason === "saturated") {
          c.header("Retry-After", "1");
          return c.json({ error: { message: "op registry saturated: 256 operations already in flight", type: "upstream_error", code: "op_registry_saturated" } }, 503);
        }
        if (begun.reason === "conflict") {
          return c.json({ error: { message: "opId already registered with a different request fingerprint", type: "invalid_request_error", code: "op_id_fingerprint_conflict" } }, 409);
        }
        return c.json({ error: { message: "opId already in flight with the same fingerprint", type: "invalid_request_error", code: "op_in_progress" } }, 409);
      }
      e4OpRegistered = true;
    }



    const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
    const prompt = extractTextContent(lastUser?.content);
    const allContent = body.messages.map((m) => extractTextContent(m.content)).join("\n");
    stage("privacy");
    const signals = detectL0(allContent);
    stage("planner");
    let plan = classify({ prompt: allContent, app_id: body.app_id, local_only: body.local_only }, signals);
    const l1 = classifyL1(plan, prompt, body.messages.length);
    if (l1.recommendedPath !== plan.path) plan = { ...plan, path: l1.recommendedPath };
    path = plan.path;
    privacy = plan.privacy;
    stage("router");

    // Cloud routing resolution and privacy hard-guard (before cache).
    const explain = c.req.header("X-ControlPlane-Explain") === "true";
    // TierRouter synchronous resolution (zero I/O warm path).
    const gpuSnap = gpuGuard.getSnapshot();
    const gpuGuardState: GpuState = gpuSnap.effectiveState ?? gpuSnap.state;
    const gpuStale = gpuSnap.isStale === true;
    const t1Saturated = t1Guard.isSaturated();
    let tierResolve = resolveTierSynchronous(
      body.model,
      { path: plan.path ?? "fast", privacy: (plan.privacy === "passthrough" ? "open" : plan.privacy), reasoning_effort: body.reasoning_effort ?? undefined },
      gpuGuardState,
      {
        explicitEffort: requestedEffort as "low" | "medium" | "high" | "none" | "xhigh" | "max" | undefined,
        forceTier: undefined,
        allowDowngrade: c.req.header("X-Rora-Allow-Downgrade") === "true",
        privacy: (plan.privacy === "passthrough" ? "open" : plan.privacy),
      },
      gpuStale,
      t1Saturated,
    );
    // v0.6.2 Task 2: a local_only request (body flag or classifier) must never be
    // labeled T2/T3 on the wire. Execution stays on the local tier and headers
    // mark T1 local explicitly (allow_local stays honored on fresh UNKNOWN).
    const localOnlyRequest = body.local_only === true || plan.privacy === "local_only";
    const localOnlyRouteReason = `local_only -> local execution (GPU state=${gpuGuardState}, allow_local)`;

    // Privacy hard-guard (before cache).
    if (tierResolve.blockReason) {
      c.header("Retry-After", String(tierResolve.retryAfterSec ?? 5));
      c.header("X-Rora-Privacy", "local_only");
      if (explain) {
        c.header("X-Rora-Tier", tierResolve.tier);
        c.header("X-Rora-Route-Reason", headerSafe(tierResolve.routeReason));
        c.header("X-Rora-Effort", tierResolve.effectiveEffort ?? "");
      }
      return c.json({ error: { message: `local_only blocked: ${tierResolve.blockReason}`, type: "upstream_error", code: tierResolve.blockReason } }, 503);
    }
    if (tierResolve.privacyGuard === "blocked_local_only") {
      c.header("X-Rora-Privacy", "local_only");
      return c.json({ error: { message: "Privacy local_only: cloud sends blocked", type: "invalid_request_error", code: "privacy_local_only" } }, 400);
    }
    if (tierResolve.privacyGuard === "blocked_gpu_busy") {
      c.header("X-Rora-Privacy", "local_only");
      return c.json({ error: { message: "GpuGuard BUSY with local_only privacy", type: "upstream_error", code: "local_only_gpu_busy" } }, 503);
    }

    // A delegated /v1/messages request and all its attempts share one slot.
    if (inFlight >= maxInFlight) {
      return c.json({ error: { type: "upstream_error", code: "server_overloaded", message: "Server overloaded" } }, 503, { "Retry-After": "1" });
    }
    inFlight++;
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      inFlight--;
    };
    let streamOwnsSlot = false;
    let t1Lease: T1Lease | null = null;
    try {
    if (tierResolve.tier === "T1") {
      t1Lease = t1Guard.tryAcquire();
      if (!t1Lease) {
        if (plan.privacy === "local_only") {
          c.header("Retry-After", "2");
          c.header("X-Rora-Privacy", "local_only");
          return c.json({ error: { message: "local_only blocked: local_only_t1_busy", type: "upstream_error", code: "local_only_t1_busy" } }, 503);
        }
        // traffico normale: scala a T2, header riflettono il tier reale.
        tierResolve.tier = "T2";
        tierResolve.routeReason = `${tierResolve.routeReason} → T1 lease unavailable, scale to T2`;
      }
    }

    // Egress guard (difesa in profondità): upstream locale deve essere loopback per local_only.
    if (plan.privacy === "local_only" || body.local_only) {
      const localUpstream = (process.env.OLLAMA_URL ?? "http://127.0.0.1:11434").trim();
      if (localUpstream.toLowerCase() !== "none") {
        try {
          assertLoopbackUrl(localUpstream);
        } catch {
          c.header("X-Rora-Privacy", "local_only");
          return c.json({ error: { message: "local_only blocked: local_only_egress_blocked", type: "upstream_error", code: "local_only_egress_blocked" } }, 503);
        }
      }
    }

    // Cloud routing resolution (only when no alias/tier override from router).
    const cloudRes = resolveCloudTarget(body.model);
    let privacyFallbackLocal = false;
    let isCloudRequest = false;
    let resolvedModel = tierResolve.selectedModel ?? resolveUpstreamModel(body.model, plan.path);

    // ---- Profile routing (rora:*): synchronous policy-intersection selector ----
    // Hoisted so effort/sampling gating sees the contract before dispatch.
    let profileContract: ProfileContract | null = null;
    let gatedEffort: EffortGateResult = { effort: effortResolution.effort, adjusted: "none" };
    let selectedProfile: { id: ProfileId; target: SelectableTarget } | null = null;
    const normalizedProfileModel = normalizeProfileRequest(body.model);
    if (normalizedProfileModel.profile) {
      const profileId = normalizedProfileModel.profile;
      // X-Rora-Exclude-Family: validated at ingress; never invented by the selector.
      const rawExcludeFamily = c.req.header("X-Rora-Exclude-Family");
      let excludeFamily: string | null = null;
      if (rawExcludeFamily !== undefined || profileId === "rora:verify") {
        const canonical = canonicalExcludeFamily(rawExcludeFamily ?? null);
        if (!canonical.ok) {
          return c.json({ error: { message: `invalid X-Rora-Exclude-Family (${canonical.detail}); expected a single canonical family id matching ^[a-z0-9._-]{1,64}$`, type: "invalid_request_error", code: "invalid_exclude_family" } }, 400);
        }
        excludeFamily = canonical.value;
      }
      profileContract = inventory.getProfiles().profiles.find((p) => p.id === profileId) ?? null;
      // Pre-dispatch effort gate: supported_efforts / min / max / allow_client_override /
      // on_unsupported_target, applied before target selection so the clamped
      // effort drives exclusion too.
      gatedEffort = gateEffort(effortResolution.effort, profileContract);
      const profileQuery: SelectionQuery = {
        profile: profileId,
        privacy: plan.privacy === "local_only" ? "local_only" : plan.privacy === "redact" ? "redact" : "none",
        excludeFamily,
        paygExplicitlyAllowed: c.req.header("X-Rora-Allow-Payg") === "true",
        maxCostUsd: e4MaxCostMicrousd !== undefined && Number.isFinite(Number(e4MaxCostMicrousd)) ? Number(e4MaxCostMicrousd) / 1e6 : undefined,
        tierFloor: profileContract?.tier_floor,
        requiredCapabilities: profileContract?.require_capabilities,
        effort: gatedEffort.effort,
        nowMs: Date.now(),
      };
      const profileCandidates = buildSelectableTargets({
        principalModel: resolveUpstreamModel("rora-auto", plan.path),
        localModel: resolveUpstreamModel("rora-fast", plan.path),
        principalProvider: (plan.target?.provider ?? "ollama").toLowerCase(),
        gpuState: gpuGuardState,
      });
      const profileOutcome = selectTarget(profileQuery, profileCandidates);
      if (profileOutcome.kind === "cooldown_429") {
        c.header("Retry-After", String(profileOutcome.retryAfterSec));
        return c.json({ error: { message: `profile ${profileId} targets in 429 cooldown`, type: "upstream_error", code: "cooldown_429" } }, 429);
      }
      if (profileOutcome.kind !== "selected") {
        const noRouteMessage = profileOutcome.kind === "no_route" ? profileOutcome.message : "no compatible target";
        const noRouteCode = profileOutcome.kind === "no_route" ? profileOutcome.code : "no_compatible_target";
        return c.json({ error: { message: noRouteMessage, type: "upstream_error", code: noRouteCode } }, 503);
      }
      selectedProfile = { id: profileId, target: profileOutcome.target };
      resolvedModel = profileOutcome.target.id;
      // Coherent tier gating: the profile winner drives the tier label so
      // guards (e.g. T1 concurrency) apply exactly as for a direct tier alias.
      tierResolve = { ...tierResolve, tier: (["T0", "T1", "T2", "T3"] as const)[profileOutcome.target.tier] as TierName, selectedModel: profileOutcome.target.id };
      if (explain) c.header("X-Rora-Route-Reason", headerSafe(`profile ${profileId} -> ${profileOutcome.target.id}`));
    }
    const effectiveEffort = gatedEffort.adjusted === "ignored_client"
      ? (tierResolve.effectiveEffort != null && tierResolve.effectiveEffort !== effortResolution.effort ? tierResolve.effectiveEffort : null)
      : (gatedEffort.effort ?? tierResolve.effectiveEffort ?? null);
    const routeReason = tierResolve.routeReason;
    if (cloudRes.kind !== "none") {
      if (plan.privacy === "redact" || body.local_only) {
        privacyFallbackLocal = true;
        resolvedModel = resolveUpstreamModel("rora-auto", plan.path);
        c.header("X-Rora-Privacy-Fallback", "local");
      } else if (cloudRes.kind === "missing_key") {
        return c.json({ error: { message: `Cloud provider "${cloudRes.provider}" is not configured (missing API key)`, type: "invalid_request_error", code: "cloud_provider_not_configured" } }, 400);
      } else {
        isCloudRequest = true;
        resolvedModel = cloudRes.target.model;
      }
    }

    const receipts = registry.reserve(body.messages, resolvedModel);
    if (receipts.error) {
      traceError = active.detail = receipts.error;
      return c.json({error:{code:traceError, message:traceError, trace_id:traceId}}, 400);
    }
    if (receipts.warning) active.detail = receipts.warning;

    // Session pinning (X-Rora-Session-Id): preserve model/target/promptVersion across turns.
    const sessionId = c.req.header("x-rora-session-id");
    if (sessionId) {
      const pinned = sessionPins.get(sessionId);
      if (pinned) {
        plan = { ...plan, target: { ...plan.target, model: pinned.model } };
        c.header("X-Rora-Session-Pin", `${pinned.model}|${pinned.target}|${pinned.promptVersion}`);
      } else {
        sessionPins.set(sessionId, { model: plan.target.model, target: `${plan.target.provider}/${plan.target.model}/${plan.target.harness}`, promptVersion: "v1" });
        c.header("X-Rora-Session-Pin", "created");
      }
    }

    // Exact cache lookup only; privacy bypass precedes cache access.
    const hasTools = (Array.isArray(body.tools) && body.tools.length > 0) || body.tool_choice !== undefined || body.messages.some((m) => m.role === "tool" || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0));
    const tuningPick = paramTuner.selectVariant(tunerRequestSeq++);
    // Sampling precedence (Commit 5): request > profile > tuner variant, with
    // pre-dispatch gating (locked params, ignores_sampling_when_reasoning).
    const samplingResolved = resolveSampling(rawBody as Record<string, unknown>, profileContract?.sampling);
    const samplingGated = gateSampling(samplingResolved, profileContract, effectiveEffort !== null);
    const samplingStripped = Boolean(profileContract?.ignores_sampling_when_reasoning) && effectiveEffort !== null && samplingResolved.source !== null;
    const effectiveTemp = samplingStripped ? undefined : samplingGated.temperature ?? tuningPick.variant.params.temperature;
    const effectiveTopP = samplingStripped ? undefined : samplingGated.top_p ?? tuningPick.variant.params.top_p;
    const effectiveMaxTokens = body.max_tokens === undefined && body.max_completion_tokens === undefined ? tuningPick.variant.params.max_tokens : body.max_tokens;
    const useSemantic =
      Boolean(process.env.SEMANTIC_ROUTER_URL) && plan.privacy !== "redact" && !body.local_only;
    const engine = useSemantic ? deps.semanticRouter ?? semanticRouterEngine : deps.ollama ?? ollamaEngine;
    const selectedEngine = isCloudRequest && cloudRes.kind === "ready" ? createCloudEngine(cloudRes.target) : engine;
    const providerLabel = isCloudRequest && cloudRes.kind === "ready" ? cloudRes.target.provider : selectedEngine.name;
    const generation = { model: resolvedModel, reasoning: body.reasoning, reasoning_effort: body.reasoning_effort, temperature: effectiveTemp, top_p: effectiveTopP, max_tokens: effectiveMaxTokens, max_completion_tokens: body.max_completion_tokens, tools: body.tools, tool_choice: body.tool_choice, parallel_tool_calls: body.parallel_tool_calls, response_format: body.response_format, stream_options: body.stream_options, stop: body.stop, seed: body.seed, presence_penalty: body.presence_penalty, frequency_penalty: body.frequency_penalty };
    const privateRequest = plan.privacy !== "passthrough" || body.local_only || VAULT_RE.test(prompt);
    // Inject tier routing headers
    // v0.6.2 Task 2 (Caso B): on every local_only outcome the wire is marked
    // T1 local + explicit privacy — never T2/T3 "free" labels — while routing
    // itself stays untouched (allow_local honored, existing contracts intact).
    if (localOnlyRequest) {
      c.header("X-Rora-Privacy", "local_only");
      c.header("X-Rora-Tier", "T1");
      if (explain) c.header("X-Rora-Route-Reason", headerSafe(localOnlyRouteReason));
      if (explain) c.header("X-Rora-Effort", effectiveEffort ?? "");
    } else if (explain) {
      c.header("X-Rora-Tier", tierResolve.tier);
      c.header("X-Rora-Route-Reason", headerSafe(routeReason));
      c.header("X-Rora-Effort", effectiveEffort ?? "");
    }
    const eligible = !privateRequest && !hasTools && !body.stream && lastUser && !localOnlyRequest;
    cacheStatus = privateRequest ? "BYPASS_PRIVACY" : eligible ? "MISS" : "BYPASS";
    if (eligible) stage("cache");
    const cacheKey = eligible ? canonicalCacheKey({
      effectiveProvider: providerLabel, effectiveModel: resolvedModel, effectiveEffort: effectiveEffort ?? undefined, privacyMode: plan.privacy
    }, { ...generation, messages:body.messages, app_id:body.app_id, user:body.user, sessionId }) : null;
    const id = c.req.header("idempotency-key");
    const idemKey = cacheKey && id ? cacheKey+":"+id : null;
    if (cacheKey) {
      const replay = idemKey ? idem.get(idemKey) : null;
      const hit = replay ?? cache.get(cacheKey).value;
      if (hit != null) {
        cacheStatus = "HIT";
        if (replay != null) c.header("X-Rora-Idempotent-Replay","true");
        if (idemKey) idem.set(idemKey,hit);
        return c.json(explain ? {...hit,rora_plan:plan} : hit);
      }
    }

    const requestPlaceholders: Record<string, string> = {};
    let placeholderSeq = 0;
    let messages = body.messages as ChatMessage[];
    if (plan.privacy === "redact") {
      messages = messages.map((m) => ({ ...m, content: redactIntoPlaceholders(m.content, requestPlaceholders, () => ++placeholderSeq) }));
    }
    const finalizeClientJson = (payload: Record<string, unknown>): Record<string, unknown> => {
      if (Object.keys(requestPlaceholders).length > 0 && process.env.RORA_PRIVACY_UNMASK !== "false") {
        c.header("X-Rora-Privacy-Unmasked", "true");
        return unmaskCompletion(payload, requestPlaceholders);
      }
      return payload;
    };

    const vaultPath = deps.obsidianVaultPath ?? process.env.OBSIDIAN_VAULT_PATH;
    if (lastUser && VAULT_RE.test(prompt) && vaultPath) {
      const provider = new ObsidianMemoryProvider(vaultPath);
      const query = prompt.replace(VAULT_RE, " ").trim() || prompt;
      const searchP = provider.search(query).catch(() => [] as { path: string; excerpt: string }[]);
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const delayP = new Promise<null>((resolve) => {
        watchdog = setTimeout(() => resolve(null), 200);
        watchdog.unref?.();
      });
      const winner = await Promise.race([
        searchP.then((v) => ({ ok: true as const, v })),
        delayP.then(() => ({ ok: false as const })),
      ]).finally(() => clearTimeout(watchdog));
      if (winner.ok && winner.v.length > 0) {
        messages = [
          { role: "system", content: `Vault context:\n${winner.v.map((h) => h.excerpt).join("\n")}` },
          ...messages,
        ];
      }
    }



    // Slow path: dynamic MCP tool filtering via bifrost (graceful fallback to []).
    if (plan.path === "slow") {
      const bifrost = deps.bifrost ?? (process.env.BIFROST_URL ? new BifrostAdapter() : undefined);
      if (bifrost) {
        const tools = await bifrost.filterTools(prompt, 5).catch(() => [] as unknown[]);
        plan = { ...plan, mcp_tools: { allowed_tools: (tools as { name: string }[]).map((t) => t.name), filter_mode: "allowlist" } };
      }
    }

    // Route all SSE through the bounded relay; retain the legacy JSON path.
    // @deprecated v0.6.1: legacy non-stream JSON dispatch (single upstream, no
    // pre-TTFT protection). STILL REACHABLE by design — audit found live
    // callers: every non-stream request from clients created without injected
    // guards (deps.gpuGuard/t1Guard/preTtftTimeoutMs undefined), which covers
    // the v0.5 JSON contract and tests such as tests/tool-registry.test.ts,
    // tests/rc0-cache.test.ts, tests/admin-api.test.ts and
    // tests/v03-cloud-models.test.ts. Do NOT remove before the unified
    // dispatch covers the non-stream path (planned v0.7).
    if (!body.stream && !deps.gpuGuard && !deps.t1Guard && deps.preTtftTimeoutMs === undefined && !t1Lease && !privateRequest) {
    const breaker = getBreaker(selectedEngine.name);
    const abort = createRequestAbortSignal(c.req.raw.signal, deps.upstreamTimeoutMs ?? plan.kill_switch.max_wall_time_ms);
    const upstreamReq = { ...generation, messages, ...(privateRequest ? { loopbackOnly: true } : {}) };
    stage("executor");
    if (!breaker.allow()) {
      abort.dispose();
      receipts.finish?.("retry");
      const fbRes = await tryCloudFailover();
      if (fbRes) return fbRes;
      return c.json({ error: { message: `circuit open for ${selectedEngine.name}`, type: "upstream_error", code: "circuit_open" } }, 503);
    }
    async function tryCloudFailover(): Promise<Response | null> {
      if (receipts.tracked || isCloudRequest || body.stream || process.env.RORA_CLOUD_FALLBACK !== "true" || plan.privacy === "redact" || body.local_only || c.req.raw.signal.aborted) return null;
      for (const fb of getCloudFallbacks().slice(0, 2)) {
        let fbBreaker = getBreaker(`cloud:${fb.provider}`);
        if (!fbBreaker.allow()) continue;
        const fbAbort = createRequestAbortSignal(c.req.raw.signal, deps.upstreamTimeoutMs ?? plan.kill_switch.max_wall_time_ms);
        try {
          const fbCompletion = await createCloudEngine(fb).chat({ ...upstreamReq, model: fb.model }, fbAbort.signal);
          fbBreaker.recordSuccess();
          c.header("X-Rora-Failover", `${fb.provider}/${fb.model}`);
          if (!privateRequest) cacheStatus = "BYPASS";
          if (explain) {
            c.header("X-Rora-Model", fb.model);
            c.header("X-Rora-Provider", fb.provider);
          }
          // local_only never falls back to cloud; guard anyway so a future
          // fail-open change cannot leak provider metadata for local_only.
          if (!localOnlyRequest) recordSpan("post_v1_chat_completions", { "rora.path": plan.path, "rora.privacy": plan.privacy, "rora.provider": fb.provider, "rora.failover": fb.provider, "http.status_code": 200 }, performance.now() - t0);

          registry.publish(completionIds(fbCompletion), fb.model, body.messages);
          const fbOut = finalizeClientJson(fbCompletion as unknown as Record<string, unknown>);
          if (selectedProfile) {
            c.header("X-Rora-Selected-Profile", headerSafe(selectedProfile.id));
            c.header("X-Rora-Selected-Target", headerSafe(fb.model));
            c.header("X-Rora-Selected-Family", headerSafe(familyOf(fb.model)));
          }
          return c.json(explain ? { ...fbOut, rora_plan: plan } : fbOut);
        } catch (fbErr) {
          if (isFailoverEligibleError(fbErr)) fbBreaker.recordFailure();
          continue;
        } finally {
          fbAbort.dispose();
        }
      }
      return null;
    }
    try {
      const completion = await selectedEngine.chat(upstreamReq, abort.signal);
      abort.dispose();
      breaker.recordSuccess();
      // local_only: bypass shared telemetry (buffer + optional OTLP egress).
      if (!localOnlyRequest) recordSpan("post_v1_chat_completions", { "rora.path": plan.path, "rora.privacy": plan.privacy, "rora.cache": cacheStatus, "rora.provider": providerLabel, "http.status_code": 200 }, performance.now() - t0);
      // Verifier + cascade recovery on the slow path when a fallback engine is configured.
      const verifyMode = plan.verifier.mode;
      const fallback = deps.fallbackEngine;
      let final = completion;
      stage("verifier");
      if (!hasTools && !completionIds(completion).length && !body.stream && verifyMode === "deterministic" && fallback) {
        const cascade = await executeWithCascade(
          async () => completion.choices?.[0]?.message?.content ?? "",
          async (reason) => {
            const retry = await fallback.chat(upstreamReq, abort.signal);
            return retry.choices?.[0]?.message?.content ?? "";
          },
          (content) => verifyResponse(content, verifyMode),
        );
        final = { ...completion, choices: [{ index: 0, message: { role: "assistant", content: cascade }, finish_reason: "stop" }] };
      }
      // Non-stream reasoning separation (Commit 5): same target/model contract
      // as the SSE translated mode; never touches tool_calls or json_schema.
      final = needsReasoningRewrite({ model: resolvedModel, provider: providerLabel, effort: effectiveEffort }) ? separateNonStreamReasoning(final) : final;
      const ids = completionIds(final);
      registry.publish(ids, resolvedModel, body.messages);
      receipts.finish?.("resolved");
      if (ids.length) {
        if (!privateRequest) cacheStatus = "BYPASS";
      } else {
        if (cacheKey) cache.set(cacheKey, final);
        if (idemKey) idem.set(idemKey, final);
      }
      if (!isCloudRequest) paramTuner.recordOutcome(tuningPick.role, { verifierPassed: true, latencyMs: Math.round(performance.now() - t0) }, tuningPick.variant.variantId);
      if (explain) {
        c.header("X-Rora-Path", plan.path);
        c.header("X-Rora-Privacy", plan.privacy);
        c.header("X-Rora-Target", `${plan.target.provider}/${plan.target.model}/${plan.target.harness}`);
        c.header("X-Rora-Model", resolvedModel);
        c.header("X-Rora-Provider", providerLabel);
        c.header("X-Rora-Variant", tuningPick.variant.variantId);
      }
      const outFinal = finalizeClientJson(final as unknown as Record<string, unknown>);
      emitProfileDiagnostics(c, selectedProfile, resolvedModel, false, outFinal, selectedProfile ? inventory.getProfiles().profiles.find((p) => p.id === selectedProfile.id)?.pricing : undefined);
      return c.json(explain ? { ...outFinal, rora_plan: plan } : outFinal);
    } catch (e) {
      const aborted = abort.signal.aborted;
      receipts.finish?.(!aborted && e instanceof Error && e.message === "upstream 503" ? "retry" : "ambiguous");
      abort.dispose();
      if (!c.req.raw.signal.aborted && isFailoverEligibleError(e)) breaker.recordFailure();
      const fbRes = await tryCloudFailover();
      if (fbRes) return fbRes;
      const msg = String(e);
      const upstreamMatch = msg.match(/upstream (\d{3})/);
      const status = aborted || msg.includes("timed out") ? 504 : upstreamMatch ? Number(upstreamMatch[1]) : 502;
      const code = status === 504 ? "upstream_timeout" : upstreamMatch ? "upstream_error" : "upstream_unavailable";
      return c.json({ error: { message: msg, type: "upstream_error", code } }, status as ContentfulStatusCode);
    }
    }
    stage("executor");
    const first = { tier: tierResolve.tier, engine: selectedEngine, model: resolvedModel, provider: providerLabel };
    const attempts = [first];
    if (!privateRequest && !receipts.tracked && !isCloudRequest && process.env.RORA_CLOUD_FALLBACK === "true" && first.tier !== "T0") {
      const targets = getCloudFallbacks();
      for (const tier of ["T2", "T3"] as const) {
        if (tier <= first.tier) continue;
        const target = targets.find(x => x.model.endsWith(":free") === (tier === "T2"));
        if (target) attempts.push({ tier, engine: createCloudEngine(target), model: target.model, provider: target.provider });
      }
    }
    for (const attempt of attempts) {
      const { tier, engine, model: resolvedModel, provider: providerLabel } = attempt;
      const breaker = getBreaker(engine.name);
      if (c.req.raw.signal.aborted) {
        return c.json({ error: { message: "Client aborted", type: "upstream_error", code: "client_abort" } }, 499 as ContentfulStatusCode);
      }
      // Routing already reserved T1. Never carry that slot into a fallback.
      if (!breaker.allow()) {
        t1Lease?.release();
        t1Lease = null;
        if (attempt !== attempts[attempts.length - 1]) continue;
        receipts.finish?.("retry");
        return c.json({ error: { message: `circuit open for ${engine.name}`, type: "upstream_error", code: "circuit_open" } }, 503 as ContentfulStatusCode);
      }
      // v0.6.1: in-memory 429 cooldown (Retry-After). A cooled engine is skipped
      // without spending a fetch while a later attempt can still serve the
      // request. On the LAST attempt the fetch still runs: the v0.5 4xx
      // passthrough contract (tests/server-block6a "4xx preserve status and
      // Retry-After" posts consecutive 429/408 to one app and expects a fetch
      // per request) must keep observing the real upstream status.
      const cooldownRemainingMs = rateCooldown.remainingMs(engine.name);
      if (cooldownRemainingMs > 0 && attempt !== attempts[attempts.length - 1]) {
        t1Lease?.release();
        t1Lease = null;
        continue;
      }
      const abort = createRequestAbortSignal(c.req.raw.signal, deps.upstreamTimeoutMs ?? plan.kill_switch.max_wall_time_ms);
      let pending: import("node:stream/web").ReadableStreamDefaultReader<Uint8Array> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let transferred = false;
      const upstream = new AbortController();
      let preTtftExpired = false;
      try {
        const {payload, appliedEffort} = normalizeProviderPayload(generation, { tier, providerKind: providerLabel, effectiveEffort });
        const upstreamReq = { ...payload, model: resolvedModel, messages, ...(privateRequest ? { loopbackOnly: true } : {}) };
        if (explain) {
          c.header("X-Rora-Tier", localOnlyRequest ? "T1" : tier);
          c.header("X-Rora-Effort", appliedEffort);
        }
        abort.signal.throwIfAborted();
        if (body.stream) {
          timer = setTimeout(() => {
            preTtftExpired = true;
            upstream.abort();
          }, deps.preTtftTimeoutMs ?? 15000);
          timer.unref?.();
          const signal = AbortSignal.any([abort.signal, upstream.signal]);
          const up = await engine.chatStream(upstreamReq, signal);
          let reader: import("node:stream/web").ReadableStreamDefaultReader<Uint8Array> = (up.body as unknown as ReadableStream<Uint8Array>).getReader() as unknown as import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>;
          // SSE dual-mode (Commit 5): the mode is chosen by the target/model
          // contract, never by a client-supplied custom header. Translated mode
          // (chunk-safe, 64 KiB pre-TTFT bound) when the winning model is a
          // reasoning-tag family with an active effort; raw byte-exact
          // passthrough otherwise.
          if (needsReasoningRewrite({ model: resolvedModel, provider: providerLabel, effort: effectiveEffort })) {
            reader = createNormalizingReader(reader, { maxBufferBytes: deps.maxPreTtftBytes ?? 65536 }) as unknown as import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>;
          }
          pending = reader;
          // Legacy pass-through commits headers immediately and buffers zero bytes.
          // Guarded dispatch must validate a bounded prefix before it can fail over.
          // v0.6.1 (G9): multi-attempt chains never pass through — the bounded
          // pre-TTFT prefix is what makes cloud-only failover observable before
          // the first token. Single-attempt legacy clients keep immediate headers.
          const passThrough = !deps.gpuGuard && !deps.t1Guard && !t1Lease &&
            deps.preTtftTimeoutMs === undefined && deps.maxPreTtftBytes === undefined &&
            attempts.length <= 1 &&
            (!privateRequest || !isCloudRequest);
          const prefix = passThrough ? [] : await readSsePrefix(reader, signal, deps.maxPreTtftBytes);
          clearTimeout(timer);
          signal.throwIfAborted();
        breaker.recordSuccess();
        const streamHeaders: Record<string, string> = { "content-type": "text/event-stream", "cache-control": "no-store" };
        if (privacyFallbackLocal) streamHeaders["X-Rora-Privacy-Fallback"] = "local";
        if (localOnlyRequest) {
          streamHeaders["X-Rora-Privacy"] = "local_only";
          streamHeaders["X-Rora-Tier"] = "T1";
          if (explain) streamHeaders["X-Rora-Route-Reason"] = headerSafe(localOnlyRouteReason);
        }
        if (explain) {
          streamHeaders["X-Rora-Path"] = plan.path;
          streamHeaders["X-Rora-Model"] = resolvedModel;
          streamHeaders["X-Rora-Provider"] = providerLabel;
        }
        if (selectedProfile) {
          streamHeaders["X-Rora-Selected-Profile"] = headerSafe(selectedProfile.id);
          streamHeaders["X-Rora-Selected-Target"] = headerSafe(resolvedModel);
          streamHeaders["X-Rora-Selected-Family"] = headerSafe(familyOf(resolvedModel));
        }
        const rec = recordTrace("", path, privacy, performance.now()-t0, null, steps);
        rec.trace_id = traceId; rec.cache_status = cacheStatus; rec.stream_complete_ms = null;
        if (explain) {
          streamHeaders["X-Rora-Tier"] = localOnlyRequest ? "T1" : tier;
          streamHeaders["X-Rora-Effort"] = appliedEffort;
        }
        const lease = t1Lease;
        let index = 0, closed = false;
        const events = new ToolEvents();
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        let idle: ReturnType<typeof setTimeout> | undefined;
        function finish(cancel = false, reason?: unknown) {
          if (closed) return;
          closed = true;
          clearTimeout(idle);
          signal.removeEventListener("abort", onAbort);
          abort.dispose();
          lease?.release();
          releaseSlot();
          if (cancel) {
            upstream.abort();
            void reader.cancel(reason).catch(() => {});
          }
        }
        function onAbort() {
          if (closed) return;
          finish(true, signal.reason);
          controller.error(signal.reason);
        }
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            controller = ctrl;
            signal.addEventListener("abort", onAbort, { once: true });
          },
          async pull(ctrl) {
            let chunk: Awaited<ReturnType<typeof reader.read>>;
            try {
              if (index < prefix.length) {
                chunk = { done: false, value: prefix[index++]! };
              } else {
                idle = setTimeout(() => {
                  if (closed) return;
                  const error = new Error("stream_idle_timeout");
                  finish(true, error);
                  rec.error = error.message;
                  receipts.finish?.("ambiguous");
                  ctrl.error(error);
                }, deps.streamIdleTimeoutMs ?? 60_000);
                idle.unref?.();
                try { chunk = await reader.read(); } finally { clearTimeout(idle); }
              }
            } catch (error) {
              if (closed) return;
              finish(true, error);
              receipts.finish?.("ambiguous");
              rec.error = "upstream_stream_error";
              ctrl.error(error);
              return;
            }
            if (closed) return;
            try {
              if (chunk.done) {
                registry.publish(events.finish(), resolvedModel, body.messages);
                receipts.finish?.("resolved");
                rec.stream_complete_ms = performance.now() - t0;
                finish();
                ctrl.close();
              } else {
                events.feed(chunk.value);
                ctrl.enqueue(chunk.value);
              }
            } catch (error) {
              finish(true, error);
              receipts.finish?.("ambiguous");
              rec.error = error instanceof Error && error.message === "truncated_stream"
                ? "truncated_stream" : "invalid_tool_call_id";
              ctrl.close();
            }
          },
          cancel(reason) {
            finish(true, reason);
            receipts.finish?.("ambiguous");
            rec.error = "client_cancelled";
          },
        }, { highWaterMark: 0 });
        const response = new Response(stream, { status: 200, headers: streamHeaders });
        transferred = true;
        streamOwnsSlot = true;
        t1Lease = null;
        return response;
      }
      const completion = await engine.chat(upstreamReq, abort.signal);
      breaker.recordSuccess();
      // local_only: bypass shared telemetry (buffer + optional OTLP egress).
      if (!localOnlyRequest) recordSpan("post_v1_chat_completions", { "rora.path": plan.path, "rora.privacy": plan.privacy, "rora.cache": cacheStatus, "rora.provider": providerLabel, "http.status_code": 200 }, performance.now() - t0);
      // Verifier + cascade recovery on the slow path when a fallback engine is configured.
      const verifyMode = plan.verifier.mode;
      const fallback = privateRequest || attempt !== first ? undefined : deps.fallbackEngine;
      let final = completion;
      stage("verifier");
      if (!hasTools && !completionIds(completion).length && !body.stream && verifyMode === "deterministic" && fallback) {
        const cascade = await executeWithCascade(
          async () => completion.choices?.[0]?.message?.content ?? "",
          async (reason) => {
            const retry = await fallback.chat(upstreamReq, abort.signal);
            return retry.choices?.[0]?.message?.content ?? "";
          },
          (content) => verifyResponse(content, verifyMode),
        );
        final = { ...completion, choices: [{ index: 0, message: { role: "assistant", content: cascade }, finish_reason: "stop" }] };
      }
      const ids = completionIds(final);
      registry.publish(ids, resolvedModel, body.messages);
      receipts.finish?.("resolved");
      if (ids.length || attempt !== first || privateRequest) {
        if (!privateRequest) cacheStatus = "BYPASS";
      } else {
        // Post-failover save rule: when the winning attempt differs from the
        // initial resolution, cache under the winner's key only.
        const winnerDiffers = resolvedModel !== first.model || providerLabel !== first.provider;
        const saveKey = eligible && cacheKey && winnerDiffers
          ? canonicalCacheKey(
              { effectiveProvider: providerLabel, effectiveModel: resolvedModel, effectiveEffort: effectiveEffort ?? undefined, privacyMode: plan.privacy },
              { ...generation, messages: body.messages, app_id: body.app_id, user: body.user, sessionId },
            )
          : cacheKey;
        if (saveKey) cache.set(saveKey, final);
        if (saveKey && id) idem.set(saveKey + ":" + id, final);
      }
      if (!isCloudRequest) paramTuner.recordOutcome(tuningPick.role, { verifierPassed: true, latencyMs: Math.round(performance.now() - t0) }, tuningPick.variant.variantId);
      if (explain) {
        c.header("X-Rora-Path", plan.path);
        c.header("X-Rora-Privacy", plan.privacy);
        c.header("X-Rora-Target", `${plan.target.provider}/${plan.target.model}/${plan.target.harness}`);
        c.header("X-Rora-Model", resolvedModel);
        c.header("X-Rora-Provider", providerLabel);
        c.header("X-Rora-Variant", tuningPick.variant.variantId);
      }
      const outFinal = finalizeClientJson(final as unknown as Record<string, unknown>);
      emitProfileDiagnostics(c, selectedProfile, resolvedModel, false, outFinal, selectedProfile ? inventory.getProfiles().profiles.find((p) => p.id === selectedProfile.id)?.pricing : undefined);
      return c.json(explain ? { ...outFinal, rora_plan: plan } : outFinal);
      } catch (e) {
        upstream.abort();
        if (pending) void pending.cancel().catch(() => {});
        const msg = String(e);
        const status = Number(msg.match(/upstream (\d{3})/)?.[1]);
        const clientAbort = c.req.raw.signal.aborted;
        const retry = status ? (body.stream ? [408,429,500,502,503,504].includes(status) : status === 408 || status === 429 || status >= 500) : preTtftExpired || abort.signal.aborted || /pre_ttft|timeout|abort|network|fetch|socket|ECONN/i.test(msg) || !!pending;
        // v0.6.1: record the in-memory 429 cooldown before any continue/return,
        // reading the Retry-After header preserved by the adapter. 429 stays
        // excluded from circuit-breaker failures (Blocco 6A contract below).
        if (status === 429) rateCooldown.record429(engine.name, (e as { retryAfter?: string | null }).retryAfter);
        if (!clientAbort && retry && (!status || status >= 500)) breaker.recordFailure();
        if (!clientAbort && retry && attempt !== attempts[attempts.length - 1]) continue;
        if (clientAbort) return c.json({ error: { message: "Client aborted", type: "upstream_error", code: "client_abort" } }, 499 as ContentfulStatusCode);
        // Blocco 6A: v0.5-compatible upstream error mapping on the single unified dispatch.
        let finalStatus: number; let code: string;
        if (status) {
          finalStatus = status;
          code = "upstream_error";
          if (e instanceof Error && "retryAfter" in e && typeof e.retryAfter === "string") {
            c.header("Retry-After", e.retryAfter);
          }
        }
        else if (abort.signal.aborted || msg.includes("timed out")) { finalStatus = 504; code = "upstream_timeout"; }
        else if (preTtftExpired || /pre_ttft/.test(msg)) { finalStatus = 503; code = "upstream_error"; }
        else { finalStatus = 502; code = "upstream_unavailable"; }
        return c.json({ error: { message: msg || "Upstream unavailable", type: "upstream_error", code } }, finalStatus as ContentfulStatusCode);
      } finally {
        clearTimeout(timer);
        if (!transferred) {
          abort.dispose();
          t1Lease?.release();
          t1Lease = null;
        }
      }
    }
    return c.json({error:{message:"No upstream"}}, 503);
    } finally {
      t1Lease?.release();
      if (!streamOwnsSlot) releaseSlot();
    }
    };
    let opOutcomeStatus: "done" | "failed" = "failed";
    let opHttpStatus: number | undefined;
    let response: Response;
    try {
      response = await handle();
      opOutcomeStatus = response.ok ? "done" : "failed";
      opHttpStatus = response.status;
    } finally {
      // Guaranteed transition out of in-flight, even on unexpected throws.
      if (e4OpRegistered) opRegistry.finish(e4OpId!, opOutcomeStatus, opHttpStatus);
    }
    const last = active;
    stage("telemetry");
    if (!response.ok) last.status = "fail";
    response.headers.set("X-Rora-Trace-Id",traceId);
    response.headers.set("X-Rora-Cache",cacheStatus);
    if (!response.headers.get("content-type")?.startsWith("text/event-stream")) {
      const rec = recordTrace("",path,privacy,performance.now()-t0,response.ok ? null : (traceError ?? "HTTP "+response.status),steps);
      rec.trace_id = traceId;
      rec.cache_status = cacheStatus;
      rec.latency_ms = performance.now()-t0;
    }
    active.status = "ok";
    active.ms = performance.now()-since;
    return response;
  });

  app.post("/v1/responses", async (c) => {
    const t0 = performance.now();
    let body: z.infer<typeof ResponsesRequestSchema>;
    try {
      body = ResponsesRequestSchema.parse(await c.req.json());
    } catch {
      return c.json({ error: { message: "invalid_body", type: "invalid_request_error", code: "invalid_body" } }, 400);
    }
    const messages = typeof body.input === "string"
      ? [{ role: "user", content: body.input }]
      : body.input;
    const prompt = messages.find((m) => m.role === "user")?.content ?? "";
    const pipeline = await runPipeline({ prompt, messages, model: body.model, temperature: body.temperature, max_tokens: body.max_output_tokens, app_id: body.app_id, local_only: body.local_only });
    const status = pipeline.status;
    recordSpan("post_v1_responses", { "http.status_code": status }, performance.now() - t0);
    if (pipeline.status >= 400) return pipeline;
    const completion = (await pipeline.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = completion.choices?.[0]?.message?.content ?? "";
    return c.json({
      id: `resp_${randomUUID()}`,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "completed",
      model: body.model ?? "rora-auto",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
      output_text: text,
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  });

  // --- Anthropic-compatible messages API (delegates to /v1/chat/completions) ---

  app.post("/v1/messages", async (c) => {
    let rawBody: Record<string, unknown>;
    try {
      rawBody = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ type: "error", error: { type: "invalid_request_error", message: "invalid_body" } }, 400);
    }
    if (!Array.isArray(rawBody.messages)) {
      return c.json({ type: "error", error: { type: "invalid_request_error", message: "invalid_body" } }, 400);
    }
    const requestedModel = typeof rawBody.model === "string" && rawBody.model ? rawBody.model : "rora-auto";
    const oaiBody = anthropicToOpenAiRequest(rawBody);
    const headers: Record<string, string> = { "content-type": "application/json" };
    const auth = c.req.header("authorization");
    const apiKey = c.req.header("x-api-key");
    if (auth) headers.authorization = auth;
    else if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    for (const h of ["x-rora-key", "x-rora-session-id", "x-controlplane-explain", "idempotency-key"]) {
      const v = c.req.header(h);
      if (v) headers[h] = v;
    }
    const internalUrl = new URL("/v1/chat/completions", c.req.url).toString();
    const up = await app.fetch(new Request(internalUrl, { method: "POST", headers, body: JSON.stringify(oaiBody), signal: c.req.raw.signal }));
    const roraHeaders: Record<string, string> = {};
    for (const h of ["x-rora-privacy-fallback", "x-rora-privacy", "x-rora-failover", "x-rora-model", "x-rora-provider", "x-rora-cache", "x-rora-tier", "x-rora-route-reason", "x-rora-effort", "retry-after"]) {
      const v = up.headers.get(h);
      if (v) roraHeaders[h] = v;
    }
    if (up.status >= 400) {
      const retryAfter = up.headers.get("Retry-After");
      if (retryAfter) c.header("Retry-After", retryAfter);
      let message = "upstream_error";
      try {
        const err = (await up.json()) as { error?: { message?: string; code?: string } };
        if (err?.error?.code === "server_overloaded") return c.json({ type: "error", error: err.error }, 503);
        if (err?.error?.message) message = err.error.message;
      } catch { /* keep default */ }
      return c.json({ type: "error", error: { type: "api_error", message } }, up.status as ContentfulStatusCode, roraHeaders);
    }
    if (rawBody.stream === true && up.body) {
      return new Response(openAiSseToAnthropicSse(up.body, requestedModel), { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store", ...roraHeaders } });
    }
    const json = (await up.json()) as Record<string, unknown>;
    return c.json(openAiToAnthropicResponse(json, requestedModel), 200, roraHeaders);
  });

  // --- Telemetry API ---

  app.get("/api/traces", (c) => {
    const limit = Number(c.req.query("limit") ?? 50);
    return c.json(getTraces(limit));
  });

  app.get("/api/metrics", (c) => {
    const agg = pushSnapshot();
    return c.json({ aggregate: agg, snapshots: getSnapshots() });
  });

  app.get("/api/evals", (c) => {
    return c.json(runEvals());
  });

  app.get("/api/upstream", (c) => {
    try {
      const path = join(process.cwd(), "config", "upstream.yaml");
      const raw = readFileSync(path, "utf-8");
      const data = parseYaml(raw);
      return c.json(data);
    } catch (e) {
      return c.json({ error: "failed_to_load_upstream", detail: String(e) }, 500);
    }
  });

  app.get("/api/status", async (c) => {
    const uptime_s = Math.round((Date.now() - STARTED_AT) / 1000);

    // Probe non-core services dynamically.
    const probes: Array<{ name: string; url?: string; env?: string; path: string }> = [
      { name: "semantic-router", env: "SEMANTIC_ROUTER_URL", path: "/health" },
      { name: "harness-router", env: "HARNESS_ROUTER_URL", path: "/api/harness" },
      { name: "bifrost", env: "BIFROST_URL", path: "/health" },
      { name: "openviking", env: "OPENVIKING_URL", path: "/health" },
      { name: "graphiti", env: "GRAPHITI_URL", path: "/health" },
    ];

    const components: Array<{ name: string; status: string }> = [
      { name: "control-plane", status: "ok" },
      { name: "redis", status: "configured (profile core)" },
      { name: "phoenix", status: "configured (profile core, :6006)" },
    ];

    for (const probe of probes) {
      const url = process.env[probe.env ?? ""];
      if (!url) {
        components.push({ name: probe.name, status: "not configured" });
        continue;
      }
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);
        const healthUrl = new URL(probe.path, url).toString();
        const r = await fetch(healthUrl, { signal: controller.signal, redirect: "manual" });
        clearTimeout(timeout);
        const status = r.ok
          ? "healthy"
          : r.status === 401 || r.status === 403 || r.status === 307 || r.status === 308
            ? `authentication required (${r.status})`
            : `unreachable (${r.status})`;
        components.push({ name: probe.name, status });
      } catch (e) {
        components.push({ name: probe.name, status: `error (${String(e).slice(0, 40)})` });
      }
    }

    let routingRecommendations: unknown[] = [];
    try {
      routingRecommendations = await inventory.recommendations();
    } catch {
      /* keep empty on discovery failure */
    }

    return c.json({
      service: "rora",
      version: "0.1.0-pre-alpha",
      uptime_s,
      started_at: new Date(STARTED_AT).toISOString(),
      components,
      routing_recommendations: routingRecommendations,
    });
  });

  // --- LM Studio dynamic model switching ---

  app.get("/api/models", async (c) => {
    const models = await listModels();
    return c.json({
      lmstudio_url: process.env.LMSTUDIO_URL ?? "http://host.docker.internal:1234/v1",
      count: models.length,
      models: models.map((m) => m.id),
    });
  });

  app.get("/api/model-suggest", async (c) => {
    const prompt = c.req.query("prompt") ?? "";
    const models = await listModels();
    const plan = suggestSwitch(models, prompt);
    return c.json({ suggestion: plan, available: models.map((m) => m.id) });
  });

  // --- Real LLM execution with dynamic model switching ---

  app.post("/v1/execute", async (c) => {
    const t0 = performance.now();
    let body: PlanRequest;
    try {
      const raw = await c.req.json();
      if (typeof raw?.prompt !== "string") throw new Error("missing prompt");
      body = raw as PlanRequest;
    } catch {
      return c.json({ error: "invalid_body", detail: "expected JSON with string field 'prompt'" }, 400);
    }

    const plan = classify(body);
    const models = selectExecutionModels(await listModels());
    const modelIds = models.map((m) => m.id);
    const result = await executePlan(plan, body.prompt, modelIds);
    const latency = Math.round((performance.now() - t0) * 100) / 100;

    // Record trace with actual execution details.
    const steps: TraceStep[] = [
      { name: "intake", detail: `prompt length=${body.prompt.length}`, status: "ok", ms: 0 },
      { name: "L0 classify", detail: `path=${plan.path} privacy=${plan.privacy}`, status: "ok", ms: 0 },
      { name: "model select", detail: `backend=${result.backend} model=${result.model_used}`, status: result.error ? "fail" : "ok", ms: 0 },
      { name: "execute", detail: result.error ?? `response length=${result.text.length}`, status: result.error ? "fail" : "ok", ms: result.ms },
    ];
    recordTrace((plan.privacy !== "passthrough" ? redactSensitiveText(body.prompt) : body.prompt).slice(0, 80), plan.path, plan.privacy, latency, result.error ?? null, steps);

    return c.json({ plan, execution: result, latency_ms: latency });
  });

  // --- LoRA auto-download scanner ---

  app.get("/api/loras/scan", async (c) => {
    const localModels = await scanLocalModels();
    // For each unique family keyword, search HF for adapters.
    const families = new Set(localModels.map((m) => extractFamilyKeyword(m.id)));
    const adapterCandidates: Record<string, unknown[]> = {};
    for (const fam of families) {
      const adapters = await findAdaptersForKeyword(fam);
      if (adapters.length > 0) adapterCandidates[fam] = adapters;
    }
    return c.json({ local_models: localModels, adapter_candidates: adapterCandidates });
  });

  app.post("/api/loras/download", async (c) => {
    let body: { repo_id?: string; url?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid_body" }, 400);
    }
    if (!body.repo_id || !body.url) {
      return c.json({ error: "missing_fields", detail: "repo_id and url required" }, 400);
    }
    const result = await downloadAdapter(body.repo_id, body.url);
    return c.json(result);
  });

  // --- Panel UI ---

  app.get("/", (c) => {
    try {
      const path = join(process.cwd(), "src", "panel", "index.html");
      const html = readFileSync(path, "utf-8");
      return c.html(html);
    } catch {
      return c.text("Panel not found. Ensure src/panel/index.html exists.", 404);
    }
  });

  app.get("/ui", (c) => c.html(renderDashboardHtml(PACKAGE_VERSION)));

  // v0.6.2 Task 1: expose the GpuGuard handle so the real bootstrap (and only
  // it) can start/stop polling without re-creating the guard. createApp itself
  // never starts background timers: tests importing this module stay clean.
  return Object.assign(app, { inFlightTotal: () => inFlight, gpuGuard });
}

/**
 * v0.6.2 Task 1: wire the GpuGuard lifecycle into the real runtime only.
 * startRuntime() starts GPU polling, registers SIGINT/SIGTERM shutdown once,
 * and returns an idempotent stop() that both stops the guard and removes the
 * signal listeners (no leaks, no Bun test warnings). Only the entrypoint
 * (`bun run src/server.ts`, guarded by import.meta.main) calls this: imports
 * of createApp() in tests never start polling or background timers.
 */
export interface RuntimeHandle {
  stop(): Promise<void>;
}

export function startRuntime(app: ReturnType<typeof createApp>, opts?: { onSignal?: () => void }): RuntimeHandle {
  app.gpuGuard.start();
  let stopped = false;
  const onSignal = () => {
    void app.gpuGuard.stop();
    if (opts?.onSignal) opts.onSignal();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return {
    stop: async () => {
      if (stopped) return;
      stopped = true;
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      await app.gpuGuard.stop();
    },
  };
}

const app = createApp();
if (import.meta.main) {
  // Real server boot (not a test import): GPU polling starts here.
  // SIGINT/SIGTERM must actually terminate the real process: stop the GPU
  // guard, then exit so bun/native servers do not hang on a second signal.
  startRuntime(app, { onSignal: () => process.exit(0) });
}
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 4000);

export default {
  hostname: host,
  port,
  fetch: app.fetch,
};

console.log(`[rora] control-plane listening on ${host}:${port} (v${PACKAGE_VERSION})`);