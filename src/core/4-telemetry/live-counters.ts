/**
 * LiveCounters — bounded in-memory routing/cost counters for GET /v1/telemetry
 * (Commit 13). Cardinalità limitata: profile/tier sono allowlist fissa, i
 * campioni di costo tengono solo l'ultima finestra. Mai prompt, segreti o
 * chiavi raw. Zero probe/fetch: solo aggregati già osservati dal gateway.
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

const COST_WINDOW_MAX = 256;

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

export class LiveCounters {
  readonly plans: Record<string, number> = { fast: 0, medium: 0, slow: 0 };
  readonly tiers: Record<string, number> = { T0: 0, T1: 0, T2: 0, T3: 0 };
  readonly sticky = { hits: 0, misses: 0 };
  readonly hedge = { activated: 0, won: 0 };
  readonly cascade = { triggered: 0 };
  spentUsd = 0;
  private readonly costSamples: CostSample[] = [];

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
}