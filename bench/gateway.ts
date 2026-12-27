// bench/gateway.ts — isolated gateway overhead benchmark (block 4, real server).
//
// The gateway runs as a SEPARATE process (`bun bench/gateway.ts --serve-real`)
// that imports and starts the REAL RORA server from `src/server.ts`
// (createApp: ingress, canonicalKey cache, upstream fetch, SSE wrapper,
// tool-registry, telemetry) on 127.0.0.1 with an ephemeral port. The upstream
// is a deterministic local mock (parent process, 127.0.0.1, port 0) that
// simulates only the LLM provider — zero real inference.
//
// Measurement contract:
// - warm-up requests are excluded from all statistics
// - exactly 50 non-stream requests, each expected MISS (unique cache key)
// - exactly 50 SSE multi-chunk requests, each expected BYPASS (never cached)
// - upstreamCalls must increase by exactly 100 across the measured runs
// - per-path and aggregate P50/P95/P99 (nearest-rank), failures, N
// - real RSS of the gateway child process (process.memoryUsage().rss, NOT
//   heapUsed), sampled every 25 ms by the child itself; peak and delta in MB
//
// Gates: failures == 0, upstream_calls_measured == 100, every P95 < 15 ms,
// RSS peak < 100 MB.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_P95_MS = 15;
export const MAX_RSS_BYTES = 100 * 1024 * 1024;

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

interface BenchOptions {
  nonstreamCount?: number;
  sseCount?: number;
}

export interface PathStats {
  n: number;
  failures: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
}

export interface GatewayBenchmarkReport {
  nonstream: PathStats & { misses: number; hits: number };
  sse: PathStats & { bypass: number };
  aggregate: PathStats;
  zero_inference: boolean;
  upstream_calls_measured: number;
  rss_peak_bytes: number;
  rss_baseline_bytes: number;
  rss_delta_bytes: number;
  gate_pass: boolean;
  thresholds: {
    failures_zero: boolean;
    upstream_calls_exact: boolean;
    p95_nonstream: boolean;
    p95_sse: boolean;
    p95_aggregate: boolean;
    rss_peak: boolean;
  };
}

function nearestRank(values: number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const k = Math.ceil(percentile * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, k - 1))];
}

function statsFor(latencies: number[], failures: number): PathStats {
  return {
    n: latencies.length + failures,
    failures,
    p50_ms: nearestRank(latencies, 0.5),
    p95_ms: nearestRank(latencies, 0.95),
    p99_ms: nearestRank(latencies, 0.99),
  };
}

// ---------------------------------------------------------------- serve-real mode

if (import.meta.main && process.argv.includes("--serve-real")) {
  const { createApp } = await import("../src/server.ts");
  const app = createApp();
  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  const sampler = setInterval(() => {
    const rss = process.memoryUsage().rss;
    if (rss > peak) peak = rss;
  }, 25);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req: Request): Response | Promise<Response> {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/bench/rss") {
        return Response.json({ rss: process.memoryUsage().rss, peak, baseline });
      }
      return app.fetch(req);
    },
  });
  console.log(`BENCH_SERVER_READY port=${server.port}`);
  void sampler;
  void server;
}

// ---------------------------------------------------------------- bench mode

async function waitForReady(child: Bun.Subprocess<"pipe", "ignore", "ignore">): Promise<number> {
  const decoder = new TextDecoder();
  let buf = "";
  const reader = child.stdout.getReader();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const m = buf.match(/BENCH_SERVER_READY port=(\d+)/);
    if (m) {
      reader.cancel().catch(() => {});
      return parseInt(m[1]!, 10);
    }
  }
  throw new Error("bench gateway child did not report readiness within 30s");
}

const MOCK_SSE = [
  'data: {"id":"chunk-0","object":"chat.completion.chunk"}\n\n',
  'data: {"id":"chunk-1","object":"chat.completion.chunk"}\n\n',
  'data: {"id":"chunk-2","object":"chat.completion.chunk"}\n\n',
  "data: [DONE]\n\n",
].join("");

const MOCK_JSON = JSON.stringify({
  id: "resp",
  object: "chat.completion",
  created: 1,
  model: "mock",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
});

export async function runGatewayBenchmark(opts: BenchOptions = {}): Promise<GatewayBenchmarkReport> {
  const nonstreamCount = opts.nonstreamCount ?? 50;
  const sseCount = opts.sseCount ?? 50;

  // Mock upstream (parent process): deterministic, counts every chat call.
  let upstreamCalls = 0;
  const mock = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req: Request): Response | Promise<Response> {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return new Response("not found", { status: 404 });
      }
      upstreamCalls += 1;
      return req.json().then((body: Record<string, unknown>) => {
        if (body.stream === true) {
          return new Response(MOCK_SSE, { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json(JSON.parse(MOCK_JSON));
      });
    },
  });

  const tmp = mkdtempSync(join(tmpdir(), "rora-bench-"));
  const child = Bun.spawn({
    cmd: [process.execPath, join(REPO_ROOT, "bench", "gateway.ts"), "--serve-real"],
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      OLLAMA_URL: `http://127.0.0.1:${mock.port}`,
      HOST: "127.0.0.1",
      PORT: "0",
      RORA_TUNER_STATE_FILE: join(tmp, "param-tuner.json"),
      RORA_CLOUD_FALLBACK: "false",
      SEMANTIC_ROUTER_URL: "",
    },
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
  });

  try {
    const port = await waitForReady(child);
    const base = `http://127.0.0.1:${port}`;

    const post = (body: Record<string, unknown>) =>
      fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // Warm-up (excluded from every statistic), then reset the counter baseline.
    for (const warm of [
      { stream: false, messages: [{ role: "user", content: "warm-up-nonstream" }] },
      { stream: true, messages: [{ role: "user", content: "warm-up-sse" }] },
    ]) {
      const res = await post(warm);
      await res.text();
    }
    const warmUpCalls = upstreamCalls;

    const nonstreamLat: number[] = [];
    const sseLat: number[] = [];
    const aggregateLat: number[] = [];
    let nonstreamFailures = 0;
    let sseFailures = 0;
    let nonstreamMisses = 0;
    let sseBypass = 0;

    // 50 non-stream requests, each unique => expected MISS.
    for (let i = 0; i < nonstreamCount; i++) {
      const start = performance.now();
      try {
        const res = await post({ stream: false, messages: [{ role: "user", content: `bench-ns-${i}` }] });
        const header = res.headers.get("X-Rora-Cache");
        await res.text();
        if (res.status !== 200 || header !== "MISS") throw new Error(`ns-${i}: status=${res.status} cache=${header}`);
        nonstreamMisses++;
        const ms = performance.now() - start;
        nonstreamLat.push(ms);
        aggregateLat.push(ms);
      } catch {
        nonstreamFailures++;
      }
    }

    // 50 SSE multi-chunk requests => expected BYPASS, stream completes to [DONE].
    for (let i = 0; i < sseCount; i++) {
      const start = performance.now();
      try {
        const res = await post({ stream: true, messages: [{ role: "user", content: `bench-sse-${i}` }] });
        const header = res.headers.get("X-Rora-Cache");
        const text = await res.text();
        if (res.status !== 200 || header !== "BYPASS" || !text.includes("data: [DONE]")) {
          throw new Error(`sse-${i}: status=${res.status} cache=${header} done=${text.includes("data: [DONE]")}`);
        }
        sseBypass++;
        const ms = performance.now() - start;
        sseLat.push(ms);
        aggregateLat.push(ms);
      } catch {
        sseFailures++;
      }
    }

    const upstreamCallsMeasured = upstreamCalls - warmUpCalls;

    // Real RSS of the gateway child process (peak sampled every 25 ms in the child).
    const rssRes = await fetch(`${base}/bench/rss`);
    const rss = (await rssRes.json()) as { rss: number; peak: number; baseline: number };

    const nonstream = { ...statsFor(nonstreamLat, nonstreamFailures), misses: nonstreamMisses, hits: nonstreamCount - nonstreamMisses - nonstreamFailures };
    const sse = { ...statsFor(sseLat, sseFailures), bypass: sseBypass };
    const aggregate = statsFor(aggregateLat, nonstreamFailures + sseFailures);

    const rss_peak_bytes = Math.max(rss.peak, rss.rss);
    const rss_delta_bytes = rss_peak_bytes - rss.baseline;

    const thresholds = {
      failures_zero: nonstream.failures === 0 && sse.failures === 0,
      upstream_calls_exact: upstreamCallsMeasured === nonstreamCount + sseCount,
      p95_nonstream: nonstream.p95_ms < MAX_P95_MS,
      p95_sse: sse.p95_ms < MAX_P95_MS,
      p95_aggregate: aggregate.p95_ms < MAX_P95_MS,
      rss_peak: rss_peak_bytes < MAX_RSS_BYTES,
    };
    const gate_pass = Object.values(thresholds).every(Boolean);

    return {
      nonstream,
      sse,
      aggregate,
      zero_inference: true,
      upstream_calls_measured: upstreamCallsMeasured,
      rss_peak_bytes,
      rss_baseline_bytes: rss.baseline,
      rss_delta_bytes,
      gate_pass,
      thresholds,
    };
  } finally {
    child.kill();
    await child.exited;
    mock.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
}

function fmtPath(label: string, s: PathStats): string {
  const pad = " ".repeat(Math.max(0, 10 - label.length));
  return `BENCH ${label}:${pad} N=${s.n} failures=${s.failures} P50=${s.p50_ms.toFixed(3)}ms P95=${s.p95_ms.toFixed(3)}ms P99=${s.p99_ms.toFixed(3)}ms`;
}

const MB = 1024 * 1024;

// ---------------------------------------------------------------- entrypoint

if (import.meta.main && !process.argv.includes("--serve-real")) {
  const report = await runGatewayBenchmark();
  console.log(fmtPath("nonstream", report.nonstream));
  console.log(fmtPath("sse", report.sse));
  console.log(fmtPath("aggregate", report.aggregate));
  console.log(`BENCH upstream_calls_measured=${report.upstream_calls_measured}`);
  console.log(
    `BENCH rss: peak=${(report.rss_peak_bytes / MB).toFixed(2)}MB delta=${(report.rss_delta_bytes / MB).toFixed(2)}MB (baseline=${(report.rss_baseline_bytes / MB).toFixed(2)}MB)`
  );
  console.log(
    `BENCH gate: ${report.gate_pass ? "PASS" : "FAIL"} (failures==0:${report.thresholds.failures_zero} upstream_calls==100:${report.thresholds.upstream_calls_exact} p95_nonstream<15ms:${report.thresholds.p95_nonstream} p95_sse<15ms:${report.thresholds.p95_sse} p95_aggregate<15ms:${report.thresholds.p95_aggregate} rss_peak<100MB:${report.thresholds.rss_peak})`
  );
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.gate_pass ? 0 : 1);
}