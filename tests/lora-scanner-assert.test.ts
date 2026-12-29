import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertLiteralLoopbackUrl, scanLocalAdapters } from "../src/core/3-router/lora-scanner";

describe("assertLiteralLoopbackUrl", () => {
  test("accepts literal loopback IPv4 hosts", () => {
    for (const url of [
      "http://127.0.0.1:9/adapter",
      "http://127.0.0.1/file.safetensors",
      "http://localhost:9/x",
      "http://127.0.0.1/", // hostname only is still loopback
    ]) {
      expect(() => assertLiteralLoopbackUrl(url)).not.toThrow();
    }
  });

  test("accepts IPv6 loopback ::1 and [::1]", () => {
    expect(() => assertLiteralLoopbackUrl("http://[::1]:9/x")).not.toThrow();
    
  });

  test("rejects remote public URLs before any request", () => {
    for (const url of [
      "https://huggingface.co/org/adapter/resolve/main/adapter_model.safetensors",
      "https://example.com/adapter_model.safetensors",
      "http://192.168.1.10/adapter_model.safetensors",
      "https://lmstudio.local:1234/v1/models",
    ]) {
      expect(() => assertLiteralLoopbackUrl(url)).toThrow(/refusing non-loopback/);
    }
  });

  test("rejects malformed URLs without throwing unexpectedly", () => {
    expect(() => assertLiteralLoopbackUrl("not a url")).toThrow();
    expect(() => assertLiteralLoopbackUrl("")).toThrow();
  });

  test("rejects file:// and other non-HTTP(S) schemes", () => {
    expect(() => assertLiteralLoopbackUrl("file:///etc/passwd")).toThrow(/refusing non-loopback/);
    expect(() => assertLiteralLoopbackUrl("ftp://127.0.0.1/x")).toThrow(/refusing non-loopback/);
  });
});

describe("scanLocalAdapters metadata (Commit 6)", () => {
  test("adapter entries expose verified:false, realpath and SHA-256 hash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rora-lora-scan-"));
    const previousCwd = process.cwd();
    process.chdir(dir);
    try {
      // create cache structure <cwd>/.loras/<org>__adapter/adapter_model.safetensors
      const filePath = join(dir, ".loras", "org__adapter", "adapter_model.safetensors");
      await mkdir(join(filePath, ".."), { recursive: true });
      const payload = new TextEncoder().encode("fake-safetensors-payload");
      await Bun.write(filePath, payload);
      const adapters = await scanLocalAdapters();
      expect(adapters).toHaveLength(1);
      expect(adapters[0].repo_id).toBe("org/adapter");
      expect(adapters[0].verified).toBe(false);
      expect(adapters[0].path).toBe(filePath);
      expect(adapters[0].realpath).toBe(filePath);
      const content = await Bun.file(filePath).text();
      const expectedHash = new TextEncoder().encode(content);
      const hashHex = createHash("sha256").update(expectedHash).digest("hex");
      expect(adapters[0].hash).toBe(hashHex);
    } finally {
      process.chdir(previousCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
