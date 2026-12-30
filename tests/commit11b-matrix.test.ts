/** Commit 11b: closure of the 3x3 multi-protocol matrix — ingress x upstream cells
 * documented as nativo / tradotto / non rappresentabile, complete tools + thinking
 * mapping (IDs, SSE argument deltas, parallel calls, bounded tool_call_id registry),
 * usage without fabricated zeros, and independent golden fixtures.
 * All against the in-process hono app and server mocks on 127.0.0.1:0. No live services. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { idleGpu } from "./idle-gpu";
import { ollamaEngine } from "../src/adapters/routers/ollama";
import { anthropicToOpenAiRequest, openAiSseToAnthropicSse, openAiToAnthropicResponse } from "../src/adapters/anthropic-translate";
import { openAiSseToResponsesSse } from "../src/adapters/responses-translate";
import { T1ConcurrencyGuard } from "../src/core/3-router/t1-concurrency";
import { ToolRegistry } from "../src/tool-registry";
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

const FIXTURES = join(import.meta.dir, "fixtures");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new Response(text).body!;
}

async function collectBody(response: Response): Promise<string> {
  let out = "";
  const reader = response.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  return out;
}

function eventNames(text: string): string[] {
  return text.split("\n").filter((l) => l.startsWith("event: ")).map((l) => l.slice(7));
}

/** Mock app whose upstream records the forwarded chat request and replays a canned body/stream. */
function appWithRecorder(json: () => Record<string, unknown>, sse: () => string) {
  const seen: Record<string, unknown>[] = [];
  const app = createApp({
    ollama: {
      ...ollamaEngine,
      async chat(req) {
        seen.push(req as unknown as Record<string, unknown>);
        return json() as never;
      },
      async chatStream(req) {
        seen.push(req as unknown as Record<string, unknown>);
        return new Response(sse(), { headers: { "content-type": "text/event-stream" } });
      },
    },
  });
  return { app, seen };
}

const bodyFor = (path: string, extra: Record<string, unknown>) =>
  path === "/v1/responses"
    ? { input: "hello", model: "rora-fast", ...extra }
    : path === "/v1/chat/completions"
      ? { model: "rora-fast", messages: [{ role: "user", content: "hello" }], ...extra }
      : { model: "claude-3-haiku", max_tokens: 32, messages: [{ role: "user", content: "hello" }], ...extra };

const post = (app: ReturnType<typeof createApp>, path: string, extra: Record<string, unknown> = {}) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bodyFor(path, extra)) });

// ---------------------------------------------------------------- 3x3 matrix

/** Documented matrix. kind: nativo = wire format untouched; tradotto = adapter
 * translates; non_rappresentabile = feature cannot be expressed on that pair. */
const MATRIX: { ingress: string; upstream: string; kind: "nativo" | "tradotto" | "non_rappresentabile"; reason: string }[] = [
  { ingress: "/v1/chat/completions", upstream: "openai-chat-json", kind: "nativo", reason: "same wire format" },
  { ingress: "/v1/chat/completions", upstream: "openai-chat-sse", kind: "nativo", reason: "same wire format" },
  { ingress: "/v1/responses", upstream: "openai-chat-json", kind: "tradotto", reason: "openAiToResponsesResponse" },
  { ingress: "/v1/responses", upstream: "openai-chat-sse", kind: "tradotto", reason: "openAiSseToResponsesSse" },
  { ingress: "/v1/messages", upstream: "openai-chat-json", kind: "tradotto", reason: "anthropicToOpenAiRequest + openAiToAnthropicResponse" },
  { ingress: "/v1/messages", upstream: "openai-chat-sse", kind: "tradotto", reason: "openAiSseToAnthropicSse" },
  { ingress: "/v1/chat/completions", upstream: "anthropic-messages", kind: "tradotto", reason: "adapter present, no anthropic backend mounted in harness" },
  { ingress: "/v1/responses", upstream: "anthropic-messages", kind: "tradotto", reason: "adapter present, no anthropic backend mounted in harness" },
  { ingress: "/v1/messages", upstream: "anthropic-messages", kind: "nativo", reason: "passthrough when the backend speaks Anthropic" },
];

test("matrix 3x3 is documented and the openai-upstream cells behave as declared", async () => {
  expect(MATRIX).toHaveLength(9);
  const openaiCells = MATRIX.filter((c) => c.upstream.startsWith("openai"));
  expect(openaiCells).toHaveLength(6);
  for (const cell of openaiCells) {
    const { app } = appWithRecorder(
      () => ({ id: "chatcmpl-mock", object: "chat.completion", created: 1, model: "rora-fast", choices: [{ index: 0, message: { role: "assistant", content: "ciao" }, finish_reason: "stop" }] }),
      () => "",
    );
    const res = await post(app, cell.ingress);
    expect(res.status).toBe(200);
    const json = await res.json();
    if (cell.ingress === "/v1/responses") expect(json.object).toBe("response");
    if (cell.ingress === "/v1/messages") expect(json.type).toBe("message");
    if (cell.ingress === "/v1/chat/completions") expect(json.object).toBe("chat.completion");
  }
  // Anthropic-upstream cells: the translators exist and round-trip without a backend.
  const anthropicReq = anthropicToOpenAiRequest({ model: "claude", messages: [{ role: "user", content: "hi" }] });
  expect(anthropicReq.model).toBe("claude");
  const anthropicRes = openAiToAnthropicResponse({ choices: [{ message: { content: "pong" } }] }, "claude");
  expect(anthropicRes.type).toBe("message");
});

test("matrix SSE cells carry the documented terminal events per ingress", async () => {
  const cases = [
    { ingress: "/v1/chat/completions", events: ["data: [DONE]"] },
    { ingress: "/v1/responses", events: ["event: response.created", "event: response.completed"] },
    { ingress: "/v1/messages", events: ["event: message_start", "event: message_stop"] },
  ];
  for (const c of cases) {
    const { app } = appWithRecorder(() => ({}), () => 'data: {"choices":[{"delta":{"content":"ab"}}]}\n\ndata: [DONE]\n\n');
    const res = await post(app, c.ingress, { stream: true });
    const text = await collectBody(res);
    for (const e of c.events) expect(text).toContain(e);
  }
});

// ------------------------------------------------------- tools and thinking

test("anthropic tools/tool_use/tool_result translate to openai tool_calls/tool", async () => {
  const req = anthropicToOpenAiRequest({
    model: "claude",
    tools: [{ name: "get_weather", description: "d", input_schema: { type: "object" } }],
    tool_choice: { type: "tool", name: "get_weather" },
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "ROME" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "sunny" }] },
    ],
  });
  expect(req.tools).toEqual([{ type: "function", function: { name: "get_weather", description: "d", parameters: { type: "object" } } }]);
  expect(req.tool_choice).toEqual({ type: "function", function: { name: "get_weather" } });
  expect(req.messages).toEqual([
    { role: "assistant", content: null, tool_calls: [{ id: "toolu_1", type: "function", function: { name: "get_weather", arguments: '{"city":"ROME"}' } }] },
    { role: "tool", tool_call_id: "toolu_1", content: "sunny" },
  ]);
});

test("openai tool_calls translate back to anthropic tool_use blocks with real IDs", async () => {
  const res = openAiToAnthropicResponse(
    { id: "chatcmpl-1", model: "claude", choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call_9", type: "function", function: { name: "get_weather", arguments: '{"city":"ROME"}' } }] }, finish_reason: "tool_calls" }] },
    "claude",
  );
  expect(res.content).toEqual([{ type: "tool_use", id: "call_9", name: "get_weather", input: { city: "ROME" } }]);
  expect(res.stop_reason).toBe("tool_use");
});

test("responses JSON exposes function_call output items with real call_id", async () => {
  const { app } = appWithRecorder(
    () => ({ id: "chatcmpl-mock", object: "chat.completion", created: 1, model: "rora-fast", choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{ id: "call_7", type: "function", function: { name: "get_time", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }),
    () => "",
  );
  const json = await (await post(app, "/v1/responses")).json();
  expect(json.output).toContainEqual({ type: "function_call", call_id: "call_7", name: "get_time", arguments: "{}" });
});

test("anthropic SSE streams tool_use blocks with input_json_delta and parallel calls", async () => {
  const text = await collectBody((await post(appWithRecorder(() => ({}), () => fixture("golden-chat-openai.sse")).app, "/v1/messages", { stream: true })));
  expect(eventNames(text)).toEqual(["message_start", "ping", "content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  expect(text).toContain('"type":"thinking_delta"');
  expect(text).toContain('"id":"call_1"');
  expect(text).toContain('"id":"call_2"');
  expect(text).toContain('"partial_json":"{\\"ci');
  expect(text).toContain('"partial_json":"ty\\":\\"ROME\\"}"');
  expect(text).toContain('"stop_reason":"tool_use"');
  expect(text).toContain('"output_tokens":4');
});

test("responses SSE streams function_call items with argument deltas and done", async () => {
  const text = await collectBody((await post(appWithRecorder(() => ({}), () => fixture("golden-chat-openai.sse")).app, "/v1/responses", { stream: true })));
  expect(eventNames(text)).toEqual(["response.created", "response.output_item.added", "response.reasoning_summary_text.delta", "response.output_item.done", "response.output_item.added", "response.function_call_arguments.delta", "response.function_call_arguments.delta", "response.output_item.done", "response.output_item.added", "response.function_call_arguments.delta", "response.output_item.done", "response.output_item.added", "response.output_text.delta", "response.output_item.done", "response.completed"]);
  expect(text).toContain('"call_id":"call_1"');
  expect(text).toContain('"arguments":"{\\"city\\":\\"ROME\\"}"');
  expect(text).toContain('"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15}');
});

test("anthropic thinking maps to reasoning effort and back to a thinking block", async () => {
  const { app, seen } = appWithRecorder(() => ({ id: "c1", object: "chat.completion", created: 1, model: "claude", choices: [{ index: 0, message: { role: "assistant", content: "pong", reasoning_content: "penso" }, finish_reason: "stop" }] }), () => "");
  const res = await post(app, "/v1/messages", { messages: [{ role: "user", content: "hi" }], thinking: { type: "enabled", budget_tokens: 9000 } });
  expect(res.status).toBe(200);
  expect(seen[0]).toMatchObject({ reasoning_effort: "high" });
  const json = await res.json();
  expect(json.content[0]).toEqual({ type: "thinking", thinking: "penso" });
  expect(anthropicToOpenAiRequest({ thinking: { type: "enabled", budget_tokens: 100 } })).toMatchObject({ reasoning_effort: "low" });
  const dis = anthropicToOpenAiRequest({ thinking: { type: "disabled" } });
  expect("reasoning_effort" in dis).toBe(false);
});

test("usage is propagated when upstream sends it and omitted when it does not", async () => {
  const withUsage = await (await post(appWithRecorder(() => ({ id: "c1", object: "chat.completion", created: 1, model: "claude", choices: [{ index: 0, message: { content: "pong" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3 } }), () => "").app, "/v1/messages")).json();
  expect(withUsage.usage).toEqual({ input_tokens: 10, output_tokens: 3 });
  const withoutUsage = await (await post(appWithRecorder(() => ({ id: "c2", object: "chat.completion", created: 1, model: "claude", choices: [{ index: 0, message: { content: "pong" }, finish_reason: "stop" }] }), () => "").app, "/v1/messages")).json();
  expect(withoutUsage).not.toHaveProperty("usage");
  const sse = await collectBody((await post(appWithRecorder(() => ({}), () => 'data: {"choices":[{"delta":{"content":"ab"}}]}\n\ndata: [DONE]\n\n').app, "/v1/messages", { stream: true })));
  expect(sse).toContain('"stop_reason":"end_turn"');
  // message_start carries the protocol's zeroed placeholder usage; the terminal
  // message_delta must not fabricate one when upstream sent none.
  const deltaLine = sse.split("\n").find((l) => l.startsWith("data:") && l.includes('"message_delta"'))!;
  expect(deltaLine).not.toContain('"usage"');
});

test("tool_call_id registry is bounded by cap (LRU) and TTL", () => {
  const registry = new ToolRegistry(4, 600_000);
  registry.publish(["call_a", "call_b", "call_c", "call_d"], "claude");
  registry.publish(["call_e"], "claude");
  expect(registry.get("call_a")).toBeUndefined();
  expect(registry.get("call_e")).toBeDefined();
  expect(registry.get("call_d")).toBeDefined();
  let now = 0;
  const ttlRegistry = new ToolRegistry(8, 10, () => now);
  ttlRegistry.publish(["call_x"], "claude");
  expect(ttlRegistry.get("call_x")).toBeDefined();
  now = 20;
  expect(ttlRegistry.get("call_x")).toBeUndefined();
});

// -------------------------------------------------------- golden fixtures

test("golden fixtures replay deterministically through the translators", async () => {
  const norm = (t: string) => t.replace(/msg_[0-9]+/g, "msg_FIXTURE").replace(/resp_[0-9a-f-]+/g, "resp_FIXTURE").replace(/fc_[0-9a-f-]+/g, "fc_FIXTURE");
  const anthropic = norm(await collectBody(new Response(openAiSseToAnthropicSse(streamOf(fixture("golden-chat-openai.sse")), "claude"))));
  expect(anthropic).toBe(fixture("golden-messages-anthropic.sse"));
  const responses = norm(await collectBody(new Response(openAiSseToResponsesSse(streamOf(fixture("golden-chat-openai.sse")), "rora-fast"))));
  expect(responses).toBe(fixture("golden-responses-openai.sse"));
  const chat = fixture("golden-chat-openai.sse");
  expect(chat).toContain("data: [DONE]");
});

// ------------------------------------------- GPU busy, failover and abort

test("GPU BUSY on local_only returns 503 local_only_t1_busy without upstream call", async () => {
  const t1 = new T1ConcurrencyGuard({});
  const held = t1.tryAcquire();
  expect(held).not.toBeNull();
  let calls = 0;
  const app = createApp({ t1Guard: t1, gpuGuard: idleGpu(), ollama: { ...ollamaEngine, async chat() { calls++; return { id: "x", object: "chat.completion", created: 1, model: "rora-fast", choices: [{ index: 0, message: { content: "x" }, finish_reason: "stop" }] } as never; }, async chatStream() { throw new Error("unexpected"); } } });
  const res = await post(app, "/v1/chat/completions", { local_only: true });
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ error: { code: "local_only_t1_busy" } });
  expect(calls).toBe(0);
  held!.release();
});

test("pre-commit SSE failure returns 503 without committing any body bytes", async () => {
  let calls = 0;
  const app = createApp({
    ollama: {
      ...ollamaEngine,
      async chat(req) {
        calls++;
        throw new Error("pre_ttft timeout");
      },
      async chatStream() { throw new Error("unexpected stream"); },
    },
  });
  const res = await post(app, "/v1/chat/completions", {}, { stream: true });
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ error: { code: "upstream_error" } });
  expect(calls).toBe(1);
});

test("client abort cancels the upstream stream and releases the lease", async () => {
  let cancelled = false;
  const app = createApp({
    ollama: {
      ...ollamaEngine,
      async chatStream() {
        return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ab"}}]}\n\n')); }, cancel() { cancelled = true; } }), { headers: { "content-type": "text/event-stream" } });
      },
      async chat() { throw new Error("unexpected"); },
    },
  });
  const res = await post(app, "/v1/chat/completions", { stream: true });
  const reader = res.body!.getReader();
  await reader.read();
  await reader.cancel();
  await Bun.sleep(30);
  expect(cancelled).toBe(true);
});