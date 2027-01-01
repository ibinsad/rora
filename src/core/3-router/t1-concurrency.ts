/**
 * T1ConcurrencyGuard — lease sincrono, idempotente e stream-safe per il tier T1
 * (local_gpu / LM Studio) del router v0.6 (Blocco 4).
 *
 * Contratto T1Lease (uno shared finalize):
 * - stato interno `released = false` per ogni lease;
 * - UNA sola funzione condivisa finalize(expired: boolean): se released già true ritorna no-op;
 *   altrimenti imposta released = true, clearTimeout(timer), decrementa active = Math.max(0, active-1),
 *   e se expired invoca onLeaseExpired?.();
 * - sia lease.release() sia il callback del watchdog chiamano finalize(...).
 * - Il timer watchdog chiama sempre .unref?.().
 */

export interface T1Lease {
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
    return this.active >= this.maxConcurrent;
  }

  private expiredCount = 0;
  waiting(): number { return this.queue.length; }
  expirations(): number { return this.expiredCount; }

  snapshot(): T1GuardSnapshot {
    return { inFlight: this.active, maxConcurrent: this.maxConcurrent, saturated: this.isSaturated() };
  }

  tryAcquire(): T1Lease | null {
    return this.isSaturated() || this.queue.length > 0 ? null : this.take(true);
  }

  acquireQueued(signal?: AbortSignal, queueTimeoutMs = 30_000): Promise<T1Admission> {
    if (signal?.aborted) return Promise.resolve("aborted");
    if (!this.isSaturated() && this.queue.length === 0) return Promise.resolve(this.take(false));
    if (this.maxConcurrent === 0 || this.queue.length >= 3) return Promise.resolve("full");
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
      const admit = () => { if (remove()) resolve(signal?.aborted ? "aborted" : this.take(false)); };
      const timer = setTimeout(() => { if (remove()) resolve("timeout"); }, queueTimeoutMs);
      timer.unref?.();
      this.queue.push(admit);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  private take(watchdog: boolean): T1Lease {
    this.active += 1;
    let released = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const releaseOnce = (expired: boolean): void => {
      if (released) return;
      released = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      this.active = Math.max(0, this.active - 1);
      while (!this.isSaturated() && this.queue.length) this.queue[0]!();
      if (expired) {
        this.expiredCount++;
        this.onLeaseExpired?.();
      }
    };
    if (watchdog && this.leaseTtlMs > 0) {
      timer = setTimeout(() => releaseOnce(true), this.leaseTtlMs);
      timer.unref?.();
    }
    const lease: T1Lease = {
      get released() { return released; },
      release(): void { releaseOnce(false); },
      finalize: releaseOnce,
    };
    return lease;
  }
}
