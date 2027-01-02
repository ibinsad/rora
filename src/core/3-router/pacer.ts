// #35 RPM/TPM pacing: deterministic sliding-window log with one FIFO queue per bucket.
// In-memory, zero I/O. Only counts and token totals are held, never request content.

export interface PaceLimit { rpm?: number; tpm?: number }
export interface PacingConfig { window_ms: number; max_wait_ms: number; limits: Record<string, PaceLimit> }

export interface PaceTicket {
  /** The upstream call is leaving now: the window starts here. */
  dispatched(): void;
  /** Replace the pre-dispatch estimate with the reported usage. */
  reconcile(tokens: unknown): void;
  /** Give the capacity back. No-op once dispatched. */
  release(): void;
}

export type PaceDenial = "rejected" | "timeout" | "too_large" | "aborted" | "purged";

/** `provider/model` wins over `provider`; no matching limit means unpaced. */
export function paceRule(config: PacingConfig, provider: string, model: string): { key: string; limit: PaceLimit } | null {
  for (const key of [`${provider}/${model}`, provider]) {
    const limit = Object.hasOwn(config.limits, key) ? config.limits[key] : undefined;
    if (limit && (limit.rpm !== undefined || limit.tpm !== undefined)) return { key, limit };
  }
  return null;
}

interface Entry { at: number | null; tokens: number }
interface Waiter { tokens: number; priority?: string; deadline: number; done: (result: PaceTicket | PaceDenial) => void }
interface Bucket { limit: PaceLimit; windowMs: number; entries: Entry[]; queue: Waiter[]; timer?: ReturnType<typeof setTimeout> }

export class Pacer {
  private buckets = new Map<string, Bucket>();

  private bucket(key: string, limit: PaceLimit, windowMs: number): Bucket {
    let bucket = this.buckets.get(key);
    if (!bucket) this.buckets.set(key, bucket = { limit, windowMs, entries: [], queue: [] });
    bucket.limit = limit;
    bucket.windowMs = windowMs;
    return bucket;
  }

  /** Milliseconds until `tokens` fits; 0 when it fits now. */
  private delay(bucket: Bucket, tokens: number): number {
    const now = performance.now();
    bucket.entries = bucket.entries.filter(e => e.at === null || e.at + bucket.windowMs > now);
    const { rpm = Infinity, tpm = Infinity } = bucket.limit;
    let count = bucket.entries.length;
    let used = bucket.entries.reduce((n, e) => n + e.tokens, 0);
    let wait = 0;
    // Not yet dispatched entries (at === null) can expire no sooner than a full window from now.
    for (const entry of [...bucket.entries].sort((a, b) => (a.at ?? now) - (b.at ?? now))) {
      if (count < rpm && used + tokens <= tpm) break;
      wait = (entry.at ?? now) + bucket.windowMs - now;
      count--;
      used -= entry.tokens;
    }
    return wait;
  }

  private admit(key: string, bucket: Bucket, tokens: number): PaceTicket {
    const entry: Entry = { at: null, tokens };
    bucket.entries.push(entry);
    return {
      dispatched: () => { entry.at ??= performance.now(); this.pump(key); },
      reconcile: total => {
        if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return;
        entry.tokens = total;
        this.pump(key);
      },
      release: () => {
        if (entry.at !== null) return;
        const index = bucket.entries.indexOf(entry);
        if (index >= 0) bucket.entries.splice(index, 1);
        this.pump(key);
      },
    };
  }

  private pump(key: string): void {
    const bucket = this.buckets.get(key);
    if (!bucket) return;
    clearTimeout(bucket.timer);
    bucket.timer = undefined;
    for (let head = bucket.queue[0]; head; head = bucket.queue[0]) {
      const wait = this.delay(bucket, head.tokens);
      if (wait <= 0) {
        bucket.queue.shift();
        head.done(this.admit(key, bucket, head.tokens));
        // admit() does not re-enter pump: continue with the next waiter.
        continue;
      }
      bucket.timer = setTimeout(() => this.pump(key), Math.ceil(wait));
      return;
    }
  }

  /** Non-blocking admission; null when the request would have to wait. */
  tryAcquire(key: string, tokens: number, limit: PaceLimit, windowMs: number): PaceTicket | null {
    const bucket = this.bucket(key, limit, windowMs);
    if (bucket.queue.length > 0 || this.delay(bucket, tokens) > 0 || tokens > (limit.tpm ?? Infinity)) return null;
    return this.admit(key, bucket, tokens);
  }

  retryAfterMs(key: string, tokens: number): number {
    const bucket = this.buckets.get(key);
    return bucket ? Math.max(this.delay(bucket, tokens), 0) : 0;
  }

  acquire(key: string, tokens: number, limit: PaceLimit, windowMs: number, maxWaitMs: number,
    signal?: AbortSignal, priority?: string): Promise<PaceTicket | PaceDenial> {
    if (signal?.aborted) return Promise.resolve("aborted");
    if (tokens > (limit.tpm ?? Infinity)) return Promise.resolve("too_large");
    const ready = this.tryAcquire(key, tokens, limit, windowMs);
    if (ready) return Promise.resolve(ready);
    if (maxWaitMs <= 0) return Promise.resolve("rejected");
    const bucket = this.buckets.get(key)!;
    // With nobody ahead the wait is exact: fail now instead of sleeping towards a certain timeout.
    // Pending (undispatched) entries can still be released, so only a fully dispatched window is certain.
    if (bucket.queue.length === 0 && this.delay(bucket, tokens) > maxWaitMs && bucket.entries.every(e => e.at !== null)) return Promise.resolve("timeout");
    return new Promise(resolve => {
      let expiry: ReturnType<typeof setTimeout> | undefined;
      const waiter: Waiter = { tokens, priority, deadline: performance.now() + maxWaitMs, done: result => {
        clearTimeout(expiry);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      } };
      const leave = (reason: PaceDenial) => {
        const index = bucket.queue.indexOf(waiter);
        if (index < 0) return;
        bucket.queue.splice(index, 1);
        waiter.done(reason);
        this.pump(key);
      };
      const onAbort = () => leave("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });
      expiry = setTimeout(() => leave("timeout"), maxWaitMs);
      bucket.queue.push(waiter);
      this.pump(key);
    });
  }

  /** Kill switch: resolve queued entries of one class without dispatch. */
  purge(priority: string): void {
    for (const [key, bucket] of this.buckets) {
      for (const waiter of bucket.queue.filter(w => w.priority === priority)) {
        bucket.queue.splice(bucket.queue.indexOf(waiter), 1);
        waiter.done("purged");
      }
      this.pump(key);
    }
  }

  /** Pacing was turned off: release every waiter and forget the windows. */
  reset(): void {
    for (const [key, bucket] of this.buckets) {
      clearTimeout(bucket.timer);
      for (const waiter of bucket.queue.splice(0)) waiter.done(this.admit(key, bucket, waiter.tokens));
    }
    this.buckets.clear();
  }

  waiting(): number {
    let total = 0;
    for (const bucket of this.buckets.values()) total += bucket.queue.length;
    return total;
  }
}
