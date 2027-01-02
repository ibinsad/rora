import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";

const CHAT = "/v1/chat/completions";
const savedRouterUrl = process.env.SEMANTIC_ROUTER_URL;
delete process.env.SEMANTIC_ROUTER_URL;

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} chaos ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures += 1;
}

async function main() {
  // Upstream 503.
  {
    const server = Bun.serve({ port: 0, fetch: () => new Response("boom", { status: 503 }) });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const res = await createApp({ ollama: ollamaEngine }).request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    check("upstream 503 -> 503", res.status === 503, String(res.status));
    server.stop();
  }

  // Upstream slow -> 504.
  {
    const server = Bun.serve({
      port: 0,
      fetch: async () => {
        await new Promise((r) => setTimeout(r, 400));
        return Response.json({ id: "x", object: "chat.completion", created: 1, model: "mock", choices: [] });
      },
    });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const res = await createApp({ ollama: ollamaEngine, upstreamTimeoutMs: 100 }).request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    check("upstream slow -> 504", res.status === 504, String(res.status));
    server.stop();
  }

  // Vault missing -> graceful 200.
  {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ id: "x", object: "chat.completion", created: 1, model: "mock", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }),
    });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const res = await createApp({ ollama: ollamaEngine, obsidianVaultPath: join(tmpdir(), "rora-missing-vault") }).request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "@vault project rora" }] }),
    });
    check("vault missing -> 200", res.status === 200, String(res.status));
    server.stop();
  }

  // Vault corrupt (note file that is a directory) -> graceful 200.
  {
    const vault = await mkdtemp(join(tmpdir(), "rora-corrupt-vault-"));
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ id: "x", object: "chat.completion", created: 1, model: "mock", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }),
    });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const res = await createApp({ ollama: ollamaEngine, obsidianVaultPath: vault }).request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "@vault project rora" }] }),
    });
    check("vault corrupt -> 200", res.status === 200, String(res.status));
    server.stop();
  }

  // Circuit breaker opens after 3 consecutive failures.
  {
    const server = Bun.serve({ port: 0, fetch: () => new Response("boom", { status: 500 }) });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const app = createApp({ ollama: ollamaEngine });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await app.request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
      });
      statuses.push(res.status);
    }
    check("breaker opens after 3 failures", statuses.slice(0, 3).every((s) => s === 500) && statuses[3] === 503, statuses.join(","));
    server.stop();
  }

  // Stream stall -> stream_idle_timeout, no leaked stream.
  {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'); } })),
    });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const app = createApp({ ollama: ollamaEngine, streamIdleTimeoutMs: 120 });
    const res = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], stream: true }) });
    let stalled = false;
    try { const reader = res.body!.getReader(); await reader.read(); await reader.read(); } catch (e) { stalled = /stream_idle_timeout/.test(String(e)); }
    check("stall -> stream_idle_timeout", stalled, String(stalled));
    check("stall releases stream", app.inFlightTotal() === 0, String(app.inFlightTotal()));
    server.stop();
  }

  // Malformed SSE frame -> stream ends without data (gateway commits SSE then the
  // prefix read fails), slot released, no crash.
  {
    const server = Bun.serve({ port: 0, fetch: () => new Response("data: {oops\n\n") });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const app = createApp({ ollama: ollamaEngine });
    const res = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], stream: true }) });
    let emptyDone = false;
    try { const reader = res.body!.getReader(); const { value, done } = await reader.read(); emptyDone = done && value === undefined; } catch { /* stream error also acceptable */ }
    check("frame spezzato -> stream ends clean", res.status === 200 && emptyDone, `${res.status} ${emptyDone}`);
    check("frame spezzato releases stream", app.inFlightTotal() === 0, String(app.inFlightTotal()));
    server.stop();
  }

  // Clean EOF after a complete frame -> 200, stream drains, no leak.
  {
    const server = Bun.serve({ port: 0, fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'); c.close(); } })) });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const app = createApp({ ollama: ollamaEngine });
    const res = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], stream: true }) });
    let drained = false;
    try { const reader = res.body!.getReader(); while (true) { const { done } = await reader.read(); if (done) { drained = true; break; } } } catch { /* drain error */ }
    check("eof after frame -> 200 drained", res.status === 200 && drained, `${res.status} ${drained}`);
    check("eof releases stream", app.inFlightTotal() === 0, String(app.inFlightTotal()));
    server.stop();
  }

  // Client abort mid-stream -> client_abort, slot released.
  {
    const server = Bun.serve({ port: 0, fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'); } })) });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const app = createApp({ ollama: ollamaEngine });
    const controller = new AbortController();
    const res = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], stream: true }), signal: controller.signal });
    const reader = res.body!.getReader();
    await reader.read();
    controller.abort();
    let aborted = false;
    try { await reader.read(); } catch { aborted = true; }
    check("abort race -> abort observed", aborted, String(aborted));
    check("abort releases slot", app.inFlightTotal() === 0, String(app.inFlightTotal()));
    server.stop();
  }

  // 429 cooldown: last attempt keeps the v0.5 passthrough contract (fetch per
  // request); with a fallback target the cooled engine is skipped without a fetch.
  {
    let hits = 0;
    const server = Bun.serve({ port: 0, fetch: () => { hits++; return new Response("rate", { status: 429, headers: { "retry-after": "30" } }); } });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const app = createApp({ ollama: ollamaEngine });
    const first = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }) });
    const second = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }) });
    check("429 recorded", first.status === 429, String(first.status));
    check("last-attempt passthrough fetches", second.status === 429 && hits === 2, `${second.status} hits=${hits}`);
    check("Retry-After preserved", second.headers.get("Retry-After") !== null, String(second.headers.get("Retry-After")));
    server.stop();
  }

  // Breaker open -> circuit_open without dispatch; after cooldown the probe drains.
  {
    let hits = 0;
    const server = Bun.serve({ port: 0, fetch: () => { hits++; return hits <= 3 ? new Response("boom", { status: 500 }) : Response.json({ id: "x", object: "chat.completion", created: 1, model: "mock", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }); } });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const app = createApp({ ollama: ollamaEngine });
    for (let i = 0; i < 3; i++) await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }) });
    const open = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }) });
    const openBody = await open.json() as { error?: { code?: string } };
    check("breaker open -> circuit_open", open.status === 503 && openBody.error?.code === "circuit_open" && hits === 3, `${open.status} ${openBody.error?.code} hits=${hits}`);
    await new Promise((r) => setTimeout(r, 5200));
    const probe = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }) });
    check("probe drains after cooldown", probe.status === 200, String(probe.status));
    const after = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello-drain" }] }) });
    check("breaker closed after drain", after.status === 200 && hits === 5, `${after.status} hits=${hits}`);
    server.stop();
  }

  console.log(`chaos-resilience: ${failures === 0 ? "ALL PASS" : failures + " FAILURES"}`);
  if (savedRouterUrl !== undefined) process.env.SEMANTIC_ROUTER_URL = savedRouterUrl;
  process.exit(failures === 0 ? 0 : 1);
}

await main();