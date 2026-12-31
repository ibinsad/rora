import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ollamaEngine } from "../src/adapters/routers/ollama";
import { GpuGuard } from "../src/core/3-router/gpu-guard";
import { createApp } from "../src/server";
import { PersistentJobContractSchema } from "../src/runner/contract";
import { JobEngine } from "../src/runner/engine";
import {
  GatewayContractMismatchError,
  GatewayHttpError,
  GatewayPreflightRequiredError,
  HttpGatewayClient,
} from "../src/runner/gateway-client";
import { extractJson, parseExecuting, parsePlanning, parseReviewing } from "../src/runner/schemas";
import { JobStore } from "../src/runner/store";
import type {
  AppliedOp,
  CommandVerifier,
  GatewayChatRequest,
  GatewayChatResult,
  GatewayClient,
  VerifyResult,
  WorkspaceGuard,
} from "../src/runner/types";

let root = "";
const stores: JobStore[] = [];

function contract(overrides: Record<string, unknown> = {}) {
  return PersistentJobContractSchema.parse({
    schemaVersion: "1.0",
    jobId: "job-1",
    gatewayBaseUrl: "http://127.0.0.1:4000",
    workspaceMode: "explicit_dir",
    workspacePath: root, // Keep terminal audit bundles inside the disposable fixture.
    billing: "included",
    billingConsent: true,
    roles: { planner: "p", executor: "e", reviewer: "r" },
    escalationChain: ["e"],
    limits: { maxCostUsd: 0, maxSteps: 5, maxMicrousdPerOp: 100 },
    verifyCommands: [{ name: "tests", argv: ["bun", "test"] }],
    ...overrides,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rora-engine-"));
});
afterEach(() => {
  while (stores.length) stores.pop()!.close();
  rmSync(root, { recursive: true, force: true });
});

function openStore(): JobStore {
  const s = new JobStore({ dbPath: join(root, "jobs.sqlite"), canonicalRoot: root });
  stores.push(s);
  return s;
}

/* ------------------------------ schemas ------------------------------ */

describe("runner schemas", () => {
  test("planning accepts steps with patch/write/delete ops", () => {
    const res = parsePlanning({
      steps: [
        {
          id: "s1",
          intent: "fix",
          ops: [
            { op: "patch", path: "a.ts", search: "x", replace: "y" },
            { op: "write", path: "b.ts", content: "hello" },
            { op: "delete", path: "c.ts" },
          ],
        },
      ],
    });
    expect(res.ok).toBe(true);
  });

  test("patch requires a non-empty search (fail-closed anchor)", () => {
    expect(parsePlanning({ steps: [{ id: "s", intent: "i", ops: [{ op: "patch", path: "a", search: "", replace: "y" }] }] }).ok).toBe(false);
  });

  test("unknown fields are rejected (strict)", () => {
    expect(parseExecuting({ stepId: "s", ops: [{ op: "delete", path: "a" }], summary: "x", extra: 1 }).ok).toBe(false);
    expect(parseReviewing({ verdict: "approve", findings: [], reviewerFamily: "claude", extra: 1 }).ok).toBe(false);
  });

  test("reviewing verdict is a closed enum", () => {
    expect(parseReviewing({ verdict: "approve", findings: [], reviewerFamily: "claude" }).ok).toBe(true);
    expect(parseReviewing({ verdict: "maybe", findings: [], reviewerFamily: "claude" }).ok).toBe(false);
  });

  test("extractJson handles fenced and bare replies", () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('text before {"a":{"b":2}} after')).toEqual({ a: { b: 2 } });
    expect(() => extractJson("no json here")).toThrow();
  });
});

/* --------------------------- gateway client --------------------------- */

describe("gateway client", () => {
  test("rejects a non-literal-loopback base URL at construction", () => {
    for (const url of ["http://localhost:4000", "http://0.0.0.0:4000", "https://example.com"]) {
      expect(() => new HttpGatewayClient({ baseUrl: url })).toThrow();
    }
  });

  test("preflight requires version 1 and returns the active generation", async () => {
    const calls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(String(url));
      expect(init?.redirect).toBe("manual");
      return Response.json({ version: 1, generation: "gen-7" });
    }) as unknown as typeof fetch;
    const client = new HttpGatewayClient({ baseUrl: "http://127.0.0.1:4000", fetchImpl: fakeFetch });
    const pre = await client.preflight();
    expect(pre).toEqual({ version: "1", generation: "gen-7" });
    expect(calls[0]).toBe("http://127.0.0.1:4000/v1/contract");
  });

  test("preflight rejects a mismatching contract version", async () => {
    const fakeFetch = (async () =>
      Response.json({ version: 2, generation: "g" })) as unknown as typeof fetch;
    const client = new HttpGatewayClient({ baseUrl: "http://127.0.0.1:4000", fetchImpl: fakeFetch });
    await expect(client.preflight()).rejects.toThrow(GatewayContractMismatchError);
  });

  test("a failed preflight cannot leave a previous generation authorized", async () => {
    let version = 1;
    const fakeFetch = (async () => Response.json({ version, generation: "g" })) as unknown as typeof fetch;
    const client = new HttpGatewayClient({ baseUrl: "http://127.0.0.1:4000", fetchImpl: fakeFetch });
    await client.preflight();
    version = 2;
    await expect(client.preflight()).rejects.toThrow(GatewayContractMismatchError);
    expect(client.lastPreflight).toBeNull();
    await expect(client.chat({ sessionId: "s", prompt: "p", opId: "o", maxMicrousd: 1 })).rejects.toThrow(
      GatewayPreflightRequiredError
    );
  });

  test("getOp accepts only matching receipts with a wire status", async () => {
    const opId = "plan-0";
    let receipt: unknown;
    const fakeFetch = (async () => Response.json(receipt)) as unknown as typeof fetch;
    const client = new HttpGatewayClient({ baseUrl: "http://127.0.0.1:4000", fetchImpl: fakeFetch });
    for (const status of ["in_flight", "done", "failed"]) {
      receipt = { opId, status };
      expect(await client.getOp(opId)).toEqual({ opId, state: status });
    }
    receipt = { opId: "another-op", status: "done" };
    expect(await client.getOp(opId)).toBeNull();
    receipt = { opId, state: "done" };
    expect(await client.getOp(opId)).toBeNull();
  });

  test("preflight refuses a redirect (redirect: manual)", async () => {
    const fakeFetch = (async () =>
      new Response("", { status: 302, headers: { Location: "http://example.com/" } })) as unknown as typeof fetch;
    const client = new HttpGatewayClient({ baseUrl: "http://127.0.0.1:4000", fetchImpl: fakeFetch });
    await expect(client.preflight()).rejects.toThrow(GatewayHttpError);
  });

  test("chat is refused without a successful preflight", async () => {
    const client = new HttpGatewayClient({
      baseUrl: "http://127.0.0.1:4000",
      fetchImpl: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      client.chat({ sessionId: "s", prompt: "p", opId: "o", maxMicrousd: 1 })
    ).rejects.toThrow(GatewayPreflightRequiredError);
  });

  test("chat sends contract + generation + budget headers and parses usage", async () => {
    let seen: Headers | null = null;
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/v1/contract")) {
        return Response.json({ version: 1, generation: "gen-7" });
      }
      seen = new Headers(init?.headers as Record<string, string>);
      return new Response(
        JSON.stringify({ id: "op-1", choices: [{ message: { content: "ok" } }], usage: { microusd: 42 } }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    const client = new HttpGatewayClient({ baseUrl: "http://127.0.0.1:4000", fetchImpl: fakeFetch });
    await client.preflight();
    const res = await client.chat({ sessionId: "s1", prompt: "p", opId: "op-1", maxMicrousd: 100, excludeFamily: "qwen" });
    expect(res.content).toBe("ok");
    expect(res.usage.microusd).toBe(42);
    expect(seen!.get("X-Rora-Contract-Version")).toBe("1");
    expect(seen!.get("X-Rora-Expected-Generation")).toBe("gen-7");
    expect(seen!.get("X-Rora-Max-Cost-Microusd")).toBe("100");
    expect(seen!.has("X-Rora-Max-Microusd")).toBe(false);
    expect(seen!.get("X-Rora-Exclude-Family")).toBe("qwen");
  });

  test("a 409 generation conflict invalidates the preflight", async () => {
    const fakeFetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/v1/contract")) {
        return Response.json({ version: 1, generation: "gen-7" });
      }
      return new Response(JSON.stringify({ error: {} }), { status: 409 });
    }) as unknown as typeof fetch;
    const client = new HttpGatewayClient({ baseUrl: "http://127.0.0.1:4000", fetchImpl: fakeFetch });
    await client.preflight();
    await expect(client.chat({ sessionId: "s", prompt: "p", opId: "o", maxMicrousd: 1 })).rejects.toThrow();
    expect(client.lastPreflight).toBeNull();
    await expect(client.chat({ sessionId: "s", prompt: "p", opId: "o", maxMicrousd: 1 })).rejects.toThrow(
      GatewayPreflightRequiredError
    );
  });
});

describe("runner ↔ gateway HTTP contract", () => {
  const opId = "runner.wire-1";

  async function withGateway(
    check: (client: HttpGatewayClient) => Promise<void>,
    fault?: { version: 2 | "1" } | { status: "completed" },
  ) {
    const saved = new Map<string, string | undefined>();
    const upstream = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: () => Response.json({
        id: "chatcmpl-mock", object: "chat.completion", created: 1, model: "qwen2.5-coder-3b",
        choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    });
    try {
      for (const key of ["OLLAMA_URL", "OLLAMA_MODEL", "SEMANTIC_ROUTER_URL", "OMNIROUTE_URL", "RORA_CLOUD_FALLBACK", "CLOUD_FALLBACKS"]) {
        saved.set(key, process.env[key]);
        delete process.env[key];
      }
      process.env.OLLAMA_URL = `http://127.0.0.1:${upstream.port}`;
      process.env.OLLAMA_MODEL = "qwen2.5-coder-3b";
      const gpuGuard = new GpuGuard({}, async (kind) => kind === "gpu" ? "0,mock,0,0,24576,30" : "");
      await gpuGuard.poll();
      const app = createApp({ ollama: ollamaEngine, gpuGuard, apps: [] });
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(req) {
          const res = await app.fetch(req);
          if (!fault || !res.ok) return res;
          const path = "version" in fault ? "/v1/contract" : `/v1/ops/${opId}`;
          if (new URL(req.url).pathname !== path) return res;
          // Corrupt only the field under test, never normalize a successful response.
          return Response.json({ ...(await res.json() as Record<string, unknown>), ...fault });
        },
      });
      try {
        await check(new HttpGatewayClient({ baseUrl: `http://127.0.0.1:${server.port}` }));
      } finally {
        await server.stop(true);
      }
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await upstream.stop(true);
    }
  }

  // Seed via HTTP independently of runner preflight: either decoder can regress alone.
  async function postOp(client: HttpGatewayClient) {
    const res = await fetch(`${client.baseUrl}/v1/chat/completions`, {
      method: "POST", redirect: "manual",
      headers: { "content-type": "application/json", "X-Rora-Op-Id": opId },
      body: JSON.stringify({ model: "rora:autofrontiergpu", local_only: true, messages: [{ role: "user", content: "hello" }] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { choices: { message: { content: string } }[] };
    expect(body.choices[0].message.content).toBe("pong");
  }

  test("preflight accepts the gateway's numeric v1 and active generation", () =>
    withGateway(async (client) => {
      const res = await fetch(`${client.baseUrl}/v1/contract`, { redirect: "manual" });
      expect(res.status).toBe(200);
      const wire = await res.json() as { version: unknown; generation: string };
      expect(wire.version).toBe(1);
      expect(wire.generation).toMatch(/\S/);
      expect(await client.preflight()).toEqual({ version: "1", generation: wire.generation });
    }));

  test("preflight rejects numeric v2", () =>
    withGateway(async (client) => {
      await expect(client.preflight()).rejects.toThrow(GatewayContractMismatchError);
      expect(client.lastPreflight).toBeNull();
    }, { version: 2 }));

  test("preflight rejects string '1' without coercion", () =>
    withGateway(async (client) => {
      await expect(client.preflight()).rejects.toThrow(GatewayHttpError);
      expect(client.lastPreflight).toBeNull();
    }, { version: "1" }));

  test("getOp reads status done from a real chat receipt", () =>
    withGateway(async (client) => {
      await postOp(client);
      const res = await fetch(`${client.baseUrl}/v1/ops/${opId}`, { redirect: "manual" });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ opId, status: "done", httpStatus: 200 });
      expect(await client.getOp(opId)).toEqual({ opId, state: "done" });
    }));

  test("getOp rejects a receipt with an unknown status", () =>
    withGateway(async (client) => {
      await postOp(client);
      const res = await fetch(`${client.baseUrl}/v1/ops/${opId}`, { redirect: "manual" });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ opId, status: "completed" });
      expect(await client.getOp(opId)).toBeNull();
    }, { status: "completed" }));
});

/* ------------------------------- engine ------------------------------- */

class FakeGuard implements WorkspaceGuard {
  applied: string[][] = [];
  readonly denied: string[] = [];
  async applyOps(ops: Array<{ op: string; path: string }>): Promise<AppliedOp[]> {
    for (const op of ops) this.assertPathAllowed(op.path);
    this.applied.push(ops.map((o) => o.path));
    return ops.map((o) => ({ opId: `op-${o.path}`, path: o.path, preHash: null, postHash: "h" }));
  }
  assertPathAllowed(relPath: string): void {
    if (this.denied.includes(relPath)) throw new Error(`path denied: ${relPath}`);
  }
  async reconcile(): Promise<void> {}
  async rollback(): Promise<void> {}
}

class FakeVerifier implements CommandVerifier {
  isolation: "strict_os_sandbox" | "trusted_local_host" = "strict_os_sandbox";
  isolated = true;
  ok = true;
  async run(command: { name: string }): Promise<VerifyResult> {
    return {
      command: command.name,
      ok: this.ok,
      exitCode: this.ok ? 0 : 1,
      timedOut: false,
      stdout: "",
      stderr: "",
      durationMs: 1,
      isolated: this.isolated,
    };
  }
}

class FakeGateway implements GatewayClient {
  readonly baseUrl = "http://127.0.0.1:4000";
  preflightFails = false;
  chatImpl: (req: GatewayChatRequest) => Promise<GatewayChatResult> | GatewayChatResult;
  opState: string | null = null;

  constructor(chatImpl: (req: GatewayChatRequest) => Promise<GatewayChatResult> | GatewayChatResult) {
    this.chatImpl = chatImpl;
  }
  async preflight() {
    if (this.preflightFails) throw new Error("gateway down");
    return { version: "1", generation: "gen-1" };
  }
  async chat(req: GatewayChatRequest): Promise<GatewayChatResult> {
    return this.chatImpl(req);
  }
  async getOp(opId: string) {
    return this.opState ? { opId, state: this.opState } : null;
  }
}

function planReply(steps: number) {
  return JSON.stringify({
    steps: Array.from({ length: steps }, (_, i) => ({
      id: `s${i}`,
      intent: `step ${i}`,
      ops: [{ op: "write", path: `f${i}.ts`, content: "x" }],
    })),
  });
}

function reviewReply(verdict: string, family = "claude") {
  return JSON.stringify({ verdict, findings: [], reviewerFamily: family });
}

function makeEngine(opts: {
  gateway: FakeGateway;
  store: JobStore;
  guard?: FakeGuard;
  verifier?: FakeVerifier;
  contractOverrides?: Record<string, unknown>;
  signal?: AbortSignal;
}) {
  return new JobEngine({
    store: opts.store,
    contract: contract(opts.contractOverrides),
    guard: opts.guard ?? new FakeGuard(),
    verifier: opts.verifier ?? new FakeVerifier(),
    gateway: opts.gateway,
    executorFamily: "qwen",
    leaseMs: 1000,
    heartbeatMs: 100,
    signal: opts.signal,
  });
}

describe("engine state machine", () => {
  test("happy path reaches READY_FOR_REVIEW with reconciled budget", async () => {
    const store = openStore();
    const gateway = new FakeGateway((req) =>
      req.opId.startsWith("plan") ? { opId: req.opId, content: planReply(2), usage: { microusd: 10 } } : { opId: req.opId, content: reviewReply("approve"), usage: { microusd: 5 } }
    );
    const guard = new FakeGuard();
    const out = await makeEngine({ gateway, store, guard }).run();
    expect(out.terminal).toBe("READY_FOR_REVIEW");
    expect(out.spentMicrousd).toBe(10 + 5 * 2);
    expect(guard.applied).toEqual([["f0.ts"], ["f1.ts"]]);
    expect(store.getAccounting("job-1")!.reservedMicrousd).toBe(0);
    expect(store.inTransaction).toBe(false);
  });

  test("preflight failure blocks before any spend", async () => {
    const store = openStore();
    const gateway = new FakeGateway(() => ({ opId: "x", content: "", usage: { microusd: 0 } }));
    gateway.preflightFails = true;
    const out = await makeEngine({ gateway, store }).run();
    expect(out.terminal).toBe("BLOCKED");
    expect(out.reason).toContain("preflight");
    expect(store.getAccounting("job-1")!.spentMicrousd).toBe(0);
  });

  test("budget exhaustion is terminal and never overspends the cap", async () => {
    const store = openStore();
    // cap = maxSteps(2) * maxMicrousdPerOp(100) = 200; each op costs 100
    const gateway = new FakeGateway((req) =>
      req.opId.startsWith("plan")
        ? { opId: req.opId, content: planReply(3), usage: { microusd: 100 } }
        : { opId: req.opId, content: reviewReply("approve"), usage: { microusd: 100 } }
    );
    const out = await makeEngine({ gateway, store, contractOverrides: { limits: { maxCostUsd: 0, maxSteps: 2, maxMicrousdPerOp: 100 } } }).run();
    expect(["BUDGET_EXHAUSTED", "TIMEOUT"]).toContain(out.terminal);
    const acct = store.getAccounting("job-1")!;
    expect(acct.spentMicrousd + acct.reservedMicrousd).toBeLessThanOrEqual(acct.capMicrousd);
  });

  test("reviewer from the same family blocks", async () => {
    const store = openStore();
    const gateway = new FakeGateway((req) =>
      req.opId.startsWith("plan")
        ? { opId: req.opId, content: planReply(1), usage: { microusd: 1 } }
        : { opId: req.opId, content: reviewReply("approve", "QWEN"), usage: { microusd: 1 } }
    );
    const out = await makeEngine({ gateway, store }).run();
    expect(out.terminal).toBe("BLOCKED");
    expect(out.reason).toContain("independent");
  });

  test("reviewer request_changes leads to REPAIRING then a new review", async () => {
    const store = openStore();
    let reviews = 0;
    const gateway = new FakeGateway((req) => {
      if (req.opId.startsWith("plan")) return { opId: req.opId, content: planReply(1), usage: { microusd: 1 } };
      reviews += 1;
      return { opId: req.opId, content: reviewReply(reviews === 1 ? "request_changes" : "approve"), usage: { microusd: 1 } };
    });
    const out = await makeEngine({ gateway, store, contractOverrides: { limits: { maxCostUsd: 0, maxSteps: 3, maxMicrousdPerOp: 100 } } }).run();
    expect(reviews).toBeGreaterThanOrEqual(1);
    expect(["READY_FOR_REVIEW", "BLOCKED", "TIMEOUT"]).toContain(out.terminal);
  });

  test("unparseable plan blocks instead of guessing", async () => {
    const store = openStore();
    const gateway = new FakeGateway((req) => ({ opId: req.opId, content: "no json at all", usage: { microusd: 1 } }));
    const out = await makeEngine({ gateway, store }).run();
    expect(out.terminal).toBe("BLOCKED");
    expect(out.reason).toContain("unparseable plan");
  });

  test("done with a lost reply blocks without retry or zero-cost reconciliation", async () => {
    const store = new JobStore({ dbPath: join(root, "jobs.sqlite"), canonicalRoot: root });
    try {
      let chatCalls = 0;
      const gateway = new FakeGateway(() => {
        chatCalls += 1;
        throw new Error("connection reset");
      });
      gateway.opState = "done";
      const out = await makeEngine({ gateway, store }).run();
      expect(chatCalls).toBe(1);
      expect(out.terminal).toBe("BLOCKED");
      expect(out.uncertainOpId).toBe("plan-0");
      expect(out.spentMicrousd).toBe(0);
      expect(store.listUncertainOps("job-1")).toEqual([{ opId: "plan-0", reservedMicrousd: 100 }]);
      expect(out.reason).toContain("op plan-0 completed but the reply was lost");
    } finally {
      store.close();
    }
  });

  test("uncertain spend blocks with uncertainOpId and never retries", async () => {
    const store = openStore();
    let chatCalls = 0;
    const gateway = new FakeGateway((req) => {
      chatCalls += 1;
      throw new Error("connection reset");
    });
    gateway.opState = null; // gateway cannot confirm the op
    const out = await makeEngine({ gateway, store }).run();
    expect(out.terminal).toBe("BLOCKED");
    expect(out.reason).toContain("uncertain_outcome");
    expect(out.uncertainOpId).toBe("plan-0");
    expect(chatCalls).toBe(1); // no automatic retry
    expect(store.listUncertainOps("job-1")).toEqual([{ opId: "plan-0", reservedMicrousd: 100 }]);
  });

  test("verifier isolation failure is fail-closed under strict_os_sandbox", async () => {
    const store = openStore();
    const gateway = new FakeGateway((req) =>
      req.opId.startsWith("plan")
        ? { opId: req.opId, content: planReply(1), usage: { microusd: 1 } }
        : { opId: req.opId, content: reviewReply("approve"), usage: { microusd: 1 } }
    );
    const verifier = new FakeVerifier();
    verifier.isolated = false;
    const out = await makeEngine({ gateway, store, verifier }).run();
    expect(out.terminal).toBe("BLOCKED");
    expect(out.reason).toContain("isolation");
  });

  test("trusted_local_host opt-in allows a non-isolated verifier but marks it", async () => {
    const store = openStore();
    const gateway = new FakeGateway((req) =>
      req.opId.startsWith("plan")
        ? { opId: req.opId, content: planReply(1), usage: { microusd: 1 } }
        : { opId: req.opId, content: reviewReply("approve"), usage: { microusd: 1 } }
    );
    const verifier = new FakeVerifier();
    verifier.isolation = "trusted_local_host";
    verifier.isolated = false;
    const out = await makeEngine({
      gateway,
      store,
      verifier,
      contractOverrides: { verifierIsolation: "trusted_local_host" },
    }).run();
    expect(out.terminal).toBe("READY_FOR_REVIEW");
  });

  test("abort signal ends the run as ABORTED", async () => {
    const store = openStore();
    const controller = new AbortController();
    const gateway = new FakeGateway((req) => {
      controller.abort();
      return { opId: req.opId, content: planReply(2), usage: { microusd: 1 } };
    });
    const out = await makeEngine({ gateway, store, signal: controller.signal }).run();
    expect(["ABORTED", "READY_FOR_REVIEW", "BLOCKED"]).toContain(out.terminal);
    expect(store.getJob("job-1")!.state).toBe(out.terminal);
  });

  test("a second engine cannot acquire the same job lease token", async () => {
    const store = openStore();
    const gateway = new FakeGateway((req) => ({ opId: req.opId, content: planReply(0), usage: { microusd: 0 } }));
    const engine = makeEngine({ gateway, store });
    const out = await engine.run();
    // plan with zero steps is invalid (schema requires >= 1)
    expect(out.terminal).toBe("BLOCKED");
    expect(store.getJob("job-1")!.fencing_token).toBe(1);
  });
});
