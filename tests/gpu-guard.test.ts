import { expect, test } from 'bun:test';
import { GpuGuard } from '../src/core/3-router/gpu-guard';
import { assertLoopbackUrl } from '../src/core/0-gateway/resilience';

test('GPU WDDM, residency, hysteresis and failure latch', async () => {
  let util = 0, apps = 'GPU-x, 10, C:\\\\Programs\\\\LM Studio.exe, 9200\\r\\n', fail = false;
  const guard = new GpuGuard({}, async kind => { if (fail) throw Error(); return kind === 'gpu' ? `0, GPU-x, ${util}, 9200, 10000, [N/A]\\r\\n` : apps });
  async function sample(state: string) { await guard.poll(); expect(guard.getSnapshot().state).toBe(state) }
  await sample('IDLE'); apps = ''; util = 75; await sample('IDLE'); util = 0; await sample('IDLE'); util = 75; await sample('IDLE'); await sample('BUSY');
  util = 0; await sample('BUSY'); await sample('BUSY'); await sample('IDLE'); apps = 'GPU-x, 2, trex.exe, 4096'; await sample('BUSY'); fail = true; await sample('UNKNOWN'); expect(guard.getSnapshot().localAllowed).toBe(false); fail = false; apps = ''; await sample('BUSY'); await sample('BUSY'); await sample('IDLE'); apps = 'GPU-x, 3, miner.exe, [N/A]'; util = 25; await sample('BUSY'); await guard.stop();
});

test('GPU TTL: monotonicMs === null -> gpu_unknown', async () => {
  const guard = new GpuGuard({ intervalMs: 1000, ttlMs: 1000, nowFn: () => 0 });
  const snap = guard.getSnapshot();
  expect(snap.isStale).toBe(false);
  expect(snap.staleReason).toBe('gpu_unknown');
});

test('GPU TTL: campione fresco -> IDLE', async () => {
  const guard = new GpuGuard(
    { intervalMs: 1000, ttlMs: 1000, nowFn: () => 1000 },
    async kind => kind === 'gpu' ? `0, GPU-x, 0, 9200, 10000, [N/A]\r\n` : ''
  );
  await guard.poll();
  const snap = guard.getSnapshot();
  expect(snap.isStale).toBe(false);
  expect(snap.effectiveState).toBe('IDLE');
  expect(snap.staleReason).toBeNull();
});

test('GPU TTL: campione oltre ttlMs -> isStale true, effectiveState UNKNOWN, gpu_stale', async () => {
  let now = 500;
  const guard = new GpuGuard(
    { intervalMs: 1000, ttlMs: 1000, nowFn: () => now },
    async kind => kind === 'gpu' ? `0, GPU-x, 0, 9200, 10000, [N/A]\r\n` : ''
  );
  await guard.poll(); // monotonicMs = 500
  now = 1501; // avanza il clock oltre ttlMs (elapsed 1001 > 1000)
  const snap = guard.getSnapshot();
  expect(snap.isStale).toBe(true);
  expect(snap.effectiveState).toBe('UNKNOWN');
  expect(snap.staleReason).toBe('gpu_stale');
});

test('assertLoopbackUrl accetta URL loopback validi', () => {
  const cases = [
    'http://127.0.0.1:1234/v1/chat/completions',
    'http://localhost:1234/v1',
    'http://[::1]:1234/v1',
    'https://localhost:1234/',
  ];
  for (const c of cases) {
    expect(() => assertLoopbackUrl(c)).not.toThrow();
  }
});

test('assertLoopbackUrl rifiuta URL non consentiti (credenziali, IP pubblici, LAN, file)', () => {
  const cases = [
    'https://openrouter.ai/api/v1/chat/completions',
    'http://localhost.evil.com/v1',
    'http://127.0.0.1@evil.com/v1',
    'http://0.0.0.0:1234/v1',
    'file:///etc/passwd',
    'http://192.168.1.1/v1',
    'ftp://127.0.0.1/v1',
  ];
  for (const c of cases) {
    expect(() => assertLoopbackUrl(c)).toThrow('local_only_egress_blocked');
  }
});