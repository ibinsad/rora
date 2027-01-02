import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server";
import { Pacer } from "../src/core/3-router/pacer";
import { ConfigSnapshotStore } from "../src/core/3-router/config-snapshot";
import { defaultRoutingConfig } from "../src/core/3-router/model-inventory";
import { idleGpu } from "./idle-gpu";

const WINDOW = 300;

/** Gateway in front of a mock provider that answers 429 beyond `limit` calls per window. */
async function gateway(limit: number, run: (g: {
  post: (opts?: { stream?: boolean; headers?: Record<string, string>; signal?: AbortSignal; extra?: Record<string, unknown> }) => Promise<{ status: number; body: string; retryAfter: string | null }>;
  app: ReturnType<typeof createApp>;
  hits: number[];
  save: (pacing: unknown) => Promise<void>;
  telemetry: () => Promise<any>;
}) => Promise<void>) {
  const saved = { ...process.env };
  const hits: number[] = [];
  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const now = performance.now();
    if (hits.filter(at => now - at < WINDOW - 20).length >= limit) return new Response("{}", { status: 429 });
    hits.push(now);
    const body = await req.json() as { stream?: boolean };
    if (body.stream) return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
    return Response.json({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 20 } });
  } });
  const dir = mkdtempSync(join(tmpdir(), "pace-"));
  const routingPath = join(dir, "routing.yaml");
  const write = (pacing: unknown) => writeFileSync(routingPath, JSON.stringify({ ...defaultRoutingConfig(), pacing }));
  try {
    Object.assign(process.env, { OLLAMA_URL: `http://127.0.0.1:${mock.port}`, OLLAMA_MODEL: "mock", SEMANTIC_ROUTER_URL: "",
      RORA_CLOUD_FALLBACK: "false", RORA_INFERENCE_METRICS: "true", RORA_QUOTA_GUARD_ENABLED: "true", RORA_QUOTA_DB: ":memory:",
      RORA_QUOTA_DAILY_MICROUSD: "1000", RORA_QUOTA_WEEKLY_MICROUSD: "1000", RORA_QUOTA_REQUEST_MICROUSD: "1" });
    write(undefined);
    const app = createApp({ gpuGuard: idleGpu(), configSnapshotStore: new ConfigSnapshotStore({ routingPath, profilesPath: null }) });
    let n = 0;
    try {
      await run({
        app, hits,
        save: async pacing => { write(pacing); await app.request("/v1/contract"); },
        telemetry: async () => (await app.request("/v1/telemetry")).json(),
        post: async (opts = {}) => {
          // Unique content per request, so the response cache never answers.
          const res = await app.request("/v1/chat/completions", { method: "POST", signal: opts.signal,
            headers: { "content-type": "application/json", ...opts.headers },
            body: JSON.stringify({ model: "mock", stream: opts.stream ?? false, max_tokens: 10, messages: [{ role: "user", content: `case ${++n}` }], ...opts.extra }) });
          return { status: res.status, body: await res.text(), retryAfter: res.headers.get("retry-after") };
        },
      });
    } finally { app.closeQuota(); }
  } finally {
    mock.stop(true);
    rmSync(dir, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

const pacing = (limit: Record<string, number>, extra: Record<string, number> = {}) => ({ window_ms: WINDOW, max_wait_ms: 5000, limits: { ollama: limit }, ...extra });

test("a burst is staggered by RPM pacing and never reaches the provider limit", async () => {
  await gateway(2, async ({ post, save, hits }) => {
    // Control: without pacing the same burst is throttled upstream.
    const raw = await Promise.all(Array.from({ length: 6 }, () => post()));
    expect(raw.filter(r => r.status === 429).length).toBe(4);
    await Bun.sleep(WINDOW);
    hits.length = 0;
    await save(pacing({ rpm: 2 }));
    for (const stream of [false, true]) {
      const paced = await Promise.all(Array.from({ length: 6 }, () => post({ stream })));
      expect(paced.map(r => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    }
    expect(hits.length).toBe(12);
    for (let i = 2; i < hits.length; i++) expect(hits[i]! - hits[i - 2]!).toBeGreaterThanOrEqual(WINDOW - 20);
  });
});

test("TPM pacing delays on estimated tokens and rejects a request that can never fit", async () => {
  await gateway(100, async ({ post, save, hits, telemetry }) => {
    await save(pacing({ tpm: 30 }));
    // Each request reserves ~12 tokens and reconciles to the reported 20.
    expect((await post()).status).toBe(200);
    const started = performance.now();
    expect((await post()).status).toBe(200);
    expect(performance.now() - started).toBeGreaterThanOrEqual(WINDOW - 30);
    const before = hits.length;
    const huge = await post({ extra: { max_tokens: 500 } });
    expect(huge.status).toBe(400);
    expect(huge.body).toContain("pacing_request_too_large");
    expect(hits.length).toBe(before);
    expect((await telemetry()).quota.dailyUsed ?? 2).toBe(2);
  });
});

test("disabled or under-limit pacing adds no delay and hot reload turns it off", async () => {
  await gateway(100, async ({ post, save }) => {
    for (const config of [undefined, pacing({ rpm: 50, tpm: 100000 }), { window_ms: WINDOW, limits: { other: { rpm: 1 } } }]) {
      await save(config);
      const started = performance.now();
      for (let i = 0; i < 4; i++) expect((await post()).status).toBe(200);
      expect(performance.now() - started).toBeLessThan(WINDOW);
    }
    await save(pacing({ rpm: 1 }));
    await post();
    await save(undefined);
    const started = performance.now();
    expect((await post()).status).toBe(200);
    expect(performance.now() - started).toBeLessThan(WINDOW / 2);
  });
});

test("abort, reject policy and peek never consume a pacing slot, quota or dispatch", async () => {
  await gateway(100, async ({ post, save, hits, telemetry, app }) => {
    await save(pacing({ rpm: 1 }));
    expect((await post()).status).toBe(200);
    const quota = JSON.stringify((await telemetry()).quota);

    const rejected = await post({ headers: { "x-rora-overflow-policy": "reject" } });
    expect(rejected.status).toBe(429);
    expect(rejected.body).toContain("pacing_rejected");
    expect(Number(rejected.retryAfter)).toBeGreaterThanOrEqual(1);

    const abort = new AbortController();
    const waiting = post({ signal: abort.signal });
    await Bun.sleep(40);
    abort.abort();
    expect((await waiting).status).toBe(499);

    const peek = await app.request("/v1/plan?peek=true", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "hi" }) });
    expect(peek.status).toBe(200);

    expect(hits.length).toBe(1);
    const after = await telemetry();
    expect(JSON.stringify(after.quota)).toBe(quota);
    expect(after.lifecycle).toMatchObject({ pending_reservations: 0, open_streams: 0, waiting: 0, active_leases: 0 });

    // Only the first dispatch occupies the window: the next one waits for that alone.
    const started = performance.now();
    expect((await post()).status).toBe(200);
    expect(performance.now() - started).toBeLessThan(WINDOW);
  });
});

test("a wait beyond max_wait_ms fails deterministically without dispatch", async () => {
  await gateway(100, async ({ post, save, hits }) => {
    await save(pacing({ rpm: 1 }, { max_wait_ms: 20 }));
    expect((await post()).status).toBe(200);
    const late = await post();
    expect(late.status).toBe(429);
    expect(late.body).toContain("pacing_timeout");
    expect(hits.length).toBe(1);
  });
});

test("pacer queue is FIFO and releases capacity of cancelled tickets", async () => {
  const pacer = new Pacer();
  const limit = { rpm: 1 };
  const first = await pacer.acquire("k", 1, limit, 60_000, 0);
  if (typeof first === "string") throw new Error(first);
  expect(await pacer.acquire("k", 1, limit, 60_000, 0)).toBe("rejected");
  const order: number[] = [];
  const waiters = [1, 2].map(i => pacer.acquire("k", 1, limit, 60_000, 1000).then(t => { order.push(i); return t; }));
  first.release();
  const second = await waiters[0]!;
  if (typeof second === "string") throw new Error(second);
  second.release();
  await waiters[1];
  expect(order).toEqual([1, 2]);
});
