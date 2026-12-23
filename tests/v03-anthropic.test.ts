import { describe, expect, test } from "bun:test";
import { createApp } from "../src/server";
import { generateAgentConnectConfig } from "../src/cli/connect";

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

describe("v0.3 native Anthropic /v1/messages", () => {
  test("basic JSON + system translation and Anthropic response shape", async () => {
    let localBody: unknown;
    const localMock = await startMockServer(async (req) => {
      localBody = await req.json();
      return Response.json({ choices: [{ message: { role: "assistant", content: "ciao!" }, finish_reason: "stop", usage: { prompt_tokens: 10, completion_tokens: 3 } }] });
    });
    await withEnv({ ...BASE_ENV, OLLAMA_URL: localMock.url, OLLAMA_MODEL: "qwen2.5:7b" }, async () => {
      const app = createApp({});
      const res = await app.request("/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ system: "You are terse", model: "rora-auto", max_tokens: 128, messages: [{ role: "user", content: "ciao" }] }) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { type: string; role: string; content: { type: string; text: string }[]; stop_reason: string; usage: { input_tokens: number; output_tokens: number } };
      expect(body.type).toBe("message");
      expect(body.role).toBe("assistant");
      expect(body.content).toEqual([{ type: "text", text: "ciao!" }]);
      expect(body.stop_reason).toBe("end_turn");
      expect(body.usage).toEqual({ input_tokens: expect.any(Number), output_tokens: expect.any(Number) });
      const up = localBody as { model: string; max_tokens: number; messages: { role: string; content: string }[] };
      expect(up.model).toBe("qwen2.5:7b");
      expect(up.max_tokens).toBe(128);
      expect(up.messages[0]).toEqual({ role: "system", content: "You are terse" });
      expect(up.messages[1]).toEqual({ role: "user", content: "ciao" });
    });
    await localMock.stop();
  });

  test("tool_use + tool_result translation and tool_calls response", async () => {
    let localBody: unknown;
    const localMock = await startMockServer(async (req) => {
      localBody = await req.json();
      return Response.json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "tu_2", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Rome\"}" } }] }, finish_reason: "tool_calls" }] });
    });
    await withEnv({ ...BASE_ENV, OLLAMA_URL: localMock.url, OLLAMA_MODEL: "qwen2.5:7b" }, async () => {
      const app = createApp({});
      const res = await app.request("/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "rora-auto", tools: [{ name: "get_weather", description: "weather", input_schema: { type: "object", properties: { city: { type: "string" } } } }], messages: [{ role: "user", content: [{ type: "text", text: "temp?" }] }, { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "get_weather", input: { city: "Rome" } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "22C" }] }] }) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { content: { type: string; id: string; name: string; input: unknown }[]; stop_reason: string };
      expect(body.content).toEqual([{ type: "tool_use", id: "tu_2", name: "get_weather", input: { city: "Rome" } }]);
      expect(body.stop_reason).toBe("tool_use");
      const up = localBody as { tools: { type: string; function: { name: string; parameters: unknown } }[]; messages: { role: string; tool_call_id?: string; content?: unknown }[] };
      expect(up.tools[0].type).toBe("function");
      expect(up.tools[0].function.name).toBe("get_weather");
      expect(up.tools[0].function.parameters).toEqual({ type: "object", properties: { city: { type: "string" } } });
      expect(up.messages).toContainEqual({ role: "tool", tool_call_id: "tu_1", content: "22C" });
    });
    await localMock.stop();
  });

  test("streaming SSE translation emits Anthropic events", async () => {
    const localMock = await startMockServer(async () => new Response("data: {\"choices\":[{\"delta\":{\"content\":\"He\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"llo\"}}]}\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }));
    await withEnv({ ...BASE_ENV, OLLAMA_URL: localMock.url, OLLAMA_MODEL: "qwen2.5:7b" }, async () => {
      const app = createApp({});
      const res = await app.request("/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "rora-auto", stream: true, messages: [{ role: "user", content: "hi" }] }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const text = await res.text();
      expect(text).toContain("event: message_start");
      expect(text).toContain("event: content_block_delta");
      expect(text).toContain("He");
      expect(text).toContain("llo");
      expect(text).toContain("event: message_stop");
    });
    await localMock.stop();
  });

  test("privacy redaction + cloud hard-guard on /v1/messages", async () => {
    let cloudCalls = 0;
    let localBody: unknown;
    const cloudMock = await startMockServer(async () => { cloudCalls++; return Response.json({}); });
    const localMock = await startMockServer(async (req) => {
      localBody = await req.json();
      return Response.json({ choices: [{ message: { role: "assistant", content: "x" }, finish_reason: "stop" }] });
    });
    await withEnv({ ...BASE_ENV, LOCAL_LLM_API_KEY: "Bearer local-sec", OLLAMA_URL: localMock.url, OPENAI_BASE_URL: cloudMock.url }, async () => {
      const app = createApp({});
      const res = await app.request("/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "password: SuperSecret99!" }] }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-rora-privacy-fallback")).toBe("local");
      expect((localBody as { messages: { content: string }[] }).messages[0].content).not.toContain("SuperSecret99!");
    });
    expect(cloudCalls).toBe(0);
    await cloudMock.stop();
    await localMock.stop();
  });

  test("rora connect claude-code exports ANTHROPIC_BASE_URL and native endpoint", () => {
    const cfg = generateAgentConnectConfig("claude-code", {});
    expect(cfg.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:4000");
    expect(cfg.notes).toContain("/v1/messages");
  });
});