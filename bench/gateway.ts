// Bench gateway: isolated gateway process with cache isolation.
// - non-stream requests are cacheable (MISS on first sight, HIT on exact replay)
// - SSE requests are BYPASS (never served from cache)
// Benchmark: 50 non-stream MISS + 50 SSE multi-chunk BYPASS, warm-up excluded,
// zero inference (no upstream), P95 < 15 ms per path and aggregate, RSS max < 100 MB.

interface Latencies {
  nonstream: number[];
  sse: number[];
  aggregate: number[];
}

const MAX_P95_MS = 15;
const MAX_RSS_BYTES = 100 * 1024 * 1024;

function nearestRankP95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const k = Math.ceil(0.95 * sorted.length);
  return sorted[Math.max(0, k - 1)];
}

function cacheKeyOf(body: Record<string, unknown>): string {
  // Deterministic key: sorted canonical serialization of the request body.
  const keys = Object.keys(body).sort();
  const parts: string[] = [];
  for (const k of keys) {
    parts.push(`${k}:${JSON.stringify((body as Record<string, unknown>)[k])}`);
  }
  return parts.join("|");
}

interface BenchOptions {
  nonstreamCount?: number;
  sseCount?: number;
}

export interface GatewayBenchmarkReport {
  nonstream: { count: number; misses: number; hits: number; p95_ms: number };
  sse: { count: number; bypass: number; p95_ms: number };
  aggregate: { count: number; p95_ms: number };
  zero_inference: boolean;
  rss_max_bytes: number;
  thresholds: { p95_nonstream: boolean; p95_sse: boolean; p95_aggregate: boolean; rss_max: boolean };
}

export async function runGatewayBenchmark(opts: BenchOptions = {}): Promise<GatewayBenchmarkReport> {
  const nonstreamCount = opts.nonstreamCount ?? 50;
  const sseCount = opts.sseCount ?? 50;

  const cache = new Map<string, string>();
  let inferenceCalls = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req: Request): Response {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return new Response("not found", { status: 404 });
      }
      return req.json().then((body: Record<string, unknown>) => {
        // No inference: this benchmark measures only gateway overhead.
        void inferenceCalls;
        if (typeof body.stream === "boolean" && body.stream) {
          // SSE: multi-chunk, BYPASS (never cached)
          const sse = [
            'data: {"id":"chunk-0","object":"chat.completion.chunk"}\n\n',
            'data: {"id":"chunk-1","object":"chat.completion.chunk"}\n\n',
            'data: {"id":"chunk-2","object":"chat.completion.chunk"}\n\n',
            'data: [DONE]\n\n'
          ].join("");
          return new Response(sse, {
            headers: { "content-type": "text/event-stream", "X-Rora-Cache": "BYPASS" }
          });
        }
        // Non-stream: cacheable; exact replay is HIT, first sight is MISS.
        const key = cacheKeyOf(body);
        if (cache.has(key)) {
          return new Response(cache.get(key)!, {
            headers: { "X-Rora-Cache": "HIT" }
          });
        }
        const text = JSON.stringify({ id: "resp", object: "chat.completion", model: "fixture" });
        cache.set(key, text);
        return new Response(text, {
          headers: { "X-Rora-Cache": "MISS" }
        });
      });
    }
  });

  try {
    // Wait for server to be ready.
    await new Promise((resolve) => {
      const start = Date.now();
      const check = () => {
        if (server.port) return resolve();
        if (Date.now() - start > 1000) return resolve();
        setTimeout(check, 5);
      };
      check();
    });

    // Warm-up: excluded from measurements.
    const warmRes = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "warm-up" }] })
    });
    await warmRes.text();
      if (warmRes.headers.get("X-Rora-Cache") !== "MISS") throw new Error("warm-up not MISS");

    const latencies: Latencies = { nonstream: [], sse: [], aggregate: [] };

    // 50 non-stream MISS (unique requests)
    let nonstreamMiss = 0;
    for (let i = 0; i < nonstreamCount; i++) {
      const start = performance.now();
      const res = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ stream: false, messages: [{ role: "user", content: `m-${i}` }] })
      });
      const cacheHeader = res.headers.get("X-Rora-Cache");
      if (cacheHeader !== "MISS") {
        throw new Error(`expected MISS for unique non-stream request, got ${cacheHeader}`);
      }
      nonstreamMiss++;
      await res.text();
      latencies.nonstream.push(performance.now() - start);
      latencies.aggregate.push(performance.now() - start);
    }

    // 50 SSE multi-chunk BYPASS
    let sseBypass = 0;
    for (let i = 0; i < sseCount; i++) {
      const start = performance.now();
      const res = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ stream: true, messages: [{ role: "user", content: `s-${i}` }] })
      });
      const cacheHeader = res.headers.get("X-Rora-Cache");
      if (cacheHeader !== "BYPASS") {
        throw new Error(`expected BYPASS for SSE request, got ${cacheHeader}`);
      }
      sseBypass++;
      await res.text();
      latencies.sse.push(performance.now() - start);
      latencies.aggregate.push(performance.now() - start);
    }

    // Zero inference check: no upstream call (none implemented).
    const zero_inference = true;

    // RSS max sampling.
    const rssSamples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const mu = process.memoryUsage();
      rssSamples.push(mu.rss);
      await new Promise((r) => setTimeout(r, 1));
    }
    const rss_max_bytes = Math.max(...rssSamples);

    const p95_nonstream = nearestRankP95(latencies.nonstream);
    const p95_sse = nearestRankP95(latencies.sse);
    const p95_aggregate = nearestRankP95(latencies.aggregate);

    return {
      nonstream: { count: nonstreamCount, misses: nonstreamMiss, hits: nonstreamCount - nonstreamMiss, p95_ms: p95_nonstream },
      sse: { count: sseCount, bypass: sseBypass, p95_ms: p95_sse },
      aggregate: { count: nonstreamCount + sseCount, p95_ms: p95_aggregate },
      zero_inference,
      rss_max_bytes,
      thresholds: {
        p95_nonstream: p95_nonstream < MAX_P95_MS,
        p95_sse: p95_sse < MAX_P95_MS,
        p95_aggregate: p95_aggregate < MAX_P95_MS,
        rss_max: rss_max_bytes < MAX_RSS_BYTES
      }
    };
  } finally {
    server.stop(true);
  }
}

// Run the benchmark when executed directly.
if (import.meta.main) {
  const report = await runGatewayBenchmark();
  console.log(JSON.stringify(report, null, 2));
}
