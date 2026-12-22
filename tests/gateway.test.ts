import { afterAll, describe, expect, test } from "bun:test";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";
import type { AppGrant } from "../src/core/0-gateway/auth-budget";

const CHAT = "/v1/chat/completions";

const savedAuthRequired = process.env.RORA_AUTH_REQUIRED;
delete process.env.RORA_AUTH_REQUIRED;
const savedRouterUrl = process.env.SEMANTIC_ROUTER_URL;
delete process.env.SEMANTIC_ROUTER_URL;

function mockUpstream(): { url: string; calls: number; stop: () => void } {
  const state = { calls: 0 };
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      state.calls += 1;
      return Response.json({ id: "x", object: "chat.completion", created: 1, model: "mock", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] });
    },
  });
  process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
  return { url: `http://127.0.0.1:${server.port}`, get calls() { return state.calls; }, stop: () => server.stop() };
}

const apps: AppGrant[] = [
  { id: "app-a", grants: ["chat"], virtual_key: "key-a", max_requests_per_day: 2 },
  { id: "app-b", grants: ["chat"] },
];

describe("gateway auth, budget and idempotency", () => {
  test("virtual key enforced when RORA_AUTH_REQUIRED=true", async () => {
    process.env.RORA_AUTH_REQUIRED = "***";
    try {
      const up = mockUpstream();
      const app = createApp({ ollama: ollamaEngine, apps });
      const wrong = await app.request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer wrong-key" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], app_id: "app-a" }),
      });
      expect(wrong.status).toBe(401);
      const ok = await app.request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer key-a" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], app_id: "app-a" }),
      });
      expect(ok.status).toBe(200);
      up.stop();
    } finally {
      delete process.env.RORA_AUTH_REQUIRED;
    }
  });

  test("no auth required by default", async () => {
    const up = mockUpstream();
    const app = createApp({ ollama: ollamaEngine, apps });
    const res = await app.request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    up.stop();
  });

  test("daily budget returns 429 when exceeded", async () => {
    const up = mockUpstream();
    const app = createApp({ ollama: ollamaEngine, apps });
    const body = JSON.stringify({ messages: [{ role: "user", content: "hi" }], app_id: "app-a" });
    const r1 = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body });
    const r2 = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body });
    const r3 = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    up.stop();
  });

  test("Idempotency-Key replays without hitting upstream twice", async () => {
    const up = mockUpstream();
    const app = createApp({ ollama: ollamaEngine, apps });
    const body = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });
    const r1 = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "idem-1" }, body });
    const r2 = await app.request(CHAT, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "idem-1" }, body });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("X-Rora-Idempotent-Replay")).toBe("true");
    expect(up.calls).toBe(1);
    up.stop();
  });
});

afterAll(() => {
  if (savedAuthRequired !== undefined) process.env.RORA_AUTH_REQUIRED = savedAuthRequired;
  if (savedRouterUrl !== undefined) process.env.SEMANTIC_ROUTER_URL = savedRouterUrl;
});