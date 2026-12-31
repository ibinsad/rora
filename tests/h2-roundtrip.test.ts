import { afterAll, describe, expect, test } from "bun:test";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";

interface MockUpstream {
  url: string;
  received: unknown[];
  stop(): void;
}

interface UpstreamMessage {
  role: string;
  content: string | null;
  tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

function mockUpstream(): MockUpstream {
  const received: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { stream?: boolean; model?: string; messages?: UpstreamMessage[] };
      received.push(body);
      const hasTool = (body.messages ?? []).some((m) => m.role === "tool" && m.content === "OK");
      if (body.stream) {
        return new Response('data: {"choices":[{"delta":{"content":"done!"}}]}\n\ndata: [DONE]\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (!hasTool) {
        return Response.json({
          id: "chatcmpl-mock",
          object: "chat.completion",
          created: 1,
          model: body.model ?? "mock",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Rome"}' } }],
              },
              finish_reason: "tool_calls",
            },
          ],
        });
      }
      return Response.json({
        id: "chatcmpl-mock",
        object: "chat.completion",
        created: 1,
        model: body.model ?? "mock",
        choices: [{ index: 0, message: { role: "assistant", content: "done!" }, finish_reason: "stop" }],
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, received, stop: () => server.stop() };
}

const CHAT = "/v1/chat/completions";

const savedSemanticRouterUrl = process.env.SEMANTIC_ROUTER_URL;
delete process.env.SEMANTIC_ROUTER_URL;

describe("POST /v1/chat/completions tool_calls round-trip", () => {
  test("two-turn tool_calls round-trip non-stream", async () => {
    const mock = mockUpstream();
    process.env.OLLAMA_URL = mock.url;
    try {
      const app = createApp({ ollama: ollamaEngine });
      const turn1 = await app.request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "weather in Rome?" }] }),
      });
      expect(turn1.status).toBe(200);
      const first = (await turn1.json()) as { choices: { message: { tool_calls?: unknown[] } }[] };
      expect(first.choices[0].message.tool_calls).toBeDefined();

      const turn2 = await app.request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: [
            { role: "user", content: "weather in Rome?" },
            { role: "assistant", content: null, tool_calls: first.choices[0].message.tool_calls },
            { role: "tool", tool_call_id: "call_1", content: "OK" },
          ],
        }),
      });
      expect(turn2.status).toBe(200);
      const second = (await turn2.json()) as { choices: { message: { content: string } }[] };
      expect(second.choices[0].message.content).toBe("done!");
      const sent = mock.received[1] as { messages: UpstreamMessage[] };
      expect(sent.messages.some((m) => m.role === "tool" && m.content === "OK")).toBe(true);
    } finally {
      delete process.env.OLLAMA_URL;
      mock.stop();
    }
  });

  test("two-turn tool_calls round-trip SSE", async () => {
    const mock = mockUpstream();
    process.env.OLLAMA_URL = mock.url;
    try {
      const res = await createApp({ ollama: ollamaEngine }).request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: [
            { role: "user", content: "weather in Rome?" },
            { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Rome"}' } }] },
            { role: "tool", tool_call_id: "call_1", content: "OK" },
          ],
          stream: true,
        }),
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

  test("upstream malformed JSON returns 502 not passthrough", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response("{not valid json", { headers: { "content-type": "application/json" } });
      },
    });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    try {
      const res = await createApp({ ollama: ollamaEngine }).request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
      });
      expect(res.status).toBe(502);
      expect(res.status).not.toBe(200);
      expect(res.status).not.toBe(500);
    } finally {
      delete process.env.OLLAMA_URL;
      server.stop();
    }
  });
});

afterAll(() => {
  if (savedSemanticRouterUrl !== undefined) process.env.SEMANTIC_ROUTER_URL = savedSemanticRouterUrl;
});