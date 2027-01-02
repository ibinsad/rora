import { expect, test } from "bun:test";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";

const gpuGuard = { getSnapshot: () => ({ effectiveState: "IDLE", state: "IDLE", isStale: false }) } as NonNullable<Parameters<typeof createApp>[0]>["gpuGuard"];

function makeApp() {
  let dispatches = 0;
  const app = createApp({ gpuGuard, ollama: { ...ollamaEngine, async chat() { dispatches++; return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { headers: { "content-type": "application/json" } }); }, async chatStream() { dispatches++; return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { headers: { "content-type": "application/json" } }); } } });
  return { app, dispatches: () => dispatches };
}

const METRIC_LINE = /^[a-z0-9_]+(\{[a-z_]+="[^"]+"\})? -?[0-9.e+-]+$/;

test("prometheus surface is opt-in, read-only, formatted and leak-free", async () => {
  const previous = process.env.RORA_PROMETHEUS;
  delete process.env.RORA_PROMETHEUS;
  try {
    const { app } = makeApp();
    expect((await app.request("/metrics")).status).toBe(404);
  } finally {
    if (previous !== undefined) process.env.RORA_PROMETHEUS = previous;
  }
  process.env.RORA_PROMETHEUS = "1";
  process.env.RORA_INFERENCE_METRICS = "true";
  try {
    const { app, dispatches } = makeApp();
    const first = await app.request("/metrics");
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const body = await first.text();
    const families = new Set<string>();
    for (const line of body.trim().split("\n")) {
      if (line.startsWith("# HELP ")) families.add(line.split(" ")[2]!);
      else if (!line.startsWith("# TYPE ")) expect(line).toMatch(METRIC_LINE);
    }
    for (const family of ["rora_requests_total", "rora_tier_total", "rora_sticky_total", "rora_inference_total", "rora_t1_in_flight", "rora_t1_waiting", "rora_t1_lease_expirations_total", "rora_breaker_state", "rora_background_paused", "rora_cost_spent_usd"]) expect(families.has(family)).toBe(true);
    // Read-only: a second GET must not mutate the counters.
    const second = await app.request("/metrics");
    expect(await second.text()).toBe(body);
    // Counters move after a real request.
    const chat = await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "rora-auto", messages: [{ role: "user", content: "secret-prompt-x" }] }) });
    expect(chat.status).toBe(200);
    expect(dispatches()).toBe(1);
    const after = await (await app.request("/metrics")).text();
    expect(after).toContain('rora_requests_total{path="fast"} 1');
    expect(after).toContain('rora_inference_total{result="completed"} 1');
    expect(after).toContain('rora_inference_total{result="client_requests"} 1');
    // No high-cardinality leaks: no prompt text, no trace ids.
    expect(after).not.toContain("secret-prompt-x");
    expect(after).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    // Local-only surface.
    const remote = createApp({ gpuGuard, getPeerAddress: () => "10.0.0.5" });
    expect((await remote.request("/metrics")).status).toBe(403);
  } finally {
    delete process.env.RORA_PROMETHEUS;
    delete process.env.RORA_INFERENCE_METRICS;
  }
});