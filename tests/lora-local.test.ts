import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  downloadAdapter,
  hasCachedAdapter,
} from "../src/core/3-router/lora-scanner";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function setupTempCwd(): { dir: string; previousCwd: string } {
  const dir = mkdtempSync(join(tmpdir(), "rora-lora-local-"));
  const previousCwd = process.cwd();
  process.chdir(dir);
  return { dir, previousCwd };
}

describe("LoRA local-only download", () => {
  test("rejects a remote URL without calling fetch", async () => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      return new Response(new Uint8Array([1]), { status: 200 });
    };
    const result = await downloadAdapter(
      "org/adapter",
      "https://huggingface.co/org/adapter/resolve/main/adapter_model.safetensors",
    );
    expect(result.ok).toBe(false);
    expect(called).toBe(false);
  });

  test("accepts loopback hosts and writes the file under cwd/.loras", async () => {
    const { dir, previousCwd } = setupTempCwd();
    globalThis.fetch = async () => new Response(new Uint8Array([9, 8, 7]), { status: 200 });
    try {
      expect(hasCachedAdapter("org/adapter")).toBe(false);
      const result = await downloadAdapter(
        "org/adapter",
        "http://127.0.0.1:9/adapter_model.safetensors",
      );
      expect(result.ok).toBe(true);
      expect(hasCachedAdapter("org/adapter")).toBe(true);
    } finally {
      process.chdir(previousCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("accepts localhost and ::1", async () => {
    const { dir, previousCwd } = setupTempCwd();
    globalThis.fetch = async () => new Response(new Uint8Array([1]), { status: 200 });
    try {
      expect((await downloadAdapter("org/a", "http://localhost:9/x")).ok).toBe(true);
      expect((await downloadAdapter("org/b", "http://[::1]:9/x")).ok).toBe(true);
    } finally {
      process.chdir(previousCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects repo ids with traversal or empty segments", async () => {
    globalThis.fetch = async () => new Response(new Uint8Array([1]), { status: 200 });
    expect((await downloadAdapter("../evil", "http://127.0.0.1:9/x")).ok).toBe(false);
    expect((await downloadAdapter("org//adapter", "http://127.0.0.1:9/x")).ok).toBe(false);
    expect((await downloadAdapter("/leading", "http://127.0.0.1:9/x")).ok).toBe(false);
  });

  test("rejects an invalid URL without calling fetch", async () => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      return new Response(new Uint8Array([1]), { status: 200 });
    };
    const result = await downloadAdapter("org/adapter", "not a url");
    expect(result.ok).toBe(false);
    expect(called).toBe(false);
  });
});
