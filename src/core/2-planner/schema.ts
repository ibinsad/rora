import { z } from "zod";

/**
 * ExecutionPlan — the 13 routing dimensions of RORA, serialized as one plan.
 * Produced by the planner (L0/L1/L2) and consumed by adapters in src/adapters/.
 */

export const PrivacyMode = z.enum(["passthrough", "redact", "local_only"]);
export type PrivacyMode = z.infer<typeof PrivacyMode>;

export const ModalityPlan = z.object({
  input: z.array(z.enum(["text", "image", "audio", "video", "file"])),
  output: z.enum(["text", "json", "speech"]),
  ingestion: z.enum(["none", "fast_parser", "docling_vision", "stt_local"]),
});

export const MemoryPlan = z.object({
  providers: z.array(z.enum(["obsidian_ro", "obsidian_inbox", "openviking", "honcho", "graphiti"])),
  write_back: z.boolean(),
});

export const RagPlan = z.object({
  enabled: z.boolean(),
  reranker: z.enum(["none", "tei_bge_reranker"]),
  max_chunks: z.number().int().min(0).max(50),
});

export const IclPlan = z.object({
  enabled: z.boolean(),
  few_shot_examples: z.number().int().min(0).max(5),
  procedural_memory: z.boolean(),
});

export const McpToolPlan = z.object({
  allowed_tools: z.array(z.string()),
  filter_mode: z.enum(["allowlist", "denylist"]),
});

export const TopologyPlan = z.object({
  mode: z.enum(["single_shot", "pipeline", "map_reduce", "best_of_n", "critic_refiner"]),
  reasoning_effort: z.enum(["low", "medium", "high"]),
  constrained_decoding: z.boolean(),
});

export const TargetPlan = z.object({
  provider: z.string(),
  model: z.string(),
  harness: z.enum(["none", "codex", "claude_code", "opencode", "aider", "computer_use"]),
  sandbox: z.enum(["none", "docker_ephemeral", "local", "browser_headless"]),
});

export const VerifierPlan = z.object({
  mode: z.enum(["none", "deterministic", "semantic_async"]),
  escalation: z.enum(["none", "frontier_with_context"]),
  hitl_gate: z.boolean(),
});

export const TimeoutBudgets = z.object({
  L0_ms: z.number().default(1),
  L1_ms: z.number().default(15),
  L2_ms: z.number().default(400),
  fast_path_total_ms: z.number().default(50),
  slow_path_total_ms: z.number().default(800),
});

export const KillSwitch = z.object({
  max_steps: z.number().int().min(1).max(64),
  max_wall_time_ms: z.number().int().min(1000),
  max_cost_usd: z.number().min(0),
});

export const DirectorMode = z.enum(["off", "learning", "autonomous"]);

export const ExecutionPlanSchema = z.object({
  path: z.enum(["fast", "medium", "slow"]),
  privacy: PrivacyMode,
  modality: ModalityPlan,
  memory: MemoryPlan,
  rag: RagPlan,
  icl: IclPlan,
  mcp_tools: McpToolPlan,
  topology: TopologyPlan,
  reasoning_budget: z.object({
    max_tokens_out: z.number().int().min(1),
    budget_usd: z.number().min(0),
  }),
  target: TargetPlan,
  sandbox: z.enum(["none", "docker_ephemeral", "local", "browser_headless"]),
  verifier: VerifierPlan,
  timeout_budgets: TimeoutBudgets,
  kill_switch: KillSwitch,
  director_mode: DirectorMode.default("learning"),
});

export type ExecutionPlan = z.infer<typeof ExecutionPlanSchema>;