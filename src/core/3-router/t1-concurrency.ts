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

export class T1ConcurrencyGuard {
  private readonly maxConcurrent: number;
  private readonly leaseTtlMs: number;
  private readonly onLeaseExpired?: () => void;
  private active = 0;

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

  snapshot(): T1GuardSnapshot {
    return { inFlight: this.active, maxConcurrent: this.maxConcurrent, saturated: this.isSaturated() };
  }

  tryAcquire(): T1Lease | null {
    if (this.isSaturated()) return null;
    this.active += 1;
    let released = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finalize = (expired: boolean): void => {
      if (released) return;
      released = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      this.active = Math.max(0, this.active - 1);
      if (expired) {
        this.onLeaseExpired?.();
      }
    };
    if (this.leaseTtlMs > 0) {
      timer = setTimeout(() => finalize(true), this.leaseTtlMs);
      timer.unref?.();
    }
    const lease: T1Lease = {
      get released() { return released; },
      release(): void { finalize(false); },
      finalize,
    };
    return lease;
  }
}
