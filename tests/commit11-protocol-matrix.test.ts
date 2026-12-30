/** Commit 11: 3x3 protocol matrix — endpoints (/v1/responses, /v1/chat/completions, /v1/messages) x protocols (JSON, SSE, E4 headers).
 * All against server mock on 127.0.0.1:0 (in-process hono app). No live services. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { ollamaEngine } from "../src/adapters/routers/ollama";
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

function appWithMock(content: () => string, sseContent: () => string) {
  return createApp({
    ollama: {
      ...ollamaEngine,
      async chat(req) {
        return {
          id: "chatcmpl-mock",
          object: "chat.completion",
          created: 1,
          model: req.model,
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          choices: [{ index: 0, message: { role: "assistant", content: content() }, finish_reason: "stop" }],
        };
      },
      async chatStream() {
        return new Response(sseContent(), {
          headers: { "content-type": "text/event-stream" },
        });
      },
    },
  });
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

for (const path of ["/v1/responses", "/v1/chat/completions", "/v1/messages"]) {
  test(`${path} JSON non-stream returns translated body`, async () => {
    const app = appWithMock(() => "ciao", () => "");
    const extra =
      path === "/v1/responses"
        ? { input: "hello", model: "rora-fast" }
        : path === "/v1/chat/completions"
          ? { model: "rora-fast", messages: [{ role: "user", content: "hello" }] }
          : { model: "claude-3-haiku", max_tokens: 32, messages: [{ role: "user", content: "hello" }] };
    const response = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(extra),
    });
    expect(response.status).toBe(200);
    const json = await response.json();
    if (path === "/v1/responses") {
      expect(json.object).toBe("response");
      expect(json.output_text).toBe("ciao");
      expect(json.output?.[0]?.content?.[0]?.text).toBe("ciao");
      expect(json.usage).toMatchObject({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    } else if (path === "/v1/chat/completions") {
      expect(json.choices[0].message.content).toBe("ciao");
    } else {
      expect(json.content[0].text).toBe("ciao");
    }
  });

  test(`${path} SSE stream is protocol-correct`, async () => {
    const app = appWithMock(() => "", () => "data: {\"choices\":[{\"delta\":{\"content\":\"ab\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"cd\"}}]}\n\ndata: [DONE]\n\n");
    const extra =
      path === "/v1/responses"
        ? { input: "hello", model: "rora-fast", stream: true }
        : path === "/v1/chat/completions"
          ? { model: "rora-fast", stream: true, messages: [{ role: "user", content: "hello" }] }
          : { model: "claude-3-haiku", max_tokens: 32, stream: true, messages: [{ role: "user", content: "hello" }] };
    const response = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(extra),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/text\/event-stream/);
    const text = await collectBody(response);
    if (path === "/v1/responses") {
      expect(text).toContain("event: response.created");
      expect(text).toContain("event: response.output_text.delta");
      expect(text).toContain("event: response.completed");
      expect(text).toContain('"delta":"ab"');
      expect(text).toContain('"delta":"cd"');
      expect(text).toContain('"text":"abcd"');
    } else if (path === "/v1/chat/completions") {
      expect(text).toContain('"content":"ab"');
      expect(text).toContain('"content":"cd"');
      expect(text).toContain("[DONE]");
    } else {
      expect(text).toContain("event: content_block_delta");
      expect(text).toContain('"text":"ab"');
      expect(text).toContain('"text":"cd"');
      expect(text).toContain("event: message_stop");
    }
  });

  test(`${path} accepts E4 headers without refusal`, async () => {
    const app = appWithMock(() => "ok", () => "");
    const extra =
      path === "/v1/responses"
        ? { input: "hello", model: "rora-fast" }
        : path === "/v1/chat/completions"
          ? { model: "rora-fast", messages: [{ role: "user", content: "hello" }] }
          : { model: "claude-3-haiku", max_tokens: 32, messages: [{ role: "user", content: "hello" }] };
    const response = await app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Rora-Contract-Version": "1",
        "X-Rora-Max-Cost-Microusd": "0",
      },
      body: JSON.stringify(extra),
    });
    // E4 headers flow through /v1/chat/completions and are enforced there; /v1/responses
    // must never refuse them with contract_not_supported.
    expect(response.status).not.toBe(400);
    expect(await response.text()).not.toContain("contract_not_supported");
  });
}

test("/v1/responses array input is translated", async () => {
  const app = appWithMock(() => "done", () => "");
  const response = await app.request("/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      input: [{ role: "user", content: "first" }, { role: "assistant", content: "second" }],
      model: "rora-fast",
    }),
  });
  expect(response.status).toBe(200);
  const json = await response.json();
  expect(json.output_text).toBe("done");
  expect(json.object).toBe("response");
});

test("/v1/responses rejects invalid body", async () => {
  const app = appWithMock(() => "x", () => "");
  const response = await app.request("/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "invalid_body" } });
});
