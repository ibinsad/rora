import { idleGpu } from "./idle-gpu";
// v0.6.2 targeted tests: startRuntime bootstrap (GPU guard lifecycle, signal
// listeners, idempotent stop), local_only wire marking (X-Rora-Privacy /
// X-Rora-Tier / X-Rora-Route-Reason coherence on 200/502/503), shared cache and
// telemetry bypass, /v1/messages parity, and a loopback live smoke against an
// offline backend.
//
// Zero GPU: every GpuGuard probe is an injected runner, every upstream fetch
// is a loopback mock (or a closed loopback port for the live smoke).
// classifyL0 never emits privacy="local_only" (body.local_only maps to
// "redact"), so the blocked-503 contract is exercised through the explicit
// deps.classify planner override injected into createApp().
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Server } from "bun";
import { classifyL0 } from "../src/core/2-planner/classifier";
import type { PlanRequest } from "../src/core/2-planner/classifier";
import { GpuGuard } from "../src/core/3-router/gpu-guard";
import { ollamaEngine } from "../src/adapters/routers/ollama";
import { TelemetryExporter } from "../src/adapters/observability/otel";
import { createApp, headerSafe, startRuntime } from "../src/server";
type App = ReturnType<typeof createApp>;

const localUrl = "http://127.0.0.1:12301";
const cloudUrl = "http://127.0.0.1:12302";
const sseFrame = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n';
const sseDone = "data: [DONE]\n\n";
const sseHeaders = { "content-type": "text/event-stream" };

const envKeys = ["RORA_AUTH_REQUIRED", "SEMANTIC_ROUTER_URL", "RORA_CLOUD_FALLBACK", "RORA_CLOUD_FALLBACK_ORDER", "OLLAMA_URL", "OPENAI_BASE_URL", "OPENAI_MODEL", "OPENAI_API_KEY"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of envKeys) savedEnv[k] = process.env[k];
  process.env.RORA_AUTH_REQUIRED = "false";
  process.env.SEMANTIC_ROUTER_URL = "";
  process.env.RORA_CLOUD_FALLBACK = "false";
  process.env.RORA_CLOUD_FALLBACK_ORDER = "openai";
  process.env.OLLAMA_URL = localUrl;
  process.env.OPENAI_BASE_URL = cloudUrl;
  process.env.OPENAI_MODEL = "mock:free";
  process.env.OPENAI_API_KEY = "test-only";
});

afterEach(() => {
  for (const k of envKeys) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function post(app: App, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<Response> {
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: "rora-free", stream: true, messages: [{ role: "user", content: "hi" }], ...extra }),
  });
}

// Planner override used by the blocked-503 tests: keeps the real L0 plan and
// forces the privacy mode the real classifier never emits on its own.
function localOnlyClassify(req: PlanRequest, s?: Parameters<typeof classifyL0>[1]) {
  return { ...classifyL0(req, s), privacy: "local_only" as const };
}

test("v0.6.2 headerSafe: arrows become ->, unknown non-ASCII becomes ?, control chars collapse", () => {
  expect(headerSafe("alias rora-free → T2")).toBe("alias rora-free -> T2");
  expect(headerSafe("privacy local_only + GPU stale → 503 local_only_gpu_stale")).toBe("privacy local_only + GPU stale -> 503 local_only_gpu_stale");
  expect(headerSafe("café")).toBe("caf?");
  expect(headerSafe("emoji 🎉 pair")).toBe("emoji ? pair");
  expect(headerSafe("bad\r\nheader")).toBe("bad header");
  expect(headerSafe("nul\u0000byte")).toBe("nul byte");
});

test("local_only (real classifier): preview and dispatch agree", async () => {
  const plan = classifyL0({ prompt: "hi", local_only: true });
  expect(plan.privacy).toBe("local_only");
  const gpuGuard = idleGpu();
  const telemetry = new TelemetryExporter();
  const record = spyOn(telemetry, "record");
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(sseFrame + sseDone, { headers: sseHeaders }));
  const app = createApp({ ollama: ollamaEngine, gpuGuard, telemetry });
  const r = await post(app, { local_only: true });
  expect(r.status).toBe(200);
  expect(r.headers.get("x-rora-privacy")).toBe("local_only");
  expect(r.headers.get("x-rora-tier")).toBe("T1");
  expect(r.headers.get("x-rora-cache")).toBe("BYPASS_PRIVACY");
  await r.text();
  expect(record).toHaveBeenCalledTimes(0);
  upstream.mockRestore();
});

test("v0.6.2 bootstrap: createApp() starts no polling; startRuntime() polls, installs signals, stop() is idempotent", async () => {
  const polls: number[] = [];
  const gpuGuard = new GpuGuard({ intervalMs: 5, ttlMs: 60_000 }, async () => {
    polls.push(1);
    return "";
  });
  const app = createApp({ ollama: ollamaEngine, gpuGuard });
  expect(app.gpuGuard).toBe(gpuGuard);
  await new Promise((r) => setTimeout(r, 25));
  expect(polls.length).toBe(0);
  const sigBefore = { i: process.listenerCount("SIGINT"), t: process.listenerCount("SIGTERM") };
  let signaled = 0;
  const handle = startRuntime(app, { onSignal: () => { signaled += 1; } });
  expect(process.listenerCount("SIGINT")).toBe(sigBefore.i + 1);
  expect(process.listenerCount("SIGTERM")).toBe(sigBefore.t + 1);
  await new Promise((r) => setTimeout(r, 30));
  expect(polls.length).toBeGreaterThan(0);
  process.emit("SIGINT", "SIGINT");
  expect(signaled).toBe(1);
  await handle.stop();
  expect(process.listenerCount("SIGINT")).toBe(sigBefore.i);
  expect(process.listenerCount("SIGTERM")).toBe(sigBefore.t);
  const afterStop = polls.length;
  await new Promise((r) => setTimeout(r, 25));
  expect(polls.length).toBe(afterStop);
  process.emit("SIGINT", "SIGINT");
  expect(signaled).toBe(1);
  await handle.stop();
  await handle.stop();
  expect(app.inFlightTotal()).toBe(0);
});

test("v0.6.2 bootstrap: a failing GPU probe degrades to UNKNOWN with no unhandled exception", async () => {
  const gpuGuard = new GpuGuard({ intervalMs: 5, ttlMs: 60_000 }, async () => {
    throw new Error("nvidia-smi: command not found");
  });
  await gpuGuard.poll();
  const snap = gpuGuard.getSnapshot();
  expect(snap.state).toBe("UNKNOWN");
  expect(snap.effectiveState).toBe("UNKNOWN");
  expect(snap.monotonicMs).not.toBe(null);
  expect(snap.reason).toBe("poller_error");
});

test("local_only: fresh UNKNOWN blocks all dispatch", async () => {
  const gpuGuard = new GpuGuard({});
  const snap = gpuGuard.getSnapshot();
  expect(snap.state).toBe("UNKNOWN");
  expect(snap.monotonicMs).toBe(null);
  const telemetry = new TelemetryExporter();
  const record = spyOn(telemetry, "record");
  const calls: string[] = [];
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    calls.push(url);
    return new Response(sseFrame + sseDone, { headers: sseHeaders });
  });
  const app = createApp({ ollama: ollamaEngine, gpuGuard, telemetry });
  const r1 = await post(app, { local_only: true });
  expect(r1.status).toBe(503);
  expect(r1.headers.get("x-rora-privacy")).toBe("local_only");
  expect(calls).toEqual([]);
  await r1.text();
  expect(record).toHaveBeenCalledTimes(0);
  expect(app.inFlightTotal()).toBe(0);
  upstream.mockRestore();
});

test("local_only: IDLE routes T1, Route-Reason only with explain", async () => {
  const gpuGuard = idleGpu();
  const telemetry = new TelemetryExporter();
  const record = spyOn(telemetry, "record");
  const calls: string[] = [];
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    calls.push(url);
    return new Response(sseFrame + sseDone, { headers: sseHeaders });
  });
  const app = createApp({ ollama: ollamaEngine, gpuGuard, telemetry });
  const r1 = await post(app, { local_only: true });
  expect(r1.status).toBe(200);
  expect(r1.headers.get("x-rora-privacy")).toBe("local_only");
  expect(r1.headers.get("x-rora-tier")).toBe("T1");
  expect(r1.headers.get("x-rora-route-reason")).toBe(null);
  expect(r1.headers.get("x-rora-cache")).toBe("BYPASS_PRIVACY");
  expect(calls.every((u) => !u.startsWith(cloudUrl))).toBe(true);
  await r1.text();
  const r2 = await post(app, { local_only: true }, { "X-ControlPlane-Explain": "true" });
  expect(r2.status).toBe(200);
  expect(r2.headers.get("x-rora-tier")).toBe("T1");
  const reason = r2.headers.get("x-rora-route-reason") ?? "";
  expect(reason).toContain("local_only -> local execution");
  expect(reason).toContain("GPU state=IDLE");
  await r2.text();
  expect(record).toHaveBeenCalledTimes(0);
  expect(app.inFlightTotal()).toBe(0);
  upstream.mockRestore();
});

test("v0.6.2 local_only: GPU BUSY -> 503, privacy marked, blocked reason never mentions allow_local", async () => {
  const gpuGuard = new GpuGuard({});
  const base = gpuGuard.getSnapshot();
  gpuGuard.getSnapshot = () => ({ ...base, state: "BUSY", effectiveState: "BUSY", isStale: false, monotonicMs: 1 });
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("must not fetch when blocked");
  });
  const app = createApp({ ollama: ollamaEngine, gpuGuard, classify: localOnlyClassify as typeof classifyL0 });
  const r1 = await post(app);
  expect(r1.status).toBe(503);
  expect(r1.headers.get("x-rora-privacy")).toBe("local_only");
  expect(r1.headers.get("retry-after")).toBe("5");
  expect(r1.headers.get("x-rora-tier")).toBe(null);
  expect(r1.headers.get("x-rora-route-reason")).toBe(null);
  const e1 = (await r1.json()) as { error: { code: string } };
  expect(e1.error.code).toBe("local_only_gpu_busy");
  const r2 = await post(app, {}, { "X-ControlPlane-Explain": "true" });
  expect(r2.status).toBe(503);
  const reason = r2.headers.get("x-rora-route-reason") ?? "";
  expect(reason).toContain("local_only_gpu_busy");
  expect(reason).not.toContain("allow_local");
  expect(upstream).toHaveBeenCalledTimes(0);
  upstream.mockRestore();
});

test("v0.6.2 local_only: GPU STALE -> 503 with the same privacy marking and no allow_local leak", async () => {
  const gpuGuard = new GpuGuard({});
  const base = gpuGuard.getSnapshot();
  gpuGuard.getSnapshot = () => ({ ...base, state: "IDLE", effectiveState: "UNKNOWN", isStale: true, monotonicMs: 1 });
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("must not fetch when blocked");
  });
  const app = createApp({ ollama: ollamaEngine, gpuGuard, classify: localOnlyClassify as typeof classifyL0 });
  const r1 = await post(app);
  expect(r1.status).toBe(503);
  expect(r1.headers.get("x-rora-privacy")).toBe("local_only");
  expect(r1.headers.get("retry-after")).toBe("5");
  const e1 = (await r1.json()) as { error: { code: string } };
  expect(e1.error.code).toBe("local_only_gpu_stale");
  const r2 = await post(app, {}, { "X-ControlPlane-Explain": "true" });
  expect(r2.status).toBe(503);
  const reason = r2.headers.get("x-rora-route-reason") ?? "";
  expect(reason).toContain("local_only_gpu_stale");
  expect(reason).not.toContain("allow_local");
  expect(upstream).toHaveBeenCalledTimes(0);
  upstream.mockRestore();
});

test("v0.6.2 local_only: a cloud model is suppressed to local with zero cloud egress and no shared cache/telemetry writes", async () => {
  const gpuGuard = idleGpu();
  const telemetry = new TelemetryExporter();
  const record = spyOn(telemetry, "record");
  const calls: string[] = [];
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    calls.push(url);
    return new Response(sseFrame + sseDone, { headers: sseHeaders });
  });
  const app = createApp({ ollama: ollamaEngine, gpuGuard, telemetry });
  const r = await post(app, { local_only: true, model: "openai/gpt-4o-mini" });
  expect(r.status).toBe(200);
  expect(calls.every((u) => !u.startsWith(cloudUrl))).toBe(true);
  expect(calls.some((u) => u.startsWith(localUrl))).toBe(true);
  expect(r.headers.get("x-rora-privacy")).toBe("local_only");
  expect(r.headers.get("x-rora-privacy-fallback")).toBe("local");
  expect(r.headers.get("x-rora-tier")).toBe("T1");
  expect(r.headers.get("x-rora-cache")).toBe("BYPASS_PRIVACY");
  await r.text();
  expect(record).toHaveBeenCalledTimes(0);
  expect(app.inFlightTotal()).toBe(0);
  upstream.mockRestore();
});

test("v0.6.2 /v1/messages parity: local_only reaches the internal dispatch and privacy headers propagate", async () => {
  const gpuGuard = idleGpu();
  const calls: string[] = [];
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    calls.push(url);
    return new Response(sseFrame + sseDone, { headers: sseHeaders });
  });
  const app = createApp({ ollama: ollamaEngine, gpuGuard });
  const r = await app.request("/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "openai/gpt-4o-mini", max_tokens: 16, stream: true, local_only: true, messages: [{ role: "user", content: "hi" }] }),
  });
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toContain("text/event-stream");
  expect(r.headers.get("x-rora-privacy")).toBe("local_only");
  expect(r.headers.get("x-rora-tier")).toBe("T1");
  expect(r.headers.get("x-rora-privacy-fallback")).toBe("local");
  expect(calls.every((u) => !u.startsWith(cloudUrl))).toBe(true);
  await r.text();
  upstream.mockRestore();
});

test("v0.6.2 /v1/messages parity: blocked 503 keeps X-Rora-Privacy and Retry-After (error headers no longer dropped)", async () => {
  const gpuGuard = new GpuGuard({});
  const base = gpuGuard.getSnapshot();
  gpuGuard.getSnapshot = () => ({ ...base, state: "BUSY", effectiveState: "BUSY", isStale: false, monotonicMs: 1 });
  const app = createApp({ ollama: ollamaEngine, gpuGuard, classify: localOnlyClassify as typeof classifyL0 });
  const r = await app.request("/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "rora-free", max_tokens: 16, stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  expect(r.status).toBe(503);
  expect(r.headers.get("x-rora-privacy")).toBe("local_only");
  expect(r.headers.get("retry-after")).toBe("5");
  const e = (await r.json()) as { error: { message: string } };
  expect(e.error.message).toContain("local_only blocked");
});

test("v0.6.2 regression: plain open requests keep T2 and shared telemetry; no local_only header appears", async () => {
  const gpuGuard = new GpuGuard({});
  const telemetry = new TelemetryExporter();
  const record = spyOn(telemetry, "record");
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), { headers: { "content-type": "application/json" } }));
  const app = createApp({ ollama: ollamaEngine, gpuGuard, telemetry });
  const r1 = await post(app, { stream: false });
  expect(r1.status).toBe(200);
  expect(r1.headers.get("x-rora-privacy")).toBe(null);
  const r2 = await post(app, { stream: false }, { "X-ControlPlane-Explain": "true" });
  expect(r2.status).toBe(200);
  expect(r2.headers.get("x-rora-tier")).toBe("T2");
  await r2.text();
  expect(record.mock.calls.length).toBeGreaterThan(0);
  upstream.mockRestore();
});

test("v0.6.2 live smoke (loopback, no GPU): local_only against an offline backend answers coherently without hanging", async () => {
  const gpuGuard = idleGpu();
  const app = createApp({ ollama: ollamaEngine, gpuGuard });
  let handle: Server | null = null;
  try {
    handle = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
    const started = performance.now();
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "rora-free", stream: false, local_only: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(5_000);
    expect(res.status).toBe(502);
    expect(res.headers.get("x-rora-privacy")).toBe("local_only");
    expect(res.headers.get("x-rora-tier")).toBe("T1");
    const e = (await res.json()) as { error: { code?: string } };
    expect(e.error.code).toBe("upstream_unavailable");
  } finally {
    handle?.stop(true);
  }
});
