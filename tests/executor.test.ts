import { describe, expect, test } from "bun:test";
import { selectModelForComplexity } from "../src/core/5-executor/executor";

describe("selectModelForComplexity", () => {
  test("fast path prefers the smallest available model", () => {
    const models = [
      "qwen4-35b-a3b-turbo-brilliance-v2.0-200x-neo",
      "qwen3.8-flash-next-99b-a5b-niwaki",
      "qwen2.5-coder-3b-instruct",
    ];
    expect(selectModelForComplexity("fast", models)).toBe("qwen2.5-coder-3b-instruct");
  });

  test("slow path prefers the smallest coding model", () => {
    const models = [
      "cyber-tiel-coder-35b-a3b-mtp",
      "qwen2.5-coder-3b-instruct",
    ];
    expect(selectModelForComplexity("slow", models)).toBe("qwen2.5-coder-3b-instruct");
  });

  test("medium path prefers the smallest turbo or brilliance model", () => {
    const models = [
      "qwen4-35b-a3b-turbo-brilliance-v2.0-200x-neo",
      "qwen3.8-9b-turbo-test",
    ];
    expect(selectModelForComplexity("medium", models)).toBe("qwen3.8-9b-turbo-test");
  });

  test("returns an empty string when no models are available", () => {
    expect(selectModelForComplexity("fast", [])).toBe("");
  });
});
