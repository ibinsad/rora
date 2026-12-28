import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";
import { GpuGuard } from "../src/core/3-router/gpu-guard";
import { T1ConcurrencyGuard } from "../src/core/3-router/t1-concurrency";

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

function fixture(timeout = 1000, preTtftTimeoutMs = 500) {
  const gpuGuard = new GpuGuard({});
  const t1 = new T1ConcurrencyGuard();
  const snapshot = gpuGuard.getSnapshot();
  gpuGuard.getSnapshot = () => ({ ...snapshot, state: "IDLE", effectiveState: "IDLE", isStale: false });
  const app = createApp({ ollama: ollamaEngine, gpuGuard, t1Guard: t1, upstreamTimeoutMs: timeout, preTtftTimeoutMs });
  let sequence = 0;
  const post = (stream = false, signal?: AbortSignal, model = "rora-worker") => app.request("/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" }, signal,
    body: JSON.stringify({ model, stream, messages: [{ role: "user", content: `request ${++sequence}` }] }),
  });
  return { post, t1 };
}

async function check(r: Response, status: number, code: string) {
  expect(r.status).toBe(status);
  expect((await r.json()).error).toMatchObject({ type: "upstream_error", code });
}

const success = () => Response.json({ id: "mock", object: "chat.completion", created: 1, model: "mock",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });

for (const fallback of [false, true]) {
  test(`open T1 circuit releases slot before ${fallback ? "healthy fallback" : "503"}`, async () => {
    const { post, t1 } = fixture();
    const slots: number[] = [];
    using upstream = spyOn(globalThis, "fetch").mockImplementation(async url => {
      slots.push(t1.inFlight());
      return String(url).startsWith(env.OPENAI_BASE_URL) ? success() : new Response(null, { status: 500 });
    });
    for (let i = 0; i < 3; i++) await check(await post(), 500, "upstream_error");
    expect(slots).toEqual([1, 1, 1]);
    if (fallback) {
      process.env.RORA_CLOUD_FALLBACK = "true";
      expect((await post()).status).toBe(200);
      expect(slots).toEqual([1, 1, 1, 0]);
    } else {
      await check(await post(), 503, "circuit_open");
      expect(upstream).toHaveBeenCalledTimes(3);
    }
    expect(t1.inFlight()).toBe(0);
  });
}

for (const model of ["rora-worker", "rora-cloud"]) {
  test(`${model}: 4xx preserve status and Retry-After without opening the circuit`, async () => {
    const { post } = fixture();
    let status = 429;
    using upstream = spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(null, { status, headers: { "Retry-After": "17" } }));
    for (status of [429, 408, 429, 400]) {
      const r = await post(status === 408 || status === 400, undefined, model);
      await check(r, status, "upstream_error");
      expect(r.headers.get("Retry-After")).toBe("17");
    }
    expect(upstream).toHaveBeenCalledTimes(4);
  });
}

test("timeout and client cancellation have distinct outcomes", async () => {
  const { post, t1 } = fixture(30);
  let client: AbortController | undefined;
  using upstream = spyOn(globalThis, "fetch").mockImplementation((_url, init) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    client?.abort();
  }));
  for (let i = 0; i < 3; i++) {
    client = new AbortController();
    await check(await post(false, client.signal), 499, "client_abort");
  }
  client = undefined;
  await check(await post(), 504, "upstream_timeout");
  expect(t1.inFlight()).toBe(0);
});

test("pre-TTFT deadline is not a network failure", async () => {
  using upstream = spyOn(globalThis, "fetch").mockImplementation((_url, init) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }));
  await check(await fixture(1000, 25).post(true), 503, "upstream_error");
});

test("successful completion resets consecutive failures", async () => {
  const { post } = fixture();
  let calls = 0;
  using upstream = spyOn(globalThis, "fetch").mockImplementation(async () =>
    ++calls === 3 ? success() : new Response(null, { status: 500 }));
  for (const status of [500, 500, 200, 500, 500, 500, 503]) {
    expect((await post()).status).toBe(status);
  }
  expect(calls).toBe(6);
});

test("empty SSE before first token", async () => {
  using upstream = spyOn(globalThis, "fetch").mockImplementation(async () =>
    new Response("", { headers: { "content-type": "text/event-stream" } }));
  await check(await fixture().post(true), 503, "upstream_error");
});

test("network failure", async () => {
  using upstream = spyOn(globalThis, "fetch").mockImplementation(async () => { throw new TypeError("network failure"); });
  await check(await fixture().post(), 502, "upstream_unavailable");
});
