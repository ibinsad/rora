import { expect, test } from "bun:test";
import { createApp } from "../src/server";
import { UpstreamStages, promptBand } from "../src/core/4-telemetry/upstream-stages";

test("queue and transport windows use separate clocks and nearest rank", () => {
  expect([1999, 2000, 8000, 8001].map(promptBand)).toEqual(["<2k", "2k–8k", "2k–8k", ">8k"]);
  let now = 0;
  const stages = new UpstreamStages(() => now);
  for (let i = 1; i <= 1000; i++) {
    const o = stages.start("target", "model", false, 1, 2000, { connection: "new", connectMs: 1 });
    now += i;
    o.headers();
    o.finish(true);
    o.finish(false);
    if (i === 999) expect(stages.snapshot()[0]!.ttfb.p99Indicative).toBe(true);
  }
  stages.start("target", "model", false, 1, 0, { connection: "reused" }).finish(false);
  const [a, b] = stages.snapshot();
  expect(a!.queue.p95).toBe(2000);
  expect(a!.connect.p50).toBe(1);
  expect(a!.ttfb).toEqual({ count: 1000, p50: 500, p95: 950, p99: 990, p99Indicative: false });
  expect(b!.connect.count).toBe(0);
});

test("peek is inert; JSON headers and split SSE useful delta are distinct, private labels stay out", async () => {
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
    const app = createApp({ getPeerAddress: () => "127.0.0.1" });
    const get = async () => (await (await app.request("http://localhost/v1/telemetry")).json()).upstream;
    const post = (path: string, body: object) => app.request("http://localhost/v1/" + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await post("plan?peek=true", { prompt: "canary" })).status).toBe(200);
    expect(hits).toBe(0);
    expect(await get()).toEqual([]);
    for (const stream of [false, true]) {
      const r = await post("chat/completions", { stream, messages: [{ role: "user", content: "canary" }] });
      expect(r.status).toBe(200);
      expect(await r.text()).toContain("ok");
    }
    const cells = await get();
    expect(hits).toBe(2);
    expect(cells).toHaveLength(2);
    expect(JSON.stringify(cells)).not.toContain("canary");
    for (const cell of cells) {
      expect(cell.ttfb.count).toBe(1);
      expect(cell.connect.p95).toBeNull();
      expect(cell.connection).toBe("unknown");
      expect(cell.ttfb.p99Indicative).toBe(true);
      if (cell.stream) expect(cell.pre_ttft.p50).toBeGreaterThan(10);
      else expect(cell.pre_ttft.count).toBe(0);
    }
  } finally {
    mock.stop(true);
    if (old === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = old;
  }
});
import { idleGpu } from "./idle-gpu";

test("local_only traffic is measured like any other, without content", async () => {
  const old = process.env.OLLAMA_URL;
  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ choices: [{ message: { content: "ok" } }] }) });
  try {
    process.env.OLLAMA_URL = `http://127.0.0.1:${mock.port}`;
    const app = createApp({ getPeerAddress: () => "127.0.0.1", gpuGuard: idleGpu() });
    const r = await app.request("http://localhost/v1/chat/completions", { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ local_only: true, messages: [{ role: "user", content: "canary" }] }) });
    expect(r.status).toBe(200);
    const cells = (await (await app.request("http://localhost/v1/telemetry")).json()).upstream;
    expect(cells).toHaveLength(1);
    expect(cells[0].ttfb.count).toBe(1);
    expect(JSON.stringify(cells)).not.toContain("canary");
  } finally {
    mock.stop(true);
    if (old === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = old;
  }
});