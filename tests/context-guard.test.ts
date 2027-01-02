import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server";
import { estimateTokens } from "../src/core/3-router/context-guard";
import { ConfigSnapshotStore } from "../src/core/3-router/config-snapshot";
import { defaultRoutingConfig } from "../src/core/3-router/model-inventory";
import { idleGpu } from "./idle-gpu";

test("estimate stays within 10% of tiktoken cl100k_base reference counts", async () => {
  // Reference counts produced with Python tiktoken, independently of the runtime library.
  const cases: [string, number][] = [
    [" test".repeat(2000), 2000], ["Ciao, come stai? ".repeat(400), 2801], ["こんにちは世界".repeat(500), 2000],
    ["const x = 42;\n".repeat(1000), 6000], ["🙂".repeat(300), 600],
  ];
  for (const [content, expected] of cases) {
    const got = await estimateTokens([{ role: "user", content }]);
    expect(Math.abs(got - expected) / expected).toBeLessThanOrEqual(0.1);
  }
  expect(await estimateTokens([{ role: "user", content: "<|endoftext|>" }])).toBeGreaterThan(0);
});

test("overflow is rejected before dispatch; under and exact limits pass; default is off", async () => {
  const saved = { ...process.env };
  let hits = 0;
  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    hits++;
    if ((await req.json() as { stream?: boolean }).stream) return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  } });
  const dir = mkdtempSync(join(tmpdir(), "ctx-"));
  const routingPath = join(dir, "routing.yaml");
  const save = (limit?: number) => writeFileSync(routingPath, JSON.stringify({ ...defaultRoutingConfig(),
    context_limits: limit === undefined ? undefined : { mock: limit } }));
  try {
    Object.assign(process.env, { OLLAMA_URL: `http://127.0.0.1:${mock.port}`, OLLAMA_MODEL: "mock", SEMANTIC_ROUTER_URL: "",
      RORA_INFERENCE_METRICS: "true", RORA_QUOTA_GUARD_ENABLED: "true", RORA_QUOTA_DB: ":memory:", RORA_QUOTA_DAILY_MICROUSD: "100", RORA_QUOTA_WEEKLY_MICROUSD: "100", RORA_QUOTA_REQUEST_MICROUSD: "1" });
    save();
    const app = createApp({ gpuGuard: idleGpu(), configSnapshotStore: new ConfigSnapshotStore({ routingPath, profilesPath: null }) });
    let n = 0;
    // Unique content per request: an identical one would be served from cache without any dispatch.
    const post = async (stream: boolean, margin?: number) => {
      const messages = [{ role: "user", content: `case ${++n}:` + " test".repeat(100) }];
      save(margin === undefined ? undefined : await estimateTokens(messages) + 10 + margin);
      await app.request("/v1/contract");
      const r = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mock", stream, max_tokens: 10, messages }) });
      return { status: r.status, text: await r.text() };
    };
    try {
      for (const stream of [false, true]) {
        for (const margin of [undefined, 1, 0]) expect((await post(stream, margin)).status).toBe(200);
        const before = hits;
        const quota = JSON.stringify((await (await app.request("/v1/telemetry")).json()).quota);
        const denied = await post(stream, -1);
        expect(denied.status).toBe(400);
        expect(denied.text).toContain("context_length_exceeded");
        expect(hits).toBe(before);
        const after = await (await app.request("/v1/telemetry")).json();
        expect(JSON.stringify(after.quota)).toBe(quota);
        expect(after.lifecycle).toMatchObject({ pending_reservations: 0, open_streams: 0, waiting: 0 });
      }
    } finally { app.closeQuota(); }
  } finally {
    mock.stop(true);
    rmSync(dir, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});