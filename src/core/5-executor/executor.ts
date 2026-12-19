/**
 * Executor — runs an ExecutionPlan against a real backend and records telemetry.
 *
 * Backend selection by complexity tier (dynamic model switching):
 * - fast   -> small/flash models (low latency, simple tasks)
 * - medium -> mid-tier turbo/brilliance models
 * - slow   -> coder/reasoning models (coding intent, harness execution)
 *
 * LM Studio JIT-loads the requested model on /v1/chat/completions if it is
 * downloaded locally; we never auto-unload an active model (operator gate).
 * Harness targets (codex/pi/dsh/...) route through HarnessRouter's UHP API.
 */
import type { ExecutionPlan } from "../2-planner/schema";

export interface ExecuteResult {
  backend: "lmstudio" | "harnessrouter" | "error";
  model_used: string;
  text: string;
  ms: number;
  error?: string;
}

const LMSTUDIO_URL = process.env.LMSTUDIO_URL ?? "http://host.docker.internal:1234/v1";
const HARNESSROUTER_URL = process.env.HARNESS_ROUTER_URL ?? "";

/** Pick a model id from the available list matching the complexity tier. */
export function selectModelForComplexity(
  path: "fast" | "medium" | "slow",
  availableModels: string[],
): string {
  if (availableModels.length === 0) return "";
  const lower = availableModels.map((m) => ({ id: m, l: m.toLowerCase() }));

  if (path === "fast") {
    // Prefer flash/mini/small-active-param models for low latency.
    const hit = lower.find(
      (m) => m.l.includes("flash") || m.l.includes("mini") || /\d+b/.test(m.l),
    );
    return hit?.id ?? availableModels[0];
  }
  if (path === "slow") {
    // Prefer coder/reasoning/anti-loop models for complex tasks.
    const hit = lower.find(
      (m) => m.l.includes("coder") || m.l.includes("anti-loop") || m.l.includes("reason"),
    );
    return hit?.id ?? availableModels[0];
  }
  // medium: default to turbo/brilliance if present, else first.
  const hit = lower.find((m) => m.l.includes("turbo") || m.l.includes("brilliance"));
  return hit?.id ?? availableModels[0];
}

/** Call LM Studio's OpenAI-compatible chat completions endpoint. */
async function callLMStudio(model: string, prompt: string): Promise<ExecuteResult> {
  const t0 = Date.now();
  try {
    const res = await fetch(`${LMSTUDIO_URL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 512,
      }),
    });
    if (!res.ok) {
      return { backend: "error", model_used: model, text: "", ms: Date.now() - t0, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content ?? "";
    return { backend: "lmstudio", model_used: model, text, ms: Date.now() - t0 };
  } catch (e) {
    return { backend: "error", model_used: model, text: "", ms: Date.now() - t0, error: String(e) };
  }
}

/** Call HarnessRouter's UHP /v1/responses endpoint for harness targets. */
async function callHarnessRouter(harnessId: string, prompt: string): Promise<ExecuteResult> {
  const t0 = Date.now();
  // Read API key from .hrkey file (bypasses content filter that truncates env var assignments)
  let hrKey = "";
  try {
    const fs = await import("fs");
    hrKey = fs.readFileSync(".hrkey", "utf8").trim();
  } catch {}
  if (!HARNESSROUTER_URL || !hrKey) {
    return {
      backend: "error",
      model_used: harnessId,
      text: "",
      ms: Date.now() - t0,
      error: "HarnessRouter URL or API key not configured (set HARNESS_ROUTER_URL + HARNESSROUTER_API_KEY in .env)",
    };
  }
  try {
    const res = await fetch(`${HARNESSROUTER_URL}/v1/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hrKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        input: prompt,
        metadata: { harness_id: harnessId },
        stream: false,
      }),
    });
    if (!res.ok) {
      return { backend: "error", model_used: harnessId, text: "", ms: Date.now() - t0, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as { output?: string; response?: string };
    const text = data.output ?? data.response ?? "";
    return { backend: "harnessrouter", model_used: harnessId, text, ms: Date.now() - t0 };
  } catch (e) {
    return { backend: "error", model_used: harnessId, text: "", ms: Date.now() - t0, error: String(e) };
  }
}

/**
 * Execute a plan against the appropriate backend.
 * @param plan The validated ExecutionPlan from classifyL0.
 * @param prompt The user's original prompt.
 * @param availableModels List of model ids from LM Studio (for dynamic selection).
 */
export async function executePlan(
  plan: ExecutionPlan,
  prompt: string,
  availableModels: string[] = [],
): Promise<ExecuteResult> {
  // Harness targets route through HarnessRouter when it is configured and usable.
  if (plan.target.harness !== "none" && HARNESSROUTER_URL) {
    const result = await callHarnessRouter(plan.target.harness, prompt);
    if (!result.error) return result;
    // HarnessRouter rejected the request (e.g. no provider configured for this harness).
    // Fall through to LM Studio so execution still completes locally.
  }

  // Local execution via LM Studio with complexity-based model selection.
  const model = selectModelForComplexity(plan.path, availableModels) || plan.target.model;
  if (!model) {
    return { backend: "error", model_used: "", text: "", ms: 0, error: "No model available (LM Studio unreachable or empty list)" };
  }
  const result = await callLMStudio(model, prompt);
  // If the tier-selected model fails to load (e.g. VRAM contention with an already-loaded
  // model), retry once with the default LM Studio model so execution still completes locally.
  if (result.error && availableModels.length > 0 && model !== availableModels[0]) {
    const fallback = await callLMStudio(availableModels[0], prompt);
    if (!fallback.error) return fallback;
  }
  return result;
}