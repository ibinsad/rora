/**
 * TierRouteEngine — synchronous 4-tier router for v0.6 (Blocco 3 + Blocco 4).
 *
 * Zero I/O nel warm path: tutte le decisioni sono deterministiche,
 * prive di nvidia-smi/fetch/fs.readFileSync/parsing YAML.
 * Risoluzione tier + effective_effort in < 1 ms. Il router decide SOLO
 * tier, effort e guard: nessun placeholder modello (local-model/free-model).
 *
 * Gerarchia di precedenza (contratto Blocco 4):
 *  1) Privacy local_only batte SEMPRE Effort, Path e Tier (mai cloud).
 *  2) Pinned Principal (effort high/xhigh o path slow, NON local_only):
 *     resta su T0, mai downgrade a T1.
 *  3) Opportunistic T1: entra in T1 SOLO se GPU IDLE (stato effettivo,
 *     quindi non BUSY/UNKNOWN/STALE) E !t1Saturated. Altrimenti bypass
 *     istantaneo a T2 (o T0 secondo la logica esistente, mai T1).
 */

export type TierName = "T0" | "T1" | "T2" | "T3";

const aliasMap: Record<string, TierName> = {
  "rora-principal": "T0",
  "rora-local": "T1",
  "rora-free": "T2",
  "rora-lowcost": "T3",
  "rora-worker": "T1",
  "rora-fast": "T1",
  "rora-slow": "T0",
};

const tierEffortDefaults: Record<TierName, string> = {
  T0: "medium",
  T1: "medium",
  T2: "low",
  T3: "low",
};

/** Reason bloccanti per local_only (mappati dal server a 503 + Retry-After). */
export type LocalOnlyBlockReason =
  | "local_only_gpu_busy"
  | "local_only_gpu_stale"
  | "local_only_gpu_unknown"
  | "local_vram_insufficient"
  | "local_only_t1_busy";

export interface TierRouteResult {
  tier: TierName;
  selectedModel: string | null;
  effectiveEffort: string | null;
  routeReason: string;
  privacyGuard: "allowed" | "blocked_local_only" | "blocked_gpu_busy";
  fallbackReason?: string;
  /** Popolato solo quando local_only è bloccato: reason esatta del 503. */
  blockReason?: LocalOnlyBlockReason;
  /** Retry-After in secondi consigliato per il 503 local_only. */
  retryAfterSec?: number;
}

export interface TierResolveOpts {
  explicitEffort?: "low" | "medium" | "high" | "none" | "xhigh" | "max" | undefined;
  forceTier?: TierName | undefined;
  allowDowngrade?: boolean;
  t1QueueEnabled?: boolean;
  privacy: "open" | "redact" | "local_only";
}

/** Stato GPU semplificato passato al router (sincrono, zero I/O). */
export type GpuState = "IDLE" | "BUSY" | "UNKNOWN";

/** Risolve il modello e il tier in modo sincrono, zero I/O.
 *
 * @param requestedModel modello richiesto dal client (alias esplicito, "rora-auto" o modello diretto)
 * @param plan piano di classificazione L0/L1 (path, privacy, reasoning_effort)
 * @param gpuState stato GPU EFFETTIVO da GpuGuard.getSnapshot().effectiveState
 * @param opts opzioni aggiuntive
 * @param gpuStale true se lo snapshot GPU è stale (GpuGuard.isStale)
 * @param t1LeaseSaturated true se il T1ConcurrencyGuard è saturo
 */
export function resolveTierSynchronous(
  requestedModel: string | undefined,
  plan: {
    path: "fast" | "medium" | "slow";
    privacy: "open" | "redact" | "local_only";
    reasoning_effort?: string | null | undefined;
  },
  gpuState: GpuState,
  opts: TierResolveOpts,
  gpuStale?: boolean,
  t1LeaseSaturated?: boolean,
  vramInsufficient = false,
): TierRouteResult {
  // Queue mode handles saturation during admission, after resolving the target.
  const t1Saturated = t1LeaseSaturated && !opts.t1QueueEnabled;
  let tier: TierName;
  let modelId: string | null = null;
  let effectiveEffort: string | null = null;
  let routeReason = "";
  let privacyGuard: TierRouteResult["privacyGuard"] = "allowed";

  // -----------------------------------------------------------------
  // 1. Alias espliciti e rora-auto (zero I/O, solo tabella + stato GPU)
  // -----------------------------------------------------------------
  let workingModel = (requestedModel ?? "").trim();

  if (aliasMap[workingModel]) {
    tier = aliasMap[workingModel];
    routeReason = `alias ${workingModel} → ${tier}`;
    workingModel = "";
  } else if (workingModel === "rora-auto") {
    // rora-auto: reasoning_effort "high"/"xhigh" OPPURE L1 path "slow" → T0 principal
    // altrimenti (fast/medium) → worker chain T1→T2→T3
    const isHighEffort = plan.reasoning_effort === "high" || plan.reasoning_effort === "xhigh" || plan.reasoning_effort === "max";
    const l1Slow = plan.path === "slow";
    if (isHighEffort || l1Slow) {
      tier = "T0";
      routeReason = isHighEffort
        ? "auto: high/xhigh reasoning_effort → T0 principal"
        : "auto: L1 path slow → T0 principal";
    } else {
      tier = "T1";
      routeReason = "auto: fast/medium → worker chain T1→T2→T3";
    }
  } else {
    // Modello esplicito non-alias → pass-through puro (T0)
    tier = "T0";
    modelId = workingModel || null;
    routeReason = "explicit model pass-through";
  }

  // -----------------------------------------------------------------
  // 2. Guardrail Privacy local_only (valutato PRIMA di ogni failover).
  //    Privacy batte SEMPRE effort, path e tier: mai cloud, mai T0/T2/T3.
  // -----------------------------------------------------------------
  if (opts.privacy === "local_only") {
    // Ordine: BUSY → stale → UNKNOWN → t1 saturated → T1 locale.
    if (gpuState === "BUSY") {
      return {
        tier: "T1",
        selectedModel: null,
        effectiveEffort: null,
        routeReason: "privacy local_only + GPU BUSY → 503 local_only_gpu_busy",
        privacyGuard: "blocked_gpu_busy",
        blockReason: "local_only_gpu_busy",
        retryAfterSec: 5,
      };
    }
    if (gpuStale === true) {
      return {
        tier: "T1",
        selectedModel: null,
        effectiveEffort: null,
        routeReason: "privacy local_only + GPU stale → 503 local_only_gpu_stale",
        privacyGuard: "blocked_gpu_busy",
        blockReason: "local_only_gpu_stale",
        retryAfterSec: 5,
      };
    }
    if (gpuState === "UNKNOWN") {
      return {
        tier: "T1",
        selectedModel: null,
        effectiveEffort: null,
        routeReason: "privacy local_only + GPU UNKNOWN → 503 local_only_gpu_unknown",
        privacyGuard: "blocked_gpu_busy",
        blockReason: "local_only_gpu_unknown",
        retryAfterSec: 5,
      };
    }
    if (vramInsufficient) {
      return { tier: "T1", selectedModel: null, effectiveEffort: null,
        routeReason: "local_only: insufficient VRAM", privacyGuard: "blocked_gpu_busy",
        blockReason: "local_vram_insufficient", retryAfterSec: 2 };
    }
    if (t1Saturated === true) {
      return {
        tier: "T1",
        selectedModel: null,
        effectiveEffort: null,
        routeReason: "privacy local_only + T1 saturated → 503 local_only_t1_busy",
        privacyGuard: "blocked_gpu_busy",
        blockReason: "local_only_t1_busy",
        retryAfterSec: 2,
      };
    }
    // GPU IDLE e slot T1 disponibile → T1 locale (privacy batte effort/path/tier).
    // La richiesta procede sul tier locale: mai T0/T2/T3 cloud.
    return {
      tier: "T1",
      selectedModel: null,
      effectiveEffort: null,
      routeReason: `privacy local_only, GPU IDLE → T1 local (cloud never used)`,
      privacyGuard: "allowed",
    };
  }

  // -----------------------------------------------------------------
  // 3. Matrice 4 Tier — risoluzione sincrona.
  // selectedModel resta null nei casi auto/alias: la risoluzione concreta
  // resta alla pipeline esistente; qui si decide solo tier+effort+guard.
  // -----------------------------------------------------------------
  if (tier === "T0") {
    if (modelId) {
      effectiveEffort = normalizeEffort(plan.reasoning_effort, tier, opts.explicitEffort);
      routeReason = `T0 principal: model=${modelId}, effort=${effectiveEffort ?? "none"}`;
      return { tier: "T0", selectedModel: modelId, effectiveEffort, routeReason, privacyGuard };
    }
    // Auto-downgrade T0 -> T1 solo se il client NON ha richiesto effort
    // high/xhigh e non è path slow: la richiesta di qualità è un pin su T0.
    // T1 richiede comunque GPU effettiva IDLE e !t1Saturated.
    const pinnedPrincipal = plan.reasoning_effort === "high" || plan.reasoning_effort === "xhigh" || plan.reasoning_effort === "max" || plan.path === "slow";
    if (gpuState === "IDLE" && !gpuStale && !vramInsufficient && !t1Saturated && !pinnedPrincipal) {
      effectiveEffort = tierEffortDefaults["T1"];
      routeReason = "T0 auto downgrade → T1 local_gpu (GPU IDLE, no explicit high effort)";
      return { tier: "T1", selectedModel: null, effectiveEffort, routeReason, privacyGuard };
    }
    effectiveEffort = normalizeEffort(plan.reasoning_effort, tier, opts.explicitEffort);
    routeReason = `T0 principal: free/cloud model, effort=${effectiveEffort ?? "none"}`;
    return { tier: "T0", selectedModel: null, effectiveEffort, routeReason, privacyGuard };
  }

  if (tier === "T1") {
    // FIX CORTO CIRCUITO BLOCCO 3: T1 solo con stato effettivo IDLE
    // (NON BUSY, NON UNKNOWN, NON stale) e guard non saturo.
    if (gpuState === "IDLE" && !gpuStale && !vramInsufficient && !t1Saturated) {
      effectiveEffort = normalizeEffort(plan.reasoning_effort, tier, opts.explicitEffort);
      routeReason = `T1 local_gpu: LM Studio loaded, GPU ${gpuState}`;
      return { tier: "T1", selectedModel: null, effectiveEffort, routeReason, privacyGuard };
    }
    // Bypass istantaneo: mai T1 con stato non IDLE.
    tier = "T2";
    routeReason = `T1 local_gpu: GPU effective ${gpuState}${gpuStale ? " (stale)" : ""} → fallback T2 free`;
  }

  if (tier === "T2") {
    effectiveEffort = normalizeEffort(plan.reasoning_effort, tier, opts.explicitEffort);
    routeReason = `T2 free: GPU state=${gpuState}, effort=${effectiveEffort ?? "none"}`;
    return { tier: "T2", selectedModel: null, effectiveEffort, routeReason, privacyGuard };
  }

  if (tier === "T3") {
    effectiveEffort = normalizeEffort(plan.reasoning_effort, tier, opts.explicitEffort);
    routeReason = opts.allowDowngrade
      ? `T3 low_cost: enabled within budget, effort=${effectiveEffort ?? "none"}`
      : `T3 low_cost: disabilitato (no X-Rora-Allow-Downgrade), effort=${effectiveEffort ?? "none"}`;
    return { tier: "T3", selectedModel: null, effectiveEffort, routeReason, privacyGuard };
  }

  return { tier: "T0", selectedModel: modelId, effectiveEffort: null, routeReason, privacyGuard };
}

/** Normalizza l'effort di reasoning in base al tier e alle opzioni.
 * Su principal: se il client non invia reasoning_effort → default ("medium").
 * Commit 5: scala completa "none" | "low" | "medium" | "high" | "xhigh" | "max"
 * preservata su T0 (xhigh/max restano pass-through: l'onUnsupportedTarget
 * "exclude" del selettore profili filtra i target non-reasoning PRIMA del
 * dispatch). I provider non-reasoning non ricevono mai il campo (altri tier
 * → null, 0 errori 400 su provider non-reasoning).
 */
function normalizeEffort(
  clientEffort: string | null | undefined,
  tier: TierName,
  explicitEffort?: "low" | "medium" | "high" | "none" | "xhigh" | "max",
): string | null {
  const effort = explicitEffort ?? clientEffort ?? undefined;
  if (tier === "T0") {
    if (!effort) return tierEffortDefaults[tier];
    if (effort === "low" || effort === "medium" || effort === "high" || effort === "none" || effort === "xhigh" || effort === "max") return effort;
    return tierEffortDefaults[tier];
  }
  return null;
}
