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

describe("Bifrost adapter C6a: chaos bodies and abort", () => {
  test("upstream {} and {\"tools\":\"invalid\"} degrade to empty list without TypeError", async () => {
    let body = "{}";
    const server = Bun.serve({
      port: 0,
      async fetch() {
        return new Response(body, { headers: { "content-type": "application/json" } });
      },
    });
    process.env.BIFROST_URL = `http://127.0.0.1:${server.port}`;
    try {
      const adapter = new BifrostAdapter();
      body = "{}";
      expect(await adapter.listTools()).toEqual([]);
      body = JSON.stringify({ tools: "invalid" });
      expect(await adapter.listTools()).toEqual([]);
      expect(await adapter.filterTools("anything")).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  test("hanging upstream: internal 200ms timeout aborts fetch and rejects", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch() {
        await new Promise(() => {});
        return new Response("{}");
      },
    });
    process.env.BIFROST_URL = `http://127.0.0.1:${server.port}`;
    try {
      const adapter = new BifrostAdapter();
      const t0 = Date.now();
      await expect(adapter.listTools()).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      server.stop(true);
    }
  });

  test("external signal: abort rejects listTools and signal.aborted === true", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch() {
        await new Promise(() => {});
        return new Response("{}");
      },
    });
    process.env.BIFROST_URL = `http://127.0.0.1:${server.port}`;
    try {
      const adapter = new BifrostAdapter();
      const ac = new AbortController();
      const pending = adapter.listTools(ac.signal);
      setTimeout(() => ac.abort(), 50);
      await expect(pending).rejects.toThrow();
      expect(ac.signal.aborted).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});
