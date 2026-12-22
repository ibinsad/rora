import { ExecutionPlanSchema, type ExecutionPlan } from "./schema";

/**
 * L0 deterministic classifier — < 1 ms budget.
 * Linear regexes only (no backtracking), heuristic signals:
 * exact-cache hints, PII/secrets, /code and @vault commands, attachments, prompt length.
 */

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
const PHONE_RE = /(?:\+\d{1,3}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3}[-.\s]?\d{4}/;
const API_KEY_RE = /\b(sk|pk|api|key|tok)[-_]?[a-zA-Z0-9]{16,}\b/i;
const SECRET_ASSIGNMENT_RE = /(password|secret|token|apikey|api_key)\s*[:=]\s*\S+/i;
const CODING_INTENT_RE = /\b(refactor|implement|fix|debug|patch|add tests?|write tests?)\b/i;

export interface L0Signals {
  pii_detected: boolean;
  secrets_detected: boolean;
  code_command: boolean;
  vault_command: boolean;
  attachment: boolean;
  long_prompt: boolean;
  coding_intent: boolean;
}

export function detectL0(prompt: string): L0Signals {
  return {
    pii_detected: EMAIL_RE.test(prompt) || PHONE_RE.test(prompt),
    secrets_detected: API_KEY_RE.test(prompt) || SECRET_ASSIGNMENT_RE.test(prompt),
    code_command: /(^|\s)\/code(\s|$)/i.test(prompt),
    vault_command: /(^|\s)@vault(\s|$)/i.test(prompt),
    attachment: /(^|\s)(attach|attachment|file:)/i.test(prompt),
    long_prompt: prompt.length > 4000,
    coding_intent: CODING_INTENT_RE.test(prompt),
  };
}

export interface PlanRequest {
  prompt: string;
  app_id?: string;
  local_only?: boolean;
}

/**
 * Build a validated ExecutionPlan from L0 signals.
 * Deterministic: same input -> same plan (idempotent for request coalescing).
 */
export function classifyL0(req: PlanRequest): ExecutionPlan {
  const s = detectL0(req.prompt);

  // Privacy policy: explicit local_only flag OR pii/secrets -> redact (mask in output, keep local routing)
  const privacy = req.local_only || s.pii_detected || s.secrets_detected ? "redact" : "passthrough";

  // Path selection (3 tiers):
  // - slow: explicit /code or @vault commands, or coding intent (harness execution)
  // - medium: long prompt or attachment (preprocessing/chunking, no harness)
  // - fast: everything else
  const heavy = s.code_command || s.vault_command || s.coding_intent;
  const prep = !heavy && (s.long_prompt || s.attachment);
  const path: "fast" | "medium" | "slow" = heavy ? "slow" : prep ? "medium" : "fast";
  const slow = path === "slow";

  const plan: ExecutionPlan = {
    path,
    privacy,
    modality: {
      input: ["text"],
      output: "text",
      ingestion: s.attachment ? "docling_vision" : "none",
    },
    memory: {
      providers: s.vault_command ? ["obsidian_ro", "obsidian_inbox"] : [],
      write_back: slow,
    },
    rag: { enabled: false, reranker: "none", max_chunks: 0 },
    icl: { enabled: false, few_shot_examples: 0, procedural_memory: false },
    mcp_tools: { allowed_tools: [], filter_mode: "allowlist" },
    topology: { mode: slow ? "pipeline" : "single_shot", reasoning_effort: "low", constrained_decoding: false },
    reasoning_budget: { max_tokens_out: 2048, budget_usd: 0.05 },
    target: { provider: "local", model: "default", harness: s.code_command || s.coding_intent ? "codex" : "none", sandbox: "none" },
    sandbox: "none",
    verifier: { mode: slow ? "deterministic" : "none", escalation: "none", hitl_gate: false },
    timeout_budgets: { L0_ms: 1, L1_ms: 15, L2_ms: 400, fast_path_total_ms: 50, slow_path_total_ms: 800 },
    kill_switch: { max_steps: 8, max_wall_time_ms: 60000, max_cost_usd: 0.1 },
    director_mode: "learning",
  };

  return ExecutionPlanSchema.parse(plan);
}