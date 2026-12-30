import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { ollamaEngine } from "../src/adapters/routers/ollama";
import { defaultRoutingConfig, ModelInventory } from "../src/core/3-router/model-inventory";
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

function fixture(complete: () => string) {
  let calls = 0;
  const config = defaultRoutingConfig();
  config.optimizations.cascade_on_schema_error = true;
  config.optimizations.cascade_max_attempts = 1;
  const configSpy = spyOn(ModelInventory.prototype, "getConfig").mockReturnValue(config);
  const app = (() => {
    try {
      return createApp({
        ollama: {
          ...ollamaEngine,
          async chat(req) {
            calls++;
            return {
              id: "chatcmpl-mock",
              object: "chat.completion",
              created: 1,
              model: req.model,
              choices: [{ index: 0, message: { role: "assistant", content: complete() }, finish_reason: "stop" }],
            };
          },
          async chatStream() {
            throw new Error("unexpected stream");
          },
        },
      });
    } finally {
      configSpy.mockRestore();
    }
  })();
  return {
    calls: () => calls,
    request: (extra: Record<string, unknown>) =>
      app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "rora-fast",
          stream: false,
          messages: [{ role: "user", content: "hello" }],
          ...extra,
        }),
      }),
  };
}

test("legacy JSON dispatch rejects invalid structured output without caching it", async () => {
  let content = '{"ok":"wrong"}';
  const router = fixture(() => content);
  const body = {
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "contract",
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: false,
        },
      },
    },
  };
  const invalid = await router.request(body);
  expect(invalid.status).toBe(502);
  expect(await invalid.json()).toMatchObject({ error: { code: "cascade_exhausted" } });
  expect(router.calls()).toBe(1);

  content = '{"ok":true}';
  const valid = await router.request(body);
  expect(valid.status).toBe(200);
  expect(await valid.json()).toMatchObject({ choices: [{ message: { content } }] });
  expect(router.calls()).toBe(2);
});

test("legacy JSON dispatch rejects remote tool schemas before execution", async () => {
  const router = fixture(() => "unreachable");
  const response = await router.request({
    tools: [{ type: "function", function: { name: "lookup", parameters: { $ref: "https://invalid.invalid/schema" } } }],
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "schema_unsupported" } });
  expect(router.calls()).toBe(0);
});
