/**
 * `rora explain` — Commit 12.
 *
 * Interrogates the gateway `/v1/plan?peek=true` (PURE peek: no LRU/TTL/EWMA
 * mutation) or falls back to the pure local L0 classifier. Zero upstream calls,
 * zero secrets, zero side effects.
 */
import { classifyL0, detectL0, type PlanRequest } from "../core/2-planner/classifier";
import type { ExecutionPlan } from "../core/2-planner/schema";

export interface ExplainOptions {
  gatewayUrl?: string;
  json?: boolean;
}

/**
 * Peek-shaped plan: the gateway enriches the ExecutionPlan with routing state
 * (sticky, EWMA, VRAM, effort, rejection reasons); the local fallback returns
 * the bare ExecutionPlan, leaving the extra fields undefined.
 */
export interface ExplainPlan {
  path: ExecutionPlan["path"] | string;
  privacy: string;
  target?: { provider?: string; model?: string; harness?: string };
  stickyHit?: boolean;
  stickyTarget?: string | null;
  ewmaState?: {
    ttftMs?: number;
    successRate?: number;
    samples?: number;
    degraded?: boolean;
  } | null;
  vramEstimate?: number | null;
  effectiveEffort?: string | null;
  rejectionReasons?: string[];
}

export interface ExplainResult {
  plan: ExplainPlan;
  source: "gateway" | "local";
  latencyMs: number;
}

async function fetchGatewayPeek(gatewayUrl: string, body: PlanRequest, timeoutMs = 1000): Promise<ExplainPlan> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/v1/plan?peek=true`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`gateway ${res.status}`);
    return (await res.json()) as ExplainPlan;
  } finally {
    clearTimeout(timeout);
  }
}

function classifyLocal(body: PlanRequest): ExplainPlan {
  const signals = detectL0(body.prompt);
  const plan = classifyL0(body, signals);
  return {
    path: plan.path,
    privacy: plan.privacy,
    target: {
      provider: plan.target.provider,
      model: plan.target.model,
      harness: plan.target.harness,
    },
  };
}

export async function runExplain(prompt: string, opts: ExplainOptions = {}): Promise<ExplainResult> {
  const body: PlanRequest = { prompt };
  const gatewayUrl = opts.gatewayUrl ?? "http://127.0.0.1:4000";
  const t0 = performance.now();
  try {
    const plan = await fetchGatewayPeek(gatewayUrl, body);
    return { plan, source: "gateway", latencyMs: Math.round(performance.now() - t0) };
  } catch {
    // Fallback: pure local classification (never touches network/secrets).
    const plan = classifyLocal(body);
    return { plan, source: "local", latencyMs: Math.round(performance.now() - t0) };
  }
}

export function formatExplain(res: ExplainResult, json: boolean): string {
  if (json) return JSON.stringify({ plan: res.plan, source: res.source, latencyMs: res.latencyMs }, null, 2);
  const p = res.plan;
  const ewma = p.ewmaState
    ? `ttft=${p.ewmaState.ttftMs ?? "n/a"}ms sr=${p.ewmaState.successRate ?? "n/a"} samples=${p.ewmaState.samples ?? "n/a"} degraded=${p.ewmaState.degraded ?? "n/a"}`
    : "n/a";
  const lines = [
    `rora explain (${res.source}, ${res.latencyMs}ms)`,
    `  path      : ${p.path}`,
    `  privacy   : ${p.privacy}`,
    `  target    : ${p.target?.provider ?? "n/a"} / ${p.target?.model ?? "n/a"} (${p.target?.harness ?? "n/a"})`,
    `  stickyHit : ${p.stickyHit ?? "n/a"}${p.stickyTarget ? ` -> ${p.stickyTarget}` : ""}`,
    `  ewma      : ${ewma}`,
    `  vramEst   : ${p.vramEstimate ?? "n/a"}`,
    `  effort    : ${p.effectiveEffort ?? "n/a"}`,
    `  reject    : ${p.rejectionReasons?.join(", ") || "none"}`,
  ];
  return lines.join("\n");
}

export async function main(args: string[]): Promise<number> {
  if (args.length === 0 || args[0] === "--help") {
    console.log('usage: rora explain "<prompt>" [--gateway <url>] [--json]');
    return 0;
  }
  const prompt = args[0];
  const gatewayIdx = args.indexOf("--gateway");
  const jsonIdx = args.indexOf("--json");
  const gatewayUrl = gatewayIdx >= 0 ? args[gatewayIdx + 1] : undefined;
  const json = jsonIdx >= 0;
  const res = await runExplain(prompt, { gatewayUrl, json });
  console.log(formatExplain(res, json));
  return 0;
}
