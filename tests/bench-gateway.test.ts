import { runGatewayBenchmark } from '../bench/gateway.ts';

test('bench-gateway: P95 < 15ms per path and aggregate, RSS < 100 MB', async () => {
  const report = await runGatewayBenchmark();
  expect(report.thresholds.p95_nonstream).toBe(true);
  expect(report.thresholds.p95_sse).toBe(true);
  expect(report.thresholds.p95_aggregate).toBe(true);
  expect(report.thresholds.rss_max).toBe(true);
  expect(report.zero_inference).toBe(true);
  expect(report.nonstream.misses).toBe(50);
  expect(report.sse.bypass).toBe(50);
  expect(report.rss_max_bytes).toBeLessThan(100 * 1024 * 1024);
});