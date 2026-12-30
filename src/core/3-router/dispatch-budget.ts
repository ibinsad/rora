/**
 * DispatchBudget — one shared budget for the whole request (Commit 10).
 *
 * Every retry, hedge and cascade escalation draws from the SAME budget: there
 * is no cartesian product of retries. The budget carries an absolute deadline
 * (monotonic clock, injectable for tests), a cap on physical attempts, a cap
 * on accumulated provider cost, and an optional cap on total physical bytes
 * read upstream. A target that already failed in this request is never reused:
 * the budget tracks the identities spent so far.
 *
 * Nothing here performs I/O; it only decides.
 */

export type BudgetDenial = "deadline_exceeded" | "attempt_cap" | "cost_cap" | "bytes_cap" | "target_reused";

export interface DispatchBudgetOpts {
  /** Absolute monotonic deadline in ms. Use Number.POSITIVE_INFINITY for none. */
  deadlineAtMs: number;
  /** Max physical upstream attempts across all mechanisms. Default 1. */
  maxPhysicalAttempts?: number;
  /** Max accumulated provider cost in USD. Default Infinity. */
  maxCostUsd?: number;
  /** Max total physical bytes read upstream. Default Infinity. */
  maxUpstreamBytes?: number;
  /** Monotonic clock in ms; default performance.now(). */
  nowMs?: () => number;
}

export interface BudgetDecision {
  ok: boolean;
  reason: BudgetDenial | null;
}

export class DispatchBudget {
  private readonly nowMs: () => number;
  private readonly deadlineAtMs: number;
  private readonly maxPhysicalAttempts: number;
  private readonly maxCostUsd: number;
  private readonly maxUpstreamBytes: number;
  private readonly spentTargets = new Set<string>();

  private attempts = 0;
  private costUsd = 0;
  private upstreamBytes = 0;

  constructor(opts: DispatchBudgetOpts) {
    this.nowMs = opts.nowMs ?? (() => performance.now());
    this.deadlineAtMs = opts.deadlineAtMs;
    this.maxPhysicalAttempts = Math.max(1, opts.maxPhysicalAttempts ?? 1);
    this.maxCostUsd = opts.maxCostUsd ?? Number.POSITIVE_INFINITY;
    this.maxUpstreamBytes = opts.maxUpstreamBytes ?? Number.POSITIVE_INFINITY;
  }

  /** Milliseconds left before the absolute deadline; 0 when expired. */
  remainingMs(): number {
    if (!Number.isFinite(this.deadlineAtMs)) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.deadlineAtMs - this.nowMs());
  }

  expired(): boolean {
    return this.remainingMs() <= 0;
  }

  attemptsUsed(): number { return this.attempts; }
  costSpentUsd(): number { return this.costUsd; }
  bytesRead(): number { return this.upstreamBytes; }

  /** Spend one physical attempt on a target identity; returns null when spent. */
  spendAttempt(targetId: string): BudgetDenial | null {
    const denial = this.check(targetId);
    if (denial) return denial;
    this.attempts += 1;
    this.spentTargets.add(targetId);
    return null;
  }

  /**
   * Would a new physical attempt on targetId be allowed right now?
   * Never mutates state — safe to call from a peek/explain path.
   */
  check(targetId: string): BudgetDenial | null {
    if (this.expired()) return "deadline_exceeded";
    if (this.spentTargets.has(targetId)) return "target_reused";
    if (this.attempts >= this.maxPhysicalAttempts) return "attempt_cap";
    if (this.costUsd >= this.maxCostUsd) return "cost_cap";
    if (this.upstreamBytes >= this.maxUpstreamBytes) return "bytes_cap";
    return null;
  }

  /** Accumulate provider cost; every billed attempt counts, discarded ones too. */
  addCost(usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    this.costUsd += usd;
  }

  /** Accumulate physically read upstream bytes. */
  addBytes(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.upstreamBytes += bytes;
  }

  /** Target identities already spent (failed or billed) in this request. */
  spent(): string[] { return [...this.spentTargets]; }
}

/** Stable identity for a physical target: provider + model + engine. */
export function targetIdentity(engine: string, provider: string, model: string): string {
  return JSON.stringify([engine, provider, model]);
}
