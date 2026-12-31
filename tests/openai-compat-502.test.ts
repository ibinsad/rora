import { afterEach, describe, expect, test } from "bun:test";
import { createOpenAiCompatEngine } from "../src/adapters/routers/openai-compat";

const savedUrl = process.env.RORA_TEST_OAI_URL;

describe("openai-compat C6c: non-stream body validation", () => {
  afterEach(() => {
    if (savedUrl === undefined) delete process.env.RORA_TEST_OAI_URL;
    else process.env.RORA_TEST_OAI_URL = savedUrl;
  });

  function serveOnce(body: string) {
    const server = Bun.serve({
      port: 0,
      async fetch() {
        return new Response(body, { headers: { "content-type": "application/json" } });
      },
    });
    process.env.RORA_TEST_OAI_URL = `http://127.0.0.1:${server.port}`;
    return server;
  }

  test("valid choices resolves normally", async () => {
    const server = serveOnce(JSON.stringify({ choices: [{ message: { role: "assistant", content: "hi" } }] }));
    try {
      const engine = createOpenAiCompatEngine("test", "RORA_TEST_OAI_URL", "http://127.0.0.1:1");
      const out = await engine.chat({ model: "m", messages: [{ role: "user", content: "hi" }] });
      expect(out.choices[0]?.message?.content).toBe("hi");
    } finally {
      server.stop(true);
    }
  });

  test("upstream {} without choices array: 502 instead of fake 200", async () => {
    const server = serveOnce("{}");
    try {
      const engine = createOpenAiCompatEngine("test", "RORA_TEST_OAI_URL", "http://127.0.0.1:1");
      await expect(engine.chat({ model: "m", messages: [{ role: "user", content: "hi" }] })).rejects.toThrow("upstream 502");
    } finally {
      server.stop(true);
    }
  });

  test("upstream {\"choices\":[]} empty array: 502 too", async () => {
    const server = serveOnce(JSON.stringify({ choices: [] }));
    try {
      const engine = createOpenAiCompatEngine("test", "RORA_TEST_OAI_URL", "http://127.0.0.1:1");
      await expect(engine.chat({ model: "m", messages: [{ role: "user", content: "hi" }] })).rejects.toThrow("upstream 502");
    } finally {
      server.stop(true);
    }
  });
});
