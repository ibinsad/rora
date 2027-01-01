/** Accounting data snapshot used by budget decisions. */
export interface Accounting {
  spentMicrousd: number;
  reservedMicrousd: number;
  capMicrousd: number;
}

/** Returns true if `additionalMicrousd` can be added without exceeding cap,
 *  i.e. spent + reserved + additional <= cap. Extracted from the core condition
 *  used in JobStore.reserveBudget: `spent_microusd + reserved_microusd + ? <= cap_microusd`.
 */
export function canReserveBudget(
  spentMicrousd: number,
  reservedMicrousd: number,
  capMicrousd: number,
  additionalMicrousd: number
): boolean {
  return spentMicrousd + reservedMicrousd + additionalMicrousd <= capMicrousd;
}

/** Thin wrapper that builds an Accounting interface from three numbers. */
export function makeAccounting(
  spentMicrousd: number,
  reservedMicrousd: number,
  capMicrousd: number
): Accounting {
  return { spentMicrousd, reservedMicrousd, capMicrousd };
}

/** Budget limits supplied from external constraints (daily/weekly caps, rate-limit
 *  headers, cooldown_until). All fields are optional; missing values are treated as
 *  unconstrained (Infinity). */
export interface BudgetLimits {
  /** Microdollars still allowed under the daily cap. */
  dailyRemainingMicrousd?: number | null;
  /** Microdollars still allowed under the weekly cap. */
  weeklyRemainingMicrousd?: number | null;
  /** Microdollars still allowed under the current rate‑limit window. */
  ratelimitRemainingMicrousd?: number | null;
  /** Epoch ms until which the cooldown period must elapse. */
  cooldownUntilMs?: number | null;
  /** Current epoch ms (defaults to Date.now()). */
  nowMs?: number;
}

/** Worst‑case budget evaluation across all supplied dimensions.
 *  Returns { allowed, reason?, retryAfterSec? } where:
 *  - allowed=true  → reservation can proceed,
 *  - allowed=false → reservation denied with a reason string,
 *  - retryAfterSec is set when a temporal constraint (cooldown) applies.
 */
export interface BudgetDecision {
  allowed: boolean;
  reason?: string;
  retryAfterSec?: number;
}

/** Evaluates whether a reservation passes the worst‑case check across daily,
 *  weekly, rate‑limit and cooldown constraints.
 *  If any constraint rejects, the most restrictive reason is returned.
 */
export function evaluateBudgetWorstCase(
  limits: BudgetLimits
): BudgetDecision {
  const now = limits.nowMs ?? Date.now();

  // Cooldown gate – if we are still inside the cooldown window the reservation
  // must be rejected, with a concrete retry‑after seconds.
  if (limits.cooldownUntilMs != null && now < limits.cooldownUntilMs) {
    return {
      allowed: false,
      reason: "cooldown_until",
      retryAfterSec: Math.ceil((limits.cooldownUntilMs - now) / 1000),
    };
  }

  // Collect remaining micro‑usd across every active budget dimension.  The
  // “worst‑case” is the smallest remaining pool; if any dimension reports
  // exhaustion (≤ 0) the reservation is denied.
  const remaining = Math.min(
    limits.dailyRemainingMicrousd ?? Infinity,
    limits.weeklyRemainingMicrousd ?? Infinity,
    limits.ratelimitRemainingMicrousd ?? Infinity
  );

  if (!Number.isFinite(remaining) || remaining <= 0) {
    return { allowed: false, reason: "budget_exhausted" };
  }

  return { allowed: true, reason: "ok" };
}