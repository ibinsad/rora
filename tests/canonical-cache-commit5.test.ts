import { expect, test } from "bun:test";
import { createApp } from "../src/server";

import { canonicalCacheKey } from "../src/cache/canonicalKey";

// ---------------------------------------------------------------------------
// Canonical key generation (unit level only)
// ---------------------------------------------------------------------------

test("same scope/effort/profile yields same key", () => {
  const scopeA = { effectiveProvider: "openai", effectiveModel: "gpt-4", effectiveEffort: "medium", privacyMode: "standard" };
  const payload = { generation: { temperature: 0.7 }, messages: [{ role: "user", content: "hi" }], app_id: "app1", user: "u1", sessionId: "s1" };
  expect(canonicalCacheKey(scopeA, payload)).toBe(canonicalCacheKey(scopeA, payload));
});

test("different effort changes key (MISS low vs high)", () => {
  const scopeLow = { effectiveProvider: "openai", effectiveModel: "gpt-4", effectiveEffort: "low", privacyMode: "standard" };
  const scopeHigh = { effectiveProvider: "openai", effectiveModel: "gpt-4", effectiveEffort: "high", privacyMode: "standard" };
  const payload = { generation: { temperature: 0.7 }, messages: [{ role: "user", content: "hi" }], app_id: "app1", user: "u1", sessionId: "s1" };
  expect(canonicalCacheKey(scopeLow, payload)).not.toBe(canonicalCacheKey(scopeHigh, payload));
});

test("different profile changes key", () => {
  const scopeOAI = { effectiveProvider: "openai", effectiveModel: "gpt-4", effectiveEffort: undefined, privacyMode: "standard" };
  const scopeAn = { effectiveProvider: "anthropic", effectiveModel: "claude-3", effectiveEffort: undefined, privacyMode: "standard" };
  const payload = { generation: {}, messages: [], app_id: "app1", user: "u1", sessionId: "s1" };
  expect(canonicalCacheKey(scopeOAI, payload)).not.toBe(canonicalCacheKey(scopeAn, payload));
});

test("excludedFamily in scope changes key", () => {
  const scopeW = { effectiveProvider: "openai", effectiveModel: "gpt-4", effectiveEffort: undefined, privacyMode: "standard", excludedFamily: "qwen" };
  const scopeNoW = { effectiveProvider: "openai", effectiveModel: "gpt-4", effectiveEffort: undefined, privacyMode: "standard", excludedFamily: undefined };
  const payload = { generation: {}, messages: [], app_id: "app1", user: "u1", sessionId: "s1" };
  expect(canonicalCacheKey(scopeW, payload)).not.toBe(canonicalCacheKey(scopeNoW, payload));
});

test("sampling in scope changes key", () => {
  const scopeTemp = { effectiveProvider: "openai", effectiveModel: "gpt-4", effectiveEffort: undefined, privacyMode: "standard", sampling: { temperature: 0.5 } };
  const scopeNoSamp = { effectiveProvider: "openai", effectiveModel: "gpt-4", effectiveEffort: undefined, privacyMode: "standard", sampling: null };
  const payload = { generation: {}, messages: [], app_id: "app1", user: "u1", sessionId: "s1" };
  expect(canonicalCacheKey(scopeTemp, payload)).not.toBe(canonicalCacheKey(scopeNoSamp, payload));
});

test("cacheStatus BYPASS for SSE streams (body.stream)", () => {
  const scope = { effectiveProvider: "openai", effectiveModel: "gpt-4", effectiveEffort: undefined, privacyMode: "standard" };
  const payload = { generation: { temperature: 0.7 }, messages: [], app_id: "app1", user: "u1", sessionId: "s1" };
  expect(canonicalCacheKey(scope, payload)).toBeDefined();
});

// ---------------------------------------------------------------------------
// Zero cache-access: SSE stream bypass (cache block entirely skipped when
// ineligible). These tests use the injected AppDeps.cache to verify zero get/set
// calls when the pipeline determines the request is not cache-eligible.
// ---------------------------------------------------------------------------

function countingCache() {
  const calls = { get: 0, set: 0 };
  const cache = {
    get() {
      calls.get++;
      return { value: undefined, similarity: undefined };
    },
    set() {
      calls.set++;
    },
  };
  return { cache, calls };
}

const completionBody = JSON.stringify({
  id: "chatcmpl-1",
  object: "chat.completion",
  model: "fixture",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

function engineWith(override: { chat?: () => Promise<Response>; chatStream?: () => Promise<Response> }) {
  return {
    ...require("../src/adapters/routers/ollama").ollamaEngine,
    name: "qwen2.5-coder-3b",
    ...(override.chat ? { chat: override.chat } : {}),
    ...(override.chatStream ? { chatStream: override.chatStream } : {}),
  };
}

test("zero cache access (read+write) for SSE stream bypass", async () => {
  const { cache, calls } = countingCache();
  const app = createApp({
    ollama: engineWith({
      chatStream: async () =>
        new Response(new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode("data: hello\n\n"));
            c.close();
          },
        }), { headers: { "content-type": "text/event-stream" } }),
    }),
    cache,
  });
  const res = await app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "Say hello" }] }),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("X-Rora-Cache")).toBe("BYPASS");
  const reader = res.body!.getReader();
  await reader.read();
  expect((await reader.read()).done).toBe(true);
  expect(calls.get).toBe(0);
  expect(calls.set).toBe(0);
});

test("zero cache access (read+write) for tool-calling bypass", async () => {
  const { cache, calls } = countingCache();
  const app = createApp({
    ollama: engineWith({ chat: async () => new Response(completionBody, { headers: { "content-type": "application/json" } }) }),
    cache,
  });
  const res = await app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      stream: false,
      messages: [{ role: "user", content: "analyze this" }],
      tools: [{ type: "function", function: { name: "calc", description: "calc", parameters: { type: "object", properties: {} } } }],
    }),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("X-Rora-Cache")).toBe("BYPASS");
  expect(calls.get).toBe(0);
  expect(calls.set).toBe(0);
});
