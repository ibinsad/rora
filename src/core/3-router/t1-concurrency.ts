/** Unowned leases expire directly. Bound attempts release only after local closure. */
export interface T1Lease {
  bind(): AbortSignal;
  beginClose(): void;
  release(): void;
  finalize(expired: boolean): void;
  readonly released: boolean;
}

export interface T1ConcurrencyGuardOptions {
  /** Numero massimo di lease T1 concorrenti (default 1, normalizzato >= 0). */
  maxConcurrentT1?: number;
  /** TTL del lease in ms (default 300_000). */
  leaseTtlMs?: number;
  /** Hook invocato quando un lease scade per watchdog. */
  onLeaseExpired?: () => void;
}

export interface T1GuardSnapshot {
  inFlight: number;
  maxConcurrent: number;
  saturated: boolean;
}

export type T1Admission = T1Lease | "aborted" | "full" | "timeout";

export class T1ConcurrencyGuard {
  private readonly maxConcurrent: number;
  private readonly leaseTtlMs: number;
  private readonly onLeaseExpired?: () => void;
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(opts: T1ConcurrencyGuardOptions = {}) {
    this.maxConcurrent = Math.max(0, Math.floor(opts.maxConcurrentT1 ?? 1));
    this.leaseTtlMs = opts.leaseTtlMs ?? 300_000;
    this.onLeaseExpired = opts.onLeaseExpired;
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
  expirations(): number { return this.expiredCount; }

  snapshot(): T1GuardSnapshot {
    return { inFlight: this.active, maxConcurrent: this.maxConcurrent, saturated: this.isSaturated() };
  }

  tryAcquire(): T1Lease | null {
    return this.isSaturated() || this.queue.length > 0 ? null : this.take();
  }

  acquireQueued(signal?: AbortSignal, queueTimeoutMs = 30_000): Promise<T1Admission> {
    if (signal?.aborted) return Promise.resolve("aborted");
    if (!this.isSaturated() && this.queue.length === 0) return Promise.resolve(this.take());
    if (this.queueFull()) return Promise.resolve("full");
    return new Promise<T1Admission>(resolve => {
      const remove = () => {
        const index = this.queue.indexOf(admit);
        if (index < 0) return false;
        this.queue.splice(index, 1);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        return true;
      };
      const abort = () => { if (remove()) resolve("aborted"); };
      const admit = () => { if (remove()) resolve(signal?.aborted ? "aborted" : this.take()); };
      const timer = setTimeout(() => { if (remove()) resolve("timeout"); }, queueTimeoutMs);
      timer.unref?.();
      this.queue.push(admit);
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
      while (!this.isSaturated() && this.queue.length) this.queue[0]!();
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
