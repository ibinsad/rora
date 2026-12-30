/**
 * Deterministic job engine (Milestone C, Commit 8).
 *
 * State machine:
 *   INIT -> PLANNING -> EXECUTING -> VERIFYING -> REVIEWING -> READY_FOR_REVIEW
 *   with REPAIRING / ESCALATING / WAITING_COOLDOWN as non-terminal detours and
 *   BLOCKED / BUDGET_EXHAUSTED / TIMEOUT / ABORTED as immutable terminals.
 *
 * Guarantees:
 *  - Every billable call is preceded by an intent record + an upper-bound
 *    reservation (`spent + reserved <= cap`) and followed by exactly one
 *    reconciliation keyed on the opId.
 *  - A spend whose outcome is uncertain (transport failure, gateway restart,
 *    expired op TTL) never retries automatically: it ends BLOCKED.
 *  - A lease heartbeat runs on an unref'd timer; losing the lease (stale
 *    fencing token) aborts the run instead of continuing to write.
 *  - A repeated stable fingerprint (no progress) ends BLOCKED (stall).
 *  - The reviewer must declare a family different from the executor's; unknown,
 *    missing or identical family ends BLOCKED.
 */
import { createHash } from "node:crypto";
import { redactSensitiveData } from "../core/1-ingress/privacy";
import type { PersistentJobContract } from "./contract";
import { writeAuditBundle } from "./audit-bundle";
import { extractJson, parsePlanning, parseReviewing, type FileOp, type Planning } from "./schemas";
import type { JobStore } from "./store";
import type {
  CommandVerifier,
  EngineOutcome,
  GatewayClient,
  WorkspaceGuard,
} from "./types";

export interface EngineOptions {
  store: JobStore;
  contract: PersistentJobContract;
  guard: WorkspaceGuard;
  verifier: CommandVerifier;
  gateway: GatewayClient;
  /** Family of the executor model; the reviewer must differ. */
  executorFamily: string;
  now?: () => number;
  leaseMs?: number;
  heartbeatMs?: number;
  stallLimit?: number;
  signal?: AbortSignal;
  /**
   * Commit 12: exemption for read-only jobs — steps carrying zero file ops are
   * legitimately identical (pure analysis/audit); they must not trip the
   * fingerprint-based stall detector. Steps with ops keep the full stall check.
   */
  stallExemptForEmptyFileOps?: boolean;
  /**
   * Commit 12: sanitizer applied to every audit-bundle file before persisting
   * Defaults to the ingress secret redactor when not provided.
   */
  auditBundleSanitize?: (text: string) => string;
}

type SpendOutcome =
  | { kind: "ok"; content: string; microusd: number }
  | { kind: "budget" }
  | { kind: "uncertain"; opId: string; reason: string }
  | { kind: "error"; reason: string };

function fingerprint(...parts: unknown[]): string {
  return createHash("sha256").update(parts.map((p) => JSON.stringify(p) ?? "null").join("|")).digest("hex");
}

export class JobEngine {
  private readonly store: JobStore;
  private readonly contract: PersistentJobContract;
  private readonly guard: WorkspaceGuard;
  private readonly verifier: CommandVerifier;
  private readonly gateway: GatewayClient;
  private readonly executorFamily: string;
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly stallLimit: number;
  private readonly stallExemptForEmptyFileOps: boolean;
  private readonly auditBundleSanitize: (text: string) => string;
  private readonly signal?: AbortSignal;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private token = 0;
  private leaseLost = false;

  constructor(opts: EngineOptions) {
    this.store = opts.store;
    this.contract = opts.contract;
    this.guard = opts.guard;
    this.verifier = opts.verifier;
    this.gateway = opts.gateway;
    this.executorFamily = opts.executorFamily;
    this.now = opts.now ?? (() => Date.now());
    this.leaseMs = opts.leaseMs ?? 30_000;
    this.heartbeatMs = opts.heartbeatMs ?? Math.max(1, Math.floor(this.leaseMs / 3));
    this.stallLimit = opts.stallLimit ?? 3;
    this.stallExemptForEmptyFileOps = opts.stallExemptForEmptyFileOps ?? false;
    this.auditBundleSanitize = opts.auditBundleSanitize ?? ((text) => redactSensitiveData(text).redactedText);
    this.signal = opts.signal;
  }

  /** Hard budget cap in micro-USD derived from the contract limits. */
  get capMicrousd(): number {
    return this.contract.limits.maxSteps * this.contract.limits.maxMicrousdPerOp;
  }

  private startHeartbeat(): void {
    this.heartbeat = setInterval(() => {
      if (!this.store.renew(this.contract.jobId, this.token, this.leaseMs)) {
        this.leaseLost = true; // stale fencing token: stop writing
      }
    }, this.heartbeatMs);
    // Never keep the process alive because of a lease heartbeat.
    (this.heartbeat as unknown as { unref?: () => void }).unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private aborted(): boolean {
    return this.leaseLost || this.signal?.aborted === true || this.store.isAbortRequested(this.contract.jobId);
  }

  private terminal(kind: EngineOutcome["terminal"], reason: string, extra: Partial<EngineOutcome> = {}): EngineOutcome {
    const spent = this.store.getAccounting(this.contract.jobId)?.spentMicrousd ?? 0;
    // Best-effort state recording; refused when the job is already terminal.
    const applied = this.store.transition(this.contract.jobId, this.token, kind);
    const outcome: EngineOutcome = { terminal: kind, reason, steps: this.steps, spentMicrousd: spent, ...extra };
    if (applied) this.publishAuditBundle(outcome);
    return outcome;
  }

  /**
   * Commit 12: publish the audit bundle on EVERY terminal transition —
   * `rora run`, `rora job resume`, or direct engine invocation all end here.
   * Best-effort: a bundle failure never changes the terminal outcome.
   */
  private publishAuditBundle(outcome: EngineOutcome): void {
    try {
      writeAuditBundle({
        workspacePath: this.contract.workspacePath,
        jobId: this.contract.jobId,
        terminalOutcome: outcome,
        // The engine never stages an auto-applicable patch: the guard journal
        // remains the only source of truth for applied ops.
        diffPatch: "",
        verifyLog: `engine terminal: ${outcome.terminal}`,
        reviewMetadata: { jobId: this.contract.jobId, terminal: outcome.terminal, steps: outcome.steps },
        sanitize: this.auditBundleSanitize,
        // Honesty defaults: local-only runs contact no external hosts, egress
        // coverage is not demonstrated end-to-end here, and isolation is only
        // claimed when the verifier actually probed the OS sandbox.
        externalHostsContacted: null,
        egressBoundary: "unknown",
        verifierIsolated: this.verifier.isolated === true,
      });
    } catch {
      // never fail a terminal state because of bundle publication
    }
  }

  private steps = 0;

  /**
   * Reserve the upper bound for one operation, run it, then reconcile once.
   * Uncertain outcomes never retry.
   */
  private async spend(
    opId: string,
    upperBoundMicrousd: number,
    call: (signal: AbortSignal) => Promise<{ content: string; microusd: number }>
  ): Promise<SpendOutcome> {
    if (!this.store.reserveBudget(this.contract.jobId, this.token, opId, upperBoundMicrousd)) {
      return { kind: "budget" };
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    this.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const out = await call(controller.signal);
      const reconciled = this.store.reconcileBudget(this.contract.jobId, this.token, opId, out.microusd);
      if (!reconciled) {
        return { kind: "uncertain", opId, reason: "reconciliation refused (stale lease or already reconciled)" };
      }
      return { kind: "ok", content: out.content, microusd: out.microusd };
    } catch (err) {
      // Spend outcome unknown: look it up, never retry automatically.
      let observed: { opId: string; state: string } | null = null;
      try {
        observed = await this.gateway.getOp(opId);
      } catch {
        observed = null;
      }
      if (observed && observed.state === "completed") {
        this.store.reconcileBudget(this.contract.jobId, this.token, opId, 0);
        return { kind: "error", reason: `op ${opId} completed but the reply was lost` };
      }
      return { kind: "uncertain", opId, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      this.signal?.removeEventListener("abort", onAbort);
    }
  }

  async run(): Promise<EngineOutcome> {
    const { jobId } = this.contract;
    this.store.registerJob({ jobId, contractHash: fingerprint(this.contract), capMicrousd: this.capMicrousd });
    const token = this.store.acquire(jobId, fingerprint(this.contract), this.leaseMs);
    if (token === null) return { terminal: "BLOCKED", reason: "lease not acquired", steps: 0, spentMicrousd: 0 };
    this.token = token;
    this.startHeartbeat();
    try {
      return await this.execute();
    } finally {
      this.stopHeartbeat();
    }
  }

  private async execute(): Promise<EngineOutcome> {
    const { jobId } = this.contract;
    const job = this.store.getJob(jobId)!;
    if (["READY_FOR_REVIEW", "BLOCKED", "BUDGET_EXHAUSTED", "TIMEOUT", "ABORTED"].includes(job.state)) {
      return this.terminal(job.state as EngineOutcome["terminal"], `already terminal: ${job.state}`);
    }

    // Mandatory read-only pre-check before any billable call.
    try {
      await this.gateway.preflight();
    } catch (err) {
      return this.terminal("BLOCKED", `preflight failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (this.aborted()) return this.terminal("ABORTED", "aborted before planning");
    this.store.transition(jobId, this.token, "PLANNING");

    const planSpend = await this.spend("plan-0", this.contract.limits.maxMicrousdPerOp, async (signal) => {
      const res = await this.gateway.chat({
        sessionId: jobId,
        opId: "plan-0",
        prompt: `Plan the change for job ${jobId}`,
        maxMicrousd: this.contract.limits.maxMicrousdPerOp,
        signal,
      });
      return { content: res.content, microusd: res.usage.microusd };
    });
    if (planSpend.kind === "budget") return this.terminal("BUDGET_EXHAUSTED", "planning reservation exceeded cap");
    if (planSpend.kind === "uncertain") {
      return this.terminal("BLOCKED", `uncertain_outcome: ${planSpend.reason}`, { uncertainOpId: planSpend.opId });
    }
    if (planSpend.kind === "error") return this.terminal("BLOCKED", planSpend.reason);

    let plan: Planning;
    try {
      const parsed = parsePlanning(extractJson(planSpend.content));
      if (!parsed.ok) return this.terminal("BLOCKED", `invalid plan: ${parsed.errors.join("; ")}`);
      plan = parsed.value;
    } catch (err) {
      return this.terminal("BLOCKED", `unparseable plan: ${err instanceof Error ? err.message : String(err)}`);
    }

    let stalls = 0;
    let lastFp = "";
    let repairs = 0;

    for (const step of plan.steps) {
      if (this.aborted()) return this.terminal("ABORTED", "abort requested");
      if (this.steps >= this.contract.limits.maxSteps) {
        return this.terminal("TIMEOUT", `maxSteps reached (${this.contract.limits.maxSteps})`);
      }
      this.steps += 1;
      const fp = fingerprint(step.id, step.ops);
      if (fp === lastFp) {
        if (this.stallExemptForEmptyFileOps && step.ops.length === 0) {
          // Commit 12: zero-file-ops steps are legitimately stable; don't stall.
          lastFp = fp;
        } else {
          stalls += 1;
          if (stalls >= this.stallLimit) return this.terminal("BLOCKED", "stalled: no progress on a stable fingerprint");
          lastFp = fp;
        }
      } else {
        stalls = 0;
        lastFp = fp;
      }

      // EXECUTING: guard enforces the allowlist and applies ops atomically.
      this.store.transition(jobId, this.token, "EXECUTING");
      const execOpId = `exec-${step.id}`;
      // Intent record for the workspace op (zero-cost: no model spend involved).
      this.store.reserveBudget(jobId, this.token, execOpId, 0);
      const applied = await this.guard.applyOps(step.ops as FileOp[], { jobId, stepId: step.id });
      this.store.reconcileBudget(jobId, this.token, execOpId, 0);

      // VERIFYING: fail-closed on isolation.
      this.store.transition(jobId, this.token, "VERIFYING");
      if (this.verifier.isolation === "strict_os_sandbox" && !this.verifier.isolated) {
        return this.terminal("BLOCKED", "verifier isolation not demonstrable (strict_os_sandbox fail-closed)");
      }
      let verifyFailed = false;
      for (const command of this.contract.verifyCommands) {
        const result = await this.verifier.run(command, { cwd: this.contract.workspacePath });
        if (result.blockedReason) return this.terminal("BLOCKED", result.blockedReason);
        if (!result.ok) verifyFailed = true;
      }
      if (verifyFailed) {
        repairs += 1;
        if (repairs > this.contract.limits.maxSteps) {
          return this.terminal("BLOCKED", "repair budget exhausted");
        }
        this.store.transition(jobId, this.token, "REPAIRING");
      }

      // REVIEWING: independent reviewer family required.
      this.store.transition(jobId, this.token, "REVIEWING");
      const reviewOpId = `review-${step.id}`;
      const review = await this.spend(reviewOpId, this.contract.limits.maxMicrousdPerOp, async (signal) => {
        const res = await this.gateway.chat({
          sessionId: jobId,
          opId: reviewOpId,
          prompt: `Review step ${step.id} of job ${jobId}`,
          maxMicrousd: this.contract.limits.maxMicrousdPerOp,
          excludeFamily: this.executorFamily,
          signal,
        });
        return { content: res.content, microusd: res.usage.microusd };
      });
      if (review.kind === "budget") return this.terminal("BUDGET_EXHAUSTED", "review reservation exceeded cap");
      if (review.kind === "uncertain") {
        return this.terminal("BLOCKED", `uncertain_outcome: ${review.reason}`, { uncertainOpId: review.opId });
      }
      if (review.kind === "error") return this.terminal("BLOCKED", review.reason);

      let verdict: string;
      let family: string;
      try {
        const parsed = parseReviewing(extractJson(review.content));
        if (!parsed.ok) return this.terminal("BLOCKED", `invalid review: ${parsed.errors.join("; ")}`);
        verdict = parsed.value.verdict;
        family = parsed.value.reviewerFamily;
      } catch (err) {
        return this.terminal("BLOCKED", `unparseable review: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!family || family.toLowerCase() === this.executorFamily.toLowerCase()) {
        return this.terminal("BLOCKED", `reviewer family not independent (${family || "unknown"})`);
      }
      if (verdict === "blocked") return this.terminal("BLOCKED", "reviewer blocked the change");
      if (verdict === "request_changes") {
        this.store.transition(jobId, this.token, "REPAIRING");
        continue;
      }
      void applied;
    }

    this.store.transition(jobId, this.token, "READY_FOR_REVIEW");
    return this.terminal("READY_FOR_REVIEW", "all steps executed and reviewed");
  }
}
