import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSnapshotStore } from "../src/core/3-router/config-snapshot";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";

const CHAT = "/v1/chat/completions";

// Shell environment may carry SEMANTIC_ROUTER_URL / cloud fallbacks; profile
// dispatch tests must run on the injected mock engine only.
const savedEnv: Record<string, string | undefined> = {};
for (const key of ["SEMANTIC_ROUTER_URL", "RORA_CLOUD_FALLBACK", "CLOUD_FALLBACKS", "OLLAMA_MODEL", "OLLAMA_URL"]) {
  savedEnv[key] = process.env[key];
  delete process.env[key];
}
process.env.OLLAMA_MODEL = "qwen2.5-coder-3b";

const received: unknown[] = [];
const upstream = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as { stream?: boolean; model?: string };
    received.push(body);
    if (body.stream) {
      return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return Response.json({
      id: "chatcmpl-mock",
      object: "chat.completion",
      created: 1,
      model: body.model ?? "mock",
      choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  },
});

const gpu = (state: "IDLE" | "BUSY" | "UNKNOWN") => ({
  getSnapshot: () => ({ state, effectiveState: state, isStale: false }),
});

function app(state: "IDLE" | "BUSY" | "UNKNOWN" = "IDLE") {
  process.env.OLLAMA_URL = `http://127.0.0.1:${upstream.port}`; return createApp({ ollama: ollamaEngine, gpuGuard: gpu(state) });
}

afterAll(() => {
  upstream.stop();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("GET /v1/models — backward-compatible publication", () => {
  test("legacy aliases and rora:* profiles are published side by side", async () => {
    const res = await app().request("/v1/models");
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { id: string }[] };
    const ids = json.data.map((m) => m.id);
    expect(ids).toContain("rora-auto");
    expect(ids).toContain("rora-fast");
    expect(ids).toContain("rora-slow");
    expect(ids).toContain("rora:auto");
    expect(ids).toContain("rora:autofrontiergpu");
    expect(ids).toContain("rora:verify");
    expect(new Set(ids).size).toBe(ids.length);
  });
});

test("unified peek resolves the same physical GPU target as dispatch without calling upstream", async () => {
  const previous = process.env.RORA_UNIFIED_RESOLVER;
  process.env.RORA_UNIFIED_RESOLVER = "true";
  try {
    const gateway = app();
    const model = "rora:autofrontiergpu";
    const before = received.length;
    const post = (path: string, json: object) => gateway.request(path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json),
    });
    const preview = await post("/v1/plan?peek=true", { model, prompt: "hello", local_only: true });
    expect(await preview.json()).toMatchObject({ resolvedProvider: "ollama", resolvedModel: "qwen2.5-coder-3b",
      tier: "T1", billingClass: "local", available: true, reason: expect.any(String),
      degraded: false, fallback_reason: null, fallbacks: [], quota: expect.any(Object) });
    expect(received.length).toBe(before);
    const chat = await post(CHAT, { model, local_only: true, messages: [{ role: "user", content: "hello" }] });
    expect(chat.status).toBe(200);
    expect(received.at(-1)).toMatchObject({ model: "qwen2.5-coder-3b" });
    const after = received.length;
    let reads = 0;
    const changing = createApp({ ollama: ollamaEngine, gpuGuard: {
      getSnapshot: () => gpu(++reads === 1 ? "IDLE" : "BUSY").getSnapshot(),
    } });
    const denied = await changing.request(CHAT, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, local_only: true, messages: [{ role: "user", content: "hello" }] }),
    });
    expect(denied.status).toBe(503);
    expect(await denied.json()).toMatchObject({ error: { code: "target_unavailable" } });
    expect(received.length).toBe(after);
  } finally {
    if (previous === undefined) delete process.env.RORA_UNIFIED_RESOLVER;
    else process.env.RORA_UNIFIED_RESOLVER = previous;
  }
});

test.each(["qwen2.5-coder-3b", "rora-fast"])("unified peek and dispatch agree for %s before upstream", async (model) => {
  const previous = process.env.RORA_UNIFIED_RESOLVER;
  process.env.RORA_UNIFIED_RESOLVER = "true";
  try {
    const gateway = app();
    const prompt = "hello";
    const post = (path: string, json: object, exclude?: string) => gateway.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(exclude ? { "X-Rora-Exclude-Family": exclude } : {}) },
      body: JSON.stringify({ model, local_only: true, ...json }),
    });
    const preview = (exclude?: string) => post("/v1/plan?peek=true", { prompt }, exclude);
    const chat = (exclude?: string) => post(CHAT, { messages: [{ role: "user", content: prompt }] }, exclude);
    const before = received.length;
    const planned = await preview();
    expect(planned.status).toBe(200);
    expect(await planned.json()).toMatchObject({ available: true, resolvedProvider: "ollama", resolvedModel: "qwen2.5-coder-3b", tier: "T1" });
    expect(received).toHaveLength(before);
    const blocked = await preview("qwen");
    expect(await blocked.json()).toMatchObject({ available: false, reason: "no_compatible_target" });
    const rejected = await chat("qwen");
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toMatchObject({ error: { code: "no_compatible_target" } });
    expect(received).toHaveLength(before);
    expect((await chat()).status).toBe(200);
    expect(received.slice(before)).toEqual([expect.objectContaining({ model: "qwen2.5-coder-3b" })]);
  } finally {
    if (previous === undefined) delete process.env.RORA_UNIFIED_RESOLVER;
    else process.env.RORA_UNIFIED_RESOLVER = previous;
  }
});

test.each([true, false])("published capability contract is enforced with unified resolver = %s", async (unified) => {
  const previous = process.env.RORA_UNIFIED_RESOLVER;
  const previousOllama = process.env.OLLAMA_URL;
  const dir = await mkdtemp(join(tmpdir(), "rora-profile-publish-"));
  process.env.RORA_UNIFIED_RESOLVER = String(unified);
  process.env.OLLAMA_URL = `http://127.0.0.1:${upstream.port}`;
  try {
    const routingPath = join(dir, "routing.yaml");
    const profilesPath = join(dir, "model-profiles.yaml");
    await writeFile(routingPath, await Bun.file("config/routing.yaml").text());
    const configSnapshotStore = new ConfigSnapshotStore({ routingPath, profilesPath });
    const gateway = createApp({ ollama: ollamaEngine, gpuGuard: gpu("IDLE"), configSnapshotStore });
    const model = "rora:autofrontiergpu";
    const post = (path: string, json: object) => gateway.request(path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json),
    });
    const preview = async () => (await post("/v1/plan?peek=true", { model, prompt: "hello", local_only: true })).json();
    const traces = async () => (await gateway.request("/api/traces")).json() as Promise<Array<{ trace_id: string; decision_receipt: unknown }>>;
    const assertPreview = async (expected: object) => {
      const observed = await preview();
      if (unified) expect(observed).toMatchObject(expected);
      else expect(observed).not.toHaveProperty("available");
    };
    const chatRequest = () => post(CHAT, { model, privacy: "local_only", messages: [{ role: "user", content: "hello" }] });
    const before = received.length;
    const traceIds = (await traces()).map(t => t.trace_id);
    const first = await (await gateway.request("/v1/contract")).json();
    await assertPreview({ available: true, resolvedModel: "qwen2.5-coder-3b" });
    expect((await traces()).map(t => t.trace_id)).toEqual(traceIds);
    expect(received).toHaveLength(before);
    const positive = await chatRequest();
    expect(positive.status).toBe(200);
    expect(received.slice(before)).toEqual([expect.objectContaining({ model: "qwen2.5-coder-3b" })]);
    const receipt = (await traces()).find(t => t.trace_id === positive.headers.get("X-Rora-Trace-Id"))?.decision_receipt as Record<string, unknown>;
    expect(receipt).toMatchObject({ config_generation: first.generation, requested_profile: model, privacy_floor: "local_only",
      rejection_reasons: [] });
    expect(receipt.selected_target).toMatch(/^[a-f0-9]{24}$/);
    expect(receipt.first_attempt).toBe(receipt.selected_target);
    expect(receipt.final_target).toBe(receipt.first_attempt);
    await writeFile(profilesPath, "version: 1\nprofiles:\n  - id: rora:autofrontiergpu\n    require_capabilities: [unavailable_capability]\n");
    await assertPreview({ available: true, resolvedModel: "qwen2.5-coder-3b" });
    const second = await (await gateway.request("/v1/contract")).json();
    expect(second.generation).not.toBe(first.generation);
    await assertPreview({ available: false, reason: "no_compatible_target" });
    await writeFile(profilesPath, "version: [invalid");
    expect(await (await gateway.request("/v1/contract")).json()).toEqual(second);
    await assertPreview({ available: false, reason: "no_compatible_target" });
    const chat = await chatRequest();
    expect(chat.status).toBe(503);
    expect(await chat.json()).toMatchObject({ error: { code: "no_compatible_target" } });
    expect(received).toHaveLength(before + 1);
    expect((await traces()).find(t => t.trace_id === chat.headers.get("X-Rora-Trace-Id"))?.decision_receipt).toMatchObject({
      config_generation: second.generation, requested_profile: model, first_attempt: null, final_target: null,
      terminal_reason: "no_compatible_target", rejection_reasons: ["no_compatible_target"],
    });
  } finally {
    if (previous === undefined) delete process.env.RORA_UNIFIED_RESOLVER;
    else process.env.RORA_UNIFIED_RESOLVER = previous;
    if (previousOllama === undefined) delete process.env.OLLAMA_URL;
    else process.env.OLLAMA_URL = previousOllama;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("POST /v1/chat/completions — profile dispatch", () => {
  test("rora:autofrontiergpu dispatches locally with diagnostic headers, no fake cost", async () => {
    const res = await app("IDLE").request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "rora:autofrontiergpu", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Rora-Selected-Profile")).toBe("rora:autofrontiergpu");
    expect(res.headers.get("X-Rora-Selected-Target")).toBe("qwen2.5-coder-3b");
    expect(res.headers.get("X-Rora-Selected-Family")).toBe("qwen");
    // No pricing data for local targets: the cost header must be ABSENT,
    // never a placeholder zero.
    expect(res.headers.get("X-Rora-Estimated-Cost-Usd")).toBeNull();
    const json = (await res.json()) as { choices: { message: { content: string } }[] };
    expect(json.choices[0].message.content).toBe("pong");
  });

  test("rora:autofrontiergpu with BUSY GPU is refused 503 no_compatible_target", async () => {
    const res = await app("BUSY").request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "rora:autofrontiergpu", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(res.status).toBe(503);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("no_available_target");
  });

  test("rora:code dispatches to the local target (tools + json_schema credited locally)", async () => {
    const res = await app("IDLE").request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "rora:code", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Rora-Selected-Profile")).toBe("rora:code");
  });

  test("rora:verify without X-Rora-Exclude-Family is refused 400 (never invented)", async () => {
    const res = await app("IDLE").request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "rora:verify", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("invalid_exclude_family");
  });

  test("rora:verify excluding the only available family is 503; other family dispatches", async () => {
    const excluded = await app("IDLE").request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Rora-Exclude-Family": "qwen" },
      body: JSON.stringify({ model: "rora:verify", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(excluded.status).toBe(503);

    const ok = await app("IDLE").request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Rora-Exclude-Family": "llama" },
      body: JSON.stringify({ model: "rora:verify", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("X-Rora-Selected-Family")).toBe("qwen");
  });

  test("invalid X-Rora-Exclude-Family value is refused 400", async () => {
    const res = await app("IDLE").request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Rora-Exclude-Family": "not a family!" },
      body: JSON.stringify({ model: "rora:autofrontier", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("invalid_exclude_family");
  });

  test("profile request carries stream diagnostics too", async () => {
    const res = await app("IDLE").request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "rora:autofrontiergpu", messages: [{ role: "user", content: "hello" }], stream: true }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("X-Rora-Selected-Profile")).toBe("rora:autofrontiergpu");
    expect(res.headers.get("X-Rora-Selected-Target")).toBe("qwen2.5-coder-3b");
    // Cost header is never emitted on streams.
    expect(res.headers.get("X-Rora-Estimated-Cost-Usd")).toBeNull();
  });
});

describe("E4 — Gateway <-> Runner contract", () => {
  test("GET /v1/contract exposes read-only contract version + active generation", async () => {
    const res = await app().request("/v1/contract");
    expect(res.status).toBe(200);
    const json = (await res.json()) as { version: number; generation: string };
    expect(json.version).toBe(1);
    expect(typeof json.generation).toBe("string");
    // Stable between calls (same content on disk).
    const again = (await (await app().request("/v1/contract")).json()) as { generation: string };
    expect(again.generation).toBe(json.generation);
  });

  test("X-Rora-Contract-Version mismatch is refused 400", async () => {
    const res = await app().request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Rora-Contract-Version": "2" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("contract_version_mismatch");
  });

  test("X-Rora-Expected-Generation: stale is 409, current proceeds", async () => {
    const stale = await app().request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Rora-Expected-Generation": "stale-generation" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    expect(stale.status).toBe(409);
    const json = (await stale.json()) as { error: { code: string; active_generation: string } };
    expect(json.error.code).toBe("generation_conflict");
    expect(json.error.active_generation).not.toBe("stale-generation");

    const contract = (await (await app().request("/v1/contract")).json()) as { generation: string };
    const ok = await app().request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Rora-Expected-Generation": contract.generation },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    expect(ok.status).toBe(200);
  });

  test("X-Rora-Op-Id lifecycle: receipt, conflict on different fingerprint, /v1/ops/:opId", async () => {
    // One app instance: the RAM-only registry lives inside createApp scope.
    const a = app();
    const opHeaders = { "content-type": "application/json", "X-Rora-Op-Id": "op.e2e-1" };
    const first = await a.request(CHAT, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    expect(first.status).toBe(200);

    const receipt = await a.request("/v1/ops/op.e2e-1");
    expect(receipt.status).toBe(200);
    const receiptJson = (await receipt.json()) as { opId: string; status: string; httpStatus: number };
    expect(receiptJson.opId).toBe("op.e2e-1");
    expect(receiptJson.status).toBe("done");
    expect(receiptJson.httpStatus).toBe(200);

    // Same opId with a different fingerprint -> 409.
    const conflict = await a.request(CHAT, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ messages: [{ role: "user", content: "DIFFERENT REQUEST" }] }),
    });
    expect(conflict.status).toBe(409);
    const conflictJson = (await conflict.json()) as { error: { code: string } };
    expect(conflictJson.error.code).toBe("op_id_fingerprint_conflict");

    // Unknown opId returns 404.
    const unknown = await a.request("/v1/ops/does-not-exist");
    expect(unknown.status).toBe(404);
  });

  test("X-Rora-Max-Cost-Microusd: local zero-cost targets satisfy a zero ceiling", async () => {
    const res = await app("IDLE").request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Rora-Max-Cost-Microusd": "0" },
      body: JSON.stringify({ model: "rora:autofrontiergpu", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Rora-Selected-Profile")).toBe("rora:autofrontiergpu");
  });
});
