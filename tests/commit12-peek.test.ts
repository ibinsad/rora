import { expect, test } from "bun:test";
import { runExplain } from "../src/cli/explain";
import { createApp } from "../src/server";
import type { OllamaAdapter } from "../src/adapters/routers/ollama";

test("plan peek exposes routing details and explain uses the read-only plan", async () => {
  const overrides = { RORA_AUTH_REQUIRED: "false", RORA_CLOUD_FALLBACK: "false", SEMANTIC_ROUTER_URL: "" };
  const previous = Object.entries(overrides).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, overrides);
  let calls = 0;
  const noUpstream = async (): Promise<never> => {
    calls++;
    throw new Error("peek must not dispatch");
  };
  try {
    const app = createApp({ ollama: { chat: noUpstream, chatStream: noUpstream } as unknown as OllamaAdapter });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
    try {
      const response = await fetch(new URL("/v1/plan?peek=true", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "hello" }),
      });
      expect(response.status).toBe(200);
      const plan = await response.json();
      for (const field of ["profile", "predictedTarget", "stickyHit", "ewmaState", "vramEstimate", "effectiveEffort"]) {
        expect(plan).toHaveProperty(field);
      }
      expect(plan).not.toHaveProperty("resolvedProvider"); // kill-switch OFF
      const explained = await runExplain("hello", { gatewayUrl: server.url.origin });
      expect(explained.source).toBe("gateway");
      expect(explained.plan).toHaveProperty("stickyHit", plan.stickyHit);
      expect(calls).toBe(0);
    } finally {
      await server.stop(true);
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
