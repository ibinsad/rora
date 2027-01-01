/**
 * ProfileSelector — synchronous, zero-I/O profile-aware target selection
 * for v0.7 routing (Commit 4, Milestone B).
 *
 * Single source of truth:
 * - config/routing.yaml      (tracked, Zod-validated in model-inventory.ts)
 * - config/model-profiles.yaml (optional LOCAL file, may be .gitignored;
 *   the tracked default contract below is reproducible from a clean checkout)
 *
 * Declarative: profile contracts, privacy floors, tier floors, pricing units.
 * Generated:   nothing — discovery never writes profile data here.
 * Override:    reviewed operator decisions (routing.yaml bindings) are read
 *              only; discovery can never overwrite them through this module.
 *
 * Selector invariants (non-derogable):
 * - Synchronous, no I/O, deterministic; ordering happens ONLY after the
 *   policy intersection is built. No preference can re-include a discard.
 * - Request privacy is a floor: local_only requests only ever match targets
 *   that can honor local_only end-to-end (never weakened by profile prefs).
 * - zdr is an explicit proven non-retention capability of the route; it is
 *   NOT a synonym for loopback. If both zdr and local_only are required, a
 *   target must satisfy both independently.
 * - Required metadata unknown on a candidate → candidate is excluded.
 */

export type ProfileId =
  | "rora:auto"
  | "rora:autofrontier"
  | "rora:autofrontiergpu"
  | "rora:autofrontierfree"
  | "rora:code"
  | "rora:local"
  | "rora:fast"
  | "rora:verify"
  | "rora:verifyhq";

export const PROFILE_IDS: readonly ProfileId[] = [
  "rora:auto",
  "rora:autofrontier",
  "rora:autofrontiergpu",
  "rora:autofrontierfree",
  "rora:code",
  "rora:local",
  "rora:fast",
  "rora:verify",
  "rora:verifyhq",
];

/**
 * Legacy v0.6 aliases stay first-class published ids on /v1/models:
 * backward compatibility is never broken by profile publication.
 */
export const LEGACY_ALIAS_IDS: readonly string[] = ["rora-auto", "rora-fast", "rora-slow"];

/**
 * Canonical model family for a model id: strip any org prefix (`org/model`),
 * then take the leading alphabetic token (`qwen2.5-coder` -> `qwen`).
 */
export function familyOf(modelId: string): string {
  const base = modelId.split("/").pop() ?? modelId;
  const match = base.toLowerCase().match(/^[a-z]+/);
  return match ? match[0] : base.toLowerCase().split(/[.\-:]/)[0];
}

export type Billing = "local" | "free" | "included" | "payg";
export type PrivacyMode = "none" | "redact" | "local_only";

export interface SelectableTarget {
  /** Canonical target id (model id). */
  id: string;
  /** 0 = principal/T0, 1 = local GPU/T1, 2 = free/T2, 3 = low-cost/T3. */
  tier: 0 | 1 | 2 | 3;
  /** Canonical lowercase model family (e.g. "qwen"). */
  family: string;
  billing: Billing;
  /** Per-request cost cap the target guarantees; 0 = zero-cost only. */
  maxCostUsd: number;
  /** Capabilities proven for this target: "tools", "json_schema", "zdr", ... */
  capabilities: ReadonlySet<string> | readonly string[];
  /** Strongest privacy the target can honor. */
  privacy: PrivacyMode;
  /** Availability right now (health/readiness probe result). */
  ready: boolean;
  /** If set and > nowMs, the target is in a 429 cooldown window. */
  cooldown429UntilMs?: number;
  /** Proven context window in tokens; 0/unknown means "unproven". */
  contextWindowTokens: number;
}

export interface SelectionQuery {
  profile: ProfileId;
  /** Requested privacy floor. rora:autofrontiergpu forces local_only. */
  privacy: PrivacyMode;
  /** Minimum tier quality (0 = best). Targets with tier < floor are excluded. */
  /** Minimum acceptable tier index (0=principal .. 3=payg). Schema validates 0..3. */
  tierFloor?: number;
  /** X-Rora-Exclude-Family (validated, canonical). Required for rora:verify. */
  excludeFamily?: string | null;
  /** Capabilities the route must prove (e.g. ["tools","json_schema"] for code). */
  requiredCapabilities?: readonly string[];
  /** Requested reasoning effort (from reasoning_effort / reasoning.effort). null/absent = not requested. */
  effort?: string | null;
  /** Context tokens computed ONCE at ingress (O(N), all components included). */
  contextTokens?: number;
  /** payg is allowed for rora:auto only when explicitly admitted. */
  paygExplicitlyAllowed?: boolean;
  /** Optional per-request cost ceiling in USD (X-Rora-Max-Cost-Microusd / 1e6). */
  maxCostUsd?: number;
  /** When a LoRA adapter is bound, only these target ids are eligible. */
  loraEligibleTargetIds?: readonly string[];
  /** Wall-clock ms used for cooldown math (injected, never Date.now() inside). */
  nowMs: number;
}

export type SelectionOutcome =
  | { kind: "selected"; target: SelectableTarget; available: readonly SelectableTarget[]; profile: ProfileId; considered: number }
  | { kind: "invalid_exclude_family"; detail: string }
  | { kind: "exclude_family_required"; profile: ProfileId }
  | { kind: "cooldown_429"; retryAfterSec: number; blockedCount: number; profile: ProfileId }
  | {
      kind: "no_route";
      code: string;
      message: string;
      profile: ProfileId;
      cause?: string;
    };

const EXCLUDE_FAMILY_RE = /^[a-z0-9._-]{1,64}$/;

/**
 * Validate and canonicalize X-Rora-Exclude-Family.
 * Rules (Commit 4): single value, trimmed, lowercased, ^[a-z0-9._-]{1,64}$.
 * Invalid or duplicated-looking input → the caller maps this to HTTP 400.
 */
export function canonicalExcludeFamily(raw: string | null | undefined): { ok: true; value: string } | { ok: false; detail: string } {
  if (raw === null || raw === undefined) return { ok: false, detail: "missing" };
  const value = raw.trim().toLowerCase();
  if (value.length === 0) return { ok: false, detail: "empty" };
  if (!EXCLUDE_FAMILY_RE.test(value)) return { ok: false, detail: `invalid characters or length: ${value.length}` };
  return { ok: true, value };
}

/**
 * Normalize legacy `rora-*` aliases and new `rora:*` profile ids.
 * A `rora:*` id that is not a published ProfileId is a strict error
 * (unknown_profile + the valid list), never a silent fallthrough.
 */
export function normalizeProfileRequest(raw: string | undefined | null): { profile?: ProfileId; legacyTierAlias?: string; error?: "unknown_profile"; valid?: readonly string[] } {
  if (!raw) return {};
  const value = raw.trim();
  const lower = value.toLowerCase();
  if (lower.startsWith("rora:")) {
    const candidate = lower as ProfileId;
    if (PROFILE_IDS.includes(candidate)) return { profile: candidate };
    return { error: "unknown_profile", valid: [...PROFILE_IDS] };
  }
  // Legacy aliases keep their exact v0.6 behavior: returned as-is so the
  // existing tier-router aliasMap stays the single owner of tier mapping.
  if (lower.startsWith("rora-")) return { legacyTierAlias: lower };
  return {};
}

function hasCapability(target: SelectableTarget, cap: string): boolean {
  const caps = target.capabilities;
  if (caps instanceof Set) return caps.has(cap);
  if (Array.isArray(caps)) return caps.includes(cap);
  return (caps as ReadonlySet<string>).has(cap);
}

/** Privacy floor: can `target` honor a request with privacy `floor`? */
function honorsPrivacy(floor: PrivacyMode, target: SelectableTarget): boolean {
  if (floor === "local_only") return target.privacy === "local_only";
  if (floor === "redact") return target.privacy === "redact" || target.privacy === "local_only";
  return true;
}

function effectivePrivacy(query: SelectionQuery): PrivacyMode {
  // rora:autofrontiergpu implies local_only; an explicit local_only request
  // cannot be weakened by any profile, and vice-versa the profile cannot
  // weaken a stricter request floor.
  if (query.profile === "rora:autofrontiergpu") return "local_only";
  if (query.profile === "rora:local") return "local_only";
  return query.privacy;
}

function passesProfileContract(query: SelectionQuery, target: SelectableTarget, privacy: PrivacyMode): boolean {
  switch (query.profile) {
    case "rora:auto": {
      // Prefer local > free > included; payg only when explicitly allowed.
      if (target.billing === "payg" && !query.paygExplicitlyAllowed) return false;
      // Cost must be provable when a non-zero cap applies.
      if (target.maxCostUsd > 0 && target.billing === "payg") {
        if (!hasCapability(target, "proven_pricing")) return false;
      }
      return true;
    }
    case "rora:autofrontier":
      // Only T0. No downgrade.
      return target.tier === 0;
    case "rora:autofrontiergpu":
      // Only T1 GPU, implicit local_only, no cloud.
      return target.tier === 1 && target.billing === "local" && privacy === "local_only";
    case "rora:autofrontierfree":
      // Only T2 with billing free and a zero cost cap. Neither included nor payg.
      return target.tier === 2 && target.billing === "free" && target.maxCostUsd === 0;
    case "rora:code":
      // Target must support BOTH tools and json_schema; we never add tools to
      // the request, so unsupported targets are simply excluded.
      return hasCapability(target, "tools") && hasCapability(target, "json_schema");
    case "rora:verify":
      // Independent verification: exclude the writer's family. The caller
      // must supply the family via X-Rora-Exclude-Family; we never invent it.
      return true; // family exclusion is applied with the validated header below
    case "rora:local":
      // Local execution only: local billing, privacy forced local_only.
      return target.billing === "local";
    case "rora:fast":
      // Fast tier: local GPU or zero-cost free cloud; never payg.
      return target.billing === "local" || (target.billing === "free" && target.maxCostUsd === 0);
    case "rora:verifyhq":
      // High-quality verification against a paid frontier: paid targets only.
      return target.billing === "payg";
  }
}

export type ResolutionTarget = {
  provider: string;
  model: string;
  tier: "T0" | "T1" | "T2";
  billingClass: "local" | "free" | "paid" | "unknown";
};

/** Public projection of a resolved snapshot; no credentials, I/O or clock reads. */
export function describeResolution(target: ResolutionTarget | null, reason: string, fallbacks: readonly ResolutionTarget[] = [], degraded = false, retryAfterSec?: number, crossFamilyApplied = false) {
  return {
    resolvedProvider: target?.provider ?? null,
    resolvedModel: target?.model ?? null,
    tier: target?.tier ?? null,
    billingClass: target?.billingClass ?? "unknown",
    reason, fallbacks, available: target !== null, degraded,
    fallback_reason: degraded ? reason : null,
    quota: retryAfterSec === undefined ? { status: "unknown" } : { status: "blocked", retry_after_sec: retryAfterSec },
    cross_family_applied: crossFamilyApplied,
  };
}

const BILLING_ORDER: Record<Billing, number> = { local: 0, free: 1, included: 2, payg: 3 };

/**
 * Deterministic ordering. Called ONLY after the policy intersection is built:
 * billing preference, then tier quality, then lexicographic id tie-break.
 */
export function orderCandidates(targets: readonly SelectableTarget[]): SelectableTarget[] {
  return [...targets].sort((a, b) => {
    const bA = BILLING_ORDER[a.billing];
    const bB = BILLING_ORDER[b.billing];
    if (bA !== bB) return bA - bB;
    if (a.tier !== b.tier) return a.tier - b.tier;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * Select the winning target for a query. Zero I/O, synchronous.
 *
 * Error semantics (Commit 4):
 * - 429 + Retry-After ONLY when the policy-eligible set is non-empty and it is
 *   blocked ENTIRELY by 429 cooldowns.
 * - Mixed cases (429 + other unavailability) or empty eligible set → 503
 *   no_route with an actionable message; egress-specific errors are preserved
 *   by the caller; we never leak internal addresses or secrets here.
 */
export function selectTarget(query: SelectionQuery, candidates: readonly SelectableTarget[]): SelectionOutcome {
  const privacy = effectivePrivacy(query);

  if (query.profile === "rora:verify") {
    if (!query.excludeFamily) return { kind: "exclude_family_required", profile: query.profile };
  }

  const eligible: SelectableTarget[] = [];
  for (const target of candidates) {
    if (!passesProfileContract(query, target, privacy)) continue;
    if (!honorsPrivacy(privacy, target)) continue;
    if (query.tierFloor !== undefined && target.tier < query.tierFloor) continue;
    if (query.excludeFamily && target.family === query.excludeFamily) continue;
    if (query.requiredCapabilities) {
      let ok = true;
      for (const cap of query.requiredCapabilities) {
        if (!hasCapability(target, cap)) { ok = false; break; }
      }
      if (!ok) continue;
    }
    // Commit 5: effort gating (onUnsupportedTarget: "exclude"). The extended
    // efforts (xhigh|max) require a target that declares the "reasoning"
    // capability; targets without it are excluded before dispatch.
    if ((query.effort === "xhigh" || query.effort === "max") && !hasCapability(target, "reasoning")) continue;
    // Context fit: unknown (0) window is unproven metadata → excluded when a
    // concrete context demand exists.
    if (query.contextTokens !== undefined) {
      if (target.contextWindowTokens <= 0 || target.contextWindowTokens < query.contextTokens) continue;
    }
    // LoRA binding: only targets the adapter declares eligible.
    if (query.loraEligibleTargetIds && !query.loraEligibleTargetIds.includes(target.id)) continue;
    // Per-request cost ceiling (X-Rora-Max-Cost-Microusd): a target whose
    // guaranteed cap exceeds the ceiling is excluded; unprovable payg targets
    // are excluded whenever a ceiling is set (no fake compliance).
    if (query.maxCostUsd !== undefined) {
      if (target.maxCostUsd > query.maxCostUsd) continue;
      if (target.billing === "payg" && !hasCapability(target, "proven_pricing")) continue;
    }
    eligible.push(target);
  }

  if (eligible.length === 0) {
    return {
      kind: "no_route",
      code: "no_compatible_target",
      message: `No target satisfies profile ${query.profile} with the requested policy intersection.`,
      profile: query.profile,
      cause: "eligible_set_empty",
    };
  }

  const inCooldown = eligible.filter((t) => t.cooldown429UntilMs !== undefined && t.cooldown429UntilMs > query.nowMs);
  const available = eligible.filter((t) => t.ready && !(t.cooldown429UntilMs !== undefined && t.cooldown429UntilMs > query.nowMs));

  if (available.length > 0) {
    const ordered = orderCandidates(available);
    return { kind: "selected", target: ordered[0], available: ordered, profile: query.profile, considered: eligible.length };
  }

  // Entire eligible set blocked by 429 cooldowns → 429 + Retry-After.
  if (inCooldown.length === eligible.length) {
    const minRemainingMs = Math.min(...inCooldown.map((t) => (t.cooldown429UntilMs as number) - query.nowMs));
    return {
      kind: "cooldown_429",
      retryAfterSec: Math.max(1, Math.ceil(minRemainingMs / 1000)),
      blockedCount: inCooldown.length,
      profile: query.profile,
    };
  }

  // Mixed: some targets unavailable for reasons other than 429 → 503.
  return {
    kind: "no_route",
    code: "no_available_target",
    message: `All targets compatible with profile ${query.profile} are unavailable (mix of cooldowns and unavailability).`,
    profile: query.profile,
    cause: "mixed_unavailability",
  };
}
