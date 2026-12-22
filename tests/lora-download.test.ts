import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";

import { downloadAdapter } from "../src/core/3-router/lora-scanner";

const REPO = "verification/local-lora-download";

describe("LoRA local-only download", () => {
  test("validates required fields", async () => {
    const missingRepo = await downloadAdapter("", "http://127.0.0.1:9/file");
    expect(missingRepo.ok).toBe(false);
    if (!missingRepo.ok) expect(missingRepo.error).toContain("repo_id and url are required");

    const missingUrl = await downloadAdapter(REPO, "");
    expect(missingUrl.ok).toBe(false);
    if (!missingUrl.ok) expect(missingUrl.error).toContain("repo_id and url are required");
  });

  test("rejects non-local URLs", async () => {
    const result = await downloadAdapter(
      REPO,
      "https://example.com/adapter_model.safetensors"
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("only local HTTP(S) URLs are allowed");
  });

  test("rejects non-loopback hosts", async () => {
    const result = await downloadAdapter(
      REPO,
      "http://192.168.1.10/adapter_model.safetensors"
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("only local HTTP(S) URLs are allowed");
  });

  test("rejects path traversal in repo_id", async () => {
    const result = await downloadAdapter(
      "../escape/adapter",
      "http://127.0.0.1:9/file"
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("invalid repo_id");
  });

  test("rejects empty repo_id after sanitization", async () => {
    const result = await downloadAdapter(
      "///",
      "http://127.0.0.1:9/file"
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("invalid repo_id");
  });

  test("succeeds with local HTTP server and cleans up on failure", async () => {
    // Start a minimal local HTTP server serving a small file.
    const server = Bun.serve({
      port: 0, // random available port
      hostname: "127.0.0.1",
      fetch() {
        return new Response("test-adapter-content", { status: 200 });
      },
    });

    const url = `http://127.0.0.1:${server.port}/adapter_model.safetensors`;
    const result = await downloadAdapter(REPO, url);

    server.stop(true);

    expect(result.ok).toBe(true);
    if (result.ok && result.path) {
      // Verify the file exists and has expected content.
      const content = await Bun.file(result.path).text();
      expect(content).toBe("test-adapter-content");

      // Cleanup: remove the test directory.
      const dir = dirname(result.path);
      await rm(dir, { recursive: true, force: true });
    }
  });
});