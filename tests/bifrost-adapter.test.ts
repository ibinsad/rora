import { afterAll, describe, expect, test } from "bun:test";
import { BifrostAdapter } from "../src/adapters/tools/bifrost";

const savedUrl = process.env.BIFROST_URL;

describe("Bifrost adapter", () => {
  test("listTools, filterTools and invokeTool against mock upstream", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/tools") {
          return Response.json({
            tools: [
              { name: "git_status", description: "show repository status" },
              { name: "run_tests", description: "run unit tests" },
              { name: "deploy", description: "deploy to production" },
            ],
          });
        }
        if (url.pathname === "/tools/run_tests/invoke") {
          return Response.json({ output: "12 passed" });
        }
        return new Response("not found", { status: 404 });
      },
    });
    process.env.BIFROST_URL = `http://127.0.0.1:${server.port}`;
    try {
      const adapter = new BifrostAdapter();
      const tools = await adapter.listTools();
      expect(tools.length).toBe(3);
      const filtered = await adapter.filterTools("run unit tests please");
      expect(filtered[0]?.name).toBe("run_tests");
      expect(filtered.length).toBeLessThanOrEqual(5);
      const invoked = await adapter.invokeTool("run_tests", {});
      expect(invoked.ok).toBe(true);
      expect(invoked.output).toEqual({ output: "12 passed" });
      const missing = await adapter.invokeTool("nope", {});
      expect(missing.ok).toBe(false);
    } finally {
      server.stop();
    }
  });

  test("filterTools falls back to empty list when upstream is offline", async () => {
    process.env.BIFROST_URL = "http://127.0.0.1:1";
    try {
      const adapter = new BifrostAdapter();
      const filtered = await adapter.filterTools("anything");
      expect(filtered).toEqual([]);
    } finally {
      delete process.env.BIFROST_URL;
    }
  });
});

afterAll(() => {
  if (savedUrl !== undefined) process.env.BIFROST_URL = savedUrl;
});