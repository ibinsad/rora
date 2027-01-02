import { normalizeProviderPayload, resolveReasoningEffort, resolveSampling, gateEffort, gateSampling, checkMaxTokens, type EffortGateResult, type EffortContract } from "./core/3-router/param-normalizer";
import { readSsePrefix } from "./core/3-router/sse-pre-ttft";
import { UpstreamStages } from "./core/4-telemetry/upstream-stages";
import { Hono } from "hono";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { classifyL0, detectL0, type PlanRequest } from "./core/2-planner/classifier";
import type { DirectorMode } from "./core/contracts";
import { recordTrace, getTraces, pushSnapshot, getSnapshots, type TraceStep, type DecisionReceipt } from "./core/4-telemetry/store";
import { sseLimit, TRANSLATED_DONE } from "./adapters/sse-frames";
import { QuotaGuard } from "./core/quota/quota-guard";
import { LiveCounters } from "./core/4-telemetry/live-counters";
import { runEvals } from "./core/4-telemetry/evals";
import { renderPrometheus } from "./core/4-telemetry/prometheus";
import { listModels, suggestSwitch, selectExecutionModels } from "./core/3-router/lmstudio";
import { ModelInventory } from "./core/3-router/model-inventory";
import { resolveTierSynchronous, type TierName, type TierRouteResult, type TierResolveOpts, type GpuState } from "./core/3-router/tier-router";
import { StickyRouter, deriveStickyKey, type StickyClass } from "./core/3-router/sticky-router";
import { EwmaScorer } from "./core/3-router/ewma-scorer";
import { checkSchemaSupport, validateAgainstSchema, validateToolCalls } from "./core/3-router/schema-validator";
import { DispatchBudget, targetIdentity } from "./core/3-router/dispatch-budget";
import { hedgeEligible, raceSseHedge, type HedgeLeg } from "./core/3-router/hedge";
import { cascadeSupported, decideCascade } from "./core/3-router/cascade";
import { type ProfileContract } from "./core/3-router/models";
import { estimateTokens } from "./core/3-router/context-guard";
import { Pacer, paceRule, type PaceTicket } from "./core/3-router/pacer";
import { SessionBreaker } from "./core/3-router/session-breaker";
import { createNormalizingReader, needsReasoningRewrite, separateNonStreamReasoning } from "./core/3-router/sse-normalizer";
import { GpuGuard, type GpuSnapshot, type VramEstimateInput } from "./core/3-router/gpu-guard";
import { executePlan, redactSensitiveText } from "./core/5-executor/executor";
import { T1ConcurrencyGuard, type T1Lease, type T1Priority } from "./core/3-router/t1-concurrency";
import { assertLoopbackUrl } from "./core/0-gateway/resilience"; // Added for egress guard - REMOVE LATER
import { scanLocalModels, findAdaptersForKeyword, downloadAdapter, extractFamilyKeyword } from "./core/3-router/lora-scanner";
import {
  PROFILE_IDS,
  LEGACY_ALIAS_IDS,
  normalizeProfileRequest,
  canonicalExcludeFamily,
  selectTarget,
  describeResolution,
  type ResolutionTarget,
  familyOf,
  type ProfileId,
  type SelectableTarget,
  type SelectionQuery,
} from "./core/3-router/profile-selector";
import { OpRegistry } from "./core/0-gateway/op-registry";
import { ConfigSnapshotStore, type ConfigPairSnapshot } from "./core/3-router/config-snapshot";
import { redactSensitiveData, unmaskCompletion } from "./core/1-ingress/privacy";
import { CircuitBreaker, createRequestAbortSignal } from "./core/0-gateway/resilience";
import { RateLimitCooldown } from "./core/0-gateway/rate-limit-cooldown";
import { GatewayAuthBudget, loadApps, type AppGrant } from "./core/0-gateway/auth-budget";
import { loadQuotaScopes, type QuotaScopePolicy } from "./core/0-gateway/quota-scopes";
import { IdempotencyCache } from "./core/0-gateway/idempotency";
import { SessionPinStore } from "./core/0-gateway/session-pin";
import { SemanticCache } from "./core/1-ingress/semantic-cache";
import { canonicalCacheKey } from "./cache/canonicalKey";
import { BifrostAdapter } from "./adapters/tools/bifrost";
import { executeWithCascade, verifyResponse } from "./core/5-verification/verifier";
import { classifyL1 } from "./core/2-planner/l1-classifier";
import { ollamaEngine } from "./adapters/routers/ollama";
import { anthropicToOpenAiRequest, openAiToAnthropicResponse, openAiSseToAnthropicSse } from "./adapters/anthropic-translate";
import { responsesToOpenAiRequest, openAiToResponsesResponse, openAiSseToResponsesSse } from "./adapters/responses-translate";
import type { ChatEngine, ChatMessage } from "./adapters/routers/openai-compat";
import { buildModelsUrl, resolveLocalApiKey } from "./adapters/routers/openai-compat";
import { semanticRouterEngine } from "./adapters/routers/semantic-router";
import {
  resolveCloudTarget,
  createCloudEngine,
  getCloudFallbacks,
  type CloudTarget,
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
  privacy: z.enum(["local_only", "redact", "passthrough", "zdr"]).optional(),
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
  stream: z.boolean().optional(),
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
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOCAL_HOST_RE = /^(127\.0\.0\.1|\[::1\]|localhost)(:\d{1,5})?$/;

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
type DispatchTarget = SelectableTarget & { cloud?: CloudTarget };

function buildSelectableTargets(params: {
  principalModel: string;
  localModel: string;
  principalProvider: string;
  gpuState: GpuState;
}): DispatchTarget[] {
  const targets: DispatchTarget[] = [];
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
      cloud: fb,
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
/**
 * Cost estimate for one billed attempt, in USD. Returns null when the data is
 * incomplete: never a placeholder zero. Shared by the X-Rora-Estimated-Cost-Usd
 * header and by the Commit 10 dispatch budget, which sums the cost of EVERY
 * billed `200` attempt, discarded ones included.
 */
function estimateCostUsd(
  finalJson: unknown,
  pricing?: { input_per_mtok: number; cached_input_per_mtok?: number; output_per_mtok: number },
): number | null {
  if (!pricing || !finalJson) return null;
  const usage = (finalJson as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown } } }).usage;
  const prompt = usage?.prompt_tokens;
  const completion = usage?.completion_tokens;
  if (typeof prompt !== "number" || typeof completion !== "number") return null;
  const cachedRaw = usage?.prompt_tokens_details?.cached_tokens;
  const cachedTokens = typeof cachedRaw === "number" ? Math.max(0, Math.min(cachedRaw, prompt)) : 0;
  return ((prompt - cachedTokens) * pricing.input_per_mtok
    + cachedTokens * (pricing.cached_input_per_mtok ?? pricing.input_per_mtok)
    + completion * pricing.output_per_mtok) / 1e6;
}

function emitProfileDiagnostics(
  c: { header: (name: string, value: string) => void },
  selectedProfile: { id: ProfileId; target: SelectableTarget } | null,
  finalModelId: string,
  stream: boolean,
  finalJson: unknown | null,
  pricing?: { input_per_mtok: number; cached_input_per_mtok?: number; output_per_mtok: number },
  extraCostUsd = 0,
): void {
  if (!selectedProfile) return;
  c.header("X-Rora-Selected-Profile", headerSafe(selectedProfile.id));
  c.header("X-Rora-Selected-Target", headerSafe(finalModelId));
  c.header("X-Rora-Selected-Family", headerSafe(familyOf(finalModelId)));
  if (stream) return;
  const costUsd = estimateCostUsd(finalJson, pricing);
  if (costUsd === null) return;
  // The reported cost is the SUM of every billed attempt, discarded cascade
  // attempts included: the escalation is never free.
  c.header("X-Rora-Estimated-Cost-Usd", (costUsd + extraCostUsd).toFixed(6));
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
  configSnapshotStore?: ConfigSnapshotStore;
  estimateVram?: (model: string, request: Readonly<Record<string, unknown>>) => VramEstimateInput;
  /** Commit 10: shared cap on total physical bytes read upstream. Default: none. */
  maxUpstreamBytes?: number;
  t1Guard?: T1ConcurrencyGuard;
  /** v0.9.3: app ids granted X-Rora-Priority: interactive (verified grant, no self-promotion). */
  interactiveGrantApps?: readonly string[];
  /** v0.9.3: finite server-side project/job scope mapping keyed by verified identity. */
  quotaScopes?: QuotaScopePolicy;
  /** v0.6.1: per-app 429 cooldown. Fresh instance per createApp call — never global. */
  rateLimitCooldown?: RateLimitCooldown;
  /** v0.6.2: planner override for tests — defaults to the real classifyL0.
   * @internal — never wired from env, headers, or HTTP bodies. */
  classify?: typeof classifyL0;
  /** Commit 5: injectable canonical semantic cache for zero-access tests.
   * Same interface subset the relay uses (get/set). @internal */
  cache?: { get(key: string): { value: unknown; similarity?: number }; set(key: string, value: unknown): void };
  /** Commit 13: injectable real peer address for local-only guard tests. @internal */
  getPeerAddress?: () => string | null;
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
  const eventBytes = sseLimit(process.env.RORA_SSE_MAX_EVENT_BYTES);
  const app = new Hono();
  const maxInFlight = Math.max(0, Math.floor(deps.maxInFlightTotal ?? 64));
  let inFlight = 0;
  let state: "RUNNING" | "DRAINING" | "STOPPED" = "RUNNING";
  let executing = 0;
  const queueStop = new AbortController();
  const shutdown = new AbortController();
  const unavailable = () => Response.json({ error: { code: "server_draining", message: "Server draining" } }, { status: 503 });
  const activeRequests = new Map<string, number>();
  let openStreams = 0, pendingReservations = 0, duplicateFinalizations = 0;
  const lifecycleSnapshot = () => {
    const now = performance.now();
    let oldest = now;
    for (const start of activeRequests.values()) oldest = Math.min(oldest, start);
    return {
      active_leases: t1Guard.inFlight(), waiting: t1Guard.waiting() + pacer.waiting(), open_streams: openStreams,
      pending_reservations: pendingReservations,
      unreconciled_reservations: Math.max(0, (quota?.openReservations() ?? 0) - pendingReservations),
      oldest_request_ms: Math.floor(now - oldest), lease_expirations: t1Guard.expirations(), t1_closure: t1Guard.closureSnapshot(),
      duplicate_finalizations: duplicateFinalizations,
    };
  };
  const breakers = new Map<string, CircuitBreaker>();

  const director = deps.director ?? new LocalDirectorSupervisor((process.env.DIRECTOR_MODE ?? "learning") as DirectorMode);
  if (!deps.director) director.loadLessons(process.env.DIRECTOR_LESSONS_PATH ?? join(process.cwd(), "config", "director-lessons.yaml"));
  const store = deps.hitlStore ?? new FileHitlStore();
  const apps = deps.apps ?? loadApps();
  const quotaScopes = deps.quotaScopes ?? loadQuotaScopes();
  const authBudget = new GatewayAuthBudget(apps, process.env.RORA_AUTH_REQUIRED === "true");
  const registry = deps.toolRegistry ?? new ToolRegistry();
  const idem = new IdempotencyCache();
  const cache = deps.cache ?? new SemanticCache(256, 600_000, 0.92, false);
  const sessionPins = new SessionPinStore();
  const stickyRouter = new StickyRouter();
  const ewmaScorer = new EwmaScorer();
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
  const t1QueueEnabled = process.env.RORA_T1_QUEUE_ENABLED === "true";
  // v0.9.3 #21: background-class kill switch (in-memory, resets on restart).
  let backgroundPaused = false;
  const pacer = new Pacer();
  const sessionBreaker = new SessionBreaker();
  const unifiedResolver = process.env.RORA_UNIFIED_RESOLVER === "true";
  // v0.6.1: per-app 429 cooldown (Retry-After). Zero-I/O, monotonic clock.
  const rateCooldown = deps.rateLimitCooldown ?? new RateLimitCooldown();
  const liveCounters = new LiveCounters();
  const metrics = ["1", "true"].includes(process.env.RORA_INFERENCE_METRICS ?? "");
  const guardEnabled = ["1", "true"].includes(process.env.RORA_QUOTA_GUARD_ENABLED ?? "");
  const quotaValue = (name: string, fallback: number) => {
    const value = Number(process.env[name] ?? fallback);
    if (guardEnabled && (!Number.isSafeInteger(value) || value < 0)) throw new Error(`Invalid ${name}`);
    return value;
  };
  const limits = {
    dailyCapMicrousd: quotaValue("RORA_QUOTA_DAILY_MICROUSD", 0),
    weeklyCapMicrousd: quotaValue("RORA_QUOTA_WEEKLY_MICROUSD", 0),
    ratelimitRemainingMicrousd: null, cooldownUntilMs: null,
  };
  const unit = quotaValue("RORA_QUOTA_REQUEST_MICROUSD", 1);
  if (guardEnabled && !unit) throw new Error("Invalid RORA_QUOTA_REQUEST_MICROUSD");
  const dbArg = process.argv.indexOf("--db");
  const quota = guardEnabled ? new QuotaGuard((dbArg >= 0 ? process.argv[dbArg + 1] : undefined)
    ?? process.env.RORA_QUOTA_DB ?? "rora-quota.sqlite") : null;
  const quotaSnapshot = () => {
    if (!quota) return null;
    const snapshot = quota.peek("global", limits);
    return { ...snapshot, blocked: Math.min(snapshot.dailyRemaining!, snapshot.weeklyRemaining!) < unit };
  };

  // Request identity cannot be spoofed with a client header.
  const internal = new WeakSet<Request>();
  const delegateChat = (req: Request) => {
    internal.add(req);
    return app.fetch(req);
  };
  if (metrics) {
    for (const [path, endpoint] of [["chat/completions", "chat_completions"], ["responses", "responses"], ["messages", "messages"]] as const) {
      app.use(`/v1/${path}`, async (c, next) => {
        if (c.req.method !== "POST" || internal.has(c.req.raw)) return next();
        liveCounters.recordClientRequest(endpoint);
        await next();
        const status = c.res.status;
        if (c.res.ok) {
          liveCounters.recordAccepted();
          // The winning stream owns its terminal event, not the headers.
          if (!c.res.headers.get("content-type")?.includes("text/event-stream")) liveCounters.recordCompleted();
        } else if (status === 400 || status === 429 || status === 503) liveCounters.recordRejected(status);
        else if (status === 499 || c.req.raw.signal.aborted) liveCounters.recordCancelled();
        else liveCounters.recordFailed();
      });
    }
  }
  for (const path of ["/v1/chat/completions", "/v1/messages", "/v1/responses", "/v1/execute"]) {
    app.use(path, async (c, next) => {
      if (c.req.method !== "POST") return next();
      if (state !== "RUNNING") return unavailable();
      if (path !== "/v1/execute") return next();
      executing++;
      try { await next(); } finally { executing--; }
    });
  }
  app.get("/ready", (c) => state === "RUNNING" ? c.json({ ready: true }) : unavailable());
  // ---- Commit 13: local-only guard + read-only telemetry snapshot ----
  // Peer is proven by the real socket (c.env.peerAddress) or an injected
  // deps.getPeerAddress; forwarded headers are never trusted. In-memory
  // app.request(...) calls carry no peer and stay compatible.
  const localOnlyGuard = (c: Context): Response | undefined => {
    const peer = deps.getPeerAddress?.() ?? c.env?.peerAddress ?? null;
    if (peer !== null && !LOOPBACK_PEERS.has(peer)) {
      return c.json({ error: { message: "forbidden: local only", type: "invalid_request_error", code: "forbidden_local" } }, 403);
    }
    const host = c.req.header("host");
    if (host !== undefined && host !== "" && !LOCAL_HOST_RE.test(host)) {
      return c.json({ error: { message: "forbidden: local host required", type: "invalid_request_error", code: "forbidden_local" } }, 403);
    }
    return undefined;
  };
  const upstreamStages = new UpstreamStages();
  const telemetrySnapshot = () => ({
    upstream: upstreamStages.snapshot(),
    background_paused: backgroundPaused,
    gpu: gpuGuard.getSnapshot(),
    providers: { breakers: [...breakers.entries()].map(([name, cb]) => ({ name, state: cb.state, failures: cb.failureCount() })) },
    routing: { live: liveCounters.routing(), ewma: ewmaScorer.entries(), t1: t1Guard.snapshot() },
    costs: liveCounters.costs(),
    ...(metrics ? { inferences: liveCounters.inferenceSnapshot(), lifecycle: lifecycleSnapshot() } : {}),
    ...((publishedConfig?.routing ?? routing).session_breaker ? { session_breaker: sessionBreaker.snapshot() } : {}),
    ...(quota ? { quota: quotaSnapshot() } : {}),
  });

  // Commit 12: peek rejection reasons for /v1/plan?peek=true — read-only checks
  // against live in-memory state (cooldown, breaker, cached GPU capacity),
  // never mutations. Capability/family/tier/lora context comes ONLY from
  // explicit request fields: the peek never invents routing context it
  // cannot prove.
  const peekRejectionReasons = (
    body: PlanRequest,
    raw: Record<string, unknown>,
    engineName: string,
    predictedModel: string,
    path: string,
    vramEstimate: number | "unknown",
  ): string[] => {
    const reasons: string[] = [];
    // 1. Live per-engine 429 cooldown (pure read, monotonic clock).
    if (rateCooldown.remainingMs(engineName) > 0) reasons.push("cooldown_429");
    // 2. Circuit breaker open (peek() never transitions half-open).
    if (breakers.get(engineName)?.peek() === false) reasons.push("circuit_open");
    // 3. Privacy: a local_only request whose classified target is not local.
    if (body.local_only === true && !["local", "ollama", "lmstudio", "gpu"].includes(engineName)) reasons.push("privacy_violation");
    // 4. Required capabilities the predicted target cannot prove (plan-level
    //    targets can only ever prove the local tool/JSON-schema subset).
    const required = Array.isArray(raw.required_capabilities) && (raw.required_capabilities as unknown[]).every((c) => typeof c === "string")
      ? (raw.required_capabilities as string[]) : null;
    if (required && required.some((cap) => !["tools", "json_schema"].includes(cap))) reasons.push("missing_capability");
    // 5. VRAM: only when the static model spec makes an estimate computable;
    //    checkCapacity is a pure read of the cached GPU snapshot.
    if (vramEstimate !== "unknown" && gpuGuard.checkCapacity(vramEstimate).ok === false) reasons.push("vram_insufficient");
    // 6. Explicit excluded family matching the predicted target's family.
    if (typeof raw.exclude_family === "string" && raw.exclude_family !== "" && raw.exclude_family === familyOf(predictedModel)) reasons.push("excluded_family");
    // 7. Explicit LoRA adapter not proven verified.
    if (typeof raw.lora_adapter === "string" && raw.lora_adapter !== "" && raw.lora_verified !== true) reasons.push("unverified_lora");
    // 8. Explicit tier floor above the predicted path tier (fast=1, medium=2, slow=3).
    const tierFloor = typeof raw.tier_floor === "number" ? raw.tier_floor : null;
    const predictedTier = path === "fast" ? 1 : path === "medium" ? 2 : 3;
    if (tierFloor !== null && predictedTier < tierFloor) reasons.push("tier_below_floor");
    return reasons;
  };

  const inventory = new ModelInventory({});
  const routing = inventory.getConfig();
  const optimizations = routing.optimizations;
  const e4Headers = ["x-rora-contract-version", "x-rora-expected-generation", "x-rora-op-id",
    "x-rora-max-cost-microusd", "x-rora-exclude-family", "x-rora-allow-payg"] as const;
  inventory.start();

  app.use("/admin/*", async (c, next) => { const g = localOnlyGuard(c); if (g !== undefined) return g; await next(); });
  app.route("/admin", createAdminRoutes({ director, store, breakerStates: () => [...breakers.entries()].map(([name, cb]) => ({ name, state: cb.state })), snapshotsDir: deps.snapshotsDir, telemetry, paramTuner, routing: { recommendations: () => inventory.recommendations(), apply: (id) => inventory.apply(id), dismiss: (id) => inventory.dismiss(id) } }));

  // ---- Commit 13: read-only telemetry endpoint ----
  app.get("/v1/telemetry", (c) => {
    const guard = localOnlyGuard(c);
    if (guard !== undefined) return guard;
    return c.json(telemetrySnapshot());
  });
  // v0.9.3 #21: background-class kill switch (loopback peer only, in-memory).
  app.post("/admin/kill-switch", async (c) => {
    let body: { class?: string; action?: string } = {};
    try { body = await c.req.json(); } catch { return c.json({ error: "invalid_body" }, 400); }
    if (body.class !== "background") return c.json({ error: "unsupported_class" }, 400);
    if (body.action === "pause") { backgroundPaused = true; t1Guard.purge("background"); pacer.purge("background"); }
    else if (body.action === "resume") backgroundPaused = false;
    else return c.json({ error: "invalid_action" }, 400);
    return c.json({ background_paused: backgroundPaused });
  });
  app.get("/admin/kill-switch", (c) => c.json({ background_paused: backgroundPaused }));
  app.get("/health", (c) =>
    c.json({ status: "ok", service: "rora", version: PACKAGE_VERSION })
  );

  // ---- E4: Gateway <-> Runner contract surface (read-only discovery, RAM-only receipts) ----
  const opRegistry = new OpRegistry();
  const configRoot = join(process.cwd(), "config");
  const contractStore = deps.configSnapshotStore ?? new ConfigSnapshotStore({
    routingPath: join(configRoot, "routing.yaml"),
    profilesPath: join(configRoot, "model-profiles.yaml"),
  });
  let publishedConfig: ConfigPairSnapshot | undefined;
  const activeContract = (): { version: 1; generation: string } => {
    const result = contractStore.reload();
    // Last-known-good: a failed reload never changes the active generation.
    if (result.ok) publishedConfig = result.snapshot;
    return { version: 1, generation: publishedConfig?.generation ?? "bootstrap" };
  };
  activeContract();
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
            headers: { authorization: Boolean(key) ? `Bearer ${key}` : "" },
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

  const localEngineName = (deps.ollama ?? ollamaEngine).name;
  const semanticEngineName = (deps.semanticRouter ?? semanticRouterEngine).name;
  type ChatBody = z.infer<typeof ChatRequestSchema>;
  const gpuModelFor = (policy: typeof routing, plan: ReturnType<typeof classify>) => {
    const binding = policy.tiers.local_gpu.binding;
    return binding !== "auto" && (!binding.provider || binding.provider === localEngineName)
      ? binding.model : resolveUpstreamModel("rora-fast", plan.path);
  };
  const estimateVramFor = (policy: typeof routing, model: string, request: ChatBody) => {
    if (!policy.optimizations.vram_guard) return "unknown";
    if (deps.estimateVram) return gpuGuard.estimateRequestBytes(deps.estimateVram(model, request));
    const spec = policy.vram_models?.[model];
    if (!spec || !Object.hasOwn(policy.vram_models!, model)) return "unknown";
    return gpuGuard.estimateRequestBytes({ weightsMb: spec.weights_nonresident_mb,
      kvIncrementalTokens: Buffer.byteLength(JSON.stringify(request)) + (request.max_completion_tokens ?? request.max_tokens ?? Number(process.env.RORA_LLM_MAX_TOKENS ?? 2048)),
      kvBytesPerToken: spec.kv_bytes_per_token, kvQuantFactor: spec.kv_quant_factor,
      loraNonResidentMb: spec.lora_nonresident_mb, workspaceBytes: spec.workspace_bytes });
  };
  const physicalProfileProvider = (target: DispatchTarget, privateRequest: boolean) =>
    target.cloud?.provider ?? (privateRequest || target.billing === "local" || !process.env.SEMANTIC_ROUTER_URL ? localEngineName : semanticEngineName);
  const profileSnapshot = (plan: ReturnType<typeof classify>, gpuModel: string, gpuState: GpuState, vramBlocked: boolean, privateRequest: boolean, nowMs: number, admittedEngine?: string) =>
    buildSelectableTargets({ principalModel: resolveUpstreamModel("rora-auto", plan.path), localModel: gpuModel,
      principalProvider: (plan.target?.provider ?? "ollama").toLowerCase(), gpuState })
      .filter(target => !(vramBlocked && target.billing === "local" && target.id === gpuModel))
      .map(target => {
        const engine = target.cloud ? `cloud:${target.cloud.provider}` : physicalProfileProvider(target, privateRequest);
        const remaining = rateCooldown.remainingMs(engine);
        return { ...target, ...(engine !== admittedEngine && breakers.get(engine)?.peek() === false ? { ready: false } : {}),
          ...(remaining > 0 ? { cooldown429UntilMs: nowMs + remaining } : {}) };
      });
  const physicalKey = (tier: string, provider: string, model: string) => JSON.stringify([tier, provider, model]);
  // Scoped to this app's in-memory traces. Never serialize user-supplied model
  // strings, configured endpoints, or engine names into a decision receipt.
  const receiptScope = randomUUID();
  const receiptTarget = (tier: string, provider: string, model: string) =>
    createHash("sha256").update(receiptScope).update(physicalKey(tier, provider, model)).digest("hex").slice(0, 24);
  const normalizeSelectionInput = (input: {
    model: string | undefined; plan: ReturnType<typeof classify>; effort: Parameters<typeof gateEffort>[0];
    config: ConfigPairSnapshot | undefined; body: z.infer<typeof ChatRequestSchema> | undefined;
    localOnly: boolean; vault: boolean; header: (name: string) => string | undefined;
  }) => {
    const { model, plan, effort, config, body, header } = input;
    const normalized = normalizeProfileRequest(model);
    if (normalized.error) return { ok: false as const, valid: normalized.valid ?? [] };
    const policy = config?.routing ?? routing;
    const snap = gpuGuard.getSnapshot();
    const gpuState = snap.effectiveState ?? snap.state;
    const gpuStale = snap.isStale === true;
    const gpuModel = gpuModelFor(policy, plan);
    const localModel = resolveUpstreamModel(model, plan.path);
    const estimateFor = (id: string) => body ? estimateVramFor(policy, id, body) : "unknown" as const;
    const bytes = estimateFor(normalized.profile ? gpuModel : localModel);
    const vramBlocked = bytes !== "unknown" && gpuState === "IDLE" && !gpuStale && !gpuGuard.checkCapacity(bytes).ok;
    const gpuOnly = normalized.profile === "rora:autofrontiergpu";
    const localOnly = input.localOnly || plan.privacy === "local_only";
    return { ok: true as const, model, profile: normalized.profile, path: plan.path, effort, policy,
      tierEffort: body?.reasoning_effort ?? undefined,
      gpuState, gpuStale, gpuModel, localModel, bytes, vramBlocked, estimateFor, localOnly, gpuOnly,
      localFallbackModel: resolveUpstreamModel("rora-auto", plan.path),
      effectiveLocalOnly: localOnly || input.vault || gpuOnly,
      privacy: plan.privacy === "passthrough" ? "open" as const : plan.privacy,
      privateRequest: localOnly || input.vault || gpuOnly || plan.privacy !== "passthrough",
      allowDowngrade: header("X-Rora-Allow-Downgrade") === "true", saturated: t1Guard.isSaturated(),
      queueEnabled: t1QueueEnabled };
  };
  type SelectionInput = Extract<ReturnType<typeof normalizeSelectionInput>, { ok: true }>;
  const resolveSelectionTier = (input: SelectionInput) => resolveTierSynchronous(input.model,
    { path: input.path, privacy: input.privacy, reasoning_effort: input.tierEffort }, input.gpuState,
    { privacy: input.privacy, explicitEffort: input.effort ?? undefined, t1QueueEnabled: input.queueEnabled,
      allowDowngrade: input.allowDowngrade }, input.gpuStale, input.saturated, input.vramBlocked);
  const resolveDirectTarget = (input: SelectionInput, tier: ReturnType<typeof resolveSelectionTier>, cloud: ReturnType<typeof resolveCloudTarget>,
    semanticEnabled: boolean, contract: boolean, exclude: string | undefined) => {
    const fallback = input.privateRequest && cloud.kind !== "none";
    const target = !input.privateRequest && cloud.kind === "ready" ? cloud.target : undefined;
    const semantic = !input.privateRequest && semanticEnabled;
    const model = target?.model ?? (fallback ? input.localFallbackModel : tier.selectedModel ?? input.localModel);
    const family = contract && exclude !== undefined ? canonicalExcludeFamily(exclude) : null;
    const error = input.vramBlocked && cloud.kind === "none" ? "local_vram_insufficient"
      : !input.privateRequest && cloud.kind === "missing_key" ? "cloud_provider_not_configured"
      : family && !family.ok ? "invalid_exclude_family"
      : contract && (family?.value === familyOf(model) || target || semantic) ? "no_compatible_target" : undefined;
    return { model, target, fallback, semantic, error };
  };
  const profileSelection = (input: SelectionInput & {
    profile: ProfileId; plan: ReturnType<typeof classify>; header: (name: string) => string | undefined;
    config: ConfigPairSnapshot | undefined; affinity: ReturnType<typeof stickyRouter.peek>;
  }) => {
    const { profile, plan, effort, header, config, affinity } = input;
    const exclude = header("X-Rora-Exclude-Family");
    const family = exclude !== undefined || profile === "rora:verify" ? canonicalExcludeFamily(exclude ?? null) : null;
    if (family && !family.ok) return { ok: false as const, detail: family.detail };
    const { effectiveLocalOnly: local, privateRequest } = input;
    const contract = (config?.profiles ?? inventory.getProfiles()).profiles.find(p => p.id === profile) ?? null;
    const gated = gateEffort(effort, contract);
    const cap = header("X-Rora-Max-Cost-Microusd");
    const query: SelectionQuery = {
      profile, privacy: local ? "local_only" : plan.privacy === "redact" ? "redact" : "none",
      excludeFamily: family?.value ?? null, paygExplicitlyAllowed: header("X-Rora-Allow-Payg") === "true",
      maxCostUsd: cap !== undefined && Number.isFinite(Number(cap)) ? Number(cap) / 1e6 : undefined,
      tierFloor: contract?.tier_floor, requiredCapabilities: contract?.require_capabilities,
      effort: gated.effort, nowMs: Date.now(),
    };
    const candidates = profileSnapshot(plan, input.gpuModel, input.gpuStale ? "UNKNOWN" : input.gpuState, input.vramBlocked, privateRequest, query.nowMs);
    const scorerEnabled = input.policy.optimizations.ewma_scorer;
    const ranking = new Map(candidates.map(target => {
      const provider = physicalProfileProvider(target, privateRequest);
      const key = physicalKey(`T${target.tier}`, provider, target.id);
      const score = scorerEnabled ? ewmaScorer.score(provider, target.id) : undefined;
      const usable = breakers.get(target.cloud ? `cloud:${target.cloud.provider}` : provider)?.peek() !== false;
      const remembered = affinity?.targetId === key && !score?.degraded
        && stickyRouter.admissible(affinity, { ...target, capabilities: [...target.capabilities] }, query);
      return [target, { score, usable, remembered }] as const;
    }));
    return { ok: true as const, contract, gated, query, candidates, ranking, familyApplied: family?.value != null };
  };
  const resolveProfile = ({ query, candidates, ranking }: Extract<ReturnType<typeof profileSelection>, { ok: true }>) => {
    const outcome = selectTarget(query, candidates);
    if (outcome.kind !== "selected") return outcome;
    const base = candidates.find(target => target === outcome.target)!;
    const available = outcome.available.map(candidate => candidates.find(target => target === candidate)!);
    const usable = available.filter(target => target.billing === base.billing && ranking.get(target)?.usable);
    const affinity = usable.find(target => ranking.get(target)?.remembered);
    const ranked = usable.filter(target => target.tier === base.tier && ranking.get(target)?.score).sort((a, b) => {
      const x = ranking.get(a)!.score!, y = ranking.get(b)!.score!;
      return Number(x.degraded) - Number(y.degraded)
        || (x.samples > 0 && y.samples > 0 ? y.successRate - x.successRate || (x.ttftMs && y.ttftMs ? x.ttftMs - y.ttftMs : 0) : 0);
    });
    const target = affinity ?? ranked[0] ?? base;
    return { kind: "selected" as const, target, available, remembered: affinity !== undefined, degraded: ranking.get(target)?.score?.degraded === true };
  };
  const publicTarget = (target: DispatchTarget, privateRequest: boolean): ResolutionTarget => ({
    provider: physicalProfileProvider(target, privateRequest), model: target.id,
    tier: target.tier === 0 ? "T0" : target.tier === 1 ? "T1" : "T2",
    billingClass: target.billing === "local" || target.billing === "free" ? target.billing : target.cloud ? "paid" : "unknown",
  });

  app.post("/v1/plan", async (c) => {
    const t0 = performance.now();
    let body: PlanRequest;
    let raw: Record<string, unknown> = {};
    try {
      raw = (await c.req.json()) as Record<string, unknown>;
      if (typeof raw?.prompt !== "string") throw new Error("missing prompt");
      const flags = z.object({ local_only: z.boolean().optional(), privacy: z.enum(["local_only", "redact", "passthrough", "zdr"]).optional() }).parse(raw);
      body = { ...(raw as unknown as PlanRequest), local_only: flags.local_only || flags.privacy === "local_only" };
    } catch (e) {
      const detail =
        e instanceof z.ZodError
          ? `invalid value for field '${(e.issues[0]?.path[0] as string | undefined) ?? "unknown"}': ${(e.issues[0]?.message as string | undefined) ?? "invalid"}`
          : raw === undefined
            ? "expected JSON object with string field 'prompt'"
            : typeof (raw as Record<string, unknown>)?.prompt !== "string"
              ? "expected string field 'prompt'"
              : "malformed JSON";
      return c.json({ error: "invalid_body", detail }, 400);
    }
    let overflowCount = 0;
    let overflowValue = "";
    for (const [k, v] of c.req.raw.headers) { if (k.toLowerCase() === "x-rora-overflow-policy") { overflowCount++; overflowValue = v; } }
    if (overflowCount > 1 || overflowValue.includes(",")) return c.json({ error: { message: "ambiguous X-Rora-Overflow-Policy", type: "invalid_request_error", code: "ambiguous_overflow_policy" } }, 400);
    if (overflowCount === 1 && overflowValue.trim().toLowerCase() !== "reject") return c.json({ error: { message: "invalid X-Rora-Overflow-Policy; expected reject", type: "invalid_request_error", code: "invalid_overflow_policy" } }, 400);

    // Commit 12: peek mode (query param or body flag) — zero side-effect: no
    // trace, no span, no breaker/EWMA/sticky mutation, no cache write.
    const peek = c.req.query("peek") === "true" || raw.peek === true;
    const plan = classify(body);
    const latency = Math.round((performance.now() - t0) * 100) / 100;
    const signals = detectL0(body.prompt);

    if (peek) {
      const engineName = (plan.target?.provider ?? "ollama").toLowerCase();
      const predictedModel = plan.target?.model ?? resolveUpstreamModel(undefined, plan.path);
      // Sticky affinity: pure peek. The key is derived exactly like the chat
      // path (a plan body has no system prompt or tools) and StickyRouter.peek
      // never promotes LRU order nor touches TTL/lastUsed state.
      const stickyKeyResult = deriveStickyKey({
        sessionId: typeof raw.session_id === "string" ? raw.session_id : null,
        promptCacheKey: typeof raw.prompt_cache_key === "string" ? raw.prompt_cache_key : null,
        system: "",
        tools: [],
        firstUserMessage: body.prompt,
      });
      const stickyPartition = optimizations.sticky_router && stickyKeyResult.key
        ? stickyRouter.partition(plan.privacy, typeof raw.model === "string" && raw.model ? raw.model : "auto", publishedConfig?.generation ?? "bootstrap")
        : null;
      const stickyEntry = stickyPartition && stickyKeyResult.key ? stickyRouter.peek(stickyPartition, stickyKeyResult.key) : undefined;
      // EWMA: score() decays a COPY of the stored samples — the live state stays untouched.
      const ewmaState = ewmaScorer.score(engineName, predictedModel);
      // VRAM estimate: only when the static model spec proves it; never a guess.
      let vramEstimate: number | "unknown" = "unknown";
      if (optimizations.vram_guard) {
        const spec = routing.vram_models?.[predictedModel];
        if (spec && Object.hasOwn(routing.vram_models!, predictedModel)) {
          vramEstimate = gpuGuard.estimateRequestBytes({
            weightsMb: spec.weights_nonresident_mb,
            kvIncrementalTokens: Buffer.byteLength(JSON.stringify(raw)) + Number(process.env.RORA_LLM_MAX_TOKENS ?? 2048),
            kvBytesPerToken: spec.kv_bytes_per_token, kvQuantFactor: spec.kv_quant_factor,
            loraNonResidentMb: spec.lora_nonresident_mb, workspaceBytes: spec.workspace_bytes,
          });
        }
      }
      const reasons = peekRejectionReasons(body, raw, engineName, predictedModel, plan.path, vramEstimate);
      let resolved: ReturnType<typeof describeResolution> | undefined;
      const incomplete: string[] = [];
      if (unifiedResolver) {
        const model = typeof raw.model === "string" ? raw.model : undefined;
        const parsedEffort = resolveReasoningEffort(raw);
        if (!parsedEffort.ok) return c.json({ error: { code: parsedEffort.code, message: parsedEffort.message } }, 400);
        const effort = parsedEffort.effort;
        const config = publishedConfig;
        const previewRequest = ChatRequestSchema.safeParse({ ...raw, local_only: body.local_only,
          messages: [{ role: "user", content: body.prompt }] });
        const previewPlan = { ...plan, path: classifyL1(plan, body.prompt, 1).recommendedPath };
        const vault = VAULT_RE.test(body.prompt);
        const input = normalizeSelectionInput({ model, plan: previewPlan, effort, config, vault,
          localOnly: body.local_only === true, body: previewRequest.success ? previewRequest.data : undefined, header: name => c.req.header(name) });
        if (!input.ok) return c.json({ error: { code: "unknown_profile" } }, 400);
        const { profile, policy, bytes, vramBlocked: insufficient, localOnly: local, privateRequest } = input;
        if (!previewRequest.success || bytes !== "unknown") incomplete.push("preview_chat_context_unavailable");
        if (raw.app_id !== undefined || c.req.header("authorization") !== undefined || c.req.header("x-rora-key") !== undefined) {
          incomplete.push("preview_app_policy_unavailable");
        }
        const tier = resolveSelectionTier(input);
        const host = (process.env.OLLAMA_URL ?? "http://127.0.0.1:11434").trim();
        let localEgressBlocked = false;
        if (local && host.toLowerCase() !== "none") { try { assertLoopbackUrl(host); } catch { localEgressBlocked = true; } }
        const privacyBlock = tier.privacyGuard === "blocked_local_only" ? "privacy_local_only"
          : tier.privacyGuard === "blocked_gpu_busy" ? "local_only_gpu_busy" : undefined;
        const block = tier.blockReason ?? privacyBlock
          ?? (localEgressBlocked ? "local_only_egress_blocked" : undefined)
          ?? (insufficient && profile === "rora:autofrontiergpu" ? "local_vram_insufficient" : undefined);
        if (block) {
          resolved = describeResolution(null, block);
        } else if (profile) {
          const scope = raw.app_id === undefined && c.req.header("authorization") === undefined && c.req.header("x-rora-key") === undefined ? "anonymous" : null;
          const partition = policy.optimizations.sticky_router && scope !== null
            ? stickyRouter.partition(input.effectiveLocalOnly ? "local_only" : plan.privacy,
              profile, config?.generation ?? "bootstrap", scope) : null;
          const routeKey = deriveStickyKey({ sessionId: c.req.header("x-rora-session-id"),
            promptCacheKey: typeof raw.prompt_cache_key === "string" ? raw.prompt_cache_key : null,
            system: "[]", tools: [], firstUserMessage: body.prompt }).key;
          const affinity = partition && routeKey ? stickyRouter.peek(partition, routeKey) : undefined;
          const selection = profileSelection({ ...input, profile, plan: previewPlan,
            header: name => c.req.header(name), config, affinity });
          if (!selection.ok) return c.json({ error: { code: "invalid_exclude_family" } }, 400);
          const outcome = resolveProfile(selection);
          if (outcome.kind === "selected") {
            resolved = describeResolution(publicTarget(outcome.target, privateRequest), "profile_contract",
              outcome.available.filter(target => target !== outcome.target).map(target => publicTarget(target, privateRequest)),
              outcome.degraded, undefined, profile === "rora:verifyhq" && selection.familyApplied);
          } else {
            resolved = describeResolution(null, outcome.kind === "no_route" ? outcome.code : outcome.kind, [], false, outcome.kind === "cooldown_429" ? outcome.retryAfterSec : undefined);
          }
        } else {
          const { target, fallback, semantic, model: directModel, error } = resolveDirectTarget(input, tier, resolveCloudTarget(model),
            Boolean(process.env.SEMANTIC_ROUTER_URL), e4Headers.some(h => c.req.header(h) !== undefined), c.req.header("X-Rora-Exclude-Family"));
          if (error === "invalid_exclude_family") return c.json({ error: { code: error } }, 400);
          const provider = target?.provider ?? (semantic ? semanticEngineName : localEngineName);
          const engine = target ? `cloud:${target.provider}` : provider;
          const breakerOpen = breakers.get(engine)?.peek() === false;
          // Direct requests may still try the last cooled engine (4xx passthrough).
          if (!target && !privateRequest && !e4Headers.some(h => c.req.header(h) !== undefined)
            && process.env.RORA_CLOUD_FALLBACK === "true" && (breakerOpen || rateCooldown.remainingMs(engine) > 0)) {
            incomplete.push("preview_transport_fallback_unavailable");
          }
          const reason = fallback ? "privacy_fallback_local" : tier.routeReason;
          resolved = error || breakerOpen
            ? describeResolution(null, error ?? "circuit_open")
            : describeResolution({ provider, model: directModel,
              tier: local ? "T1" : tier.tier,
              billingClass: target ? target.model.endsWith(":free") ? "free" : "unknown" : semantic ? "unknown" : "local" }, reason, [], fallback);
        }
      }
      if (resolved?.available && resolved.tier === "T1" && t1QueueEnabled && t1Guard.queueFull()) {
        resolved = describeResolution(null, "t1_queue_full");
      }
      const snapshot = quotaSnapshot();
      if (snapshot?.blocked) {
        reasons.push("quota_guard_blocked");
        if (resolved?.available) resolved = describeResolution(null, "quota_guard_blocked");
      }
      return c.json({
        ...resolved,
        ...(incomplete.length ? { predictionIncomplete: incomplete } : {}),
        ...(snapshot ? { quota: snapshot } : {}),
        profile: plan.path,
        predictedTarget: plan.target,
        stickyHit: stickyEntry !== undefined,
        stickyTarget: stickyEntry?.targetId ?? null,
        ewmaState,
        vramEstimate,
        effectiveEffort: plan.path === "fast" ? "low" : plan.path === "medium" ? "medium" : "high",
        rejectionReasons: reasons,
        metadata: {
          requestedModel: typeof raw?.model === "string" && raw?.model !== undefined ? raw.model : null,
          requestedEffort: typeof raw?.reasoning_effort === "string" && raw?.reasoning_effort !== undefined ? raw.reasoning_effort : null,
          estimatedModel: plan.target?.model ?? null,
          estimatedEffort: plan.path === "fast" ? "low" : plan.path === "medium" ? "medium" : "high",
        },
      });
    }

    const planGuard = localOnlyGuard(c);
    if (planGuard !== undefined) return planGuard;
    liveCounters.recordPlan(plan.path);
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
    const requestSignal = AbortSignal.any([c.req.raw.signal, shutdown.signal]);
    // One fixed admission charge per logical inference, shared across attempts.
    let reservation: string | undefined;
    let streaming = false;
    let finished = false;
    const finishRequest = (success: boolean) => {
      if (finished) { duplicateFinalizations++; return; }
      finished = true;
      if (activeRequests.delete(traceId)) inFlight--;
      if (streaming) openStreams--;
      if (!quota || !reservation) return;
      const id = reservation;
      reservation = undefined;
      pendingReservations--;
      if (success) quota.consume(id, unit);
      else quota.release(id);
    };
    const decision: DecisionReceipt = {
      config_generation: null, requested_profile: null, selected_target: null,
      first_attempt: null, final_target: null, privacy_floor: "unknown",
      rejection_reasons: [], fallback_reason: null, terminal_reason: null,
    };
    const rejectDecision = (code: string) => {
      if (decision.rejection_reasons.length < 4 && !decision.rejection_reasons.includes(code)) decision.rejection_reasons.push(code);
      decision.terminal_reason = code;
      return code;
    };
    const scopedWindows: { window: string; dailyCap: number; weeklyCap: number }[] = [];
    const beforeDispatch = (target: { tier: TierName; provider: string; model: string }, provider: string, profile: string | null) => {
      if (quota && !reservation) {
        const id = crypto.randomUUID();
        if (!quota.reserve(id, "global", unit, limits, scopedWindows).allowed) throw new Error("dispatch_revalidation:quota_guard_blocked");
        reservation = id;
        pendingReservations++;
      }
      const id = receiptTarget(target.tier, target.provider, target.model);
      decision.first_attempt ??= id;
      if (decision.selected_target !== id) decision.fallback_reason ??= "target_changed";
      decision.terminal_reason = null;
      if (metrics) {
        liveCounters.recordUpstreamAttempt();
        liveCounters.recordProvider(provider);
        liveCounters.recordProfile(profile);
      }
    };
    const t0 = performance.now();
    const traceId = crypto.randomUUID();
    const stageNames = ["ingress","privacy","planner","router","cache","executor","verifier","cascade","telemetry"] as const;
    const steps: TraceStep[] = stageNames.map(name => ({name,detail:"",status:"skipped",ms:0}));
    let active = steps[0]!, since = t0;
    function stage(name: (typeof stageNames)[number]) {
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
    const prioRaw = c.req.header("X-Rora-Priority");
    if (prioRaw !== undefined && prioRaw !== "interactive" && prioRaw !== "normal" && prioRaw !== "background") {
      return c.json({ error: { message: "invalid_priority", type: "invalid_request_error", code: "invalid_priority" } }, 400);
    }
    // v0.9.3 #49: overflow policy restricts an already-authorized action only.
    let overflowCount = 0;
    let overflowValue = "";
    for (const [k, v] of c.req.raw.headers) { if (k.toLowerCase() === "x-rora-overflow-policy") { overflowCount++; overflowValue = v; } }
    let overflowPolicy: "reject" | null = null;
    if (overflowCount > 1 || overflowValue.includes(",")) {
      return c.json({ error: { message: "ambiguous X-Rora-Overflow-Policy: expected a single value", type: "invalid_request_error", code: "ambiguous_overflow_policy" } }, 400);
    }
    if (overflowCount === 1) {
      const v = overflowValue.trim().toLowerCase();
      if (v !== "reject") {
        return c.json({ error: { message: "invalid X-Rora-Overflow-Policy; expected reject", type: "invalid_request_error", code: "invalid_overflow_policy" } }, 400);
      }
      overflowPolicy = v;
    }
    // v0.9.3 #21: background-class kill switch (in-memory, resets on restart).
    if (prioRaw === "background" && backgroundPaused) {
      rejectDecision("background_paused");
      return c.json({ error: { message: "background class paused", type: "upstream_error", code: "background_paused" } }, 503);
    }
    const hasContract = e4Headers.some(h => c.req.header(h) !== undefined);
    let e4OpRegistered = false;
    const handle = async ():Promise<Response> => {
    let rawBody: Record<string, unknown>;
    try {
      rawBody = await c.req.json() as Record<string, unknown>;
    } catch {
      return c.json({ error: { message: "invalid_body", type: "invalid_request_error", code: "invalid_body" } }, 400);
    }
    let body: z.infer<typeof ChatRequestSchema>;
    try {
      body = ChatRequestSchema.parse(rawBody);
      if (body.privacy === "local_only") body.local_only = true;
    } catch {
      return c.json({ error: { message: "invalid_body", type: "invalid_request_error", code: "invalid_body" } }, 400);
    }

    const effortResolution = resolveReasoningEffort(rawBody as Record<string, unknown>);
    if (!effortResolution.ok) {
      return c.json({ error: { message: effortResolution.message, type: "invalid_request_error", code: effortResolution.code } }, 400);
    }

    const maxTokensCheck = checkMaxTokens(rawBody as Record<string, unknown>);
    if (!maxTokensCheck.ok) {
      return c.json({ error: { message: maxTokensCheck.message, type: "invalid_request_error", code: "max_tokens_conflict" } }, 400);
    }

    const auth = authBudget.validate(body.app_id, c.req.header("authorization"), c.req.header("x-rora-key"));
    const priority: T1Priority = prioRaw === "interactive" && !(deps.interactiveGrantApps ?? []).includes(auth.authenticatedAppId ?? "") ? "normal" : (prioRaw ?? "normal") as T1Priority;
    const projectSel = c.req.header("X-Rora-Project");
    const jobSel = c.req.header("X-Rora-Job");
    if (projectSel !== undefined || jobSel !== undefined) {
      const scopesActive = Object.keys(quotaScopes.projects).length > 0 || Object.keys(quotaScopes.jobs).length > 0;
      if (scopesActive) {
        if (!auth.authenticatedAppId) return c.json({ error: { message: "scope_unverified", type: "invalid_request_error", code: "scope_unverified" } }, 403);
        const appId = auth.authenticatedAppId;
        if (projectSel !== undefined && !(quotaScopes.projects[appId] ?? []).includes(projectSel)) return c.json({ error: { message: "invalid_project", type: "invalid_request_error", code: "invalid_project" } }, 400);
        if (jobSel !== undefined && !(quotaScopes.jobs[appId] ?? []).includes(jobSel)) return c.json({ error: { message: "invalid_job", type: "invalid_request_error", code: "invalid_job" } }, 400);
        for (const [kind, sel] of [["project", projectSel], ["job", jobSel]] as const) {
          if (sel === undefined) continue;
          const cap = quotaScopes.caps[`${kind}:${sel}`];
          if (cap) scopedWindows.push({ window: `${kind}:${sel}`, dailyCap: cap.daily, weeklyCap: cap.weekly });
        }
      }
    }
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const budget = authBudget.budgetCheck(body.app_id);
    if (!budget.ok) return c.json({ error: budget.error }, budget.status);

    // #2: refuse a looping session before any contract, cache, quota or upstream work.
    const sessionConfig = (publishedConfig?.routing ?? routing).session_breaker;
    const loopSession = c.req.header("x-rora-session-id");
    if (!sessionConfig) sessionBreaker.clear();
    else if (loopSession) {
      // Scoped by app so that equal ids from different tenants never share a breaker.
      const blockedMs = sessionBreaker.check(JSON.stringify([auth.authenticatedAppId ?? body.app_id ?? null, loopSession]), body.messages, sessionConfig);
      if (blockedMs > 0) {
        c.header("Retry-After", String(Math.max(1, Math.ceil(blockedMs / 1000))));
        const code = rejectDecision("session_loop_detected");
        return c.json({ error: { message: code, type: "invalid_request_error", code } }, 429);
      }
    }

    // ---- E4 per-attempt contract enforcement (only when headers are present) ----
    if (e4ContractVersion !== undefined && e4ContractVersion !== "1") {
      return c.json({ error: { message: `unsupported X-Rora-Contract-Version ${e4ContractVersion}; expected 1`, type: "invalid_request_error", code: "contract_version_mismatch" } }, 400);
    }
    if (e4MaxCostMicrousd !== undefined && (!/^\d+$/.test(e4MaxCostMicrousd) || !Number.isSafeInteger(Number(e4MaxCostMicrousd)))) {
      return c.json({error:{code:"invalid_max_cost_microusd"}}, 400);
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
        rawBody, app: auth.authenticatedAppId,
        policy: e4Headers.map(h => c.req.header(h) ?? null),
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
    liveCounters.recordPlan(plan.path);
    privacy = plan.privacy;
    stage("router");

    // Cloud routing resolution and privacy hard-guard (before cache).
    const explain = c.req.header("X-ControlPlane-Explain") === "true";
    // TierRouter synchronous resolution (zero I/O warm path).
    const selectionConfig = publishedConfig;
    decision.config_generation = selectionConfig?.generation ?? "bootstrap";
    decision.privacy_floor = plan.privacy;
    const vaultRequest = VAULT_RE.test(allContent);
    const selectionInput = normalizeSelectionInput({ model: body.model, plan, config: selectionConfig,
      effort: effortResolution.effort, vault: vaultRequest, localOnly: body.local_only === true, body, header: name => c.req.header(name) });
    if (!selectionInput.ok) return c.json({ error: { code: "unknown_profile", message: `unknown profile '${body.model}'. Valid profiles: ${selectionInput.valid.join(", ")}` } }, 400);
    const { gpuState: gpuGuardState, gpuStale, gpuModel, estimateFor, vramBlocked, profile: profileId,
      gpuOnly: gpuOnlyProfile, localOnly: localOnlyRequest, privateRequest } = selectionInput;
    decision.requested_profile = profileId ?? null;
    if (selectionInput.effectiveLocalOnly) decision.privacy_floor = "local_only";
    let tierResolve = resolveSelectionTier(selectionInput);
    // v0.6.2 Task 2: a local_only request (body flag or classifier) must never be
    // labeled T2/T3 on the wire. Execution stays on the local tier and headers
    // mark T1 local explicitly (allow_local stays honored on fresh UNKNOWN).
    liveCounters.recordTier(tierResolve.tier);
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
      return c.json({ error: { message: `local_only blocked: ${tierResolve.blockReason}`, type: "upstream_error", code: rejectDecision(tierResolve.blockReason) } }, 503);
    }
    if (tierResolve.privacyGuard === "blocked_local_only") {
      c.header("X-Rora-Privacy", "local_only");
      return c.json({ error: { message: "Privacy local_only: cloud sends blocked", type: "invalid_request_error", code: rejectDecision("privacy_local_only") } }, 400);
    }
    if (tierResolve.privacyGuard === "blocked_gpu_busy") {
      c.header("X-Rora-Privacy", "local_only");
      return c.json({ error: { message: "GpuGuard BUSY with local_only privacy", type: "upstream_error", code: rejectDecision("local_only_gpu_busy") } }, 503);
    }

    // A delegated /v1/messages request and all its attempts share one slot.
    const inFlightGuard = localOnlyGuard(c);
    if (inFlightGuard !== undefined) return inFlightGuard;
    if (state !== "RUNNING") return unavailable();
    if (inFlight >= maxInFlight) {
      return c.json({ error: { type: "upstream_error", code: "server_overloaded", message: "Server overloaded" } }, 503, { "Retry-After": "1" });
    }
    inFlight++;
    activeRequests.set(traceId, t0);
    { // Dispatch has its own budget and normalized profile.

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
    let activeCloudTarget: CloudTarget | undefined;
    let resolvedModel = tierResolve.selectedModel ?? resolveUpstreamModel(body.model, plan.path);

    // ---- Profile routing (rora:*): synchronous policy-intersection selector ----
    // Hoisted so effort/sampling gating sees the contract before dispatch.
    let profileContract: ProfileContract | null = null;
    let gatedEffort: EffortGateResult = { effort: effortResolution.effort, adjusted: "none" };
    let selectedProfile: { id: ProfileId; target: DispatchTarget } | null = null;
    let profileAlternatives: readonly DispatchTarget[] = [];
    if (vramBlocked && gpuOnlyProfile) {
      return c.json({ error: { code: "local_vram_insufficient", message: "insufficient local VRAM" } }, 503);
    }
    const stickyScope = auth.authenticatedAppId
      ? JSON.stringify(["app", auth.authenticatedAppId])
      : body.app_id !== undefined || c.req.header("authorization") !== undefined || c.req.header("x-rora-key") !== undefined ? null : "anonymous";
    const stickyPrivacy = selectionInput.effectiveLocalOnly ? "local_only" : plan.privacy;
    const stickyPartition = (selectionConfig?.routing ?? routing).optimizations.sticky_router && stickyScope !== null
      ? stickyRouter.partition(stickyPrivacy, profileId ?? body.model ?? "auto",
        selectionConfig?.generation ?? "bootstrap", stickyScope) : null;
    const stickyKey = stickyPartition === null ? null : deriveStickyKey({
      sessionId: c.req.header("x-rora-session-id"),
      promptCacheKey: typeof rawBody.prompt_cache_key === "string" ? rawBody.prompt_cache_key : null,
      system: JSON.stringify(body.messages.filter(m => m.role === "system").map(m => m.content)),
      tools: (body.tools ?? []).map(t => ({ name: String((t.function as { name?: unknown } | undefined)?.name ?? ""), signature: JSON.stringify(t) })),
      firstUserMessage: extractTextContent(body.messages.find(m => m.role === "user")?.content),
    }).key;
    const affinity = stickyPartition && stickyKey ? stickyRouter.get(stickyPartition, stickyKey) : undefined;
    let profileAffinity = false;
    const targetProvider = (target: DispatchTarget) => physicalProfileProvider(target, privateRequest);
    let dispatchProfileQuery: SelectionQuery | undefined;
    if (profileId) {
      const selection = profileSelection({ ...selectionInput, profile: profileId, plan,
        header: name => c.req.header(name), config: selectionConfig, affinity });
      if (!selection.ok) {
        return c.json({ error: { message: `invalid X-Rora-Exclude-Family (${selection.detail}); expected a single canonical family id matching ^[a-z0-9._-]{1,64}$`, type: "invalid_request_error", code: "invalid_exclude_family" } }, 400);
      }
      profileContract = selection.contract;
      gatedEffort = selection.gated;
      dispatchProfileQuery = selection.query;
      const profileOutcome = resolveProfile(selection);
      if (profileOutcome.kind === "cooldown_429") {
        c.header("Retry-After", String(profileOutcome.retryAfterSec));
        return c.json({ error: { message: `profile ${profileId} targets in 429 cooldown`, type: "upstream_error", code: rejectDecision("cooldown_429") } }, 429);
      }
      if (profileOutcome.kind !== "selected") {
        const noRouteMessage = profileOutcome.kind === "no_route" ? profileOutcome.message : "no compatible target";
        const noRouteCode = profileOutcome.kind === "no_route" ? profileOutcome.code : "no_compatible_target";
        return c.json({ error: { message: noRouteMessage, type: "upstream_error", code: rejectDecision(noRouteCode) } }, 503);
      }
      profileAlternatives = profileOutcome.available;
      const winner = profileOutcome.target;
      profileAffinity = profileOutcome.remembered;
      selectedProfile = { id: profileId, target: winner };
      activeCloudTarget = winner.cloud;
      resolvedModel = winner.id;
      // Coherent tier gating: the profile winner drives the tier label so
      // guards (e.g. T1 concurrency) apply exactly as for a direct tier alias.
      tierResolve = { ...tierResolve, tier: (["T0", "T1", "T2", "T3"] as const)[winner.tier] as TierName, selectedModel: winner.id };
      if (explain) c.header("X-Rora-Route-Reason", headerSafe(`profile ${profileId} -> ${winner.id}`));
    }
    const effectiveEffort = gatedEffort.adjusted === "ignored_client"
      ? (tierResolve.effectiveEffort != null && tierResolve.effectiveEffort !== effortResolution.effort ? tierResolve.effectiveEffort : null)
      : (gatedEffort.effort ?? tierResolve.effectiveEffort ?? null);
    const routeReason = tierResolve.routeReason;
    if (!selectedProfile) {
      const direct = resolveDirectTarget(selectionInput, tierResolve, cloudRes, Boolean(process.env.SEMANTIC_ROUTER_URL),
        hasContract, c.req.header("X-Rora-Exclude-Family"));
      if (direct.error === "cloud_provider_not_configured" && cloudRes.kind === "missing_key") {
        return c.json({ error: { message: `Cloud provider "${cloudRes.provider}" is not configured (missing API key)`, type: "invalid_request_error", code: "cloud_provider_not_configured" } }, 400);
      }
      if (direct.error === "invalid_exclude_family") return c.json({ error: { code: direct.error } }, 400);
      if (direct.error) {
        return c.json({ error: { code: direct.error, message: direct.error === "local_vram_insufficient"
          ? "insufficient local VRAM" : "legacy target cannot satisfy contract" } }, 503);
      }
      activeCloudTarget = direct.target;
      resolvedModel = direct.model;
      privacyFallbackLocal = direct.fallback;
      if (direct.fallback) c.header("X-Rora-Privacy-Fallback", "local");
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

    // ---- Commit 10: sticky routing (individually disableable: routing.optimizations.sticky_router) ----
    // Billing class of a target, mapped exactly like buildSelectableTargets:
    // T1 local, T2 free cloud, T3 payg cloud, T0 local when the provider is local.
    const billingOfTier = (t: string, provider: string): string =>
      t === "T1" ? "local" : t === "T2" ? "free" : t === "T3" ? "payg"
        : (["ollama", "lmstudio", "local", "gpu"].includes(provider.toLowerCase()) ? "local" : "payg");
    // Admissible class of a target, preferring the profile's own SelectableTarget
    // when the target IS the profile winner; otherwise the honest tier-derived view.
    const capList = (caps: ReadonlySet<string> | readonly string[] | undefined): string[] =>
      caps === undefined ? [] : [...caps];
    const stickyKlass = (t: string, provider: string, model: string): StickyClass => {
      const asProfileTarget = profileAlternatives.find(target => target.id === model && `T${target.tier}` === t && targetProvider(target) === provider);
      return {
        billing: asProfileTarget?.billing ?? billingOfTier(t, provider),
        privacy: asProfileTarget?.privacy ?? stickyPrivacy,
        family: asProfileTarget?.family ?? familyOf(model),
        capabilities: capList(asProfileTarget?.capabilities),
        tierFloor: null,
      };
    };
    // Exact cache lookup only; privacy bypass precedes cache access.
    const hasTools = (Array.isArray(body.tools) && body.tools.length > 0) || body.tool_choice !== undefined || body.messages.some((m) => m.role === "tool" || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0));
    // ---- Commit 10: cascade request shape, validated BEFORE dispatch ----
    // A schema outside the bounded local subset is rejected here, never passed
    // through silently: no eval, no fetch, no remote $ref at validation time.
    const responseFormat = body.response_format as { type?: unknown; json_schema?: { schema?: unknown } } | undefined;
    const hasJsonSchemaFormat = responseFormat?.type === "json_schema";
    const requestedSchema = responseFormat?.json_schema?.schema;
    const declaredTools = (body.tools ?? []).flatMap((t) => {
      const fn = t.function as { name?: unknown; parameters?: unknown } | undefined;
      return t.type === "function" && typeof fn?.name === "string" && fn.name.length > 0
        ? [{ name: fn.name, parameters: fn.parameters }] : [];
    });
    const hasDeclaredTools = (body.tools?.length ?? 0) > 0;
    const cascadeRequested = !body.stream && (selectionConfig?.routing ?? routing).optimizations.cascade_on_schema_error && (hasJsonSchemaFormat || hasDeclaredTools);
    if (cascadeRequested && (declaredTools.length !== (body.tools?.length ?? 0)
      || new Set(declaredTools.map((t) => t.name)).size !== declaredTools.length
      || !cascadeSupported({ hasJsonSchema: hasJsonSchemaFormat, schema: requestedSchema, hasTools: hasDeclaredTools, tools: declaredTools }))) {
      receipts.finish?.("retry");
      return c.json({ error: { message: "unsupported schema for cascade validation (bounded local subset only)", type: "invalid_request_error", code: "schema_unsupported" } }, 400);
    }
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
      Boolean(process.env.SEMANTIC_ROUTER_URL) && !privateRequest && selectedProfile?.target.billing !== "local";
    const engine = useSemantic ? deps.semanticRouter ?? semanticRouterEngine : deps.ollama ?? ollamaEngine;
    const isCloudRequest = activeCloudTarget !== undefined;
    const selectedEngine = activeCloudTarget ? createCloudEngine(activeCloudTarget) : engine;
    const providerLabel = activeCloudTarget?.provider ?? selectedEngine.name;
    const sameRouteAffinity = !selectedProfile && affinity?.targetId === physicalKey(tierResolve.tier, providerLabel, resolvedModel)
      && breakers.get(selectedEngine.name)?.state !== "open" && rateCooldown.remainingMs(selectedEngine.name) === 0;
    c.header("X-Rora-Sticky-Hit", profileAffinity || sameRouteAffinity ? "1" : "0");
    liveCounters.recordSticky(profileAffinity || sameRouteAffinity);
    const generation = Object.fromEntries(Object.entries({ model: resolvedModel, reasoning: body.reasoning, reasoning_effort: body.reasoning_effort, temperature: effectiveTemp, top_p: effectiveTopP, max_tokens: effectiveMaxTokens, max_completion_tokens: body.max_completion_tokens, tools: body.tools, tool_choice: body.tool_choice, parallel_tool_calls: body.parallel_tool_calls, response_format: body.response_format, stream_options: body.stream_options, stop: body.stop, seed: body.seed, presence_penalty: body.presence_penalty, frequency_penalty: body.frequency_penalty }).filter(([, v]) => v !== undefined));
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
    const cacheNamespace = cascadeRequested ? ":validated-cascade:v1" : "";
    cacheStatus = privateRequest ? "BYPASS_PRIVACY" : eligible ? "MISS" : "BYPASS";
    if (eligible) stage("cache");
    const cacheKey = eligible ? cacheNamespace + canonicalCacheKey({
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
    if (plan.path === "slow" && !privateRequest) {
      const bifrost = deps.bifrost ?? (process.env.BIFROST_URL ? new BifrostAdapter() : undefined);
      if (bifrost) {
        const tools = await bifrost.filterTools(prompt, 5).catch(() => [] as unknown[]);
        plan = { ...plan, mcp_tools: { allowed_tools: (tools as { name: string }[]).map((t) => t.name), filter_mode: "allowlist" } };
      }
    }

    const promptTokens = Math.ceil(messages.reduce((n, m) => n + extractTextContent(m.content).length, 0) / 4);
    const shadow = (selectionConfig?.routing ?? routing).shadow_failover;
    // Preserve legacy wire payload and operator-ordered fallbacks without a second dispatch path.
    const legacyJson = !body.stream && !deps.gpuGuard && !deps.t1Guard && deps.preTtftTimeoutMs === undefined && tierResolve.tier !== "T1" && !privateRequest;
    stage("executor");
    const first = {
      tier: tierResolve.tier, engine: selectedEngine, model: resolvedModel, provider: providerLabel,
      billing: selectedProfile?.target.billing ?? (isCloudRequest ? null : useSemantic ? null : "local" as const),
      capabilities: capList(selectedProfile?.target.capabilities),
      cascadeOnly: false,
    };
    decision.selected_target = receiptTarget(first.tier, first.provider, first.model);
    const revalidateDispatch = (target: typeof first, hasVram: boolean) => {
      requestSignal.throwIfAborted();
      if (dispatchProfileQuery && rateCooldown.remainingMs(target.engine.name) > 0) throw new Error("dispatch_revalidation:cooldown_429");
      if (privateRequest && target.engine !== (deps.ollama ?? ollamaEngine)) throw new Error("dispatch_revalidation:privacy");
      if (!dispatchProfileQuery) return;
      if (selectionConfig !== publishedConfig) throw new Error("dispatch_revalidation:generation_changed");
      const snap = gpuGuard.getSnapshot();
      const state = snap.isStale ? "UNKNOWN" : snap.effectiveState ?? snap.state;
      const bytes = estimateFor(gpuModel);
      const blocked = state === "IDLE" && bytes !== "unknown" && !gpuGuard.checkCapacity(bytes).ok;
      const query = { ...dispatchProfileQuery, nowMs: Date.now() };
      // Capacity was already reserved for this attempt; don't count it twice.
      const candidates = profileSnapshot(plan, gpuModel, state, blocked && !hasVram, privateRequest, query.nowMs, target.engine.name);
      const outcome = selectTarget(query, candidates);
      if (outcome.kind !== "selected" || !outcome.available.some(candidate => candidate.id === target.model && `T${candidate.tier}` === target.tier
        && physicalProfileProvider(candidate, privateRequest) === target.provider)) throw new Error("dispatch_revalidation:target_unavailable");
    };
    const attempts = [first];
    if (cascadeRequested && !receipts.tracked && first.billing === "local") {
      for (const target of profileAlternatives) {
        if (target.billing !== "local" || target.tier !== 1 || first.tier !== "T0" || target.id === first.model) continue;
        attempts.push({ tier: "T1", engine, model: target.id, provider: engine.name, billing: target.billing,
          capabilities: capList(target.capabilities), cascadeOnly: true });
      }
    }
    if (!hasContract && !privateRequest && !receipts.tracked && !isCloudRequest && !selectedProfile && process.env.RORA_CLOUD_FALLBACK === "true") {
      const targets = getCloudFallbacks();
      const addFallback = (target: (typeof targets)[number], tier: TierName) =>
        attempts.push({ tier, engine: createCloudEngine(target), model: target.model, provider: target.provider, billing: null, capabilities: [], cascadeOnly: false });
      if (legacyJson) {
        for (const target of targets.slice(0, 2)) addFallback(target, target.model.endsWith(":free") ? "T2" : "T3");
      } else if (first.tier !== "T0") {
        for (const tier of ["T2", "T3"] as const) {
          if (tier <= first.tier) continue;
          const target = targets.find(x => x.model.endsWith(":free") === (tier === "T2"));
          if (target) addFallback(target, tier);
        }
      }
    }
    // #18: reject overflow before quota admission or any upstream call; drop fallbacks that cannot fit.
    const contextLimits = (selectionConfig?.routing ?? routing).context_limits;
    let overflows = (_model: string) => false;
    if (contextLimits) {
      const needed = await estimateTokens(messages, body.tools) + (body.max_completion_tokens ?? body.max_tokens ?? 0);
      overflows = (model) => Object.hasOwn(contextLimits, model) && needed > contextLimits[model]!;
      if (overflows(first.model)) {
        receipts.finish?.("retry");
        return c.json({ error: { message: `estimated ${needed} tokens exceed the context limit of the selected model`, type: "invalid_request_error", code: rejectDecision("context_length_exceeded") } }, 400);
      }
      for (let i = attempts.length - 1; i > 0; i--) if (overflows(attempts[i]!.model)) attempts.splice(i, 1);
    }
    // #35: pacing runs after the context guard and before T1, quota and transport,
    // so a refused or cancelled wait leaves nothing to undo.
    const pacing = (selectionConfig?.routing ?? routing).pacing;
    if (!pacing) pacer.reset();
    let paceEstimate: number | undefined;
    const paceTokens = async () => paceEstimate ??= await estimateTokens(messages, body.tools)
      + (body.max_completion_tokens ?? effectiveMaxTokens ?? 0);
    const paceRuleFor = (target: { provider: string; model: string }) => pacing ? paceRule(pacing, target.provider, target.model) : null;
    const hedgeTarget = first.tier === "T2" && first.billing === "free" && selectedProfile && optimizations.allow_duplicate && optimizations.hedge_after_ms > 0
      ? profileAlternatives.find(target => target.tier === 2 && target.billing === "free" && target.cloud && !overflows(target.id) &&
        (target.id !== first.model || targetProvider(target) !== first.provider))
      : undefined;
    const hedgeDecision = hedgeEligible({
      hedgeAfterMs: optimizations.hedge_after_ms, stream: !!body.stream,
      billing: [first.billing ?? "", hedgeTarget?.billing ?? ""], distinctTargets: !!hedgeTarget,
      privacy: plan.privacy, localOnly: localOnlyRequest, sensitive: privateRequest,
      sideEffects: hasTools || receipts.tracked || hasJsonSchemaFormat || plan.mcp_tools.allowed_tools.length > 0,
      attemptsRemaining: 1,
    });
    const secondary: typeof first | undefined = hedgeDecision.eligible && hedgeTarget?.cloud ? {
      tier: "T2", engine: createCloudEngine(hedgeTarget.cloud), model: hedgeTarget.id,
      provider: targetProvider(hedgeTarget), billing: hedgeTarget.billing,
      capabilities: capList(hedgeTarget.capabilities), cascadeOnly: false,
    } : undefined;
    // Mechanism allowances are additive, not multiplicative; all legs share the deadline.
    const budget = new DispatchBudget({
      deadlineAtMs: t0 + (deps.upstreamTimeoutMs ?? plan.kill_switch.max_wall_time_ms),
      maxPhysicalAttempts: attempts.filter(target => !target.cascadeOnly).length
        + (cascadeRequested ? Math.min(1, optimizations.cascade_max_attempts) : 0)
        + Number(!!deps.fallbackEngine) + Number(!!secondary),
      maxCostUsd: plan.kill_switch.max_cost_usd,
      maxUpstreamBytes: deps.maxUpstreamBytes ?? 16 * 1024 * 1024,
    });
    const exhausted = new AbortController();
    const chargeBytes = (n: number) => {
      budget.addBytes(n);
      if (budget.bytesRead() > (deps.maxUpstreamBytes ?? 16 * 1024 * 1024)) {
        exhausted.abort(new Error("dispatch_budget:bytes_cap"));
        throw exhausted.signal.reason;
      }
    };
    const attemptBudgetMs = (): number => Math.min(deps.upstreamTimeoutMs ?? plan.kill_switch.max_wall_time_ms, budget.remainingMs());
    // A semantic failure must not open paths outside the original policy.
    let cascadeFromIndex = -1;
    let cascadeAttempts = 0;
    let cascadeReason: string | null = null;
    let cascadeDiscardedCostUsd = 0;
    const cascadeExhausted = () => {
      receipts.finish?.("ambiguous");
      c.header("X-Rora-Cascade-Escalated", cascadeAttempts > 0 ? "1" : "0");
      c.header("X-Rora-Cascade-Reason", cascadeReason ?? "schema_invalid");
      if (cascadeDiscardedCostUsd > 0) c.header("X-Rora-Estimated-Cost-Usd", cascadeDiscardedCostUsd.toFixed(6));
      return c.json({ error: { message: "no valid completion within cascade policy", type: "invalid_response_error", code: "cascade_exhausted" } }, 502);
    };
    const admissibleEscalation = (candidate: typeof first, current: typeof first) =>
      candidate.tier > current.tier && candidate.billing !== null && candidate.billing === current.billing
      && [...current.capabilities, ...(hasJsonSchemaFormat ? ["json_schema"] : []), ...(hasDeclaredTools ? ["tools"] : [])]
        .every((cap) => candidate.capabilities.includes(cap));
    for (let ai = 0; ai < attempts.length; ai++) {
      const attempt = attempts[ai]!;
      if (cascadeFromIndex >= 0 ? !admissibleEscalation(attempt, attempts[cascadeFromIndex]!) : attempt.cascadeOnly) continue;
      const hasTransportFallback = attempts.slice(ai + 1).some(next => !next.cascadeOnly);
      const attemptId = targetIdentity(attempt.engine.name, attempt.provider, attempt.model);
      const denial = budget.check(attemptId);
      if (denial === "target_reused") continue;
      if (denial !== null) {
        if (cascadeFromIndex >= 0) return cascadeExhausted();
        if (hasTransportFallback) continue;
        receipts.finish?.("retry");
        c.header("X-Rora-Budget", denial);
        return c.json({
          error: { message: `dispatch budget exhausted: ${denial}`, type: "upstream_error", code: denial === "deadline_exceeded" ? "upstream_timeout" : "budget_exhausted" },
        }, (denial === "deadline_exceeded" ? 504 : 503) as ContentfulStatusCode);
      }
      const { tier, engine, model: resolvedModel, provider: providerLabel } = attempt;
      const breaker = getBreaker(engine.name);
      if (shutdown.signal.aborted) return unavailable();
      if (c.req.raw.signal.aborted) {
        return c.json({ error: { message: "Client aborted", type: "upstream_error", code: "client_abort" } }, 499 as ContentfulStatusCode);
      }
      if (e4ExpectedGeneration !== undefined && e4ExpectedGeneration !== activeContract().generation) {
        receipts.finish?.("retry");
        return c.json({error:{code:"generation_conflict"}},409);
      }
      if (!breaker.peek()) {
        if (cascadeFromIndex >= 0 || hasTransportFallback) continue;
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
      if (cooldownRemainingMs > 0 && (cascadeFromIndex >= 0 || hasTransportFallback)) continue;
      // Each iteration owns its admission, transport and local resources until transfer.
      let t1Lease: T1Lease | null = null;
      let vramReservationId: string | null = null;
      let transferred = false, attemptFinished = false;
      let attemptSignal: AbortSignal | undefined;
      let dispose: (() => void) | undefined;
      const legCleanup = new Map<HedgeLeg, (reason?: unknown) => void>();
      let preTtftExpired = false;
      let closing: Promise<void> | undefined;
      const finishAttempt = () => {
        if (attemptFinished) { duplicateFinalizations++; return; }
        attemptFinished = true;
        paceTicket?.release();
        hedgeTicket?.release();
        const release = () => {
          try { if (vramReservationId !== null) gpuGuard.release(vramReservationId); }
          finally { t1Lease?.release(); }
        };
        try {
          if (!transferred) for (const cancel of legCleanup.values()) cancel();
          dispose?.();
        } finally {
          if (closing) void closing.then(release);
          else release();
        }
      };
      let queueMs = 0;
      let paceTicket: PaceTicket | undefined, hedgeTicket: PaceTicket | undefined;
      try {
        const rule = paceRuleFor(attempt);
        if (pacing && rule) {
          const tokens = await paceTokens();
          const pacedAt = performance.now();
          const admission = await pacer.acquire(rule.key, tokens, rule.limit, pacing.window_ms,
            overflowPolicy === "reject" ? 0 : Math.min(pacing.max_wait_ms, Math.max(0, budget.remainingMs())),
            AbortSignal.any([requestSignal, queueStop.signal]), priority);
          if (typeof admission !== "string") paceTicket = admission;
          if (queueStop.signal.aborted) {
            receipts.finish?.("retry");
            return unavailable();
          }
          if (admission === "aborted" || c.req.raw.signal.aborted) {
            receipts.finish?.("retry");
            return c.json({ error: { message: "Client aborted", type: "upstream_error", code: "client_abort" } }, 499 as ContentfulStatusCode);
          }
          if (admission === "purged") {
            receipts.finish?.("retry");
            rejectDecision("background_paused");
            return c.json({ error: { message: "background class paused", type: "upstream_error", code: "background_paused" } }, 503);
          }
          if (typeof admission === "string") {
            if (overflowPolicy !== "reject" && (cascadeFromIndex >= 0 || hasTransportFallback)) continue;
            receipts.finish?.("retry");
            const code = rejectDecision(admission === "too_large" ? "pacing_request_too_large" : `pacing_${admission}`);
            if (admission === "too_large") return c.json({ error: { message: code, type: "invalid_request_error", code } }, 400);
            c.header("Retry-After", String(Math.max(1, Math.ceil(pacer.retryAfterMs(rule.key, tokens) / 1000))));
            return c.json({ error: { message: code, type: "upstream_error", code } }, 429);
          }
          queueMs = performance.now() - pacedAt;
          if (e4ExpectedGeneration !== undefined && e4ExpectedGeneration !== activeContract().generation) {
            receipts.finish?.("retry");
            return c.json({error:{code:"generation_conflict"}},409);
          }
        }
        if (tier === "T1" && t1QueueEnabled && overflowPolicy !== "reject") {
          const queuedAt = performance.now();
          const admission = await t1Guard.acquireQueued(AbortSignal.any([requestSignal, queueStop.signal]), Math.min(30_000, budget.remainingMs()), priority);
          queueMs += performance.now() - queuedAt;
          if (typeof admission !== "string") t1Lease = admission;
          if (queueStop.signal.aborted) {
            receipts.finish?.("retry");
            return unavailable();
          }
          if (admission === "aborted" || c.req.raw.signal.aborted) {
            receipts.finish?.("retry");
            return c.json({ error: { message: "Client aborted", type: "upstream_error", code: "client_abort" } }, 499 as ContentfulStatusCode);
          }
          if (admission === "purged") {
            receipts.finish?.("retry");
            rejectDecision("background_paused");
            return c.json({ error: { message: "background class paused", type: "upstream_error", code: "background_paused" } }, 503);
          }
          if (typeof admission === "string") {
            if (cascadeFromIndex >= 0 || hasTransportFallback) continue;
            receipts.finish?.("retry");
            c.header("Retry-After", "2");
            const code = rejectDecision(`t1_queue_${admission}`);
            return c.json({ error: { message: code, type: "upstream_error", code } }, 503);
          }
          if (e4ExpectedGeneration !== undefined && e4ExpectedGeneration !== activeContract().generation) {
            receipts.finish?.("retry");
            return c.json({error:{code:"generation_conflict"}},409);
          }
        } else if (tier === "T1") {
          t1Lease = t1Guard.tryAcquire();
          if (!t1Lease) {
            if (overflowPolicy !== "reject" && (cascadeFromIndex >= 0 || hasTransportFallback)) continue;
            c.header("Retry-After", "2");
            const code = overflowPolicy === "reject" ? "t1_queue_full" : localOnlyRequest || gpuOnlyProfile ? "local_only_t1_busy" : "t1_busy";
            receipts.finish?.("retry");
            return c.json({ error: { message: code, type: "upstream_error", code } }, 503);
          }
        }
        if (budget.remainingMs() <= 0) throw new Error("dispatch_budget:deadline");
        const ownerSignal = t1Lease ? AbortSignal.any([requestSignal, t1Lease.bind()]) : requestSignal;
        const abort = createRequestAbortSignal(ownerSignal, attemptBudgetMs());
        attemptSignal = abort.signal;
        dispose = () => abort.dispose();
        const {payload, appliedEffort} = normalizeProviderPayload(generation, { tier, providerKind: providerLabel, effectiveEffort });
        const upstreamReq = { ...(legacyJson ? generation : payload), model: resolvedModel, messages, ...(privateRequest ? { loopbackOnly: true } : {}) };
        if (explain) {
          c.header("X-Rora-Tier", localOnlyRequest ? "T1" : tier);
          c.header("X-Rora-Effort", appliedEffort);
        }
        abort.signal.throwIfAborted();
        if (tier === "T1" && optimizations.vram_guard) {
          const estimate = estimateFor(resolvedModel);
          if (estimate !== "unknown") {
            const reservation = `chat-${traceId}`;
            const result = gpuGuard.reserve(reservation, estimate);
            if (result.ok === false) {
              if (cascadeFromIndex >= 0 || hasTransportFallback) continue;
              receipts.finish?.("retry");
              return c.json({ error: { message: "insufficient local VRAM", type: "upstream_error", code: "local_vram_insufficient" } }, 503);
            }
            if (result.ok === true) vramReservationId = reservation;
          }
        }
        if (!breaker.allow()) throw new Error("circuit_open");
        const dispatchDenied = budget.spendAttempt(attemptId);
        if (dispatchDenied !== null) throw new Error(`dispatch_budget:${dispatchDenied}`);
        if (cascadeFromIndex >= 0) cascadeAttempts++;
        if (cascadeFromIndex >= 0) liveCounters.recordCascade();
        const legStates = new Map<HedgeLeg, { reader?: import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>; upstream: AbortController; cancelled?: boolean }>();
        let hedgeLaunched = false;
        const failedLegs = new Set<HedgeLeg>();
        const dispatchSseLeg = async (target: typeof first, leg: HedgeLeg, racing: boolean): Promise<() => Response> => {
          const { tier, engine, model: resolvedModel, provider: providerLabel } = target;
          const breaker = getBreaker(engine.name);
          if (leg === "hedge") {
            if (requestSignal.aborted) throw new Error("client_abort");
            const denial = budget.check(targetIdentity(engine.name, providerLabel, resolvedModel));
            if (denial !== null) throw new Error(`hedge_not_admissible:${denial}`);
            if (rateCooldown.remainingMs(engine.name) > 0) throw new Error("hedge_not_admissible:cooldown");
            if (!breaker.allow()) throw new Error("hedge_not_admissible:circuit_open");
          }
          const upstream = new AbortController();
          let timer: ReturnType<typeof setTimeout> | undefined;
          let observation: ReturnType<UpstreamStages["start"]> | undefined;
          let cleaned = false;
          const cleanup = (reason?: unknown) => {
            if (cleaned) return;
            cleaned = true;
            observation?.finish(false);
            clearTimeout(timer);
            upstream.abort();
            const state = legStates.get(leg);
            if (state?.reader) {
              t1Lease?.beginClose();
              const settled = state.reader.cancel(reason).catch(() => {});
              if (t1Lease) closing = settled;
            }
            else if (state) state.cancelled = true;
          };
          legCleanup.set(leg, cleanup);
          try {
          const {payload, appliedEffort} = normalizeProviderPayload(generation, { tier, providerKind: providerLabel, effectiveEffort });
          const upstreamReq = { ...(legacyJson ? generation : payload), model: resolvedModel, messages, ...(privateRequest ? { loopbackOnly: true } : {}) };
          if (explain) { c.header("X-Rora-Tier", localOnlyRequest ? "T1" : tier); c.header("X-Rora-Effort", appliedEffort); }
          abort.signal.throwIfAborted();
          if (leg === "hedge") {
            const dispatchDenied = budget.spendAttempt(targetIdentity(engine.name, providerLabel, resolvedModel));
            if (dispatchDenied !== null) throw new Error(`dispatch_budget:${dispatchDenied}`);
            hedgeLaunched = true;
          }
          timer = setTimeout(() => {
            preTtftExpired = true;
            upstream.abort();
          }, deps.preTtftTimeoutMs ?? 15000);
          timer.unref?.();
          const signal = AbortSignal.any([abort.signal, upstream.signal]);
          legStates.set(leg, { upstream });
          const sentAt = performance.now();
          revalidateDispatch(target, vramReservationId !== null && !attemptFinished);
          beforeDispatch(target, providerLabel, selectedProfile?.id ?? null);
          if (quota && reservation !== undefined) {
            quota.markDispatchPossible(reservation);
          }
          const ticket = leg === "hedge" ? hedgeTicket : paceTicket;
          ticket?.dispatched();
          observation = upstreamStages.start(providerLabel, resolvedModel, true, promptTokens, leg === "primary" ? queueMs : 0, undefined, shadow);
          const up = await engine.chatStream(upstreamReq, signal, observation?.headers);
          observation?.headers();
          let reader: import("node:stream/web").ReadableStreamDefaultReader<Uint8Array> = (up.body as unknown as ReadableStream<Uint8Array>).getReader() as unknown as import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>;
          const transport = reader;
          reader = {
            async read() {
              const result = await transport.read();
              if (!result.done) {
                chargeBytes(result.value.byteLength);
                observation?.chunk(result.value);
                // Usage arrives only when the client asked for it; quotes inside content are escaped.
                if (ticket) {
                  const usage = /"total_tokens"\s*:\s*(\d+)/.exec(Buffer.from(result.value).toString("utf8"));
                  if (usage) ticket.reconcile(Number(usage[1]));
                }
              }
              return result;
            },
            cancel: (reason?: unknown) => transport.cancel(reason),
            releaseLock: () => transport.releaseLock(),
            closed: transport.closed,
          } as typeof reader;
          // SSE dual-mode (Commit 5): the mode is chosen by the target/model
          // contract, never by a client-supplied custom header. Translated mode
          // (chunk-safe, 64 KiB pre-TTFT bound) when the winning model is a
          // reasoning-tag family with an active effort; raw byte-exact
          // passthrough otherwise.
          if (needsReasoningRewrite({ model: resolvedModel, provider: providerLabel, effort: effectiveEffort })) {
            reader = createNormalizingReader(reader, { maxBufferBytes: eventBytes }) as unknown as import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>;
          }
          const legState = legStates.get(leg)!;
          legState.reader = reader;
          if (legState.cancelled) void reader.cancel().catch(() => {});
          // Legacy pass-through commits headers immediately and buffers zero bytes.
          // Guarded dispatch must validate a bounded prefix before it can fail over.
          // v0.6.1 (G9): multi-attempt chains never pass through — the bounded
          // pre-TTFT prefix is what makes cloud-only failover observable before
          // the first token. Single-attempt legacy clients keep immediate headers.
          const passThrough = !racing && !optimizations.ewma_scorer && !optimizations.sticky_router && !deps.gpuGuard && !deps.t1Guard && !t1Lease &&
            deps.preTtftTimeoutMs === undefined && deps.maxPreTtftBytes === undefined &&
            attempts.length <= 1 &&
            (!privateRequest || !isCloudRequest);
          let usefulAt: number | undefined;
          const prefix = passThrough ? [] : await readSsePrefix(reader, signal, deps.maxPreTtftBytes,
            racing || optimizations.ewma_scorer || optimizations.sticky_router, () => { usefulAt = performance.now(); });
          clearTimeout(timer);
          signal.throwIfAborted();
        const commit = () => {
        signal.throwIfAborted();
        breaker.recordSuccess();
        if (optimizations.ewma_scorer && usefulAt !== undefined) {
          ewmaScorer.record({target: providerLabel, version: resolvedModel, success:true, ttftMs:usefulAt - sentAt});
        }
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
        rec.decision_receipt = decision;
        decision.final_target = receiptTarget(tier, providerLabel, resolvedModel);
        if (explain) {
          streamHeaders["X-Rora-Tier"] = localOnlyRequest ? "T1" : tier;
          streamHeaders["X-Rora-Effort"] = appliedEffort;
        }
        let index = 0, closed = false;

        const events = new ToolEvents();
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        let idle: ReturnType<typeof setTimeout> | undefined;
        function finish(cancel = false, reason?: unknown, clientCancelled = false) {
          if (closed) { duplicateFinalizations++; return; }
          closed = true;
          clearTimeout(idle);
          signal.removeEventListener("abort", onAbort);
          const completed = !cancel || reason === TRANSLATED_DONE;
          observation?.finish(completed);
          decision.terminal_reason = completed ? "completed" : clientCancelled || c.req.raw.signal.aborted ? "client_abort" : "stream_failed";
          if (cancel) cleanup(reason);
          try { finishAttempt(); } finally { finishRequest(completed); }
          if (metrics) {
            if (completed) liveCounters.recordCompleted();
            else if (clientCancelled || c.req.raw.signal.aborted) liveCounters.recordCancelled();
            else liveCounters.recordFailed();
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

                if (stickyPartition && stickyKey) stickyRouter.set(stickyPartition, stickyKey, physicalKey(tier, providerLabel, resolvedModel), stickyKlass(tier, providerLabel, resolvedModel));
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
            finish(true, reason, true);
            if (reason === TRANSLATED_DONE) {
              receipts.finish?.("resolved");
              rec.stream_complete_ms = performance.now() - t0;
              return;
            }
            receipts.finish?.("ambiguous");
            rec.error = "client_cancelled";
          },
        }, { highWaterMark: 0 });
        const response = new Response(stream, { status: 200, headers: streamHeaders });
        transferred = true;
        streaming = true;
        openStreams++;
        return response;
        };
        return commit;
          } catch (e) {
            failedLegs.add(leg);
            cleanup();
            throw e;
          }
        };
        if (body.stream) {
          if (hedgeDecision.eligible && secondary && ai === 0) {
            let extraSlot = false;
            const cancelledLegs = new Set<HedgeLeg>();
            const commit = await raceSseHedge({
              delayMs: hedgeDecision.afterMs,
              signal: AbortSignal.any([abort.signal, exhausted.signal]),
              start: (leg) => {
                if (leg === "hedge") {
                  if (inFlight >= maxInFlight || (e4ExpectedGeneration !== undefined && activeContract().generation !== e4ExpectedGeneration)) return null;
                  // A hedge never waits: it is optional, so no capacity means no hedge.
                  const hedgeRule = paceRuleFor(secondary);
                  if (pacing && hedgeRule) {
                    const admitted = pacer.tryAcquire(hedgeRule.key, paceEstimate ?? promptTokens, hedgeRule.limit, pacing.window_ms);
                    if (!admitted) return null;
                    hedgeTicket = admitted;
                  }
                  extraSlot = true;
                  inFlight++;
                }
                return dispatchSseLeg(leg === "primary" ? first : secondary, leg, true);
              },
              cancel: (leg) => {
                cancelledLegs.add(leg);
                const state = legStates.get(leg);
                if (state && !failedLegs.has(leg)) {
                  const target = leg === "primary" ? first : secondary;
                  getBreaker(target.engine.name).cancelProbe();
                  if (optimizations.ewma_scorer) ewmaScorer.record({target:target.provider,version:target.model,censored:true});
                }
                legCleanup.get(leg)?.();
              },
              onFailure: (leg, error) => {
                if (!legStates.has(leg)) return;
                const target = leg === "primary" ? first : secondary;
                const name = target.engine.name;
                const status = Number(String(error).match(/upstream (\d{3})/)?.[1]);
                if (status === 429) rateCooldown.record429(name, (error as {retryAfter?:string}).retryAfter);
                if (!status || status >= 500) getBreaker(name).recordFailure();
                else getBreaker(name).cancelProbe();
                if (optimizations.ewma_scorer) ewmaScorer.record({target:target.provider,version:target.model,success:false});
              },
            }).finally(() => { if (extraSlot) inFlight--; });
            const response = commit();
            response.headers.set("X-Rora-Hedged", hedgeLaunched ? "1" : "0");
            liveCounters.recordHedge(hedgeLaunched, hedgeLaunched && !cancelledLegs.has("hedge"));
            return response;
          }
          const commit = await dispatchSseLeg(attempt, "primary", false);
          const response = commit();
          response.headers.set("X-Rora-Hedged", "0");
          return response;
        }
      const meteredChat = async (target: ChatEngine, signal: AbortSignal) => {
        let metered = false;
        const physical = target === attempt.engine ? attempt : { ...attempt, engine: target, provider: target.name };
        revalidateDispatch(physical, vramReservationId !== null && !attemptFinished);
        let ticket = target === attempt.engine ? paceTicket : undefined;
        const retryRule = target === attempt.engine ? null : paceRuleFor(physical);
        if (pacing && retryRule) {
          const admission = await pacer.acquire(retryRule.key, await paceTokens(), retryRule.limit, pacing.window_ms,
            Math.min(pacing.max_wait_ms, Math.max(0, budget.remainingMs())), signal, priority);
          if (typeof admission === "string") throw new Error(`pacing_${admission}`);
          ticket = admission;
        }
        beforeDispatch(physical, target.name, selectedProfile?.id ?? null);
        if (quota && reservation !== undefined) {
          quota.markDispatchPossible(reservation);
        }
        ticket?.dispatched();
        const observation = upstreamStages.start(physical.provider, physical.model, false, promptTokens, target === attempt.engine ? queueMs : 0, undefined, shadow);
        try {
          const result = await target.chat(upstreamReq, signal, n => { metered = true; chargeBytes(n); }, observation?.headers);
          signal.throwIfAborted();
          ticket?.reconcile((result as { usage?: { total_tokens?: unknown } }).usage?.total_tokens);
          // In-process engines may return objects without a transport reader.
          if (!metered) chargeBytes(Buffer.byteLength(JSON.stringify(result)));
          decision.final_target = receiptTarget(physical.tier, physical.provider, physical.model);
          observation?.finish(true);
          return result;
        } finally { observation?.finish(false); }
      };
      const completion = await meteredChat(engine, abort.signal);
      const pricing = profileContract?.pricing;
      const attemptCostUsd = estimateCostUsd(completion, pricing);
      if (attemptCostUsd !== null) {
        budget.addCost(attemptCostUsd);
        const frontierPricing = inventory.getProfiles().profiles.find((p) => p.id === "rora:autofrontier")?.pricing;
        liveCounters.recordCost(attemptCostUsd, estimateCostUsd(completion, frontierPricing));
      }
      breaker.recordSuccess();
      // local_only: bypass shared telemetry (buffer + optional OTLP egress).
      if (!localOnlyRequest) recordSpan("post_v1_chat_completions", { "rora.path": plan.path, "rora.privacy": plan.privacy, "rora.cache": cacheStatus, "rora.provider": providerLabel, "http.status_code": 200 }, performance.now() - t0);
      // Verifier + cascade recovery on the slow path when a fallback engine is configured.
      const verifyMode = plan.verifier.mode;
      const fallback = privateRequest || cascadeRequested || attempt !== first || selectedProfile || hasContract
          ? undefined : deps.fallbackEngine;
      let final = completion;
      stage("verifier");
      if (!hasTools && !completionIds(completion).length && !body.stream && verifyMode === "deterministic" && fallback) {
        const cascade = await executeWithCascade(
          async () => completion.choices?.[0]?.message?.content ?? "",
          async () => {
            abort.signal.throwIfAborted();
            if (fallback.name === engine.name) throw new Error("dispatch_budget:target_reused");
            const denial = budget.spendAttempt(targetIdentity(fallback.name, fallback.name, resolvedModel));
            if (denial !== null) throw new Error(`dispatch_budget:${denial}`);
            // The verifier retry has a distinct transport but shares the request budget.
            finishAttempt();
            const retryAbort = createRequestAbortSignal(requestSignal, attemptBudgetMs());
            attemptSignal = retryAbort.signal;
            const retry = await meteredChat(fallback, retryAbort.signal).finally(() => retryAbort.dispose());
            const retryCost = estimateCostUsd(retry, pricing);
            if (retryCost !== null) {
              budget.addCost(retryCost);
              const frontierPricing = inventory.getProfiles().profiles.find((p) => p.id === "rora:autofrontier")?.pricing;
              liveCounters.recordCost(retryCost, estimateCostUsd(retry, frontierPricing));
            }
            return retry.choices?.[0]?.message?.content ?? "";
          },
          (content) => verifyResponse(content, verifyMode),
        );
        final = { ...completion, choices: [{ index: 0, message: { role: "assistant", content: cascade }, finish_reason: "stop" }] };
      }
      // ---- Commit 10: deterministic schema/tool cascade ----
      // Only for `stream: false` with json_schema or tools, only on a `200` that
      // is semantically invalid, and only when an admissible higher-tier target
      // remains in the same billing class with the same constraints. When none
      // remains this returns an explicit error: a `200` is NEVER returned
      // invalid, and a schema the local subset cannot check is refused earlier,
      // before any dispatch.
      if (cascadeRequested) {
        const cascadeDecision = decideCascade({
          enabled: true,
          stream: false,
          hasJsonSchema: hasJsonSchemaFormat,
          hasTools: declaredTools.length > 0,
          status: 200,
          response: final,
          schema: requestedSchema,
          tools: declaredTools,
          attemptsUsed: 1 + cascadeAttempts,
          maxAttempts: 1 + Math.max(0, optimizations.cascade_max_attempts),
        });
        if (cascadeDecision.errors.length > 0) {
          cascadeReason = cascadeDecision.reason ?? "schema_invalid";
          if (optimizations.ewma_scorer) ewmaScorer.record({ target: providerLabel, version: resolvedModel, success: false });
          if (attemptCostUsd !== null) cascadeDiscardedCostUsd += attemptCostUsd;
          if (!cascadeDecision.cascade) return cascadeExhausted();
          cascadeFromIndex = ai;
          c.header("X-Rora-Cascade-Reason", cascadeReason);
          stage("cascade");
          continue;
        }
      }
      if (!cascadeRequested && needsReasoningRewrite({ model: resolvedModel, provider: providerLabel, effort: effectiveEffort })) {
        final = separateNonStreamReasoning(final);
      }
      if (attempt !== first && providerLabel !== first.provider) c.header("X-Rora-Failover", `${providerLabel}/${resolvedModel}`);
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
      if (optimizations.ewma_scorer) ewmaScorer.record({ target: providerLabel, version: resolvedModel, success: true });
      if (stickyPartition && stickyKey) stickyRouter.set(stickyPartition, stickyKey, physicalKey(tier, providerLabel, resolvedModel), stickyKlass(tier, providerLabel, resolvedModel));
      c.header("X-Rora-Cascade-Escalated", cascadeAttempts > 0 ? "1" : "0");
      const outFinal = finalizeClientJson(final as unknown as Record<string, unknown>);
      emitProfileDiagnostics(c, selectedProfile, resolvedModel, false, outFinal, pricing, cascadeDiscardedCostUsd);
      return c.json(explain ? { ...outFinal, rora_plan: plan } : outFinal);
      } catch (e) {
        if (transferred) throw e;
        const msg = String(e);
        const status = Number(msg.match(/upstream (\d{3})/)?.[1]);
        const clientAbort = c.req.raw.signal.aborted;
        if (shutdown.signal.aborted) {
          breaker.cancelProbe();
          receipts.finish?.("ambiguous");
          return unavailable();
        }
        if (!clientAbort && msg.startsWith("Error: dispatch_revalidation:")) {
          breaker.cancelProbe();
          receipts.finish?.("retry");
          const reason = msg.slice("Error: dispatch_revalidation:".length);
          const code = reason === "quota_guard_blocked" || reason === "cooldown_429" || reason === "generation_changed" || reason === "privacy"
            ? reason : "target_unavailable";
          rejectDecision(code);
          if (code !== "quota_guard_blocked") decision.fallback_reason ??= "state_changed";
          if (code === "quota_guard_blocked") return c.json({ error: { code, message: "Quota exhausted" } }, 429);
          if (code === "cooldown_429") {
            c.header("Retry-After", String(Math.max(1, Math.ceil(rateCooldown.remainingMs(engine.name) / 1000))));
            return c.json({ error: { code, message: "Target entered cooldown before dispatch" } }, 429);
          }
          if (hasTransportFallback) continue;
          return c.json({ error: { code, message: "Target no longer satisfies admission policy" } }, 503);
        }
        if (!clientAbort && exhausted.signal.aborted) {
          breaker.cancelProbe();
          receipts.finish?.("ambiguous");
          return c.json({ error: { code: "bytes_cap", message: "Shared upstream byte limit exceeded" } }, 503);
        }
        const retry = status ? (body.stream ? [408,429,500,502,503,504].includes(status) : status === 408 || status === 429 || status >= 500) : (!body.stream && isFailoverEligibleError(e)) || preTtftExpired || attemptSignal?.aborted || /pre_ttft|timeout|abort|network|fetch|socket|ECONN/i.test(msg);
        // v0.6.1: record the in-memory 429 cooldown before any continue/return,
        // reading the Retry-After header preserved by the adapter. 429 stays
        // excluded from circuit-breaker failures (Blocco 6A contract below).
        if (status === 429) rateCooldown.record429(engine.name, (e as { retryAfter?: string | null }).retryAfter);
        if (!clientAbort && retry && (!status || status >= 500)) breaker.recordFailure();
        else breaker.cancelProbe();
        if (optimizations.ewma_scorer && !clientAbort && retry) ewmaScorer.record({ target: providerLabel, version: resolvedModel, success: false });
        if (!clientAbort && (cascadeFromIndex >= 0 || (retry && hasTransportFallback))) {
          decision.fallback_reason ??= "retry";
          continue;
        }
        receipts.finish?.(!clientAbort && status === 503 ? "retry" : "ambiguous");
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
        else if (attemptSignal?.aborted || msg.includes("timed out")) { finalStatus = 504; code = "upstream_timeout"; }
        else if (preTtftExpired || /pre_ttft/.test(msg)) { finalStatus = 503; code = "upstream_error"; }
        else { finalStatus = 502; code = "upstream_unavailable"; }
        return c.json({ error: { message: msg || "Upstream unavailable", type: "upstream_error", code } }, finalStatus as ContentfulStatusCode);
      } finally {
        if (!transferred && !attemptFinished) finishAttempt();
        if (!transferred && closing) {
          // Give cancellation a bounded chance to settle before fallback.
          // Timeout never releases the lease: the closure fence stays active.
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, Math.min(1000, budget.remainingMs()));
            void closing!.then(() => { clearTimeout(timer); resolve(); });
          });
        }
      }
    }
    if (cascadeFromIndex >= 0) return cascadeExhausted();
    return c.json({error:{message:"No upstream"}}, 503);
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
      if (!streaming) finishRequest(opOutcomeStatus === "done");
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
      decision.terminal_reason ??= response.ok ? (cacheStatus === "HIT" ? "cache_hit" : "completed")
        : response.status === 499 ? "client_abort" : response.status < 500 ? "request_rejected" : "unavailable";
      rec.decision_receipt = decision;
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
    const oaiBody = responsesToOpenAiRequest(body);
    const headers: Record<string, string> = { "content-type": "application/json" };
    const auth = c.req.header("authorization");
    const apiKey = c.req.header("x-api-key");
    if (auth) headers.authorization = auth;
    else if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    for (const h of ["x-rora-key", "x-rora-session-id", "x-rora-project", "x-rora-job", "x-controlplane-explain", "idempotency-key", ...e4Headers]) {
      const v = c.req.header(h);
      if (v !== undefined) headers[h] = v;
    }
    const internalUrl = new URL("/v1/chat/completions", c.req.url).toString();
    const up = await delegateChat(new Request(internalUrl, { method: "POST", headers, body: JSON.stringify(oaiBody), signal: c.req.raw.signal }));

    const roraHeaders: Record<string, string> = {};
    for (const h of ["x-rora-privacy-fallback", "x-rora-privacy", "x-rora-failover", "x-rora-model", "x-rora-provider", "x-rora-cache", "x-rora-tier", "x-rora-route-reason", "x-rora-effort", "retry-after",
      "x-rora-selected-profile", "x-rora-selected-target", "x-rora-selected-family", "x-rora-estimated-cost-usd",
      "x-rora-sticky-hit", "x-rora-hedged", "x-rora-cascade-escalated"]) {
      const v = up.headers.get(h);
      if (v) roraHeaders[h] = v;
    }

    if (up.status >= 400) {
      const retryAfter = up.headers.get("Retry-After");
      if (retryAfter) c.header("Retry-After", retryAfter);
      try {
        const err = (await up.json()) as { error?: { message?: string; code?: string } };
        if (err?.error?.code) return c.json({ error: err.error }, up.status as ContentfulStatusCode, roraHeaders);
      } catch { /* keep default */ }
      return c.json({ error: { message: "upstream_error", type: "upstream_error", code: "upstream_error" } }, up.status as ContentfulStatusCode, roraHeaders);
    }

    const requestedModel = body.model ?? "rora-auto";

    if (body.stream === true && up.body) {
      recordSpan("post_v1_responses", { "http.status_code": up.status }, performance.now() - t0);
      return new Response(openAiSseToResponsesSse(up.body as unknown as ReadableStream<Uint8Array>, requestedModel, eventBytes), { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store", ...roraHeaders } });
    }

    const json = (await up.json()) as Record<string, unknown>;
    recordSpan("post_v1_responses", { "http.status_code": up.status }, performance.now() - t0);
    return c.json(openAiToResponsesResponse(json, requestedModel), 200, roraHeaders);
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
    for (const h of ["x-rora-key", "x-rora-session-id", "x-rora-project", "x-rora-job", "x-controlplane-explain", "idempotency-key", ...e4Headers]) {
      const v = c.req.header(h);
      if (v !== undefined) headers[h] = v;
    }
    const internalUrl = new URL("/v1/chat/completions", c.req.url).toString();
    const up = await delegateChat(new Request(internalUrl, { method: "POST", headers, body: JSON.stringify(oaiBody), signal: c.req.raw.signal }));
    const roraHeaders: Record<string, string> = {};
    for (const h of ["x-rora-privacy-fallback", "x-rora-privacy", "x-rora-failover", "x-rora-model", "x-rora-provider", "x-rora-cache", "x-rora-tier", "x-rora-route-reason", "x-rora-effort", "retry-after",
      "x-rora-selected-profile", "x-rora-selected-target", "x-rora-selected-family", "x-rora-estimated-cost-usd",
      "x-rora-sticky-hit", "x-rora-hedged", "x-rora-cascade-escalated"]) {
      const v = up.headers.get(h);
      if (v) roraHeaders[h] = v;
    }
    if (up.status >= 400) {
      const retryAfter = up.headers.get("Retry-After");
      if (retryAfter) c.header("Retry-After", retryAfter);
      let message = "upstream_error";
      try {
        const err = (await up.json()) as { error?: { message?: string; code?: string } };
        if (err?.error?.code) return c.json({ type: "error", error: err.error }, up.status as ContentfulStatusCode, roraHeaders);
        if (err?.error?.message) message = err.error.message;
      } catch { /* keep default */ }
      return c.json({ type: "error", error: { type: "api_error", message } }, up.status as ContentfulStatusCode, roraHeaders);
    }
    if (rawBody.stream === true && up.body) {
      return new Response(openAiSseToAnthropicSse(up.body, requestedModel, eventBytes), { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store", ...roraHeaders } });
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

  // #40 (v0.9.3): Prometheus text surface, local opt-in read-only over existing counters.
  if (process.env.RORA_PROMETHEUS === "1" || process.env.RORA_PROMETHEUS === "true") {
    app.get("/metrics", (c) => {
      const guard = localOnlyGuard(c);
      if (guard !== undefined) return guard;
      const body = renderPrometheus({
        plans: liveCounters.plans,
        tiers: liveCounters.tiers,
        sticky: liveCounters.sticky,
        inferences: liveCounters.inferences,
        t1: { inFlight: t1Guard.inFlight(), waiting: t1Guard.waiting(), expirations: t1Guard.expirations() },
        breakers: [...breakers.entries()].map(([name, b]) => ({ name, state: b.state })),
        backgroundPaused,
        spentUsd: liveCounters.costs().spentUsd,
      });
      return c.text(body, 200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
    });
  }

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
    if (e4Headers.some(h => c.req.header(h) !== undefined)) {
      return c.json({ error: { code: "contract_not_supported", message: "Use /v1/chat/completions for E4" } }, 400);
    }
    const t0 = performance.now();
    let body: PlanRequest;
    try {
      const raw = await c.req.json();
      if (typeof raw?.prompt !== "string") throw new Error("missing prompt");
      body = raw as PlanRequest;
    } catch {
      return c.json({ error: "invalid_body", detail: "expected JSON with string field 'prompt'" }, 400);
    }

    if (state !== "RUNNING") return unavailable();
    const signal = AbortSignal.any([c.req.raw.signal, shutdown.signal]);
    const plan = classify(body);
    const models = selectExecutionModels(await listModels(signal));
    if (signal.aborted) return unavailable();
    const modelIds = models.map((m) => m.id);
    const result = await executePlan(plan, body.prompt, modelIds, signal);
    if (shutdown.signal.aborted) return unavailable();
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
    const rootGuard = localOnlyGuard(c);
    if (rootGuard !== undefined) return rootGuard;
    try {
      const path = join(process.cwd(), "src", "panel", "index.html");
      const html = readFileSync(path, "utf-8");
      return c.html(html);
    } catch {
      return c.text("Panel not found. Ensure src/panel/index.html exists.", 404);
    }
  });

  app.get("/ui", (c) => {
  const guard = localOnlyGuard(c);
  if (guard !== undefined) return guard;
  return c.html(renderDashboardHtml(PACKAGE_VERSION));
});

  return Object.assign(app, {
    closeQuota: () => quota?.close(), inFlightTotal: () => inFlight, gpuGuard,
    runtimeState: () => state,
    beginDrain() {
      if (state !== "RUNNING") return;
      state = "DRAINING";
      queueStop.abort();
    },
    quiescent: () => !executing && !inFlight && !pendingReservations && !openStreams && !t1Guard.waiting() && !t1Guard.inFlight(),
    cancelRemaining: () => shutdown.abort(new Error("server_shutdown")),
    markStopped: () => { state = "STOPPED"; },
  });
}

export interface RuntimeHandle {
  stop(): Promise<void>;
}

export function startRuntime(app: ReturnType<typeof createApp>, opts?: {
  onSignal?: () => void;
  drainMs?: number;
  closeListener?: () => Promise<void>;
}): RuntimeHandle {
  const ms = opts?.drainMs ?? Number(process.env.RORA_DRAIN_TIMEOUT_MS ?? 10000);
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 300000) throw new RangeError("invalid drain timeout");
  app.gpuGuard.start();
  let stopping: Promise<void> | undefined;
  const waitIdle = async (duration: number) => {
    const deadline = performance.now() + duration;
    while (!app.quiescent() && performance.now() < deadline) await Bun.sleep(5);
  };
  const drain = async () => {
    try {
      await waitIdle(ms);
      if (!app.quiescent()) {
        app.cancelRemaining();
        await waitIdle(1000);
      }
      await Promise.all([opts?.closeListener?.(), app.gpuGuard.stop()]);
      if (!app.quiescent()) throw new Error("shutdown_cleanup_incomplete");
      app.closeQuota();
      app.markStopped();
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
  };
  const stop = () => {
    if (!stopping) {
      stopping = Promise.resolve().then(drain);
      app.beginDrain();
    }
    return stopping;
  };
  const onSignal = () => {
    if (stopping) return;
    void stop().catch(() => {
      console.error("[rora] shutdown incomplete");
      process.exitCode = 1;
    });
    opts?.onSignal?.();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return { stop };
}

const app = createApp();
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 4000);

const options = {
  hostname: host,
  port,
  // Commit 13: inject the real peer address so local-only routes can verify it.
  fetch: (req: Request, server?: { requestIP(req: Request): { address: string } | null }) =>
    app.fetch(req, { peerAddress: server?.requestIP(req)?.address ?? null }),
};

// Own the listener explicitly; do not let Bun auto-serve the main module too.
if (import.meta.main) {
  const server = Bun.serve(options);
  try {
    startRuntime(app, { closeListener: () => server.stop(true) });
  } catch (error) {
    await server.stop(true);
    throw error;
  }
  console.log(`[rora] control-plane listening on ${host}:${server.port} (v${PACKAGE_VERSION})`);
}
export default import.meta.main ? undefined : options;
