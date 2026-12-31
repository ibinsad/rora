/**
 * Gateway client for the persistent runner (Milestone C, Commit 8).
 *
 * Boundaries:
 *  - The base URL must be a LITERAL loopback URL (validated at construction).
 *  - `redirect: "manual"` on every request: a 3xx is never followed.
 *  - ZERO imports from `src/server.ts` — the runner is an external client of
 *    the gateway's public HTTP contract, never an in-process collaborator.
 *  - A successful read-only preflight (contract version + active generation) is
 *    MANDATORY before any billable call; the client refuses otherwise.
 *  - On restart/generation drift the preflight result is invalidated, so a
 *    stale client cannot spend against a re-created gateway.
 */
import type { OpStatus } from "../core/0-gateway/op-registry";
import { assertLiteralLoopbackUrl } from "../core/3-router/lora-scanner";
import type {
  GatewayChatRequest,
  GatewayChatResult,
  GatewayClient,
  PreflightResult,
} from "./types";

const WIRE_CONTRACT_VERSION = 1;
export const RUNNER_CONTRACT_VERSION = `${WIRE_CONTRACT_VERSION}` as const;

export class GatewayPreflightRequiredError extends Error {}
export class GatewayContractMismatchError extends Error {}
export class GatewayGenerationConflictError extends Error {}
export class GatewayHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface HttpGatewayClientOptions {
  baseUrl: string;
  /** Injectable fetch for tests (must honour redirect: "manual"). */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class HttpGatewayClient implements GatewayClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private preflightResult: PreflightResult | null = null;

  constructor(opts: HttpGatewayClientOptions) {
    assertLiteralLoopbackUrl(opts.baseUrl);
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      return await this.fetchImpl(this.url(path), {
        ...init,
        redirect: "manual",
        signal: init.signal ?? controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Read-only pre-check: contract version + active generation. */
  async preflight(): Promise<PreflightResult> {
    this.preflightResult = null;
    const res = await this.request("/v1/contract", { method: "GET" });
    if (res.status >= 300 && res.status < 400) {
      throw new GatewayHttpError(`preflight refused redirect (${res.status})`, res.status);
    }
    if (!res.ok) {
      throw new GatewayHttpError(`preflight failed (${res.status})`, res.status);
    }
    const body = (await res.json()) as { version?: unknown; generation?: unknown };
    if (typeof body?.version !== "number" || typeof body.generation !== "string" || !body.generation.trim()) {
      throw new GatewayHttpError("preflight response missing or invalid version/generation", res.status);
    }
    if (body.version !== WIRE_CONTRACT_VERSION) {
      throw new GatewayContractMismatchError(
        `gateway contract version ${body.version} != expected ${RUNNER_CONTRACT_VERSION}`
      );
    }
    this.preflightResult = { version: RUNNER_CONTRACT_VERSION, generation: body.generation };
    return this.preflightResult;
  }

  get lastPreflight(): PreflightResult | null {
    return this.preflightResult;
  }

  /** Billable call: refuses without a recorded successful preflight. */
  async chat(req: GatewayChatRequest): Promise<GatewayChatResult> {
    const pre = this.preflightResult;
    if (!pre) throw new GatewayPreflightRequiredError("preflight() must succeed before chat()");
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "X-Rora-Session-Id": req.sessionId,
      "X-Rora-Op-Id": req.opId,
      "X-Rora-Contract-Version": RUNNER_CONTRACT_VERSION,
      "X-Rora-Expected-Generation": pre.generation,
      "X-Rora-Max-Cost-Microusd": String(req.maxMicrousd),
    };
    if (req.excludeFamily) headers["X-Rora-Exclude-Family"] = req.excludeFamily;

    const res = await this.request("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: req.prompt }] }),
      signal: req.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      throw new GatewayHttpError(`chat refused redirect (${res.status})`, res.status);
    }
    if (res.status === 409) {
      // Generation drift: force a new preflight before any further spend.
      this.preflightResult = null;
      throw new GatewayGenerationConflictError("gateway generation changed; preflight again");
    }
    if (!res.ok) {
      throw new GatewayHttpError(`chat failed (${res.status})`, res.status);
    }
    const body = (await res.json()) as {
      id?: unknown;
      choices?: Array<{ message?: { content?: unknown } }>;
      usage?: { microusd?: unknown };
    };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new GatewayHttpError("chat response missing content", res.status);
    }
    const microusd = typeof body.usage?.microusd === "number" ? body.usage.microusd : 0;
    return {
      opId: typeof body.id === "string" ? body.id : req.opId,
      content,
      usage: { microusd },
    };
  }

  /** Op status for post-crash recovery; null when unknown or expired. */
  async getOp(opId: string): Promise<{ opId: string; state: OpStatus } | null> {
    const res = await this.request(`/v1/ops/${encodeURIComponent(opId)}`, { method: "GET" });
    if (res.status === 404) return null;
    if (!res.ok) throw new GatewayHttpError(`getOp failed (${res.status})`, res.status);
    const body = (await res.json()) as { opId?: unknown; status?: unknown };
    if (body?.opId !== opId) return null;
    const { status } = body;
    if (status !== "in_flight" && status !== "done" && status !== "failed") return null;
    return { opId, state: status };
  }
}
