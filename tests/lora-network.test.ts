import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadAdapter, findAdaptersForKeyword } from "../src/core/3-router/lora-scanner";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe("LoRA network adapters", () => {
  test("maps Hugging Face results to adapter candidates", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify([
      { id: "org/adapter", downloads: 42 },
      { id: "invalid", downloads: 1 },
    ]), { status: 200 });
    const candidates = await findAdaptersForKeyword("qwen2.5");
    expect(candidates).toHaveLength(1);
    expect(candidates[0].repo_id).toBe("org/adapter");
    expect(candidates[0].url).toContain("org/adapter/resolve/main/adapter_model.safetensors");
  });

  test("downloads a small adapter from a local URL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rora-lora-test-"));
    const previousCwd = process.cwd();
    process.chdir(dir);
    globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    try {
      const result = await downloadAdapter("org/adapter", "http://127.0.0.1:9/adapter");
      expect(result.ok).toBe(true);
      expect(readFileSync(result.path!, "utf-8")).toBe("\u0001\u0002\u0003\u0004");
    } finally {
      process.chdir(previousCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns an error for HTTP failures", async () => {
    globalThis.fetch = async () => new Response("not found", { status: 404 });
    const result = await downloadAdapter("org/adapter", "http://127.0.0.1:9/adapter");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("HTTP 404");
  });
});
