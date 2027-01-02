import { expect, test } from "bun:test";
import { T1ConcurrencyGuard, type T1Admission, type T1Lease } from "../src/core/3-router/t1-concurrency";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";

test("T1 queue admits higher rank first and FIFO within class", async () => {
  const guard = new T1ConcurrencyGuard({ leaseTtlMs: 0 });
  const active = guard.tryAcquire()!;
  const order: string[] = [];
  const bg = guard.acquireQueued(undefined, 500, "background").then(l => { order.push("bg"); return l; });
  const n1 = guard.acquireQueued(undefined, 500, "normal").then(l => { order.push("n1"); return l; });
  const n2 = guard.acquireQueued(undefined, 500, "normal").then(l => { order.push("n2"); return l; });
  active.release();
  const l1 = await n1; (l1 as T1Lease).release();
  const l2 = await n2; (l2 as T1Lease).release();
  const l3 = await bg; (l3 as T1Lease).release();
  expect(order).toEqual(["n1", "n2", "bg"]);
});

test("queued interactive does not preempt the active lease", async () => {
  const guard = new T1ConcurrencyGuard({ leaseTtlMs: 0 });
  const active = guard.tryAcquire()!;
  let admitted = false;
  const waiter = guard.acquireQueued(undefined, 500, "interactive").then(l => { admitted = true; return l; });
  await Bun.sleep(10);
  expect(admitted).toBe(false);
  expect(guard.inFlight()).toBe(1);
  active.release();
  const lease = await waiter;
  expect(typeof lease).toBe("object");
  (lease as T1Lease).release();
});

test("starving background promotes after bounded admissions, never before", async () => {
  const run = async (starve: number) => {
    const guard = new T1ConcurrencyGuard({ leaseTtlMs: 0, starveAdmissions: starve });
    const active = guard.tryAcquire()!;
    const order: string[] = [];
    const mk = (name: string, p: Promise<T1Admission>) => p.then(l => { order.push(name); if (typeof l === "object") (l as T1Lease).release(); });
    mk("bg", guard.acquireQueued(undefined, 500, "background"));
    mk("n1", guard.acquireQueued(undefined, 500, "normal"));
    mk("n2", guard.acquireQueued(undefined, 500, "normal"));
    active.release();
    await Bun.sleep(50);
    return order;
  };
  // starve=2: bg ages once per admission but stays behind normal until the second admission.
  expect(await run(2)).toEqual(["n1", "n2", "bg"]);
  // starve=1: after the first admission bg is promoted ahead of the newer normal.
  expect(await run(1)).toEqual(["n1", "bg", "n2"]);
});

test("gateway rejects invalid X-Rora-Priority and honors grant ordering", async () => {
  const previous = process.env.RORA_T1_QUEUE_ENABLED;
  process.env.RORA_T1_QUEUE_ENABLED = "true";
  const gpuGuard = { getSnapshot: () => ({ effectiveState: "IDLE", state: "IDLE", isStale: false }) } as NonNullable<Parameters<typeof createApp>[0]>["gpuGuard"];
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const frame = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
  const app = createApp({ gpuGuard, interactiveGrantApps: ["app-x"], apps: [{ id: "app-x", grants: ["chat"], virtual_key: "key-x", max_requests_per_day: 100 }], ollama: { ...ollamaEngine, async chatStream(req) {
    const content = String(req.messages[0]?.content);
    if (content.startsWith("hold")) return new Response(new ReadableStream<Uint8Array>({ start(c) { upstream = c; c.enqueue(frame); } }));
    return new Response(frame);
  } } });
  const send = (content: string, priority?: string, appId?: string, key?: string) => app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "rora-auto", messages: [{ role: "user", content }], stream: true, local_only: true, ...(appId ? { app_id: appId } : {}) }), headers: { ...(priority ? { "X-Rora-Priority": priority } : {}), ...(key ? { "x-rora-key": key } : {}) } });
  try {
    const bad = await send("bogus", "urgent");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("invalid_priority");
    // Hold one T1 slot, queue background then interactive: without grant FIFO keeps background first.
    const hold = await send("hold");
    expect(hold.status).toBe(200);
    const order: string[] = [];
    const bg = send("bg").then(async r => { order.push("bg"); await r.text(); return r; });
    const it = send("it", "interactive").then(async r => { order.push("it"); await r.text(); return r; });
    await Bun.sleep(20);
    upstream.close();
    await hold.text();
    await bg; await it;
    expect(order).toEqual(["bg", "it"]);
    // With a verified grant the interactive jumps ahead of the queued background.
    const hold2 = await send("hold2");
    expect(hold2.status).toBe(200);
    const order2: string[] = [];
    const bg2 = send("bg2").then(async r => { order2.push("bg"); await r.text(); return r; });
    const it2 = send("it2", "interactive", "app-x", "key-x").then(async r => { order2.push("it"); await r.text(); return r; });
    await Bun.sleep(20);
    upstream.close();
    await hold2.text();
    await bg2; await it2;
    expect(order2).toEqual(["it", "bg"]);
  } finally {
    if (previous === undefined) delete process.env.RORA_T1_QUEUE_ENABLED;
    else process.env.RORA_T1_QUEUE_ENABLED = previous;
  }
});