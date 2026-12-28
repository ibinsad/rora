/**
 * RateLimitCooldown — v0.6.1 in-memory per-engine 429 cooldown (G9 hardening).
 *
 * Synchronous, zero-I/O, per-app instance (created inside createApp and never
 * shared across tests). Durations run on an injectable monotonic clock
 * (performance.now) — never Date.now — so tests advance time deterministically
 * without sleeping. `parseRetryAfterMs` is a pure parser supporting both
 * integer-seconds and HTTP-date forms with safe clamping.
 */

export const DEFAULT_COOLDOWN_MIN_MS = 1_000;
export const DEFAULT_COOLDOWN_MAX_MS = 60_000;
export const DEFAULT_COOLDOWN_FALLBACK_MS = 5_000;

export interface CooldownClamp {
  minMs?: number;
  maxMs?: number;
  defaultMs?: number;
}

/**
 * Pure parser for the `Retry-After` response header.
 * Supports integer seconds ("5") and HTTP-date. Missing/invalid values fall
 * back to `defaultMs`; durations are clamped into [minMs, maxMs].
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowWallClockMs: number = Date.now(),
  clamp: CooldownClamp = {},
): number {
  const minMs = clamp.minMs ?? DEFAULT_COOLDOWN_MIN_MS;
  const maxMs = clamp.maxMs ?? DEFAULT_COOLDOWN_MAX_MS;
  const defaultMs = clamp.defaultMs ?? DEFAULT_COOLDOWN_FALLBACK_MS;
  const raw = (headerValue ?? "").trim();
  if (!raw) return defaultMs;
  if (/^\d+$/.test(raw)) {
    return Math.min(maxMs, Math.max(minMs, Number(raw) * 1000));
  }
  const asDate = new Date(raw).getTime();
  if (Number.isFinite(asDate)) {
    return Math.min(maxMs, Math.max(minMs, asDate - nowWallClockMs));
  }
  return defaultMs;
}

export interface RateLimitCooldownOptions extends CooldownClamp {
  /** Monotonic clock used for duration arithmetic. Never Date.now. */
  nowFn?: () => number;
}

/**
 * Per-engine cooldown map. All APIs are synchronous; the only state is
 * `engineName -> monotonic timestamp (ms) at which the cooldown expires`.
 */
export class RateLimitCooldown {
  private readonly nowFn: () => number;
  private readonly minMs: number;
  private readonly maxMs: number;
  private readonly defaultMs: number;
  private readonly until = new Map<string, number>();

  constructor(opts: RateLimitCooldownOptions = {}) {
    this.nowFn = opts.nowFn ?? ((): number => performance.now());
    this.minMs = opts.minMs ?? DEFAULT_COOLDOWN_MIN_MS;
    this.maxMs = opts.maxMs ?? DEFAULT_COOLDOWN_MAX_MS;
    this.defaultMs = opts.defaultMs ?? DEFAULT_COOLDOWN_FALLBACK_MS;
  }

  /** Record a 429 for `engineName`, honoring the upstream Retry-After header. Returns the active remaining cooldown in ms. */
  record429(engineName: string, retryAfterHeader?: string | null): number {
    const durationMs = parseRetryAfterMs(retryAfterHeader, undefined, {
      minMs: this.minMs,
      maxMs: this.maxMs,
      defaultMs: this.defaultMs,
    });
    const now = this.nowFn();
    const until = Math.max(this.until.get(engineName) ?? 0, now + durationMs);
    this.until.set(engineName, until);
    return until - now;
  }

  remainingMs(engineName: string): number {
    const until = this.until.get(engineName);
    if (until === undefined) return 0;
    const remaining = until - this.nowFn();
    return remaining > 0 ? remaining : 0;
  }

  isCoolingDown(engineName: string): boolean {
    return this.remainingMs(engineName) > 0;
  }

  clear(engineName: string): void {
    this.until.delete(engineName);
  }
}
