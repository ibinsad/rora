import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import server from "../src/server";

const packageVersion = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

async function request(path: string, init?: RequestInit): Promise<Response> {
  return server.fetch(new Request(`http://localhost${path}`, init));
}

describe("control plane HTTP surface", () => {
  test("health and panel", async () => {
    const health = await request("/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", service: "rora", version: packageVersion });
    const panel = await request("/");
    expect(panel.status).toBe(200);
    expect(await panel.text()).toContain("RORA Control Plane");
  });

  test("planner validates input and explains decisions", async () => {
    const invalid = await request("/v1/plan", { method: "POST", body: JSON.stringify({ prompt: 123 }) });
    expect(invalid.status).toBe(400);
    const valid = await request("/v1/plan", { method: "POST", headers: { "X-ControlPlane-Explain": "true" }, body: JSON.stringify({ prompt: "what is 2+2?" }) });
    expect(valid.status).toBe(200);
    const body = await valid.json();
    expect(body.explain).toBe(true);
    expect(body.plan.path).toBe("fast");
  });

  test("telemetry, evals and upstream endpoints", async () => {
    expect((await request("/api/traces?limit=2")).status).toBe(200);
    expect((await request("/api/metrics")).status).toBe(200);
    const evals = await request("/api/evals");
    expect(evals.status).toBe(200);
    expect((await evals.json()).total).toBe(8);
    const upstream = await request("/api/upstream");
    expect(upstream.status).toBe(200);
    expect((await upstream.json()).upstreams.length).toBeGreaterThan(0);
  });

  test("LoRA download validates required fields", async () => {
    const response = await request("/api/loras/download", { method: "POST", body: JSON.stringify({}) });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("missing_fields");
  });

  test("status does not follow authentication redirects", async () => {
    const names = ["SEMANTIC_ROUTER_URL", "HARNESS_ROUTER_URL", "BIFROST_URL", "OPENVIKING_URL", "GRAPHITI_URL"];
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    const originalFetch = globalThis.fetch;
    process.env.SEMANTIC_ROUTER_URL = "http://semantic-router:8080";
    process.env.HARNESS_ROUTER_URL = "http://harness-router:4000/api/harness";
    process.env.BIFROST_URL = "http://bifrost:8080";
    process.env.OPENVIKING_URL = "http://openviking:1933";
    delete process.env.GRAPHITI_URL;
    const requested: string[] = [];
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requested.push(url);
      if (url.includes("harness-router")) {
        if (url.endsWith("/api/harness")) return new Response(null, { status: 401 });
        return new Response("login", { status: 200 });
      }
      return new Response("ok", { status: 200 });
    };
    try {
      const response = await request("/api/status");
      const body = await response.json();
      const harness = body.components.find((component: { name: string }) => component.name === "harness-router");
      expect(harness.status).toBe("authentication required (401)");
      expect(requested.some((url) => url.endsWith("/api/harness"))).toBe(true);
      expect(requested.some((url) => url.endsWith("/health") && url.includes("harness-router"))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
  });
});
