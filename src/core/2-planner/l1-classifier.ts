import type { ExecutionPlan } from "./schema";

/**
 * L1 lightweight deterministic classifier — < 5 ms budget, zero heavy deps.
 * Feature-based: code blocks, stack traces, length, turn count, budget pressure, recent provider latency.
 */

export interface L1Features {
  has_code_block: boolean;
  has_stack_trace: boolean;
  prompt_length: number;
  turn_count: number;
  budget_pressure: number;
  recent_provider_latency_ms: number | null;
}

export interface L1Result {
  recommendedPath: "fast" | "medium" | "slow";
  confidence: number;
  needsL2: boolean;
  features: L1Features;
}

const CODE_FENCE_RE = /```/;
const STACK_TRACE_RE = /\n\s*at\s+[\w.$<>]+\s*\(|\n\s*Traceback \(most recent call last\):/;
const BUDGET_PRESSURE_RE = /\b(budget|cost|expensive|cheap|latency|slow|timeout)\b/i;

export function detectL1Features(prompt: string, turnCount: number): L1Features {
  return {
    has_code_block: CODE_FENCE_RE.test(prompt),
    has_stack_trace: STACK_TRACE_RE.test(prompt),
    prompt_length: prompt.length,
    turn_count: turnCount,
    budget_pressure: BUDGET_PRESSURE_RE.test(prompt) ? 1 : 0,
    recent_provider_latency_ms: null,
  };
}

/**
 * Deterministic L1 decision on top of the L0 plan.
 * never contradicts privacy=redact/local_only routing (handled upstream).
 */
export function classifyL1(plan: ExecutionPlan, prompt: string, turnCount = 1, recentLatencyMs: number | null = null): L1Result {
  const features = detectL1Features(prompt, turnCount);
  features.recent_provider_latency_ms = recentLatencyMs;

  let recommendedPath = plan.path;
  let confidence = 0.45;
  let needsL2 = false;

  if (features.has_code_block || features.has_stack_trace) {
    recommendedPath = "slow";
    confidence = 0.9;
  } else if (plan.path === "slow") {
    // Length and conversation depth can promote a route, not demote one.
    confidence = 0.8;
  } else if (features.prompt_length > 4000 || features.turn_count >= 6) {
    recommendedPath = "medium";
    confidence = 0.75;
  } else if (plan.path === "medium") {
    confidence = 0.7;
  }

  if (features.budget_pressure === 1) needsL2 = true;
  if (recommendedPath === "fast" && plan.verifier.mode === "deterministic") needsL2 = true;

  return { recommendedPath, confidence, needsL2, features };
}

/** Apply the L1 recommendation onto the L0 plan (path + reasoning budget hints). */
export function applyL1(plan: ExecutionPlan, l1: L1Result): ExecutionPlan {
  const next: ExecutionPlan = { ...plan, path: l1.recommendedPath };
  if (l1.recommendedPath === "slow") {
    next.topology = { ...next.topology, reasoning_effort: "medium" };
    next.verifier = { ...next.verifier, mode: "deterministic" };
  }
  return next;
}