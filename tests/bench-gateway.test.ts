import { runGatewayBenchmark } from '../bench/gateway.ts';

test('bench-gateway: separate process, P50/P95/P99, failures==0, P95 < 15ms, RSS peak < 100 MB', async () => {
  const report = await runGatewayBenchmark();
  // measured requests and zero failures on both paths
  expect(report.nonstream.n).toBe(50);
  expect(report.sse.n).toBe(50);
  expect(report.aggregate.n).toBe(100);
  expect(report.thresholds.failures_zero).toBe(true);
  // cache semantics: every measured non-stream was MISS, every SSE was BYPASS
  expect(report.nonstream.misses).toBe(50);
  expect(report.sse.bypass).toBe(50);
  // real gateway reached the mock upstream exactly once per measured request
  expect(report.upstream_calls_measured).toBe(100);
  // zero inference: the child never contacts an upstream
  expect(report.zero_inference).toBe(true);
  // latency gates
  expect(report.thresholds.p95_nonstream).toBe(true);
  expect(report.thresholds.p95_sse).toBe(true);
  expect(report.thresholds.p95_aggregate).toBe(true);
  // real RSS of the gateway child process
  expect(report.rss_peak_bytes).toBeGreaterThan(0);
  expect(report.rss_peak_bytes).toBeLessThan(100 * 1024 * 1024);
  expect(report.gate_pass).toBe(true);
}, 60_000);
