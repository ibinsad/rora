export interface ProviderContext {
  tier: "T0" | "T1" | "T2" | "T3";
  providerKind: string;
  effectiveEffort?: string | null;
}

export function normalizeProviderPayload(originalBody: object, ctx: ProviderContext) {
  const payload: Record<string, unknown> = { ...originalBody };
  const adjustments: string[] = [];
  const principal = ctx.tier === "T0";
  const effort = principal ? ctx.effectiveEffort : null;
  const strict = principal && ctx.providerKind === "openai" && !!effort && effort !== "none";
  const native = strict ? "max_completion_tokens" : "max_tokens";
  const alias = strict ? "max_tokens" : "max_completion_tokens";
  if (payload[alias] !== undefined) {
    payload[native] ??= payload[alias];
    delete payload[alias];
    adjustments.push(`${alias}->${native}`);
  }
  delete payload.reasoning_effort;
  if (principal && ctx.providerKind === "openrouter") {
    if (effort) payload.reasoning = { ...payload.reasoning as object, effort };
  } else {
    delete payload.reasoning;
    if (principal && ctx.providerKind === "openai" && effort) payload.reasoning_effort = effort;
  }
  if (strict) {
    delete payload.temperature;
    delete payload.top_p;
  }
  const floor = effort === "medium" ? 1024 : effort === "high" || effort === "xhigh" ? 2048 : 0;
  const limit = payload[native];
  if (floor && typeof limit === "number" && limit < floor) {
    payload[native] = floor;
    adjustments.push(`${native}:floor:${floor}`);
  }
  return { payload, appliedEffort: effort ?? "none", adjustments };
}

// ---------------------------------------------------------------------------
// Commit 5 (Milestone B): effort scale, sampling precedence, local runtime
// defaults. Pure functions, zero I/O, no new dependencies.
// ---------------------------------------------------------------------------

/** Full reasoning-effort scale, low to high. */
export const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

const EFFORT_SET: ReadonlySet<string> = new Set(EFFORT_LEVELS);

export type EffortResolution =
  | { ok: true; effort: EffortLevel | null; source: "reasoning_effort" | "reasoning.effort" | null }
  | { ok: false; code: "reasoning_effort_conflict" | "reasoning_effort_invalid"; message: string };

/**
 * Resolve the requested reasoning effort from either top-level
 * `reasoning_effort` or the OpenAI-style `reasoning: { effort }` object.
 *
 * - Both present at once -> conflict -> HTTP 400 (never silently pick one).
 * - Unknown value -> invalid -> HTTP 400 (never silently coerced).
 * - Absent -> null (tier defaults apply downstream).
 */
export function resolveReasoningEffort(body: Record<string, unknown>): EffortResolution {
  const flat = body.reasoning_effort;
  const nested = (body.reasoning as { effort?: unknown } | undefined)?.effort;
  const hasFlat = flat !== undefined && flat !== null;
  const hasNested = nested !== undefined && nested !== null;
  if (hasFlat && hasNested) {
    return { ok: false, code: "reasoning_effort_conflict", message: "reasoning_effort and reasoning.effort are mutually exclusive" };
  }
  const raw = hasFlat ? flat : nested;
  if (raw === undefined || raw === null) return { ok: true, effort: null, source: null };
  if (typeof raw !== "string" || !EFFORT_SET.has(raw)) {
    return { ok: false, code: "reasoning_effort_invalid", message: `unsupported reasoning effort: ${String(raw)}` };
  }
  return { ok: true, effort: raw as EffortLevel, source: hasFlat ? "reasoning_effort" : "reasoning.effort" };
}

export type ProfileSampling = { temperature?: number; top_p?: number };

export interface ResolvedSampling {
  temperature?: number;
  top_p?: number;
  /** Precedence: explicit request > profile sampling. Null when neither set. */
  source: "request" | "profile" | null;
}

/**
 * Sampling precedence. `localRuntimeDefaults` (startup-only) is deliberately
 * NOT consulted here: those values are applied at engine startup and must
 * never be injected into an HTTP payload.
 */
export function resolveSampling(
  body: Record<string, unknown>,
  profileSampling?: ProfileSampling | null,
): ResolvedSampling {
  const temp = body.temperature;
  const topP = body.top_p;
  if (typeof temp === "number" || typeof topP === "number") {
    return {
      ...(typeof temp === "number" ? { temperature: temp } : {}),
      ...(typeof topP === "number" ? { top_p: topP } : {}),
      source: "request",
    };
  }
  if (profileSampling && (typeof profileSampling.temperature === "number" || typeof profileSampling.top_p === "number")) {
    return { ...profileSampling, source: "profile" };
  }
  return { source: null };
}

/**
 * Local runtime defaults are startup-only: this guard lets callers assert the
 * normalized HTTP payload never carries them, whatever the profile declares.
 */
export function assertNoLocalRuntimeDefaultsInHttp(payload: Record<string, unknown>): boolean {
  return payload.local_runtime_defaults === undefined
    && payload.context_window === undefined
    && payload.apply === undefined;
}

// ---------------------------------------------------------------------------
// Commit 5 (Milestone B): pre-dispatch effort/sampling gating.
// ---------------------------------------------------------------------------

/** Effort constraints a profile contract can declare (all optional). */
export interface EffortContract {
  supported_efforts?: readonly EffortLevel[];
  min_effort?: EffortLevel;
  max_effort?: EffortLevel;
  allow_client_override?: boolean;
  on_unsupported_target?: "exclude" | "clamp_if_allowed";
}

const EFFORT_ORDER: Record<EffortLevel, number> = { none: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };

export type EffortGateResult = {
  effort: EffortLevel | null;
  adjusted: "none" | "clamped" | "ignored_client";
};

/**
 * Pre-dispatch effort gate.
 *
 * Order of rules:
 *  1. No requested effort -> null (tier defaults downstream).
 *  2. allow_client_override === false -> the client effort is ignored entirely.
 *  3. min/max bounds -> clamped (bounds always apply).
 *  4. supported_efforts:
 *     - "exclude" (default): the effort is kept; target selection is expected
 *       to exclude targets that cannot serve it (before dispatch).
 *     - "clamp_if_allowed": clamped down to the highest supported level
 *       <= requested; when no supported level is <= requested, the lowest
 *       supported level is used.
 */
export function gateEffort(requested: EffortLevel | null, contract?: EffortContract | null): EffortGateResult {
  if (!requested) return { effort: null, adjusted: "none" };
  if (!contract) return { effort: requested, adjusted: "none" };
  if (contract.allow_client_override === false) return { effort: null, adjusted: "ignored_client" };

  let effort: EffortLevel = requested;
  let adjusted: EffortGateResult["adjusted"] = "none";

  if (contract.max_effort && EFFORT_ORDER[effort] > EFFORT_ORDER[contract.max_effort]) {
    effort = contract.max_effort;
    adjusted = "clamped";
  }
  if (contract.min_effort && EFFORT_ORDER[effort] < EFFORT_ORDER[contract.min_effort]) {
    effort = contract.min_effort;
    adjusted = "clamped";
  }

  const supported = contract.supported_efforts;
  if (supported && supported.length > 0 && !supported.includes(effort)) {
    if (contract.on_unsupported_target === "clamp_if_allowed") {
      const lower = supported.filter((l) => EFFORT_ORDER[l] <= EFFORT_ORDER[effort]);
      const target = lower.length ? lower[lower.length - 1]! : supported.reduce((minL, l) => (EFFORT_ORDER[l] < EFFORT_ORDER[minL] ? l : minL), supported[0]!);
      effort = target;
      adjusted = "clamped";
    }
    // "exclude": keep the effort; target selection excludes non-serving targets.
  }
  return { effort, adjusted };
}

export interface SamplingContract {
  ignores_sampling_when_reasoning?: boolean;
  locked_sampling_params?: readonly ("temperature" | "top_p")[];
  sampling?: ProfileSampling | null;
}

/**
 * Pre-dispatch sampling gate.
 *
 * - ignores_sampling_when_reasoning && effort active -> temperature/top_p stripped.
 * - locked_sampling_params -> profile value always wins for those params.
 */
export function gateSampling(
  resolved: ResolvedSampling,
  contract: SamplingContract | null | undefined,
  effortActive: boolean,
): ResolvedSampling {
  if (!contract) return resolved;
  let out: ResolvedSampling = { ...resolved };
  if (contract.ignores_sampling_when_reasoning && effortActive && out.source !== null) {
    out = { source: out.source };
  }
  const locked = contract.locked_sampling_params;
  if (locked && locked.length > 0 && contract.sampling) {
    for (const param of locked) {
      const profileValue = contract.sampling[param];
      if (typeof profileValue === "number") out = { ...out, [param]: profileValue, source: "profile" };
      else delete (out as unknown as Record<string, unknown>)[param];
    }
  }
  return out;
}

export type MaxTokensCheck =
  | { ok: true; value?: number }
  | { ok: false; message: string };

/**
 * max_tokens vs max_completion_tokens: both present and discordant -> 400.
 * When both are present and equal, the value is accepted. A single value
 * (either key) passes through untouched.
 */
export function checkMaxTokens(body: Record<string, unknown>): MaxTokensCheck {
  const a = body.max_tokens;
  const b = body.max_completion_tokens;
  if (a === undefined || a === null || b === undefined || b === null) {
    return { ok: true, ...(typeof a === "number" ? { value: a } : typeof b === "number" ? { value: b } : {}) };
  }
  if (a === b) return { ok: true, value: a as number };
  return { ok: false, message: "max_tokens and max_completion_tokens are discordant" };
}
