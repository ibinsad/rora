import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("HarnessRouter API key resolution", () => {
  test("resolveHarnessRouterApiKey prefers the HARNESSROUTER_API_KEY env var", async () => {
    const prevCwd = process.cwd();
    const prevKey = process.env.HARNESSROUTER_API_KEY;
    try {
      // Isolate cwd so no stray .hrkey file can satisfy the lookup.
      process.chdir(await mkdtemp(join(tmpdir(), "rora-hr-env-")));
      process.env.HARNESSROUTER_API_KEY = "***";
      const { resolveHarnessRouterApiKey } = await import("../src/core/5-executor/executor.ts");
      expect(await resolveHarnessRouterApiKey()).toBe("***");
    } finally {
      process.chdir(prevCwd);
      if (prevKey === undefined) delete process.env.HARNESSROUTER_API_KEY;
      else process.env.HARNESSROUTER_API_KEY = prevKey;
    }
  });

  test("resolveHarnessRouterApiKey falls back to .hrkey when env var is unset", async () => {
    const prevCwd = process.cwd();
    const prevKey = process.env.HARNESSROUTER_API_KEY;
    try {
      const dir = await mkdtemp(join(tmpdir(), "rora-hr-file-"));
      await writeFile(join(dir, ".hrkey"), "file-key\n");
      process.chdir(dir);
      delete process.env.HARNESSROUTER_API_KEY;
      const { resolveHarnessRouterApiKey } = await import("../src/core/5-executor/executor.ts?v=2");
      expect(await resolveHarnessRouterApiKey()).toBe("file-key");
    } finally {
      process.chdir(prevCwd);
      if (prevKey === undefined) delete process.env.HARNESSROUTER_API_KEY;
      else process.env.HARNESSROUTER_API_KEY = prevKey;
    }
  });

  test("callHarnessRouter uses the env var key without a .hrkey file", async () => {
    let auth: string | null = null;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        auth = req.headers.get("authorization");
        return Response.json({ output: "harness answer" });
      },
    });
    const prevCwd = process.cwd();
    const prevUrl = process.env.HARNESS_ROUTER_URL;
    const prevKey = process.env.HARNESSROUTER_API_KEY;
    try {
      // Isolate cwd so no stray .hrkey file can satisfy the lookup.
      process.chdir(await mkdtemp(join(tmpdir(), "rora-hr-http-")));
      process.env.HARNESS_ROUTER_URL = `http://127.0.0.1:${server.port}`;
      process.env.HARNESSROUTER_API_KEY = "***";
      const { callHarnessRouter } = await import("../src/core/5-executor/executor.ts?v=3");
      const result = await callHarnessRouter("codex", "hello harness");
      expect(result.backend).toBe("harnessrouter");
      expect(result.text).toBe("harness answer");
      expect(auth).toBe("Bearer ***");
    } finally {
      server.stop(true);
      process.chdir(prevCwd);
      if (prevUrl === undefined) delete process.env.HARNESS_ROUTER_URL;
      else process.env.HARNESS_ROUTER_URL = prevUrl;
      if (prevKey === undefined) delete process.env.HARNESSROUTER_API_KEY;
      else process.env.HARNESSROUTER_API_KEY = prevKey;
    }
  });
});
