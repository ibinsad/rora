/**
 * E2 microbenchmark — synchronous profile selector (`selectTarget`).
 * 3 runs x 10 000 decisions per candidate-set size (1 / 16 / 64),
 * reports p50/p95/p99/max per decision and gate p99 < 1 ms.
 */
import { selectTarget, type SelectableTarget, type SelectionQuery } from "../src/core/3-router/profile-selector";

const SIZES = [1, 16, 64] as const;
const DECISIONS = 10_000;
const RUNS = 3;

function targets(n: number): SelectableTarget[] {
  const out: SelectableTarget[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      id: `m${String(i).padStart(3, "0")}`,
      tier: (i % 4) as 0 | 1 | 2 | 3,
      family: ["qwen", "llama", "mistral", "phi"][i % 4],
      billing: (["local", "free", "included", "payg"] as const)[i % 4],
      maxCostUsd: i % 4 === 3 ? 0.002 : 0,
      capabilities: new Set(i % 3 === 0 ? ["tools", "json_schema", "reasoning"] : ["tools"]),
      privacy: i % 2 === 0 ? "local_only" : "none",
      ready: true,
      contextWindowTokens: 32_000,
    });
  }
  return out;
}

const query: SelectionQuery = { profile: "rora:auto", privacy: "none", nowMs: 1_700_000_000_000 };

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

for (const size of SIZES) {
  const candidates = targets(size);
  const rows: Array<{ p50: number; p95: number; p99: number; max: number }> = [];
  for (let run = 0; run < RUNS; run++) {
    const samples: number[] = new Array(DECISIONS);
    for (let i = 0; i < DECISIONS; i++) {
      const t0 = performance.now();
      selectTarget(query, candidates);
      samples[i] = performance.now() - t0;
    }
    samples.sort((a, b) => a - b);
    rows.push({ p50: pct(samples, 0.5), p95: pct(samples, 0.95), p99: pct(samples, 0.99), max: samples[DECISIONS - 1] });
  }
  const worst = rows.reduce((a, b) => (b.p99 > a.p99 ? b : a));
  console.log(`size=${size} runs=${RUNS} decisions=${DECISIONS} p50=${worst.p50.toFixed(4)}ms p95=${worst.p95.toFixed(4)}ms p99=${worst.p99.toFixed(4)}ms max=${worst.max.toFixed(4)}ms gate=${worst.p99 < 1 ? "PASS" : "FAIL"}`);
}