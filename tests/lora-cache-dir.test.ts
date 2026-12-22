import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadAdapter } from "../src/core/3-router/lora-scanner";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("LoRA cache directory", () => {
  test("resolves the cache dir at call time, not import time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rora-lora-cache-"));
    const previousCwd = process.cwd();
    try {
      process.chdir(dir);
      globalThis.fetch = (async (input: string | URL) => {
        expect(String(input)).toBe("http://127.0.0.1:9/adapter_model.safetensors");
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      }) as typeof fetch;
      const result = await downloadAdapter(
        "org/adapter",
        "http://127.0.0.1:9/adapter_model.safetensors",
      );
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.path).toBe(join(dir, ".loras", "org__adapter", "adapter_model.safetensors"));
        expect(existsSync(result.path)).toBe(true);
      }
    } finally {
      process.chdir(previousCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
