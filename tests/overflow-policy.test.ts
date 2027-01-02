import { expect, test } from "bun:test";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";

const gpuGuard = { getSnapshot: () => ({ effectiveState: "IDLE", state: "IDLE", isStale: false }) } as NonNullable<Parameters<typeof createApp>[0]>["gpuGuard"];

function makeApp() {
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const frame = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
  const app = createApp({ gpuGuard, apps: [{ id: "app-x", grants: ["chat"], virtual_key: "key-x", max_requests_per_day: 100 }], ollama: { ...ollamaEngine, async chatStream(req) {
    const content = String(req.messages[0]?.content);
    if (content.startsWith("hold")) return new Response(new ReadableStream<Uint8Array>({ start(c) { upstream = c; c.enqueue(frame); } }));
    return new Response(frame);
  } } });
  const send = (content: string, headers?: Record<string, string>) => app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "rora-auto", messages: [{ role: "user", content }], stream: true }), headers });
  return { app, send, getUpstream: () => upstream };
}

test("reject overflow policy refuses on T1 saturation instead of queueing", async () => {
  const previous = process.env.RORA_T1_QUEUE_ENABLED;
  process.env.RORA_T1_QUEUE_ENABLED = "true";
  try {
    const { send, getUpstream } = makeApp();
    const hold = await send("hold");
    expect(hold.status).toBe(200);
    const t0 = performance.now();
    const res = await send("queued", { "X-Rora-Overflow-Policy": "reject" });
    const elapsed = performance.now() - t0;
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("t1_queue_full");
    expect(elapsed).toBeLessThan(2000);
    getUpstream().close();
    await hold.text();
  } finally {
    if (previous === undefined) delete process.env.RORA_T1_QUEUE_ENABLED;
    else process.env.RORA_T1_QUEUE_ENABLED = previous;
  }
});

test("default overflow policy still queues on saturation", async () => {
  const previous = process.env.RORA_T1_QUEUE_ENABLED;
  process.env.RORA_T1_QUEUE_ENABLED = "true";
  try {
    const { send, getUpstream } = makeApp();
    const hold = await send("hold");
    expect(hold.status).toBe(200);
    const queued = send("queued").then(async r => { await r.text(); return r; });
    await Bun.sleep(50);
    getUpstream().close();
    await hold.text();
    const res = await queued;
    expect(res.status).toBe(200);
  } finally {
    if (previous === undefined) delete process.env.RORA_T1_QUEUE_ENABLED;
    else process.env.RORA_T1_QUEUE_ENABLED = previous;
  }
});

test("unknown and duplicated overflow policy values error before dispatch", async () => {
  const { app, send } = makeApp();
  const bad = await send("x", { "X-Rora-Overflow-Policy": "drop" });
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("invalid_overflow_policy");
  const dup = await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "rora-auto", messages: [{ role: "user", content: "x" }], stream: true, local_only: true }), headers: new Headers([["X-Rora-Overflow-Policy", "reject"], ["X-Rora-Overflow-Policy", "reject"]]) });
  expect(dup.status).toBe(400);
  expect(((await dup.json()) as { error: { code: string } }).error.code).toBe("ambiguous_overflow_policy");
});

test("plan peek validates the overflow policy header", async () => {
  const { app } = makeApp();
  const res = await app.request("/v1/plan?peek=true", { method: "POST", body: JSON.stringify({ prompt: "hi" }), headers: { "X-Rora-Overflow-Policy": "drop" } });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_overflow_policy");
});