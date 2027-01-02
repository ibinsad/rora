import { expect, test } from "bun:test";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";
import { T1ConcurrencyGuard } from "../src/core/3-router/t1-concurrency";

const gpuGuard = { getSnapshot: () => ({ effectiveState: "IDLE", state: "IDLE", isStale: false }) } as NonNullable<Parameters<typeof createApp>[0]>["gpuGuard"];

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > ms) throw new Error("waitFor timeout");
    await Bun.sleep(5);
  }
}

function makeApp() {
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  let dispatches = 0;
  const frame = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
  const t1Guard = new T1ConcurrencyGuard({});
  const app = createApp({ gpuGuard, t1Guard, apps: [{ id: "app-x", grants: ["chat"], virtual_key: "key-x", max_requests_per_day: 100 }], ollama: { ...ollamaEngine, async chatStream(req) {
    dispatches++;
    const content = String(req.messages[0]?.content);
    if (content.startsWith("hold")) return new Response(new ReadableStream<Uint8Array>({ start(c) { upstream = c; c.enqueue(frame); } }));
    return new Response(frame);
  } } });
  const send = (content: string, priority?: string) => app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "rora-auto", messages: [{ role: "user", content }], stream: true }), headers: priority ? { "X-Rora-Priority": priority } : undefined });
  return { app, send, getUpstream: () => upstream, t1Guard, dispatches: () => dispatches };
}

test("background kill switch pauses, purges queued, leaves other classes intact", async () => {
  const previous = process.env.RORA_T1_QUEUE_ENABLED;
  process.env.RORA_T1_QUEUE_ENABLED = "true";
  try {
    const { app, send, getUpstream, t1Guard, dispatches } = makeApp();
    // (a) The holder keeps the T1 slot until an explicit close signal.
    const hold = await send("hold", "background");
    expect(hold.status).toBe(200);
    // (b) Two background requests deterministically enter the queue.
    const queued = [send("queued-bg-1", "background"), send("queued-bg-2", "background")]
      .map(p => p.then(async r => ({ status: r.status, body: await r.text() })));
    await waitFor(() => t1Guard.waiting() === 2);
    expect(t1Guard.snapshot().inFlight).toBe(1);
    const pause = await app.request("/admin/kill-switch", { method: "POST", body: JSON.stringify({ class: "background", action: "pause" }) });
    expect(pause.status).toBe(200);
    expect(((await pause.json()) as { background_paused: boolean }).background_paused).toBe(true);
    // (c) Purge resolves every queued background entry without dispatch or consumption.
    const purged = await Promise.all(queued);
    for (const p of purged) {
      expect(p.status).toBe(503);
      expect((JSON.parse(p.body) as { error: { code: string } }).error.code).toBe("background_paused");
    }
    expect(dispatches()).toBe(1);
    expect(t1Guard.waiting()).toBe(0);
    // New background rejected before admission; other classes unaffected.
    const fresh = await send("fresh-bg", "background");
    expect(fresh.status).toBe(503);
    expect(dispatches()).toBe(1);
    getUpstream().close();
    await hold.text();
    await waitFor(() => t1Guard.inFlight() === 0 && t1Guard.closureSnapshot().closing === 0);
    const normal = await send("normal-req");
    expect(normal.status).toBe(200);
    await normal.text();
    await waitFor(() => t1Guard.inFlight() === 0 && t1Guard.closureSnapshot().closing === 0);
    const state = await (await app.request("/admin/kill-switch")).json() as { background_paused: boolean };
    expect(state.background_paused).toBe(true);
    const bad = await app.request("/admin/kill-switch", { method: "POST", body: JSON.stringify({ class: "normal", action: "pause" }) });
    expect(bad.status).toBe(400);
    // Resume restores background.
    const resume = await app.request("/admin/kill-switch", { method: "POST", body: JSON.stringify({ class: "background", action: "resume" }) });
    expect(((await resume.json()) as { background_paused: boolean }).background_paused).toBe(false);
    const after = await send("after-bg", "background");
    expect(after.status).toBe(200);
    await after.text();
  } finally {
    if (previous === undefined) delete process.env.RORA_T1_QUEUE_ENABLED;
    else process.env.RORA_T1_QUEUE_ENABLED = previous;
  }
});