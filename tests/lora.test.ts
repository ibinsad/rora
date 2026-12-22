import { describe, expect, test } from "bun:test";
import { extractFamilyKeyword } from "../src/core/3-router/lora-scanner";

describe("LoRA family extraction", () => {
  test("extracts known model families", () => {
    expect(extractFamilyKeyword("qwen2.5-coder-3b-instruct")).toBe("qwen2.5");
    expect(extractFamilyKeyword("llama-3-8b")).toBe("llama");
    expect(extractFamilyKeyword("unknown-model")).toBe("unknown");
  });
});
