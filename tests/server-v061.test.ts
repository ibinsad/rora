// v0.6.1 targeted tests: G9 passThrough hardening, in-memory 429 cooldown
// (Retry-After) and local_only cooldown guarantees. Zero GPU, fetch mocked,
// deterministic via an injected monotonic clock (no sleeps).
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";
import { GpuGuard } from "../src/core/3-router/gpu-guard";
import { parseRetryAfterMs, RateLimitCooldown } from "../src/core/0-gateway/rate-limit-cooldown";

const env = {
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
const sse = { "content-type": "text/event-stream" };
const chat = "/v1/chat/completions";
const localUrl = "http://127.0.0.1:12301";
const cloudUrl = "http://127.0.0.1:12302";
const body = { model: "rora-free", stream: true, messages: [{ role: "user", content: "hi" }] };
const post = (app: ReturnType<typeof createApp>, extra: Record<string, unknown> = {}) =>
  app.request(chat, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, ...extra }) });

test("G9: cloud-only multi-attempt chain validates the pre-TTFT prefix and fails over intact", async () => {
  // Non-free cloud model => attempts = [T2 local, T3 cloud], no guards injected.
  process.env.RORA_CLOUD_FALLBACK = "true";
  process.env.OPENAI_MODEL = "mock-prod";
  const calls: string[] = [];
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith(localUrl)) {
      // attempt 1 fails pre-TTFT: readSsePrefix must reject this before commit.
      return new Response('data: {"error":{"message":"quota exhausted"}}\n\n', { headers: sse });
    }
    return new Response(frame + done, { headers: sse });
  });
  const app = createApp({ ollama: ollamaEngine });
  const r = await post(app);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toContain("text/event-stream");
  const text = await r.text();
  expect(text).toContain('"ok"');
  expect(text).toContain("[DONE]");
  expect(calls.filter((u) => u.startsWith(localUrl)).length).toBe(1);
  expect(calls.filter((u) => u.startsWith(cloudUrl)).length).toBe(1);
  expect(app.inFlightTotal()).toBe(0);
  upstream.mockRestore();
});

test("G9: legacy single-attempt keeps passThrough — 200 headers arrive without any first chunk", async () => {
  // RORA_CLOUD_FALLBACK stays "false" => attempts.length === 1 => passThrough.
  // Upstream never emits a chunk: if the prefix were validated (passThrough
  // false), readSsePrefix would await forever and this test would time out.
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async () => {
    return new Response(new ReadableStream<Uint8Array>({ pull() {} }, { highWaterMark: 0 }), { headers: sse });
  });
  const app = createApp({ ollama: ollamaEngine });
  const r = await post(app);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toContain("text/event-stream");
  expect(upstream).toHaveBeenCalledTimes(1);
  await r.body?.cancel();
  upstream.mockRestore();
}, 2000);

test("429 cooldown: next request skips the cooled engine with zero fetch, breaker stays closed", async () => {
  process.env.RORA_CLOUD_FALLBACK = "true";
  process.env.OPENAI_MODEL = "mock-prod";
  let now = 0;
  const cooldown = new RateLimitCooldown({ nowFn: () => now });
  let localOk = false;
  const localCalls: string[] = [];
  const cloudCalls: string[] = [];
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith(localUrl)) {
      localCalls.push(url);
      if (localOk) return new Response(frame + done, { headers: sse });
      return new Response("rate limited", { status: 429, headers: { "Retry-After": "5" } });
    }
    cloudCalls.push(url);
    return new Response(frame + done, { headers: sse });
  });
  const app = createApp({ ollama: ollamaEngine, rateLimitCooldown: cooldown });

  // Request 1: local engine answers 429 + Retry-After: 5 -> cooldown recorded -> cloud serves.
  const r1 = await post(app);
  expect(r1.status).toBe(200);
  await r1.text();
  expect(localCalls.length).toBe(1);
  expect(cloudCalls.length).toBe(1);
  expect(cooldown.remainingMs("ollama")).toBe(5_000);

  // Request 2: engine 1 is skipped instantly (zero fetch on it), engine 2 serves.
  const r2 = await post(app);
  expect(r2.status).toBe(200);
  await r2.text();
  expect(localCalls.length).toBe(1);
  expect(cloudCalls.length).toBe(2);

  // 429 must not open the circuit (Blocco 6A) and all slots are back to zero.
  const admin = await app.request("/admin/status");
  const status = (await admin.json()) as { circuit_breakers: Array<{ name: string; state: string }> };
  expect(status.circuit_breakers.find((b) => b.name === "ollama")?.state).toBe("closed");
  expect(app.inFlightTotal()).toBe(0);

  // Advance the injected monotonic clock past the cooldown -> engine 1 eligible again.
  now = 5_001;
  expect(cooldown.remainingMs("ollama")).toBe(0);
  expect(cooldown.isCoolingDown("ollama")).toBe(false);
  localOk = true;
  const r3 = await post(app);
  expect(r3.status).toBe(200);
  await r3.text();
  expect(localCalls.length).toBe(2);
  upstream.mockRestore();
});

test("parseRetryAfterMs: integer seconds, clamping, fallback and HTTP-date", () => {
  expect(parseRetryAfterMs("5")).toBe(5_000);
  expect(parseRetryAfterMs("0")).toBe(1_000);
  expect(parseRetryAfterMs("99999")).toBe(60_000);
  expect(parseRetryAfterMs("nonsense")).toBe(5_000);
  expect(parseRetryAfterMs(null)).toBe(5_000);
  expect(parseRetryAfterMs("")).toBe(5_000);
  const now = Date.UTC(2026, 11, 28, 12, 0, 0);
  expect(parseRetryAfterMs(new Date(now + 4_000).toUTCString(), now)).toBe(4_000);
  expect(parseRetryAfterMs(new Date(now - 120_000).toUTCString(), now)).toBe(1_000);
  expect(parseRetryAfterMs(new Date(now + 999_000).toUTCString(), now)).toBe(60_000);
});

test("local_only: never falls back to cloud during an active 429 cooldown", async () => {
  process.env.RORA_CLOUD_FALLBACK = "true";
  const gpuGuard = new GpuGuard({});
  const snapshot = gpuGuard.getSnapshot();
  gpuGuard.getSnapshot = () => ({ ...snapshot, state: "IDLE", effectiveState: "IDLE", isStale: false });
  let now = 0;
  const cooldown = new RateLimitCooldown({ nowFn: () => now });
  const cloudCalls: string[] = [];
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith(cloudUrl)) {
      cloudCalls.push(url);
      return new Response(frame + done, { headers: sse });
    }
    return new Response("rate limited", { status: 429, headers: { "Retry-After": "5" } });
  });
  const app = createApp({ ollama: ollamaEngine, gpuGuard, rateLimitCooldown: cooldown });

  const r1 = await post(app, { local_only: true });
  expect(r1.status).toBe(429);
  expect(r1.headers.get("Retry-After")).toBe("5");
  expect(cooldown.isCoolingDown("ollama")).toBe(true);

  // Cooldown active: the single local attempt re-fetches (last-attempt contract)
  // but local_only never adds a cloud fallback attempt.
  const r2 = await post(app, { local_only: true });
  expect(r2.status).toBe(429);
  expect(cloudCalls.length).toBe(0);
  expect(app.inFlightTotal()).toBe(0);
  upstream.mockRestore();
});
