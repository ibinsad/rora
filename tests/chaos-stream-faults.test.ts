import { expect, test } from "bun:test";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";

const gpuGuard = { getSnapshot: () => ({ effectiveState: "IDLE", state: "IDLE", isStale: false }) } as NonNullable<Parameters<typeof createApp>[0]>["gpuGuard"];
const CHAT = "/v1/chat/completions";
const sse = (body: string) => ({ method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], stream: true }) });

test("chaos stream faults: stall, malformed frame, eof, abort race", async () => {
  const saved = process.env.OLLAMA_URL;
  try {
    // stall -> stream_idle_timeout, slot released.
    {
      const server = Bun.serve({ port: 0, fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'); } })) });
      process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
      const app = createApp({ gpuGuard, ollama: ollamaEngine, streamIdleTimeoutMs: 120 });
      const res = await app.request(CHAT, sse("x"));
      let stalled = false;
      try { const reader = res.body!.getReader(); await reader.read(); await reader.read(); } catch (e) { stalled = /stream_idle_timeout/.test(String(e)); }
      expect(stalled).toBe(true);
      expect(app.inFlightTotal()).toBe(0);
      server.stop();
    }
    // malformed frame -> pre-TTFT read fails before commit -> 503 upstream_error.
    {
      const server = Bun.serve({ port: 0, fetch: () => new Response("data: {oops\n\n") });
      process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
      const app = createApp({ gpuGuard, ollama: ollamaEngine });
      const res = await app.request(CHAT, sse("x"));
      const body = await res.json() as { error?: { code?: string } };
      expect(res.status).toBe(503);
      expect(body.error?.code).toBe("upstream_error");
      expect(app.inFlightTotal()).toBe(0);
      server.stop();
    }
    // clean EOF after a complete frame -> 200, drains, slot released.
    {
      const server = Bun.serve({ port: 0, fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'); c.close(); } })) });
      process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
      const app = createApp({ gpuGuard, ollama: ollamaEngine });
      const res = await app.request(CHAT, sse("x"));
      const reader = res.body!.getReader();
      let drained = false;
      while (true) { const { done } = await reader.read(); if (done) { drained = true; break; } }
      expect(res.status).toBe(200);
      expect(drained).toBe(true);
      expect(app.inFlightTotal()).toBe(0);
      server.stop();
    }
    // abort race -> client_abort, slot released.
    {
      const server = Bun.serve({ port: 0, fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'); } })) });
      process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
      const app = createApp({ gpuGuard, ollama: ollamaEngine });
      const controller = new AbortController();
      const res = await app.request(CHAT, { ...sse("x"), signal: controller.signal });
      const reader = res.body!.getReader();
      await reader.read();
      controller.abort();
      let aborted = false;
      try { await reader.read(); } catch { aborted = true; }
      expect(aborted).toBe(true);
      expect(app.inFlightTotal()).toBe(0);
      const traceRows = (await (await app.request("/api/traces")).json()) as Array<{ decision_receipt?: { terminal_reason?: string } }>;
      expect(traceRows[0]?.decision_receipt?.terminal_reason).toBe("client_abort");
      server.stop();
    }
  } finally {
    if (saved !== undefined) process.env.OLLAMA_URL = saved;
    else delete process.env.OLLAMA_URL;
  }
});