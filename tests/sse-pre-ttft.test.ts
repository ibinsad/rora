import { test, expect } from "bun:test";
import { createApp } from "../src/server";
import { T1ConcurrencyGuard } from "../src/core/3-router/t1-concurrency";

const good = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n';
const ping = ': keepalive\r\n\r\n';
async function scenario(first: Response, check: (res: Response, guard: T1ConcurrencyGuard, urls: string[], controller: AbortController) => Promise<void>, local = false) {
  const env = { RORA_CLOUD_FALLBACK_ORDER: 'openrouter', RORA_CLOUD_FALLBACK: 'true', OPENROUTER_API_KEY: 'stub', OPENROUTER_BASE_URL: 'https://stub.invalid/v1', OPENROUTER_MODEL: 'vendor/test:free', OLLAMA_URL: 'http://127.0.0.1:11434' };
  const prev = Object.keys(env).map(k => [k, process.env[k]] as const);
  const saved = globalThis.fetch;
  const guard = new T1ConcurrencyGuard({});
  const controller = new AbortController();
  const urls: string[] = [];
  try {
    Object.assign(process.env, env);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (urls.length === 1) return first;
      expect(guard.inFlight()).toBe(0);
      return new Response(good, { headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;
    const gpuGuard = { getSnapshot: () => ({ effectiveState: 'IDLE', state: 'IDLE', isStale: false }) } as unknown as NonNullable<Parameters<typeof createApp>[0]>['gpuGuard'];
    const app = createApp({ gpuGuard, t1Guard: guard, preTtftTimeoutMs: 200 });
    const res = await app.request('/v1/chat/completions', { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json', 'X-ControlPlane-Explain': 'true' }, body: JSON.stringify({ model: 'rora-auto', messages: [{ role: 'user', content: 'hello' }], stream: true, local_only: local }) });
    await check(res, guard, urls, controller);
  } finally {
    controller.abort();
    globalThis.fetch = saved;
    for (const [k,v] of prev) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
for (const status of [503, 429, 200]) test(`pre-TTFT fallback ${status}`, async () => {
  await scenario(new Response(ping + 'data: {"error":{"message":"failed"}}\n\n', {status}), async (res, guard, urls) => {
    expect(await res.text()).toBe(good);
    expect(res.headers.get('X-Rora-Tier')).toBe('T2');
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain('stub.invalid');
    expect(guard.inFlight()).toBe(0);
  });
});
test('private EOF never retries', async () => {
  await scenario(new Response(ping), async (res, guard, urls) => {
    expect(res.status).toBe(503);
    expect(urls).toHaveLength(1);
    expect(guard.inFlight()).toBe(0);
  }, true);
});
for (const action of ['close','abort','error','cancel']) test(`T1 replay and release: ${action}`, async () => {
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({ start(c) { upstream = c; c.enqueue(encoder.encode(ping)); c.enqueue(encoder.encode(good)); } });
  await scenario(new Response(stream), async (res, guard, urls, controller) => {
    expect(guard.inFlight()).toBe(1);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let prefix = '';
    while (prefix.length < (ping + good).length) {
      const next = await reader.read();
      if (next.done) break;
      prefix += decoder.decode(next.value);
    }
    expect(prefix).toBe(ping + good);
    if (action === 'abort') controller.abort();
    else if (action === 'cancel') await reader.cancel();
    else if (action === 'error') { upstream.error(new Error('late')); await reader.read().catch(() => undefined); }
    else { upstream.enqueue(encoder.encode(good)); upstream.close(); expect(decoder.decode((await reader.read()).value)).toBe(good); expect((await reader.read()).done).toBe(true); }
    if (action === 'abort' || action === 'cancel') {
      expect(upstream.desiredSize).toBe(0); // cancellation requested before lease release
      await Bun.sleep(0);
    }
    expect(guard.inFlight()).toBe(0);
    expect(urls).toHaveLength(1);
  });
});
