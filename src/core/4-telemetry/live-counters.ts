/**
 * LiveCounters — bounded in-memory routing/cost counters for GET /v1/telemetry
 * (Commit 13). Cardinalità limitata: profile/tier sono allowlist fissa, i
 * campioni di costo tengono solo l'ultima finestra. Mai prompt, segreti o
 * chiavi raw. Zero probe/fetch: solo aggregati già osservati dal gateway.
 * v0.9.2 (P1-3): inference counters (kill-switch RORA_INFERENCE_METRICS).
 */

export const LIVE_COUNTER_PROFILES = ["fast", "medium", "slow"] as const;
export const LIVE_COUNTER_TIERS = ["T0", "T1", "T2", "T3"] as const;

export interface CostSample {
  spentUsd: number;
  /** Frontier baseline for the same completion; null when not comparable. */
  baselineUsd: number | null;
}

export interface CostWindow {
  samples: number;
  /** Fraction of samples with a comparable frontier baseline. */
  coverage: number;
  /** Mean frontier baseline over covered samples; null when none. */
  baseline: number | null;
  /** Sum(baseline - spent) over covered samples; "unknown" when none. */
  estimatedSavingsUsd: number | "unknown";
}

export interface RoutingCounters {
  plans: Record<string, number>;
  tiers: Record<string, number>;
  sticky: { hits: number; misses: number };
  hedge: { activated: number; won: number };
  cascade: { triggered: number };
}

export interface CostCounters {
  spentUsd: number;
  window: CostWindow;
}

// --- Inference metrics (P1-3) ---

const INFERENCE_ENDPOINTS = ["chat_completions", "messages", "responses"] as const;
export type InferenceEndpoint = (typeof INFERENCE_ENDPOINTS)[number];

export interface InferenceRejected {
  "400": number;
  "429": number;
  "503": number;
}

export interface InferenceCounters {
  client_requests: number;
  upstream_attempts: number;
  accepted: number;
  rejected: InferenceRejected;
  completed: number;
  failed: number;
  cancelled: number;
  by_endpoint: Record<string, number>;
  by_profile: Record<string, number>;
  by_provider: Record<string, number>;
}

const COST_WINDOW_MAX = 256;
const INFERENCE_MAX_PROFILE_KEYS = 16;
const INFERENCE_MAX_PROVIDER_KEYS = 16;

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

/** Increment a bounded key->count map; overflow aggregates into "unknown".
 *  The "unknown" slot is reserved: named keys fill at most maxKeys-1 slots
 *  so the map never exceeds maxKeys total keys (including "unknown"). */
function incBounded(map: Record<string, number>, key: string, maxKeys: number): string {
  if (key in map) {
    map[key]! += 1;
    return key;
  }
  const namedCap = "unknown" in map ? maxKeys : maxKeys - 1;
  if (Object.keys(map).length >= namedCap) {
    map["unknown"] = (map["unknown"] ?? 0) + 1;
    return "unknown";
  }
  map[key] = 1;
  return key;
}

export class LiveCounters {
  readonly plans: Record<string, number> = { fast: 0, medium: 0, slow: 0 };
  readonly tiers: Record<string, number> = { T0: 0, T1: 0, T2: 0, T3: 0 };
  readonly sticky = { hits: 0, misses: 0 };
  readonly hedge = { activated: 0, won: 0 };
  readonly cascade = { triggered: 0 };
  spentUsd = 0;
  private readonly costSamples: CostSample[] = [];

  // Inference metrics (kill-switch gated via RORA_INFERENCE_METRICS).
  readonly inferences: InferenceCounters = {
    client_requests: 0,
    upstream_attempts: 0,
    accepted: 0,
    rejected: { "400": 0, "429": 0, "503": 0 },
    completed: 0,
    failed: 0,
    cancelled: 0,
    by_endpoint: {},
    by_profile: {},
    by_provider: {},
  };

  recordPlan(path: string): void {
    if (path in this.plans) this.plans[path]! += 1;
  }

  recordTier(tier: string): void {
    if (tier in this.tiers) this.tiers[tier]! += 1;
  }

  recordSticky(hit: boolean): void {
    if (hit) this.sticky.hits += 1;
    else this.sticky.misses += 1;
  }

  recordHedge(activated: boolean, won: boolean): void {
    if (activated) this.hedge.activated += 1;
    if (won) this.hedge.won += 1;
  }

  recordCascade(): void {
    this.cascade.triggered += 1;
  }

  recordCost(spentUsd: number, baselineUsd: number | null): void {
    this.spentUsd += spentUsd;
    this.costSamples.push({ spentUsd, baselineUsd });
    if (this.costSamples.length > COST_WINDOW_MAX) this.costSamples.shift();
  }

  routing(): RoutingCounters {
    return {
      plans: { ...this.plans },
      tiers: { ...this.tiers },
      sticky: { ...this.sticky },
      hedge: { ...this.hedge },
      cascade: { ...this.cascade },
    };
  }

  costs(): CostCounters {
    const covered = this.costSamples.filter((s) => s.baselineUsd !== null);
    const savings = covered.reduce((acc, s) => acc + (s.baselineUsd! - s.spentUsd), 0);
    return {
      spentUsd: round6(this.spentUsd),
      window: {
        samples: this.costSamples.length,
        coverage: this.costSamples.length === 0 ? 0 : covered.length / this.costSamples.length,
        baseline: covered.length === 0 ? null : round6(covered.reduce((acc, s) => acc + s.baselineUsd!, 0) / covered.length),
        estimatedSavingsUsd: covered.length === 0 ? "unknown" : round6(savings),
      },
    };
  }

  // --- Inference metrics (P1-3) ---

  private inferenceEnabled(): boolean {
    return (
      process.env.RORA_INFERENCE_METRICS === "true" ||
      process.env.RORA_INFERENCE_METRICS === "1"
    );
  }

  recordClientRequest(endpoint: InferenceEndpoint): void {
    if (!this.inferenceEnabled()) return;
    this.inferences.client_requests += 1;
    incBounded(this.inferences.by_endpoint, endpoint, INFERENCE_MAX_PROVIDER_KEYS);
  }

  recordUpstreamAttempt(): void {
    if (!this.inferenceEnabled()) return;
    this.inferences.upstream_attempts += 1;
  }

  recordAccepted(): void {
    if (!this.inferenceEnabled()) return;
    this.inferences.accepted += 1;
  }

  recordRejected(status: 400 | 429 | 503): void {
    if (!this.inferenceEnabled()) return;
    this.inferences.rejected[String(status) as keyof InferenceRejected] += 1;
  }

  recordCompleted(): void {
    if (!this.inferenceEnabled()) return;
    this.inferences.completed += 1;
  }

  recordFailed(): void {
    if (!this.inferenceEnabled()) return;
    this.inferences.failed += 1;
  }

  recordCancelled(): void {
    if (!this.inferenceEnabled()) return;
    this.inferences.cancelled += 1;
  }

  recordProfile(profile: string | null): void {
    if (!this.inferenceEnabled()) return;
    if (profile) {
      incBounded(this.inferences.by_profile, profile, INFERENCE_MAX_PROFILE_KEYS);
    } else {
      this.inferences.by_profile["unknown"] = (this.inferences.by_profile["unknown"] ?? 0) + 1;
    }
  }

  recordProvider(provider: string | null): void {
    if (!this.inferenceEnabled()) return;
    incBounded(this.inferences.by_provider, provider ?? "unknown", INFERENCE_MAX_PROVIDER_KEYS);
  }

  inferenceSnapshot(): InferenceCounters {
    return {
      client_requests: this.inferences.client_requests,
      upstream_attempts: this.inferences.upstream_attempts,
      accepted: this.inferences.accepted,
      rejected: { ...this.inferences.rejected },
      completed: this.inferences.completed,
      failed: this.inferences.failed,
      cancelled: this.inferences.cancelled,
      by_endpoint: { ...this.inferences.by_endpoint },
      by_profile: { ...this.inferences.by_profile },
      by_provider: { ...this.inferences.by_provider },
    };
  }
}
