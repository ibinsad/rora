import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createApp, startRuntime } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";
import { GpuGuard } from "../src/core/3-router/gpu-guard";
import { T1ConcurrencyGuard } from "../src/core/3-router/t1-concurrency";

const env = {
  RORA_T1_QUEUE_ENABLED: "false",
  RORA_INFERENCE_METRICS: "true",
  RORA_AUTH_REQUIRED: "false", SEMANTIC_ROUTER_URL: "", RORA_CLOUD_FALLBACK: "false",
  OLLAMA_URL: "http://127.0.0.1:12301", RORA_CLOUD_FALLBACK_ORDER: "openai",
  OPENAI_BASE_URL: "http://127.0.0.1:12302", OPENAI_MODEL: "mock:free", OPENAI_API_KEY: "test-only",
};
const saved = new Map<string, string | undefined>();
beforeEach(() => {
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const frame = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n';
const done = 'data: [DONE]\n\n';
const chat = '/v1/chat/completions';
const messages = '/v1/messages';

function fixture(limit = 1, leaseTtlMs?: number) {
  const gpuGuard = new GpuGuard({}, async () => "");
  const t1 = new T1ConcurrencyGuard({ maxConcurrentT1: 4, leaseTtlMs });
  const snapshot = gpuGuard.getSnapshot();
  gpuGuard.getSnapshot = () => ({ ...snapshot, state: "IDLE", effectiveState: "IDLE", isStale: false });
  const app = createApp({ ollama: ollamaEngine, gpuGuard, t1Guard: t1, maxInFlightTotal: limit,
    maxPreTtftBytes: 96, streamIdleTimeoutMs: 30, preTtftTimeoutMs: 50 });
  const post = (signal?: AbortSignal, path = chat, stream = true) => app.request(path, {
    method: "POST", headers: { "content-type": "application/json" }, signal,
    body: JSON.stringify({ model: "rora-worker", stream, max_tokens: 32, messages: [{ role: "user", content: "hi" }] }),
  });
  const idle = () => {
    expect(t1.inFlight()).toBe(0);
    expect(app.inFlightTotal()).toBe(0);
  };
  return { app, t1, post, idle };
}

function source(...chunks: (string | null)[]) {
  const stats = { pulls: 0, cancels: 0, signal: undefined as AbortSignal | undefined };
  function respond(signal?: AbortSignal | null) {
    stats.signal = signal ?? undefined;
    return new Response(new ReadableStream<Uint8Array>({
      pull(ctrl) {
        const chunk = chunks[stats.pulls++];
        if (chunk === null) ctrl.close();
        else if (chunk !== undefined) ctrl.enqueue(new TextEncoder().encode(chunk));
      },
      cancel() { stats.cancels++; },
    }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
  }
  return { stats, respond };
}

for (const fallback of [false, true]) {
  test(`pre-TTFT limit cancels upstream, fallback=${fallback}`, async () => {
    const { post, idle, t1, app } = fixture();
    process.env.RORA_CLOUD_FALLBACK = String(fallback);
    const first = source(":" + "x".repeat(55), "x".repeat(42) + "\n\n" + frame);
    const slots: number[] = [];
    const admissions: number[] = [];
    using fetch = spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      admissions.push(app.inFlightTotal());
      slots.push(t1.inFlight());
      return slots.length === 1 ? first.respond(init?.signal) : new Response(frame + done);
    });
    const r = await post();
    expect(first.stats.signal?.aborted).toBe(true);
    expect(first.stats.cancels).toBe(1);
    expect(slots).toEqual(fallback ? [1, 0] : [1]);
    expect(admissions).toEqual(fallback ? [1, 1] : [1]);
    if (fallback) {
      expect(r.status).toBe(200);
      expect(await r.text()).toBe(frame + done);
    } else {
      expect(r.status).toBe(503);
      expect((await r.json()).error.code).toBe("upstream_error");
    }
    idle();
  });
}

test("coalesced tokens after TTFT do not count toward the prefix limit", async () => {
  const { post, idle } = fixture();
  const wire = frame.repeat(4) + done;
  using fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(wire));
  const r = await post();
  expect(r.status).toBe(200);
  expect(await r.text()).toBe(wire);
  idle();
});

test("idle upstream after commit fails without failover", async () => {
  const { post, idle } = fixture();
  process.env.RORA_CLOUD_FALLBACK = "true";
  const up = source(frame);
  using fetch = spyOn(globalThis, "fetch").mockImplementation(async (_, init) => up.respond(init?.signal));
  const reader = (await post()).body!.getReader();
  expect((await reader.read()).done).toBe(false);
  const next = reader.read().then(() => "eof", e => String(e));
  await Bun.sleep(50);
  expect(up.stats.signal?.aborted).toBe(true);
  expect(await next).toContain("stream_idle_timeout");
  expect(fetch).toHaveBeenCalledTimes(1);
  idle();
});

for (const abort of [true, false]) {
  test(`slow reader does not prefetch; immediate cleanup on ${abort ? "abort" : "cancel"}`, async () => {
    const { post, idle, t1, app } = fixture();
    const gauges = async () => (await (await app.request("/v1/telemetry")).json()).lifecycle;
    const client = new AbortController();
    const up = source(frame, frame, done);
    using fetch = spyOn(globalThis, "fetch").mockImplementation(async (_, init) => up.respond(init?.signal));
    const reader = (await post(client.signal)).body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await Bun.sleep(45);
    expect(up.stats.pulls).toBe(1);
    expect(t1.inFlight()).toBe(1);
    expect(await gauges()).toMatchObject({ active_leases: 1, open_streams: 1 });
    expect((await gauges()).oldest_request_ms).toBeGreaterThan(0);
    if (abort) client.abort();
    else await reader.cancel();
    // Transport cancellation starts synchronously; accounting follows settlement.
    expect(up.stats.cancels).toBe(1);
    await Bun.sleep(0);
    expect(await gauges()).toMatchObject({ active_leases: 0, open_streams: 0, oldest_request_ms: 0 });
    expect(up.stats.signal?.aborted).toBe(true);
    expect(up.stats.cancels).toBe(1);
    expect(up.stats.pulls).toBe(1);
    idle();
  });
}

test("global admission precedes T1 and fetch; capacity is reusable", async () => {
  const { app, post, idle, t1 } = fixture(2);
  using acquire = spyOn(t1, "tryAcquire");
  using fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(frame + done));
  const a = await post(), b = await post();
  const busy = await post();
  expect(busy.status).toBe(503);
  expect(busy.headers.get("Retry-After")).toBe("1");
  expect((await busy.json()).error.code).toBe("server_overloaded");
  const delegated = await post(undefined, messages);
  expect(delegated.status).toBe(503);
  expect(delegated.headers.get("Retry-After")).toBe("1");
  expect((await delegated.json()).error.code).toBe("server_overloaded");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(acquire).toHaveBeenCalledTimes(2);
  expect(app.inFlightTotal()).toBe(2);
  await a.body!.cancel();
  await b.text();
  idle();
  const next = await post();
  expect(next.status).toBe(200);
  await next.text();
  idle();
});

for (const stream of [false, true]) {
  test(`messages delegates once and releases its slot, stream=${stream}`, async () => {
    const { post, idle } = fixture();
    using fetch = spyOn(globalThis, "fetch").mockImplementation(async () => stream ? new Response(frame + done) :
      Response.json({ id: "mock", model: "mock", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    const r = await post(undefined, messages, stream);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("ok");
    expect(fetch).toHaveBeenCalledTimes(1);
    idle();
  });
}

test("watchdog aborts the upstream and fences T1 until delayed local cancellation settles", async () => {
  const { post, idle, t1 } = fixture(2, 45);
  let close!: () => void;
  const barrier = new Promise<void>(resolve => { close = resolve; });
  let upstream: AbortSignal | undefined;
  using fetch = spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    upstream = init?.signal ?? undefined;
    return new Response(new ReadableStream<Uint8Array>({
      start(ctrl) { ctrl.enqueue(new TextEncoder().encode(frame)); },
      cancel() { return barrier; },
    }));
  });
  const reader = (await post()).body!.getReader();
  await reader.read();
  try {
    await Bun.sleep(85);
    expect(upstream?.aborted).toBe(true);
    expect(t1.inFlight()).toBe(1);
    expect(t1.tryAcquire()).toBeNull();
    await expect(reader.read()).rejects.toThrow("lease_expired");
  } finally { close(); await reader.cancel().catch(() => {}); }
  await Bun.sleep(5);
  idle();
  t1.tryAcquire()!.release();
});

test("SSE startup rejects invalid units, range and non-integral limits", () => {
  const key = "RORA_SSE_MAX_EVENT_BYTES";
  saved.set(key, process.env[key]);
  for (const invalid of ["", "0", "-1", "1.5", "64KiB", "1e4", "262145"]) {
    process.env[key] = invalid;
    expect(() => createApp()).toThrow(key);
  }
});

for (const force of [false, true]) {
  test(`drain with returned stream, queued waiter and repeated signals; force=${force}`, async () => {
    process.env.RORA_T1_QUEUE_ENABLED = "true";
    const { app, t1, post, idle } = fixture(5);
    const up = source(frame, done, null);
    using fetch = spyOn(globalThis, "fetch").mockImplementation(async (_, init) => up.respond(init?.signal));
    const held = Array.from({ length: 3 }, () => t1.tryAcquire()!);
    let signals = 0;
    const runtime = startRuntime(app, { drainMs: force ? 15 : 1000, onSignal: () => signals++ });
    try {
      const reader = (await post()).body!.getReader();
      expect((await reader.read()).done).toBe(false);
      const waiting = post();
      await Bun.sleep(5);
      expect(t1.waiting()).toBe(1);
      process.emit("SIGTERM", "SIGTERM");
      process.emit("SIGINT", "SIGINT");
      const stopping = runtime.stop();
      expect(runtime.stop()).toBe(stopping);
      expect(signals).toBe(1);
      expect(t1.waiting()).toBe(0);
      expect((await waiting).status).toBe(503);
      expect((await app.request("/ready")).status).toBe(503);
      expect((await app.request("/health")).status).toBe(200);
      for (const path of [chat, messages, "/v1/responses", "/v1/execute"]) {
        const rejected = await post(undefined, path);
        expect(rejected.status).toBe(503);
        expect((await rejected.json()).error.code).toBe("server_draining");
      }
      for (const lease of held.splice(0)) lease.release();
      if (!force) {
        expect(app.inFlightTotal()).toBe(1);
        while (!(await reader.read()).done) { /* consume through DONE */ }
      }
      await stopping;
      if (force) {
        expect(up.stats.cancels).toBe(1);
        await expect(reader.read()).rejects.toThrow("server_shutdown");
      }
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(app.runtimeState()).toBe("STOPPED");
      idle();
    } finally {
      for (const lease of held) lease.release();
      await runtime.stop();
    }
  });
}

test("seed 93: 1000 streamed requests, four concurrent, no lost terminal events", async () => {
  const { app, post, idle } = fixture(4);
  let seed = 93;
  const counts = [0, 0, 0];
  const sources: ReturnType<typeof source>[] = [];
  using fetch = spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const up = source(frame, done, null);
    sources.push(up);
    return up.respond(init?.signal);
  });
  const snapshot = async () => (await app.request("/v1/telemetry")).json();
  const before = (await snapshot()).inferences;
  for (let wave = 0; wave < 250; wave++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const kind = Math.max(0, seed % 5 - 2);
    counts[kind] += 4;
    const clients = Array.from({ length: 4 }, () => new AbortController());
    const responses = await Promise.all(clients.map(client => post(client.signal)));
    expect(app.inFlightTotal()).toBe(4);
    await Promise.all(responses.map(async (response, i) => {
      expect(response.status).toBe(200);
      if (!kind) expect(await response.text()).toContain("[DONE]");
      else {
        const reader = response.body!.getReader();
        expect((await reader.read()).done).toBe(false);
        if (kind === 1) clients[i].abort();
        else await reader.cancel();
      }
    }));
    await Promise.resolve();
    for (const up of sources.splice(0)) {
      expect(up.stats.pulls).toBe(kind ? 1 : 3);
      expect(up.stats.cancels).toBe(kind ? 1 : 0);
    }
    idle();
  }
  expect(counts).toEqual([588, 236, 176]);
  expect(fetch).toHaveBeenCalledTimes(1000);
  const { lifecycle, inferences } = await snapshot();
  expect(lifecycle).toMatchObject({ active_leases: 0, waiting: 0, open_streams: 0, pending_reservations: 0,
    oldest_request_ms: 0, duplicate_finalizations: 0 });
  for (const [key, total] of Object.entries({ client_requests: 1000, upstream_attempts: 1000, accepted: 1000,
    completed: counts[0], cancelled: counts[1] + counts[2], failed: 0 })) {
    expect(inferences[key] - before[key]).toBe(total);
  }
}, 30000);
