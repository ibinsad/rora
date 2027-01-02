/**
 * Telemetry store — in-memory ring buffer of request traces + aggregate metrics.
 * Pre-alpha scope: no external persistence; Redis-backed durability is a follow-up.
 */

export interface TraceStep {
  name: string;
  detail: string;
  status: "ok" | "fail" | "skipped";
  ms: number;
}

export interface DecisionReceipt {
  config_generation: string | null;
  requested_profile: import("../3-router/profile-selector").ProfileId | null;
  selected_target: string | null;
  first_attempt: string | null;
  final_target: string | null;
  privacy_floor: import("../2-planner/schema").PrivacyMode | "unknown";
  rejection_reasons: string[];
  fallback_reason: "target_changed" | "state_changed" | "retry" | null;
  terminal_reason: string | null;
}

export interface TraceRecord {
  decision_receipt?: DecisionReceipt;
  trace_id?: string;
  cache_status?: string;
  id: number;
  ts: string;
  prompt_preview: string;
  path: "fast" | "medium" | "slow" | null;
  privacy: string;
  latency_ms: number;
  stream_complete_ms?: number | null;
  error: string | null;
  steps: TraceStep[];
}

export interface Aggregate {
  total: number;
  fast_count: number;
  medium_count: number;
  slow_count: number;
  errors: number;
  avg_latency_ms: number;
  p95_latency_ms: number;
  privacy_distribution: Record<string, number>;
}

const MAX_TRACES = 200;
const traces: TraceRecord[] = [];
let nextId = 1;

export function recordTrace(
  prompt_preview: string,
  path: "fast" | "medium" | "slow" | null,
  privacy: string,
  latency_ms: number,
  error: string | null,
  steps: TraceStep[],
): TraceRecord {
  const rec: TraceRecord = {
    id: nextId++,
    ts: new Date().toISOString(),
    prompt_preview,
    path,
    privacy,
    latency_ms,
    error,
    steps,
  };
  traces.unshift(rec);
  if (traces.length > MAX_TRACES) traces.pop();
  return rec;
}

export function getTraces(limit = 50): TraceRecord[] {
  return traces.slice(0, limit);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

export function getAggregate(): Aggregate {
  const ok = traces.filter((t) => t.error === null);
  const latencies = ok.map((t) => t.latency_ms).sort((a, b) => a - b);
  const privacy: Record<string, number> = {};
  for (const t of traces) {
    privacy[t.privacy] = (privacy[t.privacy] ?? 0) + 1;
  }
  return {
    total: traces.length,
    fast_count: ok.filter((t) => t.path === "fast").length,
    medium_count: ok.filter((t) => t.path === "medium").length,
    slow_count: ok.filter((t) => t.path === "slow").length,
    errors: traces.length - ok.length,
    avg_latency_ms:
      latencies.length > 0
        ? Math.round((latencies.reduce((a, b) => a + b, 0) / latencies.length) * 100) / 100
        : 0,
    p95_latency_ms: percentile(latencies, 95),
    privacy_distribution: privacy,
  };
}

/** Keep last snapshots so the panel can show deltas between polls. */
const snapshotHistory: { ts: string; agg: Aggregate }[] = [];

export function pushSnapshot(): Aggregate {
  const agg = getAggregate();
  snapshotHistory.push({ ts: new Date().toISOString(), agg });
  if (snapshotHistory.length > 30) snapshotHistory.shift();
  return agg;
}

export function getSnapshots() {
  return snapshotHistory.slice(-10);
}