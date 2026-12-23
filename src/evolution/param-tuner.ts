import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";

export interface InferenceParams {
  temperature: number;
  top_p: number;
  min_p: number;
  repeat_penalty: number;
  num_ctx: number;
  max_tokens: number;
  lora_adapter: string | null;
}

export interface ParameterBounds {
  temperature: readonly [number, number];
  top_p: readonly [number, number];
  min_p: readonly [number, number];
  repeat_penalty: readonly [number, number];
  num_ctx: readonly [number, number];
  max_tokens: readonly [number, number];
}

export interface ProfileVariantStats {
  variantId: string;
  params: InferenceParams;
  samples: number;
  verifierPasses: number;
  userApprovals: number;
  totalLatencyMs: number;
}

export interface OutcomeMetric {
  verifierPassed: boolean;
  latencyMs: number;
  userApproved?: boolean;
}

export interface PromotionDecision {
  promoted: boolean;
  rolledBack: boolean;
  reason: string;
  championId: string;
  championScore: number;
  challengerScore: number | null;
}

export interface ParamTunerSnapshot {
  version: 1;
  champion: ProfileVariantStats;
  previousChampion: ProfileVariantStats | null;
  challenger: ProfileVariantStats | null;
  minSamples: number;
  minImprovementDelta: number;
  challengerTrafficRatio: number;
}

export interface FlywheelTrainingPlan {
  ready: boolean;
  verifiedExamples: number;
  minRequired: number;
  method: "qlora" | "lora";
  baseModel: string;
  datasetPath: string;
  outputDir: string;
  hyperparams: {
    rank: number;
    alpha: number;
    dropout: number;
    learningRate: number;
    epochs: number;
    batchSize: number;
    gradientAccumulation: number;
    quantization: "nf4" | "bf16";
  };
  trainerHint: string;
}

export const DEFAULT_PARAM_BOUNDS: ParameterBounds = {
  temperature: [0.0, 1.2],
  top_p: [0.5, 1.0],
  min_p: [0.0, 0.2],
  repeat_penalty: [1.0, 1.3],
  num_ctx: [2048, 131072],
  max_tokens: [128, 32768],
};

function clamp(value: number, range: readonly [number, number]): number {
  return Math.min(range[1], Math.max(range[0], value));
}

export function clampInferenceParams(
  params: InferenceParams,
  bounds: ParameterBounds = DEFAULT_PARAM_BOUNDS,
): InferenceParams {
  return {
    temperature: Number(clamp(params.temperature, bounds.temperature).toFixed(3)),
    top_p: Number(clamp(params.top_p, bounds.top_p).toFixed(3)),
    min_p: Number(clamp(params.min_p, bounds.min_p).toFixed(3)),
    repeat_penalty: Number(clamp(params.repeat_penalty, bounds.repeat_penalty).toFixed(3)),
    num_ctx: Math.round(clamp(params.num_ctx, bounds.num_ctx)),
    max_tokens: Math.round(clamp(params.max_tokens, bounds.max_tokens)),
    lora_adapter: params.lora_adapter,
  };
}

export function computeVariantScore(stats: ProfileVariantStats): number {
  if (stats.samples === 0) return 0;
  const passRate = stats.verifierPasses / stats.samples;
  const approvalRate = stats.userApprovals / stats.samples;
  const avgLatencyMs = stats.totalLatencyMs / stats.samples;
  const speedScore = Math.max(0, 1 - avgLatencyMs / 10000);
  return Number((passRate * 0.65 + approvalRate * 0.2 + speedScore * 0.15).toFixed(4));
}

function cloneStats(s: ProfileVariantStats): ProfileVariantStats {
  return { ...s, params: { ...s.params } };
}

export class ParamAutoTuner {
  private champion: ProfileVariantStats;
  private previousChampion: ProfileVariantStats | null = null;
  private challenger: ProfileVariantStats | null = null;
  private readonly bounds: ParameterBounds;
  private readonly minSamples: number;
  private readonly minImprovementDelta: number;
  private readonly challengerTrafficRatio: number;

  constructor(
    initialChampion: InferenceParams,
    options: {
      variantId?: string;
      bounds?: ParameterBounds;
      minSamples?: number;
      minImprovementDelta?: number;
      challengerTrafficRatio?: number;
    } = {},
  ) {
    this.bounds = options.bounds ?? DEFAULT_PARAM_BOUNDS;
    this.minSamples = Math.max(1, options.minSamples ?? 20);
    this.minImprovementDelta = Math.max(0, options.minImprovementDelta ?? 0.05);
    this.challengerTrafficRatio = clamp(options.challengerTrafficRatio ?? 0.15, [0.01, 0.5]);
    this.champion = {
      variantId: options.variantId ?? "champion-v1",
      params: clampInferenceParams(initialChampion, this.bounds),
      samples: 0,
      verifierPasses: 0,
      userApprovals: 0,
      totalLatencyMs: 0,
    };
  }

  getChampion(): ProfileVariantStats {
    return cloneStats(this.champion);
  }

  getChallenger(): ProfileVariantStats | null {
    return this.challenger ? cloneStats(this.challenger) : null;
  }

  /**
   * Deterministic traffic split for shadow/canary evaluation (zero Math.random flakiness).
   */
  selectVariant(requestIndex: number): { role: "champion" | "challenger"; variant: ProfileVariantStats } {
    if (!this.challenger) {
      return { role: "champion", variant: this.getChampion() };
    }
    const bucket = Math.abs(Math.floor(requestIndex)) % 100;
    const threshold = Math.round(this.challengerTrafficRatio * 100);
    if (bucket < threshold) {
      return { role: "challenger", variant: this.getChallenger() as ProfileVariantStats };
    }
    return { role: "champion", variant: this.getChampion() };
  }

  proposeChallenger(
    variantId: string,
    patch: Partial<InferenceParams>,
  ): ProfileVariantStats {
    const merged = clampInferenceParams({ ...this.champion.params, ...patch }, this.bounds);
    this.challenger = {
      variantId,
      params: merged,
      samples: 0,
      verifierPasses: 0,
      userApprovals: 0,
      totalLatencyMs: 0,
    };
    return this.getChallenger() as ProfileVariantStats;
  }

  recordOutcome(target: "champion" | "challenger", outcome: OutcomeMetric, variantId?: string): void {
    let slot: ProfileVariantStats | null;
    if (variantId) {
      if (this.champion.variantId === variantId) slot = this.champion;
      else if (this.challenger && this.challenger.variantId === variantId) slot = this.challenger;
      else slot = target === "champion" ? this.champion : this.challenger;
    } else {
      slot = target === "champion" ? this.champion : this.challenger;
    }
    if (!slot) return;
    slot.samples += 1;
    if (outcome.verifierPassed) slot.verifierPasses += 1;
    if (outcome.userApproved !== false && outcome.verifierPassed) slot.userApprovals += 1;
    slot.totalLatencyMs += Math.max(0, outcome.latencyMs);
  }

  evaluateAndPromote(): PromotionDecision {
    const champScore = computeVariantScore(this.champion);
    if (!this.challenger) {
      return {
        promoted: false,
        rolledBack: false,
        reason: "No challenger active.",
        championId: this.champion.variantId,
        championScore: champScore,
        challengerScore: null,
      };
    }

    const challScore = computeVariantScore(this.challenger);
    if (this.champion.samples < this.minSamples || this.challenger.samples < this.minSamples) {
      return {
        promoted: false,
        rolledBack: false,
        reason: `Waiting for min_samples (${this.minSamples}): champion=${this.champion.samples}, challenger=${this.challenger.samples}.`,
        championId: this.champion.variantId,
        championScore: champScore,
        challengerScore: challScore,
      };
    }

    if (challScore >= champScore + this.minImprovementDelta) {
      this.previousChampion = cloneStats(this.champion);
      this.champion = cloneStats(this.challenger);
      this.challenger = null;
      return {
        promoted: true,
        rolledBack: false,
        reason: `Promoted ${this.champion.variantId} (${challScore} vs ${champScore}).`,
        championId: this.champion.variantId,
        championScore: challScore,
        challengerScore: challScore,
      };
    }

    const rejectedId = this.challenger.variantId;
    this.challenger = null;
    return {
      promoted: false,
      rolledBack: false,
      reason: `Rejected ${rejectedId} (${challScore} did not beat ${champScore} + ${this.minImprovementDelta}).`,
      championId: this.champion.variantId,
      championScore: champScore,
      challengerScore: challScore,
    };
  }

  /**
   * Auto-rollback guard: if the current champion drops significantly below the previous champion,
   * automatically revert to the safe snapshot.
   */
  checkAndAutoRollback(maxAllowedDrop = 0.1): PromotionDecision {
    if (!this.previousChampion || this.champion.samples < this.minSamples) {
      return {
        promoted: false,
        rolledBack: false,
        reason: "Auto-rollback guard idle (insufficient samples or no previous champion).",
        championId: this.champion.variantId,
        championScore: computeVariantScore(this.champion),
        challengerScore: this.challenger ? computeVariantScore(this.challenger) : null,
      };
    }
    const currScore = computeVariantScore(this.champion);
    const prevScore = computeVariantScore(this.previousChampion);
    if (currScore + maxAllowedDrop < prevScore) {
      return this.rollbackToPreviousChampion();
    }
    return {
      promoted: false,
      rolledBack: false,
      reason: `Champion healthy (${currScore} vs previous ${prevScore}).`,
      championId: this.champion.variantId,
      championScore: currScore,
      challengerScore: this.challenger ? computeVariantScore(this.challenger) : null,
    };
  }

  rollbackToPreviousChampion(): PromotionDecision {
    if (!this.previousChampion) {
      return {
        promoted: false,
        rolledBack: false,
        reason: "No previous champion snapshot available.",
        championId: this.champion.variantId,
        championScore: computeVariantScore(this.champion),
        challengerScore: this.challenger ? computeVariantScore(this.challenger) : null,
      };
    }
    this.champion = cloneStats(this.previousChampion);
    this.previousChampion = null;
    this.challenger = null;
    return {
      promoted: false,
      rolledBack: true,
      reason: `Rolled back to ${this.champion.variantId}.`,
      championId: this.champion.variantId,
      championScore: computeVariantScore(this.champion),
      challengerScore: null,
    };
  }

  toSnapshot(): ParamTunerSnapshot {
    return {
      version: 1,
      champion: cloneStats(this.champion),
      previousChampion: this.previousChampion ? cloneStats(this.previousChampion) : null,
      challenger: this.challenger ? cloneStats(this.challenger) : null,
      minSamples: this.minSamples,
      minImprovementDelta: this.minImprovementDelta,
      challengerTrafficRatio: this.challengerTrafficRatio,
    };
  }

  saveState(filePath: string): void {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmpPath, `${JSON.stringify(this.toSnapshot(), null, 2)}\n`, "utf8");
      renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // best-effort cleanup
      }
      throw err;
    }
  }

  static fromSnapshot(snapshot: ParamTunerSnapshot, bounds: ParameterBounds = DEFAULT_PARAM_BOUNDS): ParamAutoTuner {
    const tuner = new ParamAutoTuner(snapshot.champion.params, {
      variantId: snapshot.champion.variantId,
      bounds,
      minSamples: snapshot.minSamples,
      minImprovementDelta: snapshot.minImprovementDelta,
      challengerTrafficRatio: snapshot.challengerTrafficRatio,
    });
    tuner.champion = {
      ...cloneStats(snapshot.champion),
      params: clampInferenceParams(snapshot.champion.params, bounds),
    };
    tuner.previousChampion = snapshot.previousChampion
      ? {
          ...cloneStats(snapshot.previousChampion),
          params: clampInferenceParams(snapshot.previousChampion.params, bounds),
        }
      : null;
    tuner.challenger = snapshot.challenger
      ? {
          ...cloneStats(snapshot.challenger),
          params: clampInferenceParams(snapshot.challenger.params, bounds),
        }
      : null;
    return tuner;
  }

  static loadState(
    filePath: string,
    fallbackChampion: InferenceParams,
    bounds: ParameterBounds = DEFAULT_PARAM_BOUNDS,
  ): ParamAutoTuner {
    if (!existsSync(filePath)) {
      return new ParamAutoTuner(fallbackChampion, { bounds });
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as ParamTunerSnapshot;
      if (parsed && parsed.version === 1 && parsed.champion && parsed.champion.params) {
        return ParamAutoTuner.fromSnapshot(parsed, bounds);
      }
    } catch {
      // fall through to clean fallback
    }
    return new ParamAutoTuner(fallbackChampion, { bounds });
  }
}

export function buildQloraFlywheelPlan(options: {
  datasetPath: string;
  baseModel: string;
  outputDir?: string;
  minRequired?: number;
  vramGb?: number;
}): FlywheelTrainingPlan {
  const minRequired = options.minRequired ?? 200;
  const vramGb = options.vramGb ?? 16;
  let verifiedExamples = 0;

  if (existsSync(options.datasetPath)) {
    const content = readFileSync(options.datasetPath, "utf8").replace(/\r\n/g, "\n");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed.verified !== false) {
          verifiedExamples += 1;
        }
      } catch {
        // skip malformed lines
      }
    }
  }

  const highVram = vramGb >= 48;
  const rank = highVram ? 32 : vramGb >= 24 ? 16 : 8;
  const quantization: "nf4" | "bf16" = highVram ? "bf16" : "nf4";
  const outputDir = options.outputDir ?? "./.loras";

  return {
    ready: verifiedExamples >= minRequired,
    verifiedExamples,
    minRequired,
    method: highVram ? "lora" : "qlora",
    baseModel: options.baseModel,
    datasetPath: options.datasetPath,
    outputDir,
    hyperparams: {
      rank,
      alpha: rank * 2,
      dropout: 0.05,
      learningRate: 2e-4,
      epochs: 3,
      batchSize: highVram ? 4 : 2,
      gradientAccumulation: highVram ? 4 : 8,
      quantization,
    },
    trainerHint: `Export ${options.datasetPath} into Unsloth/LLaMA-Factory (${quantization}, r=${rank}) and save adapter into ${outputDir} before running bun run verify:all.`,
  };
}
