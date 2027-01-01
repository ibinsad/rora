import { idleGpu } from "./idle-gpu";
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/server";

function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void>) {
  const backup: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    backup[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(backup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

const BASE_ENV = {
  SEMANTIC_ROUTER_URL: "",
  RORA_TUNER_STATE_FILE: "",
  RORA_CLOUD_FALLBACK: "",
  RORA_CLOUD_FALLBACK_ORDER: "",
  OPENAI_API_KEY: "",
  OPENROUTER_API_KEY: "",
  DEEPSEEK_API_KEY: "",
  GROQ_API_KEY: "",
  GEMINI_API_KEY: "",
  LOCAL_LLM_API_KEY: "",
  LMSTUDIO_API_KEY: "",
  SEPPIA_API_KEY: "",
  STRATA_API_KEY: "",
  BASALT_API_KEY: "",
  VLLM_API_KEY: "",
  OLLAMA_API_KEY: "",
};

async function startMockServer(handler: (req: Request) => Promise<Response>) {
  const srv = Bun.serve({ port: 0, fetch: handler });
  return { url: `http://127.0.0.1:${srv.port}`, stop: () => srv.stop(true) };
}

describe("v0.3 cloud routing and dynamic models", () => {
  test("cloud explicit + sanitization + openrouter multi-slash + rora-cloud order", async () => {
    const calls: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
    const cloudMock = await startMockServer(async (req) => {
      calls.push({ url: req.url, method: req.method, headers: Object.fromEntries(req.headers.entries()), body: await req.json() });
      const body = calls[calls.length - 1].body as { model?: string };
      return Response.json({ choices: [{ message: { role: "assistant", content: `ok-${body.model ?? "?"}` } }] });
    });
    const localMock = await startMockServer(async (req) => {
      calls.push({ url: req.url, method: req.method, headers: Object.fromEntries(req.headers.entries()), body: await req.json() });
      return Response.json({ choices: [{ message: { role: "assistant", content: "local" } }] });
    });
    await withEnv({ ...BASE_ENV, OPENAI_API_KEY: "Bearer sk-test", OPENROUTER_API_KEY: "sk-or", RORA_CLOUD_FALLBACK_ORDER: "groq,groq,openai", OLLAMA_URL: localMock.url, OPENAI_BASE_URL: cloudMock.url, OPENROUTER_BASE_URL: cloudMock.url }, async () => {
      const app = createApp({});
      await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "hi" }], tools: [], max_completion_tokens: 222, app_id: "x" }) });
      await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openrouter/anthropic/claude-3.5-sonnet", messages: [{ role: "user", content: "hi" }] }) });
      const alias = () => app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "rora-cloud", temperature: 0, top_p: 1, messages: [{ role: "user", content: "hi" }] }) });
      expect((await alias()).headers.get("X-Rora-Cache")).toBe("MISS");
      expect((await alias()).headers.get("X-Rora-Cache")).toBe("HIT");
    });
    expect(calls[0].headers.authorization).toBe("Bearer sk-test");
    expect((calls[0].body as { model: string }).model).toBe("gpt-4o-mini");
    expect((calls[0].body as { tools?: unknown }).tools).toBeUndefined();
    expect((calls[0].body as { max_tokens?: unknown }).max_tokens).toBeUndefined();
    expect((calls[0].body as { max_completion_tokens?: number }).max_completion_tokens).toBe(222);
    expect((calls[0].body as { app_id?: unknown }).app_id).toBeUndefined();
    expect((calls[1].body as { model: string }).model).toBe("anthropic/claude-3.5-sonnet");
    expect(calls[1].headers["x-title"]).toBe("RORA");
        expect(calls.length).toBe(3);
        expect(calls[2].body).toMatchObject({ model: "gpt-4o-mini" });
        expect(calls[2].body).not.toHaveProperty("max_completion_tokens");
    await cloudMock.stop();
    await localMock.stop();
  });

  test("missing key -> 400", async () => {
    let cloudCalls = 0;
    const cloudMock = await startMockServer(async () => { cloudCalls++; return Response.json({}); });
    await withEnv({ ...BASE_ENV, OPENAI_BASE_URL: cloudMock.url }, async () => {
      const app = createApp({});
      const res = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "groq/llama-3.3-70b-versatile", messages: [{ role: "user", content: "hi" }] }) });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("cloud_provider_not_configured");
    });
    expect(cloudCalls).toBe(0);
    await cloudMock.stop();
  });

  test("privacy hard-guard JSON + SSE + local_only + LOCAL_LLM_API_KEY", async () => {
    let cloudCalls = 0;
    let localBody: unknown;
    let localAuth: string | undefined;
    const cloudMock = await startMockServer(async () => { cloudCalls++; return Response.json({}); });
    const localMock = await startMockServer(async (req) => {
      localBody = await req.json();
      localAuth = req.headers.get("authorization") ?? undefined;
      if ((localBody as { stream?: boolean }).stream) {
        return new Response("data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ choices: [{ message: { role: "assistant", content: "x" } }] });
    });
    await withEnv({ ...BASE_ENV, LOCAL_LLM_API_KEY: "Bearer local-sec", OLLAMA_URL: localMock.url, OPENAI_BASE_URL: cloudMock.url }, async () => {
      const app = createApp({ gpuGuard: idleGpu() });
      const r1 = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "password: SuperSecret99!" }] }) });
      expect(r1.status).toBe(200);
      expect(r1.headers.get("x-rora-privacy-fallback")).toBe("local");
      expect((localBody as { messages: { content: string }[] }).messages[0].content).not.toContain("SuperSecret99!");
      expect(localAuth).toBe("Bearer local-sec");
      const r2 = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "password: SuperSecret99!" }], stream: true }) });
      expect(r2.status).toBe(200);
      expect(r2.headers.get("content-type")).toContain("text/event-stream");
      expect(r2.headers.get("x-rora-privacy-fallback")).toBe("local");
      expect(await r2.text()).toContain("data: [DONE]");
      const r3 = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "hi" }], local_only: true }) });
      expect(r3.status).toBe(200);
      expect(r3.headers.get("x-rora-privacy-fallback")).toBe("local");
    });
    expect(cloudCalls).toBe(0);
    await cloudMock.stop();
    await localMock.stop();
  });

  test("failover opt-in (default off, 2-cloud chain, 400 no breaker)", async () => {
    let localCalls = 0;
    let cloudCalls = 0;
    let groqCalls = 0;
    let badCalls = 0;
    const localMock = await startMockServer(async () => { localCalls++; return new Response(null, { status: 429 }); });
    const badMock = await startMockServer(async () => { badCalls++; return new Response(null, { status: 400 }); });
    const cloudMock = await startMockServer(async () => { cloudCalls++; return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] }); });
    const groqMock = await startMockServer(async () => { groqCalls++; return new Response(null, { status: 503 }); });
    await withEnv({ ...BASE_ENV, OLLAMA_URL: localMock.url, OPENAI_BASE_URL: cloudMock.url, GROQ_BASE_URL: groqMock.url }, async () => {
      const app = createApp({});
      const r1 = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
      expect(r1.status).toBe(429);
      expect(cloudCalls).toBe(0);
    });
    await withEnv({ ...BASE_ENV, RORA_CLOUD_FALLBACK: "true", RORA_CLOUD_FALLBACK_ORDER: "groq,openai", OPENAI_API_KEY: "***", GROQ_API_KEY: "gsk-test", OLLAMA_URL: localMock.url, OPENAI_BASE_URL: cloudMock.url, GROQ_BASE_URL: groqMock.url }, async () => {
      const app = createApp({});
      const r2 = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
      expect(r2.status).toBe(200);
      expect(r2.headers.get("x-rora-failover")?.startsWith("openai/")).toBe(true);
      expect(groqCalls).toBe(1);
    });
    await withEnv({ ...BASE_ENV, RORA_CLOUD_FALLBACK: "true", OLLAMA_URL: badMock.url, OPENAI_BASE_URL: cloudMock.url }, async () => {
      const app = createApp({});
      for (let i = 0; i < 4; i++) {
        const r = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
        expect(r.status).toBe(400);
      }
    });
    expect(cloudCalls).toBe(1);
    expect(badCalls).toBe(4);
    await localMock.stop();
    await badMock.stop();
    await cloudMock.stop();
    await groqMock.stop();
  });

  test("privacy blocks failover", async () => {
    let cloudCalls = 0;
    const localMock = await startMockServer(async () => new Response(null, { status: 503 }));
    const cloudMock = await startMockServer(async () => { cloudCalls++; return Response.json({}); });
    await withEnv({ ...BASE_ENV, RORA_CLOUD_FALLBACK: "true", OLLAMA_URL: localMock.url, OPENAI_BASE_URL: cloudMock.url }, async () => {
      const app = createApp({});
      const res = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "contact alice@example.com" }] }) });
      expect(res.status).toBe(503);
    });
    expect(cloudCalls).toBe(0);
    await localMock.stop();
    await cloudMock.stop();
  });

  test("GET /v1/models dynamic + anti-404 + dedup", async () => {
    let hits = 0;
    const localMock = await startMockServer(async (req) => {
      hits++;
      return Response.json({ data: [{ id: "qwen2.5-coder:14b" }, { id: "rora-auto" }] });
    });
    await withEnv({ ...BASE_ENV, OLLAMA_URL: `${localMock.url}/v1`, OPENAI_API_KEY: "***" }, async () => {
      const app = createApp({});
      const res = await app.request("/v1/models");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      const ids = body.data.map((m) => m.id);
      // Legacy v0.6 aliases stay published (backward compatibility contract).
      expect(ids).toContain("rora-auto");
      expect(ids).toContain("rora-fast");
      expect(ids).toContain("rora-slow");
      expect(ids).toContain("rora-cloud");
      // Commit 4: rora:* profiles are published alongside the legacy aliases.
      expect(ids).toContain("rora:auto");
      expect(ids).toContain("rora:autofrontier");
      expect(ids).toContain("rora:autofrontiergpu");
      expect(ids).toContain("rora:autofrontierfree");
      expect(ids).toContain("rora:code");
      expect(ids).toContain("rora:verify");
      expect(ids).toContain("qwen2.5-coder:14b");
      expect(new Set(ids).size).toBe(ids.length);
    });
    expect(hits).toBe(1);
    await localMock.stop();
  });

  test("GET /v1/models resilient on 500", async () => {
    const localMock = await startMockServer(async () => new Response(null, { status: 500 }));
    await withEnv({ ...BASE_ENV, OLLAMA_URL: localMock.url }, async () => {
      const app = createApp({});
      const res = await app.request("/v1/models");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      expect(body.data.map((m) => m.id)).toEqual(["rora-auto", "rora-fast", "rora-slow", "rora:auto", "rora:autofrontier", "rora:autofrontiergpu", "rora:autofrontierfree", "rora:code", "rora:local", "rora:fast", "rora:verify", "rora:verifyhq"]);
    });
    await localMock.stop();
  });
});