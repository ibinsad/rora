/**
 * LM Studio dynamic model manager — switch local models based on prompt needs.
 * Used when path=slow/medium with provider=local: unload unsuitable model,
 * load one matching the prompt's domain (coding/vision/reasoning).
 *
 * SAFETY: never auto-unload the currently active serving model without explicit
 * operator confirmation; this module only lists and prepares switches.
 */

const LMSTUDIO_URL = process.env.LMSTUDIO_URL ?? "http://host.docker.internal:1234/v1";
// Native LM Studio API base (strip trailing /v1): exposes richer metadata than the OpenAI-compatible endpoint.
const LMSTUDIO_BASE = LMSTUDIO_URL.replace(/\/v1\/?$/, "");

export interface LmsModel {
  id: string;
  object: string;
  owned_by: string;
  type?: string; // llm | vlm | embeddings (native API)
  state?: string; // loaded | not-loaded
  max_context_length?: number;
}

export interface ModelSwitchPlan {
  current: string | null;
  target: string;
  reason: string;
  action_required: "operator_confirm" | "auto"; // auto only for load, never unload
}

/**
 * List chat-capable models from LM Studio's native API.
 *
 * Filters out entries that cannot serve chat completions on their own:
 * - LoRA adapters (e.g. qwen4-anti-loop): listed as type "llm" but have no
 *   max_context_length and fail to load standalone ("Failed to load model").
 * - Embedding-only models (type "embeddings").
 *
 * Criterion is metadata-based (not name-hardcoded), so it stays machine-adaptive:
 * only llm/vlm entries with a declared context length are selectable for execution.
 */
export async function listModels(signal?: AbortSignal): Promise<LmsModel[]> {
  try {
    const r = await fetch(`${LMSTUDIO_BASE}/api/v0/models`, { signal });
    if (!r.ok) return [];
    const data = (await r.json()) as { data?: LmsModel[] };
    return (data.data ?? []).filter(
      (m) =>
        (m.type === "llm" || m.type === "vlm") &&
        typeof m.max_context_length === "number",
    );
  } catch {
    return [];
  }
}

export function selectExecutionModels(models: LmsModel[]): LmsModel[] {
  const loaded = models.filter((m) => m.state === "loaded");
  return loaded.length > 0 ? loaded : models;
}

/**
 * Suggest a model switch based on prompt signals.
 * Returns a plan; actual unload/load requires operator confirmation or explicit flag.
 */
export function suggestSwitch(models: LmsModel[], prompt: string): ModelSwitchPlan | null {
  if (models.length === 0) return null;

  const isCoding = /\b(refactor|implement|fix|debug|code|test)\b/i.test(prompt);
  const isVision = /\b(image|screenshot|diagram|chart|photo)\b/i.test(prompt);
  const isReasoning = /\b(think|reason|analyze|plan|strategy)\b/i.test(prompt);

  // Pick target based on domain hints (pre-alpha heuristic; real routing comes from semantic-router)
  let target = models[0].id; // default: first available
  let reason = "default";

  if (isCoding) {
    const coder = models.find((m) => /coder|code|codex/i.test(m.id));
    if (coder) { target = coder.id; reason = "coding intent detected"; }
  } else if (isVision) {
    const vision = models.find((m) => /vision|vl|multimodal/i.test(m.id));
    if (vision) { target = vision.id; reason = "vision task detected"; }
  } else if (isReasoning) {
    const reasoning = models.find((m) => /reason|think|o1|r1/i.test(m.id));
    if (reasoning) { target = reasoning.id; reason = "reasoning task detected"; }
  }

  return {
    current: null, // populated by caller from lms ps
    target,
    reason,
    action_required: "operator_confirm", // never auto-unload active model
  };
}