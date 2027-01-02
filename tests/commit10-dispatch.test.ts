import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { ollamaEngine } from "../src/adapters/routers/ollama";
import { defaultRoutingConfig, ModelInventory, routingConfigSchema } from "../src/core/3-router/model-inventory";
import { GpuGuard } from "../src/core/3-router/gpu-guard";
import { defaultModelProfilesConfig } from "../src/core/3-router/models";
import { ConfigSnapshotStore } from "../src/core/3-router/config-snapshot";
import { createApp } from "../src/server";

const env = {
  RORA_AUTH_REQUIRED: "false",
  RORA_CLOUD_FALLBACK: "false",
  SEMANTIC_ROUTER_URL: "",
};
const original = new Map<string, string | undefined>();

beforeEach(() => {
  for (const [key, value] of Object.entries(env)) {
    original.set(key, process.env[key]);
    process.env[key] = value;
  }
});

afterEach(() => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  original.clear();
});

function fixture(complete: () => string) {
  let calls = 0;
  const config = defaultRoutingConfig();
  config.optimizations.cascade_on_schema_error = true;
  config.optimizations.cascade_max_attempts = 1;
  const store = new ConfigSnapshotStore({ routingPath: "unused", profilesPath: null });
  const configSpy = spyOn(store, "reload").mockReturnValue({ ok: true, changed: true, snapshot: {
    routing: config, profiles: defaultModelProfilesConfig(), generation: "test-generation", routingHash: "test", profilesHash: "test", seq: 1,
  } });
  const app = (() => {
    try {
      return createApp({
        configSnapshotStore: store,
        ollama: {
          ...ollamaEngine,
          async chat(req) {
            calls++;
            return {
              id: "chatcmpl-mock",
              object: "chat.completion",
              created: 1,
              model: req.model,
              choices: [{ index: 0, message: { role: "assistant", content: complete() }, finish_reason: "stop" }],
            };
          },
          async chatStream() {
            throw new Error("unexpected stream");
          },
        },
      });
    } finally {
      configSpy.mockRestore();
    }
  })();
  return {
    calls: () => calls,
    request: (extra: Record<string, unknown>) =>
      app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "rora-fast",
          stream: false,
          messages: [{ role: "user", content: "hello" }],
          ...extra,
        }),
      }),
  };
}

test("legacy JSON dispatch rejects invalid structured output without caching it", async () => {
  let content = '{"ok":"wrong"}';
  const router = fixture(() => content);
  const body = {
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "contract",
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: false,
        },
      },
    },
  };
  const invalid = await router.request(body);
  expect(invalid.status).toBe(502);
  expect(await invalid.json()).toMatchObject({ error: { code: "cascade_exhausted" } });
  expect(router.calls()).toBe(1);

  content = '{"ok":true}';
  const valid = await router.request(body);
  expect(valid.status).toBe(200);
  expect(await valid.json()).toMatchObject({ choices: [{ message: { content } }] });
  expect(router.calls()).toBe(2);
});

test("legacy JSON dispatch rejects remote tool schemas before execution", async () => {
  const router = fixture(() => "unreachable");
  const response = await router.request({
    tools: [{ type: "function", function: { name: "lookup", parameters: { $ref: "https://invalid.invalid/schema" } } }],
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "schema_unsupported" } });
  expect(router.calls()).toBe(0);
});

function post(app: ReturnType<typeof createApp>, model: string, headers = {}, extra = {}) {
  return app.request("/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }], ...extra }),
  });
}

test("physical JSON cap counts whitespace before parsing and cancels the reader", async () => {
  let cancelled = false;
  const chunks = [" ".repeat(513), "{}"];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new ReadableStream({
    pull(c) { if (chunks.length) c.enqueue(new TextEncoder().encode(chunks.shift())); else c.close(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 })));
  try {
    const response = await post(createApp({ maxUpstreamBytes: 512 }), "rora-fast");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "bytes_cap" } });
    expect(cancelled).toBe(true);
    expect(chunks).toHaveLength(1);
  } finally { fetchSpy.mockRestore(); }
});

test("E4 exclusion also applies to legacy aliases before dispatch", async () => {
  const spy = spyOn(ollamaEngine, "chat").mockRejectedValue(new Error("unexpected"));
  try {
    const res = await post(createApp(), "rora-fast", { "X-Rora-Exclude-Family": "invalid family" });
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  } finally { spy.mockRestore(); }
});

for (const enough of [false, true]) test(`configured GPU admission and priced schema cascade: enough=${enough}`, async () => {
  const config = defaultRoutingConfig();
  config.tiers.local_gpu.binding = { model: "second", provider: "ollama" };
  config.optimizations.cascade_on_schema_error = true;
  config.vram_models = { second: { weights_nonresident_mb: 10, kv_bytes_per_token: 1024 } };
  expect(routingConfigSchema.parse(config).vram_models).toEqual(config.vram_models);
  const profiles = defaultModelProfilesConfig();
  profiles.profiles.find(p => p.id === "rora:code")!.pricing = { input_per_mtok: 1, output_per_mtok: 2 };
  const guard = new GpuGuard({});
  const snap = spyOn(guard, "getSnapshot").mockReturnValue({ ...guard.getSnapshot(), effectiveState: "IDLE", state: "IDLE", isStale: false, vramFreeMb: enough ? 100 : 10, vramTotalMb: 100 });
  const store = new ConfigSnapshotStore({ routingPath: "unused", profilesPath: null });
  const published = spyOn(store, "reload").mockReturnValue({ ok: true, changed: true, snapshot: {
    routing: config, profiles, generation: "test-generation", routingHash: "test", profilesHash: "test", seq: 1,
  } });
  const seen: number[] = [];
  try {
    const app = createApp({ configSnapshotStore: store, gpuGuard: guard, ollama: { ...ollamaEngine, async chat(req) {
      seen.push(guard.outstandingReservationBytes());
      return { id: "mock", object: "chat.completion", created: 1, model: req.model,
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        choices: [{ index: 0, message: { role: "assistant", content: req.model === "second" ? "{}" : "false" }, finish_reason: "stop" }] };
    } } });
    if (!enough) {
      const denied = await post(app, "rora:autofrontiergpu");
      expect(denied.status).toBe(503);
      expect(await denied.json()).toMatchObject({ error: { code: "local_vram_insufficient" } });
      const local = await post(app, "rora:code", {}, { local_only: true });
      expect(local.status).toBe(503);
      expect(await local.json()).toMatchObject({ error: { code: "local_vram_insufficient" } });
      expect(seen).toHaveLength(0);
    }
    const result = await post(app, "rora:code", {}, { response_format: { type: "json_schema", json_schema: { name: "answer", schema: { type: "object" } } } });
    expect(result.status).toBe(enough ? 200 : 502);
    expect(seen).toHaveLength(enough ? 2 : 1);
    if (!enough) expect(result.headers.get("X-Rora-Estimated-Cost-Usd")).toBe("0.000020");
    if (enough) {
      expect(seen[1]).toBeGreaterThan(10 * 1048576);
      expect(result.headers.get("X-Rora-Selected-Target")).toBe("second");
      expect(result.headers.get("X-Rora-Cascade-Escalated")).toBe("1");
      expect(result.headers.get("X-Rora-Estimated-Cost-Usd")).toBe("0.000040");
    }
    expect(guard.outstandingReservationBytes()).toBe(0);
  } finally { published.mockRestore(); snap.mockRestore(); }
});

test("POST /v1/messages rejects mismatched contract version predispatch", async () => {
  const app = createApp();
  const res = await app.request("/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", "X-Rora-Contract-Version": "99" },
    body: JSON.stringify({ model: "rora-fast", max_tokens: 32, messages: [{ role: "user", content: "hello" }] }),
  });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: { code: "contract_version_mismatch" } });
});

test("legacy family exclusion and operation fingerprint include routing policy", async () => {
  const app = createApp();
  const headers = { "X-Rora-Op-Id": "test-family", "X-Rora-Exclude-Family": "qwen" };
  expect((await post(app, "rora-fast", headers)).status).toBe(503);
  const conflict = await post(app, "rora-fast", { ...headers, "X-Rora-Exclude-Family": "other" });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: "op_id_fingerprint_conflict" } });
});

test("/v1/execute never silently ignores E4", async () => {
  const response = await createApp().request("/v1/execute", {
    method: "POST", headers: { "content-type": "application/json", "X-Rora-Max-Cost-Microusd": "0" },
    body: JSON.stringify({ prompt: "hello" }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "contract_not_supported" } });
});

test("/v1/responses accepts E4 headers and dispatches through /v1/chat/completions", async () => {
  const app = createApp({
    ollama: {
      ...ollamaEngine,
      async chat(req) {
        return { id: "chatcmpl-mock", object: "chat.completion", created: 1, model: req.model,
          choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] };
      },
      async chatStream() { throw new Error("unexpected stream"); },
    },
  });
  const response = await app.request("/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", "X-Rora-Max-Cost-Microusd": "0" },
    body: JSON.stringify({ input: "hello", model: "rora-fast" }),
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.object).toBe("response");
  expect(body.output_text).toBe("hello");
  expect(body.output).toBeDefined();
  expect(body.usage).toBeUndefined(); // no fabricated zeros when upstream has no usage
});
