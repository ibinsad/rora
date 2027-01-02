import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";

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

function makeApp(overrides: Record<string, unknown> = {}) {
  return createApp({ ollama: ollamaEngine, ...overrides });
}

test("GET /v1/telemetry returns aggregates with zero live probes", async () => {
  const app = makeApp();
  using upstream = spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
  const r = await app.request("/v1/telemetry");
  expect(r.status).toBe(200);
  const body = await r.json();
  expect(Object.keys(body).sort()).toEqual(["background_paused", "costs", "gpu", "providers", "routing", "upstream"]);
  expect(body.upstream).toEqual([]);
  expect(body.background_paused).toBe(false);
  expect(body.costs.window.estimatedSavingsUsd).toBe("unknown");
  expect(upstream).toHaveBeenCalledTimes(0);
});

test("non-local peer is refused on every local-only surface", async () => {
  const app = makeApp({ getPeerAddress: () => "10.0.0.5" });
  for (const path of ["/v1/telemetry", "/admin/status", "/", "/ui"]) {
    const r = await app.request(path);
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe("forbidden_local");
  }
  const plan = await app.request("/v1/plan", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "fix bug" }),
  });
  expect(plan.status).toBe(403);
});

test("Host is validated and forwarded headers are ignored", async () => {
  const app = makeApp();
  const badHost = await app.request("/v1/telemetry", { headers: { host: "evil.example" } });
  expect(badHost.status).toBe(403);
  const spoofed = await app.request("/v1/telemetry", { headers: { host: "evil.example", "x-forwarded-for": "127.0.0.1" } });
  expect(spoofed.status).toBe(403);
  const good = await app.request("/v1/telemetry", { headers: { host: "127.0.0.1:4000" } });
  expect(good.status).toBe(200);
});

test("loopback peers ::1 and ::ffff:127.0.0.1 are accepted", async () => {
  for (const peer of ["::1", "::ffff:127.0.0.1"]) {
    const app = makeApp({ getPeerAddress: () => peer });
    expect((await app.request("/v1/telemetry")).status).toBe(200);
  }
});

test("plan counters record non-peek plans only", async () => {
  const app = makeApp();
  const plan = await app.request("/v1/plan", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "fix bug" }),
  });
  const { path } = await plan.json();
  await app.request("/v1/plan?peek=true", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "fix bug" }),
  });
  const body = await (await app.request("/v1/telemetry")).json();
  expect(body.routing.live.plans[path]).toBe(1);
  expect(body.routing.live.plans.fast + body.routing.live.plans.medium + body.routing.live.plans.slow).toBe(1);
});

test("legacy in-memory requests without host or socket stay compatible", async () => {
  const app = makeApp();
  expect((await app.request("/health")).status).toBe(200);
  expect((await app.request("/v1/telemetry")).status).toBe(200);
});