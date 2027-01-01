import { expect, test } from 'bun:test';
import { T1ConcurrencyGuard, type T1Lease } from '../src/core/3-router/t1-concurrency';
import { createApp } from '../src/server';
import { ollamaEngine } from '../src/adapters/routers/ollama';

test('local_only T1 waits while SSE is active and does not dispatch an aborted queued request', async () => {
  const previous = process.env.RORA_T1_QUEUE_ENABLED;
  process.env.RORA_T1_QUEUE_ENABLED = 'true';
  // Exercise client abort independently from the now-active queued watchdog.
  const guard = new T1ConcurrencyGuard({ leaseTtlMs: 0 });
  const gpuGuard = { getSnapshot: () => ({ effectiveState: 'IDLE', state: 'IDLE', isStale: false }) } as NonNullable<Parameters<typeof createApp>[0]>['gpuGuard'];
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const firstFrame = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
  const calls: string[] = [];
  const app = createApp({ gpuGuard, t1Guard: guard, ollama: { ...ollamaEngine, async chatStream(req) {
    calls.push(String(req.messages[0]?.content));
    if (calls.length > 1) return new Response(firstFrame);
    return new Response(new ReadableStream<Uint8Array>({ start(c) { upstream = c; c.enqueue(firstFrame); } }));
  } } });
  const send = (content: string, signal?: AbortSignal) => app.request('/v1/chat/completions', { method: 'POST', signal, body: JSON.stringify({ model: 'rora-auto', messages: [{ role: 'user', content }], stream: true, local_only: true }) });
  const abort = new AbortController();
  let first: Response | undefined;
  try {
    first = await send('first');
    expect(first.status).toBe(200);
    const aborted = send('aborted', abort.signal);
    const next = send('second');
    await Bun.sleep(20);
    expect(guard.inFlight()).toBe(1);
    expect(calls).toEqual(['first']);
    abort.abort();
    expect((await aborted).status).toBe(499);
    upstream.close();
    await first.text();
    const reply = await next;
    expect(reply.status).toBe(200);
    await reply.text();
    expect(calls).toEqual(['first', 'second']);
    expect(guard.inFlight()).toBe(0);
  } finally {
    abort.abort();
    if (first?.body && !first.bodyUsed) await first.body.cancel();
    if (previous === undefined) delete process.env.RORA_T1_QUEUE_ENABLED;
    else process.env.RORA_T1_QUEUE_ENABLED = previous;
  }
});

test('queued T1 admits in FIFO order, rejects overflow and removes an aborted waiter', async () => {
  const guard = new T1ConcurrencyGuard({ leaseTtlMs: 5 });
  const signal = new AbortController();
  const first = await guard.acquireQueued(undefined, 200);
  expect(typeof first).toBe('object');
  const next = guard.acquireQueued(undefined, 200);
  const cancelled = guard.acquireQueued(signal.signal, 200);
  let lastAdmitted = false;
  const last = guard.acquireQueued(undefined, 200).then(result => { lastAdmitted = true; return result; });
  expect(await guard.acquireQueued(undefined, 200)).toBe('full');
  signal.abort();
  expect(await cancelled).toBe('aborted');
  const timedOut = guard.acquireQueued(undefined, 5);
  expect(await timedOut).toBe('timeout');
  expect(guard.inFlight()).toBe(1);
  (first as T1Lease).release();
  const second = await next;
  expect(lastAdmitted).toBe(false);
  (first as T1Lease).release();
  expect(guard.inFlight()).toBe(1);
  (second as T1Lease).release();
  const third = await last;
  (third as T1Lease).release();
  expect(guard.inFlight()).toBe(0);
});

test('waiter aborted at the handoff instant consumes no slot and wakes the next waiter', async () => {
  const guard = new T1ConcurrencyGuard({ leaseTtlMs: 0 });
  const active = guard.tryAcquire()!;
  const abortA = new AbortController();
  const waiterA = guard.acquireQueued(abortA.signal, 200);
  const waiterB = guard.acquireQueued(undefined, 200);
  // Abort fires in the same tick as the promotion: A must resolve 'aborted'
  // without consuming the active slot, and B must be admitted immediately.
  abortA.abort();
  active.release();
  expect(await waiterA).toBe('aborted');
  const leaseB = await waiterB;
  expect(typeof leaseB).toBe('object');
  expect(guard.inFlight()).toBe(1);
  (leaseB as T1Lease).release();
  expect(guard.inFlight()).toBe(0);
});

test('T1ConcurrencyGuard inFlight/isSaturated/snapshot', () => {
  const guard = new T1ConcurrencyGuard({ maxConcurrentT1: 1 });
  expect(guard.inFlight()).toBe(0);
  expect(guard.isSaturated()).toBe(false);
  expect(guard.snapshot()).toEqual({ inFlight: 0, maxConcurrent: 1, saturated: false });
});

test('T1ConcurrencyGuard tryAcquire returns null when saturated', () => {
  const guard = new T1ConcurrencyGuard({ maxConcurrentT1: 1 });
  const lease1 = guard.tryAcquire()!;
  expect(guard.inFlight()).toBe(1);
  expect(guard.isSaturated()).toBe(true);
  const lease2 = guard.tryAcquire();
  expect(lease2).toBeNull();
});

test('T1ConcurrencyGuard tryAcquire releases and resets', () => {
  const guard = new T1ConcurrencyGuard({ maxConcurrentT1: 1 });
  const lease = guard.tryAcquire()!;
  expect(guard.inFlight()).toBe(1);
  lease.release();
  expect(guard.inFlight()).toBe(0);
  expect(guard.isSaturated()).toBe(false);
  const lease2 = guard.tryAcquire()!;
  expect(guard.inFlight()).toBe(1);
});

test('T1ConcurrencyGuard double release does not underflow', () => {
  const guard = new T1ConcurrencyGuard({ maxConcurrentT1: 1 });
  const lease = guard.tryAcquire()!;
  lease.release();
  lease.release();
  expect(guard.inFlight()).toBe(0);
});

test('T1ConcurrencyGuard watchdog expiry finalizes lease', async () => {
  const guard = new T1ConcurrencyGuard({ maxConcurrentT1: 1, leaseTtlMs: 20, onLeaseExpired: () => {} });
  const lease = guard.tryAcquire()!;
  // wait for watchdog expiry (20ms TTL)
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(guard.inFlight()).toBe(0);
  expect(lease.released).toBe(true);
});

test('T1ConcurrencyGuard tryAcquire with default maxConcurrentT1=1 returns null after one lease', () => {
  const guard = new T1ConcurrencyGuard({});
  const lease = guard.tryAcquire()!;
  expect(guard.inFlight()).toBe(1);
  expect(guard.isSaturated()).toBe(true);
  const lease2 = guard.tryAcquire();
  expect(lease2).toBeNull();
});

test("TTL applies to both queue paths; zero disables the watchdog", async () => {
  const guard = new T1ConcurrencyGuard({ leaseTtlMs: 20 });
  const first = await guard.acquireQueued() as T1Lease;
  const second = await guard.acquireQueued(undefined, 150);
  expect(first.released).toBe(true);
  expect(typeof second).toBe("object");
  await Bun.sleep(50);
  expect(guard.expirations()).toBe(2);
  expect(guard.inFlight()).toBe(0);
  const disabled = new T1ConcurrencyGuard({ leaseTtlMs: 0 });
  const lease = await disabled.acquireQueued() as T1Lease;
  await Bun.sleep(30);
  expect(lease.released).toBe(false);
  lease.release();
});

test("expired owner blocks queue through grace and recovers on late acknowledgement", async () => {
  const guard = new T1ConcurrencyGuard({ leaseTtlMs: 20 });
  const lease = guard.tryAcquire()!;
  const signal = lease.bind();
  const waiting = guard.acquireQueued(undefined, 1800);
  await Bun.sleep(1100);
  expect(signal.aborted).toBe(true);
  expect(guard.closureSnapshot()).toEqual({ closing: 1, stalled: 1 });
  expect(guard.waiting()).toBe(1);
  lease.release();
  const next = await waiting as T1Lease;
  expect(guard.closureSnapshot()).toEqual({ closing: 0, stalled: 0 });
  next.release();
  expect(guard.inFlight()).toBe(0);
});