/**
 * ModelInventory — vendor-agnostic model discovery for the v0.6 router (Blocco 2).
 *
 * Sources (all read-only):
 * - LM Studio loaded models via src/core/3-router/lmstudio.ts listModels()
 * - OmniRoute GET {OMNIROUTE_URL}/v1/models poller (interval 20000ms, .unref(), .stop(), in-flight mutex, cache cap 256)
 * - GPU state via GpuGuard snapshot
 * - Cloud provider keys reported as SET/MISSING only (never values)
 *
 * config/routing.yaml is Zod-validated, zero secrets. Auto tier binding uses the
 * ranking tables with deterministic tie-breaks. Rescan diffs are non-destructive;
 * apply writes atomically (.tmp + rename).
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { defaultModelProfilesConfig, modelProfilesConfigSchema, type ModelProfilesConfig } from "./models";
import { z } from "zod";
import { listModels } from "./lmstudio";
import { GpuGuard, type GpuSnapshot } from "./gpu-guard";

export type TierName = "principal" | "local_gpu" | "free" | "low_cost";
export const TIERS: TierName[] = ["principal", "local_gpu", "free", "low_cost"];

const tierBindingSchema = z.union([
  z.literal("auto"),
  z.object({ model: z.string().min(1), provider: z.string().min(1).optional() }),
]);

const rankingEntrySchema = z.object({ pattern: z.string().min(1), priority: z.number().int() });

export const routingConfigSchema = z.object({
  version: z.literal(1),
  tiers: z.object({
    principal: z.object({ binding: tierBindingSchema, default_effort: z.enum(["low", "medium", "high"]).default("medium") }),
    local_gpu: z.object({ binding: tierBindingSchema }),
    free: z.object({ binding: tierBindingSchema }),
    low_cost: z.object({ binding: tierBindingSchema, enabled: z.boolean().default(false), daily_budget_usd: z.number().positive().default(2) }),
  }),
  ranking: z.record(z.string(), z.array(rankingEntrySchema)),
  rescan: z.object({ interval_hours: z.number().positive().default(6), max_recommendations: z.number().int().positive().default(50) }),
  // Exact model IDs. All *_mb values are MiB, never decimal megabytes.
  vram_models: z.record(z.string().min(1), z.object({
    weights_nonresident_mb: z.number().finite().nonnegative(),
    kv_bytes_per_token: z.number().finite().nonnegative().optional(),
    kv_quant_factor: z.number().finite().positive().optional(),
    lora_nonresident_mb: z.number().finite().nonnegative().optional(),
    workspace_bytes: z.number().int().nonnegative().optional(),
  })).optional(),
  shadow_failover: z.object({
    enabled: z.boolean().default(false),
    connect_ms: z.number().positive().default(500),
    ttfb_ms: z.number().positive().default(3000),
    pre_ttft_ms: z.number().positive().default(5000),
  }).optional(),
  // #18: context window per physical model id. Absent (default) disables the guard.
  context_limits: z.record(z.string(), z.number().int().positive()).optional(),
  // #35: RPM/TPM pacing keyed by `provider` or `provider/model`. Absent (default) means unlimited.
  pacing: z.object({
    window_ms: z.number().int().positive().default(60_000),
    max_wait_ms: z.number().int().nonnegative().default(30_000),
    limits: z.record(z.string(), z.object({ rpm: z.number().int().positive().optional(), tpm: z.number().int().positive().optional() }).strict()),
  }).strict().optional(),
  // #2: per-session loop breaker. Absent (default) disables it.
  session_breaker: z.object({
    threshold: z.number().int().min(3).default(3),
    window_ms: z.number().int().positive().default(60_000),
  }).strict().optional(),
  optimizations: z.object({
    sticky_router: z.boolean().default(false),
    ewma_scorer: z.boolean().default(false),
    vram_guard: z.boolean().default(true),
    allow_duplicate: z.boolean().default(false),
    hedge_after_ms: z.number().int().min(0).default(0),
    cascade_on_schema_error: z.boolean().default(false),
    cascade_max_attempts: z.number().int().min(1).max(3).default(1),
  }).default({}),
});
export type RoutingConfig = z.infer<typeof routingConfigSchema>;

export function defaultRoutingConfig(): RoutingConfig {
  return routingConfigSchema.parse({
    version: 1,
    tiers: {
      principal: { binding: "auto", default_effort: "medium" },
      local_gpu: { binding: "auto" },
      free: { binding: "auto" },
      low_cost: { binding: "auto", enabled: false, daily_budget_usd: 2 },
    },
    ranking: {
      principal: [
        { pattern: "qwen.*|ornith.*", priority: 10 },
        { pattern: ".*", priority: 1 },
      ],
      local_gpu: [{ pattern: ".*", priority: 1 }],
      free: [{ pattern: ".*", priority: 1 }],
      low_cost: [{ pattern: ".*", priority: 1 }],
    },
    rescan: { interval_hours: 6, max_recommendations: 50 },
    optimizations: {},
  });
}

export function loadRoutingConfig(path: string): RoutingConfig {
  const raw = readFileSync(path, "utf8");
  return routingConfigSchema.parse(parseYaml(raw));
}

export function saveRoutingConfigAtomic(path: string, cfg: RoutingConfig): void {
  routingConfigSchema.parse(cfg);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, stringifyYaml(cfg), "utf8");
  renameSync(tmp, path);
}

export interface ModelInfo {
  id: string;
  provider?: string;
  free?: boolean;
  pricing?: { prompt?: number; completion?: number };
  tags?: string[];
  source: "lmstudio" | "omniroute";
}

export interface SystemScan {
  gpu: GpuSnapshot;
  lmStudioLoaded: string[];
  omniroute: ModelInfo[];
  providers: { name: string; set: boolean }[];
}

export interface Recommendation {
  id: string;
  kind: "binding_change" | "tier_unavailable" | "low_cost_disabled";
  tier: TierName;
  model: string | null;
  provider?: string;
  reason: string;
}

const PROVIDER_ENV: ReadonlyArray<readonly [string, string]> = [
  ["OPENAI_API_KEY", "openai"],
  ["OPENROUTER_API_KEY", "openrouter"],
  ["DEEPSEEK_API_KEY", "deepseek"],
  ["GROQ_API_KEY", "groq"],
  ["GEMINI_API_KEY", "gemini"],
];

export interface InventoryOptions {
  omnirouteUrl?: string;
  lmStudioBaseUrl?: string;
  configPath?: string;
  dataDir?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  rescanIntervalMs?: number;
  gpuRunner?: (kind: "gpu" | "apps") => Promise<string>;
  timeoutMs?: number;
}

export class ModelInventory {
  private readonly opts: Required<Omit<InventoryOptions, "gpuRunner">> & { gpuRunner?: (kind: "gpu" | "apps") => Promise<string> };
  private readonly cache: ModelInfo[] = [];
  private inFlight = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private rescanTimer: ReturnType<typeof setInterval> | null = null;
  private readonly gpu: GpuGuard;
  private profiles: ModelProfilesConfig | null = null;

  constructor(options: InventoryOptions = {}) {
    const env = options.env ?? process.env;
    this.opts = {
      omnirouteUrl: options.omnirouteUrl ?? env.OMNIROUTE_URL ?? "",
      lmStudioBaseUrl: options.lmStudioBaseUrl ?? env.LMSTUDIO_BASE_URL ?? "http://localhost:1234",
      configPath: options.configPath ?? join(resolve(options.dataDir ?? process.cwd()), "config", "routing.yaml"),
      dataDir: options.dataDir ?? process.cwd(),
      env,
      fetchImpl: options.fetchImpl ?? fetch,
      pollIntervalMs: options.pollIntervalMs ?? 20000,
      rescanIntervalMs: options.rescanIntervalMs ?? 6 * 3600 * 1000,
      timeoutMs: options.timeoutMs ?? 1500,
      gpuRunner: options.gpuRunner,
    };
    this.gpu = new GpuGuard({}, this.opts.gpuRunner);
    this.loadProfiles();
  }

  getGpuSnapshot(): GpuSnapshot {
    return this.gpu.getSnapshot();
  }

  private loadProfiles(): void {
    const profilesPath = join(resolve(this.opts.dataDir ?? process.cwd()), "config", "model-profiles.yaml");
    if (!existsSync(profilesPath)) {
      this.profiles = defaultModelProfilesConfig();
      return;
    }
    try {
      const raw = readFileSync(profilesPath, "utf8");
      const parsed = parseYaml(raw);
      this.profiles = modelProfilesConfigSchema.parse(parsed);
    } catch {
      this.profiles = defaultModelProfilesConfig();
    }
  }

  public getProfiles(): ModelProfilesConfig {
    return this.profiles!;
  }

  async poll(): Promise<void> {
    // Opt-in (Commit 2, Milestone A): the OmniRoute poller never runs and never
    // fetches unless omnirouteUrl is explicitly configured. Local LM Studio
    // scanning (scan()) is a separate path and is NOT gated by this flag.
    if (!this.opts.omnirouteUrl) return;
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const url = `${this.opts.omnirouteUrl.replace(/\/+$/, "")}/v1/models`;
      const res = await this.opts.fetchImpl(url, { signal: AbortSignal.timeout(this.opts.timeoutMs) });
      if (!res.ok) return;
      const json: unknown = await res.json();
      const hasData = Array.isArray((json as Record<string, unknown>)?.data);
      const hasModels = Array.isArray((json as Record<string, unknown>)?.models);
      if (hasData || hasModels) {
        this.cache.length = 0;
        for (const m of extractModels(json).slice(0, 256)) this.cache.push(m);
      } else {
        console.warn("[rora] omniroute poll: 200 senza data/models array — keeping previous cache");
      }
    } catch {
      // graceful degradation: keep previous cache
    } finally {
      this.inFlight = false;
    }
  }

  async scan(): Promise<SystemScan> {
    await this.gpu.poll();
    const lmStudioLoaded = (await listModels()).map((m) => m.id);
    const providers = PROVIDER_ENV.map(([envKey, name]) => ({ name, set: Boolean(this.opts.env[envKey]?.trim()) }));
    return { gpu: this.gpu.getSnapshot(), lmStudioLoaded, omniroute: [...this.cache], providers };
  }

  start(): void {
    // Opt-in + idempotency (Commit 2, Milestone A): repeated start() calls are
    // no-ops, and the OmniRoute poll timer is created only when omnirouteUrl is
    // configured. With no URL configured start() still wires the local rescan
    // timer but performs zero OmniRoute fetches.
    if (this.timer || this.rescanTimer) return;
    if (this.opts.omnirouteUrl) {
      this.timer = setInterval(() => void this.poll(), this.opts.pollIntervalMs);
      this.timer.unref();
    }
    this.rescanTimer = setInterval(() => void this.recommendations(), this.opts.rescanIntervalMs);
    this.rescanTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.rescanTimer) {
      clearInterval(this.rescanTimer);
      this.rescanTimer = null;
    }
    await this.gpu.stop();
  }

  async resolveBinding(tier: TierName, scan: SystemScan): Promise<{ model: string | null; provider?: string }> {
    const cfg = this.loadConfig();
    const binding = cfg.tiers[tier].binding;
    if (binding !== "auto") return { model: binding.model, provider: binding.provider };
    return this.resolveAutoBinding(tier, scan);
  }

  private async resolveAutoBinding(tier: TierName, scan: SystemScan): Promise<{ model: string | null; provider?: string }> {
    const cfg = this.loadConfig();
    const candidates = this.candidatesFor(tier, scan);
    if (candidates.length === 0) return { model: null };
    const ranked = rankCandidates(candidates, cfg.ranking[tier] ?? []);
    return { model: ranked[0]?.id ?? null, provider: ranked[0]?.provider };
  }

  getConfig(): RoutingConfig { return this.loadConfig(); }

  private loadConfig(): RoutingConfig {
    if (existsSync(this.opts.configPath)) {
      try {
        return loadRoutingConfig(this.opts.configPath);
      } catch {
        return defaultRoutingConfig();
      }
    }
    return defaultRoutingConfig();
  }

  private candidatesFor(tier: TierName, scan: SystemScan): ModelInfo[] {
    const local = scan.lmStudioLoaded.map((id) => ({ id, source: "lmstudio" as const }));
    const cloud = scan.omniroute;
    switch (tier) {
      case "local_gpu":
        return local;
      case "free":
        return cloud.filter((m) => m.free === true);
      case "low_cost":
        return cloud.filter((m) => m.pricing?.prompt != null).sort((a, b) => (a.pricing?.prompt ?? 0) - (b.pricing?.prompt ?? 0));
      case "principal":
        return [...cloud, ...local];
    }
  }

  async recommendations(): Promise<Recommendation[]> {
    const cfg = this.loadConfig();
    const scan = await this.scan();
    const dismissed = this.dismissedIds();
    const out: Recommendation[] = [];
    for (const tier of TIERS) {
      if (tier === "low_cost" && !cfg.tiers.low_cost.enabled) continue;
      const resolved = await this.resolveAutoBinding(tier, scan);
      const current = cfg.tiers[tier].binding;
      if (current === "auto") continue;
      if (resolved.model && resolved.model !== current.model) {
        out.push({
          id: recId("binding_change", tier, resolved.model),
          kind: "binding_change",
          tier,
          model: resolved.model,
          provider: resolved.provider,
          reason: `auto ranking prefers ${resolved.model} over bound ${current.model}`,
        });
      }
      if (!resolved.model) {
        out.push({ id: recId("tier_unavailable", tier, ""), kind: "tier_unavailable", tier, model: null, reason: `no candidate for tier ${tier}` });
      }
    }
    return out.slice(0, cfg.rescan.max_recommendations).filter((r) => !dismissed.includes(r.id));
  }

  private recStatePath(): string {
    return join(this.opts.dataDir, "data", "routing-recommendations.json");
  }

  private readRecState(): { dismissed: string[]; applied: string[] } {
    const p = this.recStatePath();
    if (!existsSync(p)) return { dismissed: [], applied: [] };
    try {
      const json = JSON.parse(readFileSync(p, "utf8")) as { dismissed?: unknown; applied?: unknown };
      return {
        dismissed: Array.isArray(json.dismissed) ? json.dismissed.filter((x) => typeof x === "string") : [],
        applied: Array.isArray(json.applied) ? json.applied.filter((x) => typeof x === "string") : [],
      };
    } catch {
      return { dismissed: [], applied: [] };
    }
  }

  private dismissedIds(): string[] {
    return this.readRecState().dismissed;
  }

  dismiss(id: string): void {
    const st = this.readRecState();
    if (!st.dismissed.includes(id)) st.dismissed.push(id);
    this.writeRecState(st);
  }

  async apply(id: string): Promise<Recommendation | null> {
    const recs = await this.recommendations();
    const rec = recs.find((r) => r.id === id);
    if (!rec) return null;
    const cfg = this.loadConfig();
    const binding = cfg.tiers[rec.tier].binding;
    if (binding === "auto" && rec.model) {
      cfg.tiers[rec.tier].binding = { model: rec.model, ...(rec.provider ? { provider: rec.provider } : {}) };
      saveRoutingConfigAtomic(this.opts.configPath, cfg);
    }
    const st = this.readRecState();
    if (!st.applied.includes(id)) st.applied.push(id);
    this.writeRecState(st);
    return rec;
  }

  private writeRecState(st: { dismissed: string[]; applied: string[] }): void {
    const p = this.recStatePath();
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(st, null, 2)}\n`, "utf8");
    renameSync(tmp, p);
  }
}

function recId(kind: string, tier: string, model: string): string {
  return createHash("sha256").update(`${kind}|${tier}|${model}`).digest("hex").slice(0, 16);
}

function extractModels(payload: unknown): ModelInfo[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const arr = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : [];
  const out: ModelInfo[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : typeof rec.name === "string" ? rec.name : null;
    if (!id) continue;
    const meta = rec.metadata && typeof rec.metadata === "object" ? (rec.metadata as Record<string, unknown>) : rec;
    out.push({
      id,
      provider: typeof meta.provider === "string" ? meta.provider : undefined,
      free: meta.free === true || meta.pricing === "free",
      pricing: typeof meta.prompt === "number" && typeof meta.completion === "number" ? { prompt: meta.prompt, completion: meta.completion } : undefined,
      tags: Array.isArray(meta.tags) ? meta.tags.filter((t): t is string => typeof t === "string") : undefined,
      source: "omniroute",
    });
  }
  return out;
}

function rankCandidates(models: ModelInfo[], table: { pattern: string; priority: number }[]): ModelInfo[] {
  const scored = models.map((m, i) => {
    let best = -Infinity;
    let bestOrder = Infinity;
    table.forEach((entry, order) => {
      if (new RegExp(entry.pattern, "i").test(m.id) && entry.priority > best) {
        best = entry.priority;
        bestOrder = order;
      }
    });
    if (best === -Infinity) {
      best = 0;
      bestOrder = table.length;
    }
    return { m, best, bestOrder, i };
  });
  scored.sort((a, b) => b.best - a.best || a.bestOrder - b.bestOrder || a.m.id.localeCompare(b.m.id) || a.i - b.i);
  return scored.map((s) => s.m);
}