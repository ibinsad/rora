/** TierRouteEngine — synchronous 4-tier router for v0.6 (Blocco 3).
 * Zero I/O nel warm path: tutte le decisioni sono deterministiche,
 * prive di nvidia-smi/fetch/fs.readFileSync/parsing YAML.
 * Risoluzione modello + tier + effective_effort in < 1 ms.
 */
import { z } from "zod";

export type TierName = "T0" | "T1" | "T2" | "T3";

const TIER_ORDER: TierName[] = ["T0", "T1", "T2", "T3"];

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

/** Output della risoluzione sincrona del tier. */
export interface TierRouteResult {
  tier: TierName;
  selectedModel: string | null;
  effectiveEffort: string | null;
  routeReason: string;
  privacyGuard: "allowed" | "blocked_local_only" | "blocked_gpu_busy";
  fallbackReason?: string;
}

/** Opzioni per la risoluzione sincrona del tier */
export interface TierResolveOpts {
  /** Effort esplicito dal client (se undefined, si usa default per il tier) */
  explicitEffort?: "low" | "medium" | "high" | "none" | undefined;
  /** Force a specific tier bypassing auto-detection */
  forceTier?: TierName | undefined;
  /** Allow downgrade from T0 to lower tiers (requires X-Rora-Allow-Downgrade header) */
  allowDowngrade?: boolean;
  /** Contesto privacy per la guardrail */
  privacy: "open" | "redact" | "local_only";
}

/** Stato GPU semplificato passato al router (sincrono, zero I/O). */
export type GpuState = "IDLE" | "BUSY" | "UNKNOWN";

/** Risolve il modello e il tier in modo sincrono, zero I/O.
 *
 * @param requestedModel modello richiesto dal client (può essere alias esplicito, "auto" o modello diretto)
 * @param plan piano di classificazione L0/L1 (include privacy, path, reasoning_effort)
 * @param gpuState stato GPU corrente da GpuGuard.getSnapshot().state
 * @param opts opzioni aggiuntive
 * @returns oggetto con tier, modello selezionato, effort effective, motivo route, privacy guard status
 */
export function resolveTierSynchronous(
  requestedModel: string | undefined,
  plan: {
    path: "fast" | "medium" | "slow";
    privacy: "open" | "redact" | "local_only";
    reasoning_effort?: string | null | undefined;
  },
  gpuState: GpuState,
  opts: TierResolveOpts
): TierRouteResult {
  let tier: TierName;
  let modelId: string | null = null;
  let effectiveEffort: string | null = null;
  let routeReason = "";
  let privacyGuard: TierRouteResult["privacyGuard"] = "allowed";

  // -----------------------------------------------------------------
  // 1. Alias espliciti e rora-auto (zero I/O, solo tabella + stato GPU)
  // -----------------------------------------------------------------
  let workingModel = (requestedModel ?? "").trim();

  // Alias espliciti
  if (aliasMap[workingModel]) {
    tier = aliasMap[workingModel];
    workingModel = "";
    routeReason = `alias ${workingModel || requestedModel} → ${tier}`;
  } else if (workingModel === "rora-auto") {
    // rora-auto: reasoning_effort "high"/"xhigh" OPPURE L1 path === "slow" → T0 principal
    // altrimenti (fast/medium) → worker chain T1→T2→T3
    const isHighEffort = plan.reasoning_effort === "high" || plan.reasoning_effort === "xhigh";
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
  // 2. Guardrail Privacy (valutato PRIMA di ogni failover)
  // -----------------------------------------------------------------
  if (opts.privacy === "local_only") {
    // Se privacy locale_only: VIOLATO qualsiasi invio cloud
    if (gpuState === "BUSY") {
      routeReason = `privacy local_only + GpuGuard BUSY → 503 local_only_gpu_busy`;
      return {
        tier: "T0",
        selectedModel: null,
        effectiveEffort: null,
        routeReason,
        privacyGuard: "blocked_gpu_busy",
      };
    }
    // GpuGuard non-BUSY → cloud comunque bloccato con privacy local_only
    privacyGuard = "blocked_local_only";
    routeReason = `privacy local_only, GPU state=${gpuState}, cloud blocked`;
    return {
      tier: "T1",
      selectedModel: null,
      effectiveEffort: null,
      routeReason,
      privacyGuard: "blocked_local_only",
    };
  }

  // -----------------------------------------------------------------
  // 3. Matrice 4 Tier — risoluzione sincrona.
  // selectedModel resta null nei casi auto/alias/tier: la risoluzione
  // concreta del modello resta alla pipeline esistente (resolveUpstreamModel
  // + binding routing.yaml via ModelInventory), in zero-I/O qui si decide
  // solo tier + effort + guard. Solo il pass-through esplicito trasporta
  // l'id modello richiesto dal client.
  // -----------------------------------------------------------------
  if (tier === "T0") {
    if (modelId) {
      effectiveEffort = normalizeEffort(plan.reasoning_effort, tier, opts.explicitEffort);
      routeReason = `T0 principal: model=${modelId}, effort=${effectiveEffort ?? "none"}`;
      return { tier: "T0", selectedModel: modelId, effectiveEffort, routeReason, privacyGuard };
    }
    // Auto-downgrade T0 -> T1 solo se il client NON ha richiesto un effort
    // esplicito high/xhigh: la richiesta di qualita' e' un pin su T0 principal
    // (evita il conflitto "high effort -> T0" vs "GPU IDLE -> downgrade T1").
    const pinnedPrincipal = plan.reasoning_effort === "high" || plan.reasoning_effort === "xhigh";
    if (gpuState === "IDLE" && !pinnedPrincipal) {
      effectiveEffort = tierEffortDefaults["T1"];
      routeReason = `T0 auto downgrade → T1 local_gpu (GPU IDLE, no explicit high effort)`;
      return { tier: "T1", selectedModel: null, effectiveEffort, routeReason, privacyGuard };
    }
    effectiveEffort = normalizeEffort(plan.reasoning_effort, tier, opts.explicitEffort);
    routeReason = `T0 principal: free/cloud model, effort=${effectiveEffort ?? "none"}`;
    return { tier: "T0", selectedModel: null, effectiveEffort, routeReason, privacyGuard };
  }

  if (tier === "T1") {
    if (gpuState !== "BUSY") {
      effectiveEffort = normalizeEffort(plan.reasoning_effort, tier, opts.explicitEffort);
      routeReason = `T1 local_gpu: LM Studio loaded, GPU ${gpuState}`;
      return { tier: "T1", selectedModel: null, effectiveEffort, routeReason, privacyGuard };
    }
    tier = "T2";
    routeReason = `T1 local_gpu: GPU not IDLE → fallback T2 free`;
  }

  if (tier === "T2") {
    effectiveEffort = normalizeEffort(plan.reasoning_effort, tier, opts.explicitEffort);
    routeReason = gpuState === "BUSY"
      ? `T2 free: GpuGuard BUSY → instant bypass, effort=${effectiveEffort ?? "none"}`
      : `T2 free: GPU state=${gpuState}, effort=${effectiveEffort ?? "none"}`;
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
 * Su principal: se il client non invia reasoning_effort → default_effort ("medium").
 * Se il client invia "high"/"xhigh"/"low"/"none" → preserva il valore richiesto.
 * Su altri tier: rimuove reasoning_effort (0 errori 400 su provider non-reasoning).
 */
function normalizeEffort(
  clientEffort: string | null | undefined,
  tier: TierName,
  explicitEffort?: "low" | "medium" | "high" | "none"
): string | null {
  const effort =
    explicitEffort ??
    clientEffort ??
    undefined;

  if (tier === "T0") {
    if (!effort) {
      return tierEffortDefaults[tier];
    }
    if (effort === "low" || effort === "medium" || effort === "high" || effort === "none") {
      return effort;
    }
    return tierEffortDefaults[tier];
  }
  // Altri tier: rimuovere reasoning_effort
  return null;
}
