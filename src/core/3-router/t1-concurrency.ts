/** Unowned leases expire directly. Bound attempts release only after local closure. */
export interface T1Lease {
  bind(): AbortSignal;
  beginClose(): void;
  release(): void;
  finalize(expired: boolean): void;
  readonly released: boolean;
}

export type T1Priority = "interactive" | "normal" | "background";
const PRIORITY_RANK: Record<T1Priority, number> = { interactive: 0, normal: 1, background: 2 };

export interface T1ConcurrencyGuardOptions {
  /** Numero massimo di lease T1 concorrenti (default 1, normalizzato >= 0). */
  maxConcurrentT1?: number;
  /** TTL del lease in ms (default 300_000). */
  leaseTtlMs?: number;
  /** Hook invocato quando un lease scade per watchdog. */
  onLeaseExpired?: () => void;
  /** Admissions queued after which a starving entry is promoted ahead of newer higher-rank entries (default 6). */
  starveAdmissions?: number;
}

export interface T1GuardSnapshot {
  inFlight: number;
  maxConcurrent: number;
  saturated: boolean;
}

export type T1Admission = T1Lease | "timeout" | "full" | "aborted" | "purged";

export class T1ConcurrencyGuard {
  private readonly maxConcurrent: number;
  private readonly leaseTtlMs: number;
  private readonly onLeaseExpired?: () => void;
  private readonly starveAdmissions: number;
  private active = 0;
  private readonly queue: Array<{ rank: number; seq: number; aged: number; admit: () => void; purge: () => void }> = [];
  private seq = 0;

  constructor(opts: T1ConcurrencyGuardOptions = {}) {
    this.maxConcurrent = Math.max(0, Math.floor(opts.maxConcurrentT1 ?? 1));
    this.leaseTtlMs = opts.leaseTtlMs ?? 300_000;
    this.onLeaseExpired = opts.onLeaseExpired;
    this.starveAdmissions = Math.max(1, Math.floor(opts.starveAdmissions ?? 6));
  }

  inFlight(): number {
    return this.active;
  }

  isSaturated(): boolean {
    return this.closing > 0 || this.active >= this.maxConcurrent;
  }

  private closing = 0;
  private stalled = 0;
  closureSnapshot() {
    return { closing: this.closing, stalled: this.stalled };
  }

  private expiredCount = 0;
  waiting(): number { return this.queue.length; }
  queueFull(): boolean { return this.maxConcurrent === 0 || this.queue.length >= 3; }
  /** v0.9.3 #21: resolve queued entries of one class without dispatch (kill switch). */
  purge(priority?: T1Priority): number {
    const matching = this.queue.filter(e => priority === undefined || PRIORITY_RANK[priority] === e.rank);
    for (const e of matching) e.purge();
    return matching.length;
  }
  expirations(): number { return this.expiredCount; }

  snapshot(): T1GuardSnapshot {
    return { inFlight: this.active, maxConcurrent: this.maxConcurrent, saturated: this.isSaturated() };
  }

  tryAcquire(): T1Lease | null {
    return this.isSaturated() || this.queue.length > 0 ? null : this.take();
  }

  acquireQueued(signal?: AbortSignal, queueTimeoutMs = 30_000, priority: T1Priority = "normal"): Promise<T1Admission> {
    if (signal?.aborted) return Promise.resolve("aborted");
    if (!this.isSaturated() && this.queue.length === 0) return Promise.resolve(this.take());
    if (this.queueFull()) return Promise.resolve("full");
    return new Promise<T1Admission>(resolve => {
      const entry = { rank: PRIORITY_RANK[priority], seq: this.seq++, aged: 0, admit: () => { if (remove()) resolve(signal?.aborted ? "aborted" : this.take()); }, purge: () => { if (remove()) resolve("purged"); } };
      const remove = () => {
        const index = this.queue.indexOf(entry);
        if (index < 0) return false;
        this.queue.splice(index, 1);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        return true;
      };
      const abort = () => { if (remove()) resolve("aborted"); };
      const timer = setTimeout(() => { if (remove()) resolve("timeout"); }, queueTimeoutMs);
      timer.unref?.();
      this.queue.push(entry);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  private take(): T1Lease {
    this.active++;
    let released = false, closing = false, stalled = false, expired = false;
    let owner: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const beginClose = () => {
      if (closing || released) return;
      closing = true;
      this.closing++;
      clearTimeout(timer);
      // Fail closed after grace. Late acknowledgement clears the fence;
      // otherwise drain and restart after checking the backend out of band.
      timer = setTimeout(() => { stalled = true; this.stalled++; }, 1000);
      timer.unref?.();
    };
    const finalize = (expiry: boolean) => {
      if (released || (expiry && (expired || closing))) return;
      if (expiry) {
        expired = true;
        this.expiredCount++;
        if (owner) {
          beginClose();
          owner.abort(new Error("lease_expired"));
          this.onLeaseExpired?.();
          return;
        }
      }
      released = true;
      clearTimeout(timer);
      if (closing) this.closing--;
      if (stalled) this.stalled--;
      this.active--;
      while (!this.isSaturated() && this.queue.length) {
        let next = 0;
        for (let i = 1; i < this.queue.length; i++) {
          const a = this.queue[i]!, b = this.queue[next]!;
          const ea = a.aged >= this.starveAdmissions ? -1 : a.rank;
          const eb = b.aged >= this.starveAdmissions ? -1 : b.rank;
          if (ea < eb || (ea === eb && a.seq < b.seq)) next = i;
        }
        for (let i = 0; i < this.queue.length; i++) if (i !== next) this.queue[i]!.aged++;
        this.queue[next]!.admit();
      }
      if (expiry) this.onLeaseExpired?.();
    };
    if (this.leaseTtlMs > 0) {
      timer = setTimeout(() => finalize(true), this.leaseTtlMs);
      timer.unref?.();
    }
    return {
      get released() { return released; },
      bind() {
        if (released || closing) throw new Error("lease_expired");
        return (owner ??= new AbortController()).signal;
      },
      beginClose,
      release: () => finalize(false),
      finalize,
    };
  }
}
