/**
 * Prometheus text-format renderer over the existing in-process counters
 * (#40, v0.9.3). Local opt-in read-only surface: no new collection, no
 * OTLP/push/egress, allowlisted low-cardinality labels only (path/tier/
 * result/status/engine), no IDs, prompts or secrets. GET must not mutate.
 */

export interface PrometheusInput {
  plans: Record<string, number>;
  tiers: Record<string, number>;
  sticky: { hits: number; misses: number };
  inferences: {
    client_requests: number;
    upstream_attempts: number;
    accepted: number;
    rejected: Record<"400" | "429" | "503", number>;
    completed: number;
    failed: number;
    cancelled: number;
  };
  t1: { inFlight: number; waiting: number; expirations: number };
  breakers: Array<{ name: string; state: string }>;
  backgroundPaused: boolean;
  spentUsd: number;
}

const PROM_PATHS = ["fast", "medium", "slow"];
const PROM_TIERS = ["T0", "T1", "T2", "T3"];
const PROM_REJECTED = ["400", "429", "503"];

function counter(lines: string[], name: string, help: string, samples: Array<[string, number]>): void {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} counter`);
  for (const [labels, value] of samples) lines.push(`${name}${labels} ${value}`);
}

function gauge(lines: string[], name: string, help: string, samples: Array<[string, number]>): void {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} gauge`);
  for (const [labels, value] of samples) lines.push(`${name}${labels} ${value}`);
}

export function renderPrometheus(i: PrometheusInput): string {
  const lines: string[] = [];
  counter(lines, "rora_requests_total", "Chat plans classified by path (allowlisted).",
    PROM_PATHS.map((p) => [`{path="${p}"}`, i.plans[p] ?? 0]));
  counter(lines, "rora_tier_total", "Requests routed by tier.",
    PROM_TIERS.map((t) => [`{tier="${t}"}`, i.tiers[t] ?? 0]));
  counter(lines, "rora_sticky_total", "Sticky router outcomes.",
    [["{result=\"hit\"}", i.sticky.hits], ["{result=\"miss\"}", i.sticky.misses]]);
  counter(lines, "rora_inference_total", "Inference outcomes (RORA_INFERENCE_METRICS gated).", [
    ["{result=\"client_requests\"}", i.inferences.client_requests],
    ["{result=\"upstream_attempts\"}", i.inferences.upstream_attempts],
    ["{result=\"accepted\"}", i.inferences.accepted],
    ["{result=\"completed\"}", i.inferences.completed],
    ["{result=\"failed\"}", i.inferences.failed],
    ["{result=\"cancelled\"}", i.inferences.cancelled],
    ...PROM_REJECTED.map((s) => [`{result="rejected_${s}"}`, i.inferences.rejected[s as "400" | "429" | "503"] ?? 0] as [string, number]),
  ]);
  gauge(lines, "rora_t1_in_flight", "T1 concurrency guard in-flight leases.", [["", i.t1.inFlight]]);
  gauge(lines, "rora_t1_waiting", "T1 concurrency guard queued requests.", [["", i.t1.waiting]]);
  counter(lines, "rora_t1_lease_expirations_total", "T1 leases expired before release.", [["", i.t1.expirations]]);
  gauge(lines, "rora_breaker_state", "Circuit breaker state per engine (1=open, 0=closed, 2=half-open). Names come from the frozen config target set (bounded).",
    i.breakers.map((b) => [`{name="${b.name.replace(/["\\]/g, "")}"}`, b.state === "open" ? 1 : b.state === "half-open" ? 2 : 0]));
  gauge(lines, "rora_background_paused", "Background kill switch state.", [["", i.backgroundPaused ? 1 : 0]]);
  gauge(lines, "rora_cost_spent_usd", "Cumulative in-process spend in USD.", [["", i.spentUsd]]);
  return lines.join("\n") + "\n";
}