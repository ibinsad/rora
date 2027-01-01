import { z } from "zod";

/**
 * Model profile contract (Commit 4, Milestone B).
 *
 * The optional local file config/model-profiles.yaml is validated against
 * this schema. A clean checkout works without it: defaultModelProfilesConfig()
 * is the tracked reproducible bootstrap. Declarative only — discovery never
 * writes profile data.
 */
export const profileContractSchema = z.object({
  id: z.enum([
    "rora:auto",
    "rora:autofrontier",
    "rora:autofrontiergpu",
    "rora:autofrontierfree",
    "rora:code",
    "rora:local",
    "rora:fast",
    "rora:verify",
    "rora:verifyhq",
  ]),
  tier_floor: z.number().int().min(0).max(3).optional(),
  billing: z.enum(["local", "free", "included", "payg"]).optional(),
  max_cost_usd: z.number().nonnegative().optional(),
  require_capabilities: z.array(z.string().min(1)).max(16).optional(),
  /** Effort levels the target can serve locally. Allowed: none | low | medium | high | xhigh | max. */
  supported_efforts: z.array(z.enum(["none", "low", "medium", "high", "xhigh", "max"])).max(6).optional(),
  /** Lower effort bound the profile will clamp up to. */
  min_effort: z.enum(["none", "low", "medium", "high", "xhigh", "max"]).optional(),
  /** Upper effort bound the profile will clamp down to. */
  max_effort: z.enum(["none", "low", "medium", "high", "xhigh", "max"]).optional(),
  /** When false, a client-specified effort is ignored (profile default wins). Default true. */
  allow_client_override: z.boolean().optional(),
  /** What to do when the requested effort is not served: "exclude" filters the
   * target out before dispatch; "clamp_if_allowed" clamps the effort down to
   * the nearest supported level when the client override is allowed. */
  on_unsupported_target: z.enum(["exclude", "clamp_if_allowed"]).optional(),
  /** When true, temperature/top_p are stripped whenever a reasoning effort is active. */
  ignores_sampling_when_reasoning: z.boolean().optional(),
  /** Sampling params the client cannot override (profile value always wins). */
  locked_sampling_params: z.array(z.enum(["temperature", "top_p"])).max(2).optional(),
  /** Sampling defaults applied when the request carries none (request wins > profile > startup_only). */
  sampling: z.object({
    temperature: z.number().optional(),
    top_p: z.number().optional(),
  }).optional(),
  /** Local runtime defaults: applied only at engine startup (apply === "startup_only"),
   * never injected into HTTP payloads. */
  local_runtime_defaults: z.object({
    apply: z.literal("startup_only"),
    context_window: z.number().int().positive().optional(),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
  }).optional(),
  pricing: z.object({
    /** USD per million input tokens. */
    input_per_mtok: z.number().nonnegative(),
    /** USD per million cached input tokens. */
    cached_input_per_mtok: z.number().nonnegative().optional(),
    /** USD per million output tokens. */
    output_per_mtok: z.number().nonnegative(),
  }).optional(),
  /** Model weights size, unit: MB. */
  estimated_weights_mb: z.number().positive().optional(),
  /** KV cache footprint, unit: bytes/token. */
  kv_bytes_per_token: z.number().nonnegative().optional(),
});

export const modelProfilesConfigSchema = z.object({
  version: z.literal(1),
  profiles: z.array(profileContractSchema),
});
export type ModelProfilesConfig = z.infer<typeof modelProfilesConfigSchema>;
export type ProfileContract = ModelProfilesConfig["profiles"][number];

/** Tracked default profile contract (clean-checkout bootstrap). */
export function defaultModelProfilesConfig(): ModelProfilesConfig {
  return modelProfilesConfigSchema.parse({
    version: 1,
    profiles: [
      { id: "rora:auto", billing: "local", max_cost_usd: 0 },
      { id: "rora:autofrontier", tier_floor: 0 },
      { id: "rora:autofrontiergpu", tier_floor: 1, billing: "local", max_cost_usd: 0 },
      { id: "rora:autofrontierfree", tier_floor: 2, billing: "free", max_cost_usd: 0 },
      { id: "rora:code", require_capabilities: ["tools", "json_schema"] },
      { id: "rora:verify", require_capabilities: [] },
      { id: "rora:local", billing: "local", max_cost_usd: 0 },
      { id: "rora:fast", tier_floor: 1 },
      { id: "rora:verifyhq", billing: "payg" },
    ],
  });
}
