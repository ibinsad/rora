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
    "rora:verify",
  ]),
  tier_floor: z.number().int().min(0).max(3).optional(),
  billing: z.enum(["local", "free", "included", "payg"]).optional(),
  max_cost_usd: z.number().nonnegative().optional(),
  require_capabilities: z.array(z.string().min(1)).max(16).optional(),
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
    ],
  });
}
