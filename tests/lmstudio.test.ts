import { describe, expect, test } from "bun:test";
import { selectExecutionModels } from "../src/core/3-router/lmstudio";

describe("selectExecutionModels", () => {
  test("prefers already loaded models", () => {
    const models = [
      { id: "large-35b", type: "llm", state: "not-loaded", max_context_length: 1000 },
      { id: "small-3b", type: "llm", state: "loaded", max_context_length: 1000 },
    ];
    expect(selectExecutionModels(models).map((m) => m.id)).toEqual(["small-3b"]);
  });

  test("uses all models when none are loaded", () => {
    const models = [
      { id: "large-35b", type: "llm", state: "not-loaded", max_context_length: 1000 },
      { id: "small-3b", type: "llm", state: "not-loaded", max_context_length: 1000 },
    ];
    expect(selectExecutionModels(models).map((m) => m.id)).toEqual(["large-35b", "small-3b"]);
  });
});
