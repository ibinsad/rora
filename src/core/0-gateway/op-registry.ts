/**
 * OpRegistry — volatile RAM-only receipt registry for the Gateway <-> Runner
 * contract (E4, Commit 4 corrective).
 *
 * Contract:
 * - Receipts live ONLY in process memory: no disk, no export, no persistence.
 * - TTL 10 minutes for terminal receipts (done/failed). In-flight entries are
 *   NEVER evicted, TTL notwithstanding.
 * - Cap on in-flight operations: 256. The 257th concurrent begin() is refused
 *   with `saturated` (caller maps it to 503 op_registry_saturated +
 *   Retry-After). Terminal receipts do not count toward the cap.
 * - Scoped idempotency: the SAME opId with a DIFFERENT request fingerprint is
 *   refused with `conflict` (caller maps to 409). Same fingerprint, in flight:
 *   `in_progress` (409). Same fingerprint, previously terminal: a fresh
 *   in-flight attempt is registered (idempotent re-run).
 * - finish() is idempotent and guarantees the transition out of in-flight
 *   (the caller invokes it in a `finally` block).
 */

export type OpStatus = "in_flight" | "done" | "failed";

export interface OpReceipt {
  opId: string;
  fingerprint: string;
  status: OpStatus;
  startedAtMs: number;
  finishedAtMs: number | null;
  httpStatus: number | null;
}

export type BeginResult =
  | { ok: true; receipt: OpReceipt }
  | { ok: false; reason: "conflict" | "in_progress" | "saturated" };

export interface OpRegistryOptions {
  /** Terminal-receipt TTL. Default 10 minutes. */
  ttlMs?: number;
  /** Max concurrent in-flight operations. Default 256. */
  maxInFlight?: number;
  /** Injectable clock for tests. Default Date.now. */
  nowMs?: () => number;
}

export class OpRegistry {
  private readonly receipts = new Map<string, OpReceipt>();
  private readonly opts: Required<Pick<OpRegistryOptions, "ttlMs" | "maxInFlight">> & Pick<OpRegistryOptions, "nowMs">;

  constructor(options: OpRegistryOptions = {}) {
    this.opts = {
      ttlMs: options.ttlMs ?? 10 * 60_000,
      maxInFlight: options.maxInFlight ?? 256,
      nowMs: options.nowMs,
    };
  }

  private now(): number {
    return this.opts.nowMs ? this.opts.nowMs() : Date.now();
  }

  private inFlightCount(): number {
    let n = 0;
    for (const r of this.receipts.values()) if (r.status === "in_flight") n++;
    return n;
  }

  /** TTL eviction of terminal receipts only. In-flight entries are never evicted. */
  private evictExpired(nowMs: number): void {
    for (const [opId, r] of this.receipts) {
      if (r.status !== "in_flight" && r.finishedAtMs !== null && nowMs - r.finishedAtMs > this.opts.ttlMs) {
        this.receipts.delete(opId);
      }
    }
  }

  begin(opId: string, fingerprint: string): BeginResult {
    const nowMs = this.now();
    this.evictExpired(nowMs);
    const existing = this.receipts.get(opId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return { ok: false, reason: "conflict" };
      if (existing.status === "in_flight") return { ok: false, reason: "in_progress" };
      // Same fingerprint, previously terminal: idempotent re-run registers a
      // fresh in-flight attempt under the same opId.
    }
    if (this.inFlightCount() >= this.opts.maxInFlight) return { ok: false, reason: "saturated" };
    const receipt: OpReceipt = {
      opId,
      fingerprint,
      status: "in_flight",
      startedAtMs: nowMs,
      finishedAtMs: null,
      httpStatus: null,
    };
    this.receipts.set(opId, receipt);
    return { ok: true, receipt };
  }

  /** Idempotent terminal transition; guaranteed callable from `finally`. */
  finish(opId: string, status: "done" | "failed", httpStatus?: number): OpReceipt | null {
    const r = this.receipts.get(opId);
    if (!r || r.status !== "in_flight") return null;
    r.status = status;
    r.finishedAtMs = this.now();
    r.httpStatus = typeof httpStatus === "number" ? httpStatus : null;
    return { ...r };
  }

  /** Frozen shallow copy: callers can inspect but never mutate registry state. */
  get(opId: string): OpReceipt | null {
    this.evictExpired(this.now());
    const r = this.receipts.get(opId);
    return r ? Object.freeze({ ...r }) : null;
  }

  size(): number {
    this.evictExpired(this.now());
    return this.receipts.size;
  }
}
