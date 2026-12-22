/**
 * Gateway resilience primitives: timeout wrapper, request abort signal and
 * a lightweight in-memory circuit breaker.
 */

export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface RequestAbort {
  signal: AbortSignal;
  dispose(): void;
}

/** Combines the client signal with a hard wall-time cap for one request. */
export function createRequestAbortSignal(clientSignal: AbortSignal | undefined, maxWallTimeMs: number): RequestAbort {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), maxWallTimeMs);
  const onClient = () => controller.abort();
  clientSignal?.addEventListener("abort", onClient, { once: true });
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      clientSignal?.removeEventListener("abort", onClient);
    },
  };
}

export type CircuitState = "closed" | "open" | "half-open";

export class CircuitBreaker {
  state: CircuitState = "closed";
  private failures = 0;
  private openedAt = 0;
  private halfOpenTries = 0;

  constructor(
    private readonly failureThreshold = 3,
    private readonly cooldownMs = 5000,
    private readonly halfOpenMax = 1,
  ) {}

  allow(): boolean {
    if (this.state === "closed") return true;
    if (Date.now() >= this.openedAt + this.cooldownMs) {
      this.state = "half-open";
      this.halfOpenTries = 0;
      return true;
    }
    return false;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.state = "closed";
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.state === "half-open" || this.failures >= this.failureThreshold) {
      this.state = "open";
      this.openedAt = Date.now();
    }
  }
}