/**
 * Shadow bandit: champion vs challenger promotion gate.
 * Tracks success rate and latency per variant; promotes challenger only with min samples.
 */

export interface VariantStats {
  samples: number;
  successes: number;
  latencyMsTotal: number;
}

export interface BanditDecision {
  promote: boolean;
  reason: string;
  championStats: VariantStats;
  challengerStats: VariantStats;
}

const DEFAULT_MIN_SAMPLES = 20;
const DEFAULT_SUCCESS_GAP = 0.05;

export class ShadowBandit {
  private variants = new Map<string, VariantStats>();

  constructor(
    readonly champion: string,
    readonly minSamples = DEFAULT_MIN_SAMPLES,
    readonly successGap = DEFAULT_SUCCESS_GAP,
  ) {}

  stats(variant: string): VariantStats {
    return this.variants.get(variant) ?? { samples: 0, successes: 0, latencyMsTotal: 0 };
  }

  record(variant: string, success: boolean, latencyMs: number): void {
    const cur = this.variants.get(variant) ?? { samples: 0, successes: 0, latencyMsTotal: 0 };
    cur.samples++;
    cur.latencyMsTotal += Math.max(0, latencyMs);
    if (success) cur.successes++;
    this.variants.set(variant, cur);
  }

  decide(): BanditDecision {
    const champ = this.stats(this.champion);
    const others = [...this.variants.keys()].filter((v) => v !== this.champion);
    if (others.length === 0) return { promote: false, reason: "no_challenger", championStats: champ, challengerStats: { samples: 0, successes: 0, latencyMsTotal: 0 } };
    const challenger = others[0];
    const chal = this.stats(challenger);
    if (champ.samples < this.minSamples || chal.samples < this.minSamples) {
      return { promote: false, reason: `insufficient_samples(champion=${champ.samples},challenger=${chal.samples})`, championStats: champ, challengerStats: chal };
    }
    const champRate = champ.successes / champ.samples;
    const chalRate = chal.successes / chal.samples;
    if (chalRate >= champRate + this.successGap) return { promote: true, reason: `success_rate_gain(${champRate.toFixed(2)}->${chalRate.toFixed(2)})`, championStats: champ, challengerStats: chal };
    return { promote: false, reason: `no_gain(${champRate.toFixed(2)} vs ${chalRate.toFixed(2)})`, championStats: champ, challengerStats: chal };
  }
}