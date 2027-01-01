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

/**
 * Combines the client signal with a hard wall-time cap for one request.
 */
export function createRequestAbortSignal(clientSignal: AbortSignal | undefined, maxWallTimeMs: number): RequestAbort {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), maxWallTimeMs);
  const onClient = () => controller.abort(clientSignal?.reason);
  if (clientSignal?.aborted) onClient();
  else clientSignal?.addEventListener('abort', onClient, { once: true });
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      clientSignal?.removeEventListener('abort', onClient);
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

  peek(): boolean {
    return this.state === "closed" || (this.state === "open" && Date.now() >= this.openedAt + this.cooldownMs);
  }

  cancelProbe(): void {
    if (this.state === "half-open") this.state = "open";
  }

  allow(): boolean {
    if (this.state === "closed") return true;
    if (this.peek()) {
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

  /** Read-only consecutive-failure count for GET /v1/telemetry (Commit 13). */
  failureCount(): number {
    return this.failures;
  }
}

/**
 * Validates a URL for local_only egress policy.
 * Throws 503 if invalid, with reason "local_only_egress_blocked".
 * 
 * Rules:
 * - Only http:// or https:// protocols allowed
 * - No credentials (url.username === "" && url.password === "")
 * - Hostname must be normalized lowercase in: "127.0.0.1", "localhost", "::1", "[::1]"
 * - No public IPs, domains, or LAN IPs
 * 
 * @param rawUrl - The URL string to validate
 * @throws Error("local_only_egress_blocked") if invalid
 */
export function assertLoopbackUrl(rawUrl: string): void {
  try {
    const url = new URL(rawUrl);
    
    // Protocol check
    const protocol = url.protocol.toLowerCase();
    if (protocol !== "http:" && protocol !== "https:") {
      throw new Error("local_only_egress_blocked");
    }
    
    // Credentials check
    if (url.username !== "" || url.password !== "") {
      throw new Error("local_only_egress_blocked");
    }
    
    // Hostname check - normalize to lowercase
    const hostname = url.hostname.toLowerCase();
    const allowedHosts = ["127.0.0.1", "localhost", "::1", "[::1]"];
    if (!allowedHosts.includes(hostname)) {
      throw new Error("local_only_egress_blocked");
    }
  } catch {
    throw new Error("local_only_egress_blocked");
  }
}