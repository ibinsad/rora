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
import { readFileSync } from "node:fs";

export interface ExecuteResult {
  backend: "lmstudio" | "harnessrouter" | "error";
  model_used: string;
  text: string;
  ms: number;
  error?: string;
}

const LMSTUDIO_URL = process.env.LMSTUDIO_URL ?? "http://host.docker.internal:1234/v1";

/** Read HARNESS_ROUTER_URL at call time so runtime/test env changes apply. */
function harnessRouterUrl(): string {
  return process.env.HARNESS_ROUTER_URL ?? "";
}

/**
 * Resolve the HarnessRouter API key: prefer the HARNESSROUTER_API_KEY env var,
 * then fall back to the .hrkey file (trimmed). Returns null when neither is set.
 */
export function readHarnessApiKey(): string | null {
  const envKey = process.env.HARNESSROUTER_API_KEY;
  if (envKey && envKey.trim()) return envKey.trim();
  try {
    const fileKey = readFileSync(".hrkey", "utf8").trim();
    if (fileKey) return fileKey;
  } catch {}
  return null;
}

/** Async wrapper around readHarnessApiKey; empty string when unset. */
export async function resolveHarnessRouterApiKey(): Promise<string> {
  return readHarnessApiKey() ?? "";
}

/** Mask PII and secrets before inference and before telemetry persistence. */
export function redactSensitiveText(text: string): string {
  return text
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/(?:\+\d{1,3}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g, "[REDACTED_PHONE]")
    .replace(/(password|secret|token|apikey|api_key)\s*[:=]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/\b(sk|pk|api|key|tok)[-_]?[a-zA-Z0-9]{16,}\b/gi, "[REDACTED_SECRET]");
}

function parameterSizeB(id: string): number {
  const match = id.match(/(\d+(?:\.\d+)?)\s*b\b/i);
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}

function smallestByParameterSize(models: string[]): string {
  if (models.length === 0) return "";
  let best = models[0];
  let bestSize = parameterSizeB(best);
  for (const id of models.slice(1)) {
    const size = parameterSizeB(id);
    if (size < bestSize) {
      best = id;
      bestSize = size;
    }
  }
  return best;
}

/** Pick a model id from the available list matching the complexity tier. */
export function selectModelForComplexity(
  path: "fast" | "medium" | "slow",
  availableModels: string[],
): string {
  if (availableModels.length === 0) return "";
  const lower = availableModels.map((m) => ({ id: m, l: m.toLowerCase() }));

  if (path === "fast") {
    const candidates = lower
      .filter((m) => m.l.includes("flash") || m.l.includes("mini") || /\d+b/.test(m.l))
      .map((m) => m.id);
    return smallestByParameterSize(candidates.length > 0 ? candidates : availableModels);
  }
  if (path === "slow") {
    const candidates = lower
      .filter((m) => m.l.includes("coder") || m.l.includes("anti-loop") || m.l.includes("reason"))
      .map((m) => m.id);
    return smallestByParameterSize(candidates.length > 0 ? candidates : availableModels);
  }
  // medium: prefer turbo/brilliance, then the smallest matching model.
  const candidates = lower
    .filter((m) => m.l.includes("turbo") || m.l.includes("brilliance"))
    .map((m) => m.id);
  return smallestByParameterSize(candidates.length > 0 ? candidates : availableModels);
}

/** Call LM Studio's OpenAI-compatible chat completions endpoint. */
async function callLMStudio(model: string, prompt: string, signal?: AbortSignal): Promise<ExecuteResult> {
  const t0 = Date.now();
  try {
    const res = await fetch(`${LMSTUDIO_URL}/chat/completions`, {
      signal,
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
export async function callHarnessRouter(harnessId: string, prompt: string, signal?: AbortSignal): Promise<ExecuteResult> {
  const t0 = Date.now();
  const hrUrl = harnessRouterUrl();
  const hrKey = readHarnessApiKey() ?? "";
  if (!hrUrl || !hrKey) {
    return {
      backend: "error",
      model_used: harnessId,
      text: "",
      ms: Date.now() - t0,
      error: "HarnessRouter URL or API key not configured (set HARNESS_ROUTER_URL + HARNESSROUTER_API_KEY in .env)",
    };
  }
  try {
    const res = await fetch(`${hrUrl}/v1/responses`, {
      signal,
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
  signal?: AbortSignal,
): Promise<ExecuteResult> {
  const redact = plan.privacy !== "passthrough";
  const executionPrompt = redact ? redactSensitiveText(prompt) : prompt;
  const finish = (result: ExecuteResult): ExecuteResult => {
    if (redact) result.text = redactSensitiveText(result.text);
    return result;
  };

  // Harness targets route through HarnessRouter when it is configured and usable.
  if (!redact && plan.target.harness !== "none" && harnessRouterUrl()) {
    signal?.throwIfAborted();
    const result = await callHarnessRouter(plan.target.harness, executionPrompt, signal);
    if (!result.error) return finish(result);
    // HarnessRouter rejected the request (e.g. no provider configured for this harness).
    // Fall through to LM Studio so execution still completes locally.
  }

  // Local execution via LM Studio with complexity-based model selection.
  // An empty available list means discovery failed or found no chat model; do not
  // mistake the planner's placeholder "default" for a concrete LM Studio model.
  const model = availableModels.length > 0
    ? selectModelForComplexity(plan.path, availableModels)
    : "";
  if (!model) {
    return { backend: "error", model_used: "", text: "", ms: 0, error: "No model available (LM Studio unreachable or empty list)" };
  }
  signal?.throwIfAborted();
  const result = await callLMStudio(model, executionPrompt, signal);
  // If the tier-selected model fails to load (e.g. VRAM contention with an already-loaded
  // model), retry once with the default LM Studio model so execution still completes locally.
  if (result.error && availableModels.length > 0 && model !== availableModels[0]) {
    signal?.throwIfAborted();
    const fallback = await callLMStudio(availableModels[0], executionPrompt, signal);
    if (!fallback.error) return finish(fallback);
  }
  return finish(result);
}