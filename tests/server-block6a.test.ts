import { afterAll, describe, expect, test } from "bun:test";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";

const CHAT = "/v1/chat/completions";

const savedAuthRequired = process.env.RORA_AUTH_REQUIRED;
delete process.env.RORA_AUTH_REQUIRED;
const savedRouterUrl = process.env.SEMANTIC_ROUTER_URL;
delete process.env.SEMANTIC_ROUTER_URL;
const savedCloudFallback = process.env.RORA_CLOUD_FALLBACK;
delete process.env.RORA_CLOUD_FALLBACK;
const savedOllamaUrl = process.env.OLLAMA_URL;

function makeUpstream(handler: (req: Request) => Response | Promise<Response>) {
  const state = { calls: 0 };
  const server = Bun.serve({
    port: 0,
    fetch: (req: Request) => {
      state.calls += 1;
      return handler(req);
    },
  });
  process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
  return { server, state };
}

const body = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });

async function post(app: ReturnType<typeof createApp>, payload: string) {
  return app.request(CHAT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: payload,
  });
}

describe("Blocco 6A - circuit breaker gate and error mapping (unified dispatch)", () => {
  test("circuit opens after 3 retryable failures then returns 503 circuit_open without upstream call", async () => {
    const up = makeUpstream(() => new Response("upstream error", { status: 500 }));
    try {
      const app = createApp({ ollama: ollamaEngine });
      for (let i = 0; i < 3; i++) {
        const r = await post(app, body);
        expect(r.status).toBe(500);
        const d = await r.json();
        expect(d.error.code).toBe("upstream_error");
      }
      expect(up.state.calls).toBe(3);

      const r4 = await post(app, body);
      expect(r4.status).toBe(503);
      const d4 = await r4.json();
      expect(d4.error.code).toBe("circuit_open");
      expect(d4.error.type).toBe("upstream_error");
      // circuit gate fired before fetch: upstream not called a 4th time
      expect(up.state.calls).toBe(3);
    } finally {
      up.server.stop(true);
    }
  });

  test("error mapping: pre_ttft failure on stream returns 503 upstream_error", async () => {
    const up = makeUpstream(
      () =>
        new Response("", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    try {
      const app = createApp({ ollama: ollamaEngine, preTtftTimeoutMs: 200 });
      const r = await post(app, JSON.stringify({ messages: [{ role: "user", content: "hi" }], stream: true }));
      expect(r.status).toBe(503);
      const d = await r.json();
      expect(d.error.code).toBe("upstream_error");
      expect(d.error.type).toBe("upstream_error");
    } finally {
      up.server.stop(true);
    }
  });

  test("error mapping: generic network error returns 502 upstream_unavailable", async () => {
    const up = makeUpstream(
      () =>
        new Response("invalid json", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    try {
      const app = createApp({ ollama: ollamaEngine });
      const r = await post(app, body);
      expect(r.status).toBe(502);
      const d = await r.json();
      expect(d.error.code).toBe("upstream_unavailable");
    } finally {
      up.server.stop(true);
    }
  });
});

afterAll(() => {
  if (savedAuthRequired !== undefined) process.env.RORA_AUTH_REQUIRED = savedAuthRequired;
  if (savedRouterUrl !== undefined) process.env.SEMANTIC_ROUTER_URL = savedRouterUrl;
  if (savedCloudFallback !== undefined) process.env.RORA_CLOUD_FALLBACK = savedCloudFallback;
  if (savedOllamaUrl !== undefined) process.env.OLLAMA_URL = savedOllamaUrl;
});
