import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadAdapter, scanLocalAdapters } from "../src/core/3-router/lora-scanner.ts";

// Local-only LoRA verification: a loopback HTTP server stands in for the
// adapter host. No Hugging Face API and no credentials are involved.
const ADAPTER_BYTES = Buffer.from("fake-safetensors-verification-payload");

let server: Server | undefined;
let tempDir: string | undefined;

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  server = undefined;
  if (tempDir) await rm(tempDir, { force: true, recursive: true });
  tempDir = undefined;
});

test("downloadAdapter fetches from a local loopback source and writes the adapter file", async () => {
  const requests: string[] = [];
  server = createServer((request, response) => {
    requests.push(request.url ?? "");
    if (request.url !== "/adapter_model.safetensors") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(ADAPTER_BYTES.length) });
    response.end(ADAPTER_BYTES);
  });
  await new Promise<void>((resolve, reject) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback server did not bind a TCP port");

  tempDir = await mkdtemp(join(tmpdir(), "rora-lora-"));
  const previousCwd = process.cwd();
  process.chdir(tempDir);
  try {
    const result = await downloadAdapter(
      "verification/local",
      `http://127.0.0.1:${address.port}/adapter_model.safetensors`,
    );

    expect(result.ok).toBe(true);
    expect(result.repo_id).toBe("verification/local");
    expect(result.bytes).toBe(ADAPTER_BYTES.length);
    expect(requests).toEqual(["/adapter_model.safetensors"]);

    const written = await readFile(join(tempDir, ".loras", "verification__local", "adapter_model.safetensors"));
    expect(Buffer.compare(written, ADAPTER_BYTES)).toBe(0);

    // The local scanner must discover the downloaded adapter without any network call.
    const adapters = await scanLocalAdapters();
    expect(adapters.map((adapter) => adapter.repo_id)).toContain("verification/local");
  } finally {
    process.chdir(previousCwd);
  }
});

test("downloadAdapter rejects non-loopback sources before any request", async () => {
  const result = await downloadAdapter("verification/bad", "https://example.com/adapter_model.safetensors");
  expect(result.ok).toBe(false);
  expect(result.error).toContain("loopback");
});

test("downloadAdapter rejects oversized local responses", async () => {
  server = createServer((request, response) => {
    if (request.url !== "/big") {
      response.writeHead(404).end();
      return;
    }
    // Advertise a body larger than the scanner's 500 MB cap without sending it.
    response.writeHead(200, { "content-length": String(600 * 1024 * 1024) });
    response.end(Buffer.alloc(16));
  });
  await new Promise<void>((resolve, reject) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback server did not bind a TCP port");

  tempDir = await mkdtemp(join(tmpdir(), "rora-lora-"));
  const previousCwd = process.cwd();
  process.chdir(tempDir);
  try {
    const result = await downloadAdapter("verification/big", `http://127.0.0.1:${address.port}/big`);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("exceeds");
  } finally {
    process.chdir(previousCwd);
  }
});