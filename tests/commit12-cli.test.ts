import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInit } from "../src/cli/init";
import { runStatus } from "../src/cli/status";

test("init --dir previews without writes, then preserves existing files and backups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rora-commit12-init-"));
  try {
    const env = join(dir, ".env");
    const backup = `${env}.bak`;
    writeFileSync(join(dir, ".env.example"), "TEST_VALUE=template\n");
    const preview = await runInit({ dir });
    expect(preview.mode).toBe("preview");
    for (const agent of ["claude-code", "cursor", "cline", "open-webui", "hermes"]) {
      expect(preview.snippets).toHaveProperty(agent);
    }
    expect(readdirSync(dir)).toEqual([".env.example"]);
    await runInit({ dir, write: true });
    expect(readFileSync(env, "utf8")).toBe("TEST_VALUE=template\n");
    writeFileSync(env, "TEST_VALUE=original\n");
    await runInit({ dir, write: true });
    expect(readFileSync(env, "utf8")).toBe("TEST_VALUE=original\n");
    await runInit({ dir, write: true, force: true });
    expect(readFileSync(backup, "utf8")).toBe("TEST_VALUE=original\n");
    writeFileSync(env, "TEST_VALUE=keep\n");
    expect(() => runInit({ dir, write: true, force: true })).toThrow("refuse to overwrite existing backup");
    expect(readFileSync(backup, "utf8")).toBe("TEST_VALUE=original\n");
    expect(readFileSync(env, "utf8")).toBe("TEST_VALUE=keep\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status bounds its HEAD probe to literal loopback and never follows redirects or creates state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rora-commit12-status-"));
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(`${request.method} ${path}`);
      return new Response(null, { status: 302, headers: { Location: "/unexpected" } });
    },
  });
  try {
    const dbPath = join(dir, "missing", "jobs.sqlite");
    const gatewayUrl = `http://127.0.0.1:${server.port}`;
    const redirect = await runStatus({ gatewayUrl, dbPath });
    expect(redirect.gateway).toBe("down");
    expect(redirect.db).toBe("missing");
    for (const host of ["localhost", "example.invalid"]) {
      await expect(runStatus({ gatewayUrl: `http://${host}:${server.port}`, dbPath }))
        .rejects.toThrow("refusing non-literal-loopback URL");
    }
    expect(requests).toEqual(["HEAD /health"]);
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
