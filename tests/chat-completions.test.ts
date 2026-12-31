import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";

interface MockUpstream {
  url: string;
  received: unknown[];
  stop(): void;
}

function mockUpstream(mode: "ok" | "slow" = "ok"): MockUpstream {
  const received: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { stream?: boolean; model?: string; messages?: unknown[] };
      received.push(body);
      if (mode === "slow") await new Promise((r) => setTimeout(r, 400));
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
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, received, stop: () => server.stop() };
}

const CHAT = "/v1/chat/completions";

// Shell environment may set SEMANTIC_ROUTER_URL; chat tests must run on the injected/mock ollama engine.
const savedSemanticRouterUrl = process.env.SEMANTIC_ROUTER_URL;
delete process.env.SEMANTIC_ROUTER_URL;

describe("POST /v1/chat/completions", () => {
  test("fast path returns OpenAI chat.completion JSON", async () => {
    const mock = mockUpstream();
    process.env.OLLAMA_URL = mock.url;
    try {
      const res = await createApp({ ollama: ollamaEngine }).request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { choices: { message: { content: string } }[] };
      expect(json.choices[0].message.content).toBe("pong");
    } finally {
      delete process.env.OLLAMA_URL;
      mock.stop();
    }
  });

  test("stream: true returns SSE", async () => {
    const mock = mockUpstream();
    process.env.OLLAMA_URL = mock.url;
    try {
      const res = await createApp({ ollama: ollamaEngine }).request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], stream: true }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const text = await res.text();
      expect(text).toContain("data:");
    } finally {
      delete process.env.OLLAMA_URL;
      mock.stop();
    }
  });

  test("PII is redacted before reaching upstream", async () => {
    const mock = mockUpstream();
    process.env.OLLAMA_URL = mock.url;
    try {
      const res = await createApp({ ollama: ollamaEngine }).request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "write to john@example.com" }] }),
      });
      expect(res.status).toBe(200);
      const sent = mock.received[0] as { messages: { content: string }[] };
      expect(sent.messages[0].content).toContain("[REDACTED_EMAIL]");
      expect(sent.messages[0].content).not.toContain("john@example.com");
    } finally {
      delete process.env.OLLAMA_URL;
      mock.stop();
    }
  });

  test("@vault injects context from temp vault", async () => {
    const vault = await mkdtemp(join(tmpdir(), "rora-vault-"));
    await writeFile(join(vault, "note.md"), "project rora status green", "utf-8");
    const mock = mockUpstream();
    process.env.OLLAMA_URL = mock.url;
    try {
      const res = await createApp({ ollama: ollamaEngine, obsidianVaultPath: vault }).request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "@vault project rora" }] }),
      });
      expect(res.status).toBe(200);
      const sent = mock.received[0] as { messages: { role: string; content: string }[] };
      expect(sent.messages.some((m) => m.role === "system" && m.content.includes("project rora status green"))).toBe(true);
    } finally {
      delete process.env.OLLAMA_URL;
      mock.stop();
    }
  });

  test("@vault degrades gracefully when vault is missing", async () => {
    const mock = mockUpstream();
    process.env.OLLAMA_URL = mock.url;
    try {
      const res = await createApp({ ollama: ollamaEngine, obsidianVaultPath: "/nonexistent/xyz" }).request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "@vault anything" }] }),
      });
      expect(res.status).toBe(200);
    } finally {
      delete process.env.OLLAMA_URL;
      mock.stop();
    }
  });

  test("X-ControlPlane-Explain adds headers and rora_plan", async () => {
    const mock = mockUpstream();
    process.env.OLLAMA_URL = mock.url;
    try {
      const res = await createApp({ ollama: ollamaEngine }).request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json", "X-ControlPlane-Explain": "true" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
      });
      expect(res.headers.get("X-Rora-Path")).toBe("fast");
      expect(res.headers.get("X-Rora-Privacy")).toBe("passthrough");
      const json = (await res.json()) as { rora_plan?: { path: string } };
      expect(json.rora_plan?.path).toBe("fast");
    } finally {
      delete process.env.OLLAMA_URL;
      mock.stop();
    }
  });

  test("upstream offline returns clean 502", async () => {
    process.env.OLLAMA_URL = "http://127.0.0.1:9";
    try {
      const res = await createApp({ ollama: ollamaEngine }).request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
      });
      expect(res.status).toBe(502);
      const json = (await res.json()) as { error: { code: string } };
      expect(json.error.code).toBe("upstream_unavailable");
    } finally {
      delete process.env.OLLAMA_URL;
    }
  });

  test("slow upstream returns 504 on wall-time timeout", async () => {
    const mock = mockUpstream("slow");
    process.env.OLLAMA_URL = mock.url;
    try {
      const res = await createApp({ ollama: ollamaEngine, upstreamTimeoutMs: 100 }).request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
      });
      expect(res.status).toBe(504);
      const json = (await res.json()) as { error: { code: string } };
      expect(json.error.code).toBe("upstream_timeout");
    } finally {
      delete process.env.OLLAMA_URL;
      mock.stop();
    }
  });

  test("malformed JSON body returns 400 invalid_body, not 500", async () => {
    const res = await createApp({ ollama: ollamaEngine }).request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not valid json",
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("invalid_body");
  });

  test("GET /health and POST /v1/plan stay backward compatible", async () => {
    const app = createApp();
    const health = await app.request("/health");
    expect(health.status).toBe(200);
    const plan = await app.request("/v1/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hi" }),
    });
    expect(plan.status).toBe(200);
    const json = (await plan.json()) as { path: string };
    expect(json.path).toBe("fast");
  });
});

afterAll(() => {
  if (savedSemanticRouterUrl !== undefined) process.env.SEMANTIC_ROUTER_URL = savedSemanticRouterUrl;
});