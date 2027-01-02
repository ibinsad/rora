import { expect, test } from "bun:test";
import { createApp } from "../src/server";
import { UpstreamStages } from "../src/core/4-telemetry/upstream-stages";

import { ConfigSnapshotStore } from "../src/core/3-router/config-snapshot";
import { defaultRoutingConfig } from "../src/core/3-router/model-inventory";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("shadow is observational through OFF/ON/OFF reload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shadow-"));
  const routingPath = join(dir, "routing.yaml");
  const save = (enabled?: boolean) => writeFileSync(routingPath, JSON.stringify({ ...defaultRoutingConfig(),
    shadow_failover: enabled === undefined ? undefined : { enabled, pre_ttft_ms: 1 } }));
  save();
  const old = process.env.OLLAMA_URL;
  let hits = 0;
  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    hits++;
    if (!(await req.json()).stream) return Response.json({ choices: [{ message: { content: "ok" } }] });
    return new Response(new ReadableStream({ async start(c) {
      const send = (s: string) => c.enqueue(new TextEncoder().encode(s));
      send('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\ndata: {"cho');
      await Bun.sleep(20);
      send('ices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
      c.close();
    }}), { headers: { "content-type": "text/event-stream" } });
  }});
  try {
    process.env.OLLAMA_URL = `http://127.0.0.1:${mock.port}`;
    const app = createApp({ configSnapshotStore: new ConfigSnapshotStore({ routingPath, profilesPath: null }), getPeerAddress: () => "127.0.0.1" });
    const get = async () => (await (await app.request("http://localhost/v1/telemetry")).json()).upstream;
    const post = (path: string, body: object) => app.request("http://localhost/v1/" + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const results: string[] = [];
    for (const enabled of [undefined, true, false]) {
      save(enabled);
      await app.request("/v1/contract");
      const r = await post("chat/completions", { stream: true, messages: [{ role: "user", content: "canary" }] });
      expect(r.status).toBe(200);
      results.push(await r.text());
      const [cell] = await get();
      expect(cell.band).toBe("<2k");
      expect(cell.shadow.evaluated).toBe(enabled === undefined ? 0 : 1);
      expect(cell.shadow.pre_ttft).toBe(cell.shadow.evaluated);
      expect(cell.shadow.falsePositives).toBe(cell.shadow.evaluated);
      expect(cell.pre_ttft.count).toBe(results.length);
      expect(hits).toBe(results.length);
    }
    expect(new Set(results).size).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    mock.stop(true);
    if (old === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = old;
  }
});
test("only first breached deadline counts; failures are not false positives", () => {
  let now = 0;
  const stages = new UpstreamStages(() => now);
  const policy = { enabled: true, connect_ms: 1, ttfb_ms: 2, pre_ttft_ms: 3 };
  for (const connectMs of [5, 1]) {
    const o = stages.start("t", "m", true, 10, 100, { connection: "new", connectMs }, policy);
    now += 10;
    o.finish(false);
  }
  expect(stages.snapshot()[0]!.shadow).toEqual({ evaluated: 2, connect: 1, ttfb: 1, pre_ttft: 0, falsePositives: 0 });
});
