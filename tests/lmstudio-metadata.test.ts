import { describe, expect, test } from "bun:test";
import { listModels, suggestSwitch } from "../src/core/3-router/lmstudio";

describe("LM Studio model metadata", () => {
  test("suggests a coding target without requesting an unload", () => {
    const suggestion = suggestSwitch([
      { id: "large-35b", type: "llm", state: "not-loaded", max_context_length: 1000 },
      { id: "qwen2.5-coder-3b-instruct", type: "llm", state: "loaded", max_context_length: 1000 },
    ], "refactor code");
    expect(suggestion?.target).toBe("qwen2.5-coder-3b-instruct");
    expect(suggestion?.action_required).toBe("operator_confirm");
  });

  test("returns null when no models are available", () => {
    expect(suggestSwitch([], "refactor code")).toBeNull();
  });

  test("filters chat models with declared context", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [
      { id: "chat", object: "model", owned_by: "local", type: "llm", state: "loaded", max_context_length: 1000 },
      { id: "adapter", object: "model", owned_by: "local", type: "llm", state: "loaded" },
      { id: "embed", object: "model", owned_by: "local", type: "embeddings", state: "loaded", max_context_length: 1000 },
    ] }), { status: 200 });
    try {
      const models = await listModels();
      expect(models.map((m) => m.id)).toEqual(["chat"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
