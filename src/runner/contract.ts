/**
 * Persistent job contract (Milestone C, Commit 7).
 *
 * The contract is the frozen, hashable description of one external persistent
 * runner job. It is validated with Zod before any work starts, and its hash is
 * re-validated on `resume` so a mutated contract can never be silently adopted.
 *
 * Boundaries:
 *  - `gatewayBaseUrl` must be a LITERAL loopback URL (127.0.0.1 / [::1]);
 *    `assertLiteralLoopbackUrl` rejects localhost, alternative numeric IPs,
 *    userinfo, fragments and non-HTTP(S) schemes.
 *  - `verifierIsolation` defaults to `strict_os_sandbox` (fail-closed).
 *  - `verifyCommands[].argv` entries must be absolute paths or trusted bare
 *    command names; shell metacharacters are rejected (no shell is ever used).
 *  - `limits.maxCostUsd` must be 0: OMH/rora never authorizes PAYG spending.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { assertLiteralLoopbackUrl } from "../core/3-router/lora-scanner";

export const CONTRACT_SCHEMA_VERSION = "1.0" as const;

/** Reject shell metacharacters and whitespace padding in argv entries. */
const SHELL_METACHARACTERS = /[;&|`$<>(){}*?!'"\r\n\t]/;

/** Trusted bare command names (resolved from PATH, never from user input). */
export const TRUSTED_COMMANDS = [
  "bun",
  "node",
  "npx",
  "git",
  "python",
  "python3",
  "pytest",
  "tsc",
  "ruff",
] as const;

export const GatewayBaseUrlSchema = z.string().superRefine((value, ctx) => {
  try {
    assertLiteralLoopbackUrl(value);
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: err instanceof Error ? err.message : "invalid gatewayBaseUrl",
    });
  }
});

export const VerifierIsolationSchema = z.enum([
  "strict_os_sandbox",
  "trusted_local_host",
]);

export const BillingSchema = z.enum(["included", "payg"]);

export const WorkspaceModeSchema = z.enum(["explicit_dir", "worktree", "temp_copy"]);

export const VerifyCommandSchema = z
  .object({
    name: z.string().min(1),
    argv: z.array(z.string().min(1)).min(1),
    timeoutMs: z.number().int().positive().max(600_000).default(60_000),
  })
  .strict()
  .superRefine((cmd, ctx) => {
    const program = cmd.argv[0];
    if (SHELL_METACHARACTERS.test(program)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `verifyCommands program contains shell metacharacters: ${program}`,
        path: ["argv", 0],
      });
      return;
    }
    const isAbsolute = /^([a-zA-Z]:[\\/]|\/)/.test(program);
    const isTrustedBare = (TRUSTED_COMMANDS as readonly string[]).includes(program);
    if (!isAbsolute && !isTrustedBare) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `verifyCommands program must be an absolute path or a trusted command (${TRUSTED_COMMANDS.join(", ")}): ${program}`,
        path: ["argv", 0],
      });
    }
    for (let i = 1; i < cmd.argv.length; i += 1) {
      if (SHELL_METACHARACTERS.test(cmd.argv[i])) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `verifyCommands argument contains shell metacharacters: ${cmd.argv[i]}`,
          path: ["argv", i],
        });
      }
    }
  });

export const RolesSchema = z
  .object({
    planner: z.string().min(1),
    executor: z.string().min(1),
    reviewer: z.string().min(1),
  })
  .strict();

export const LimitsSchema = z
  .object({
    /** 0 = no PAYG spend authorized. Values above 0 are rejected by policy. */
    maxCostUsd: z.number().min(0),
    maxSteps: z.number().int().positive().max(1000).default(50),
    maxWallClockMs: z.number().int().positive().max(86_400_000).default(3_600_000),
    maxTokensPerOp: z.number().int().positive().max(2_000_000).optional(),
    /** Upper bound per operation in integer micro-USD (budget accounting unit). */
    maxMicrousdPerOp: z.number().int().positive().max(1_000_000_000).default(50_000),
  })
  .strict();

export const PersistentJobContractSchema = z
  .object({
    schemaVersion: z.literal(CONTRACT_SCHEMA_VERSION),
    jobId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "jobId must be a safe identifier"),
    gatewayBaseUrl: GatewayBaseUrlSchema,
    workspaceMode: WorkspaceModeSchema,
    workspacePath: z.string().min(1),
    verifierIsolation: VerifierIsolationSchema.default("strict_os_sandbox"),
    billing: BillingSchema.default("included"),
    billingConsent: z.boolean().default(false),
    /** Operator-locked privacy profile: payg spend only allowed when this is true. */
    privacyLock: z.boolean().default(false),
    /** Local-only profile: payg spend only allowed when this is true. */
    localOnly: z.boolean().default(false),
    /** Zero-marginal-cost authorization for `billing: "included"` contracts. */
    allowIncludedOnZeroMarginalCost: z.boolean().default(false),
    roles: RolesSchema,
    escalationChain: z.array(z.string().min(1)).min(1).max(8),
    limits: LimitsSchema,
    verifyCommands: z.array(VerifyCommandSchema).min(1),
  })
  .strict();

export type PersistentJobContract = z.infer<typeof PersistentJobContractSchema>;
export type VerifyCommand = z.infer<typeof VerifyCommandSchema>;
export type VerifierIsolation = z.infer<typeof VerifierIsolationSchema>;

/** Deterministic canonical JSON (sorted object keys) used for hashing. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Stable sha256 of the frozen contract (used to detect mutation on resume). */
export function computeContractHash(contract: PersistentJobContract): string {
  return createHash("sha256").update(canonicalJson(contract)).digest("hex");
}

export type ParseContractResult =
  | { ok: true; contract: PersistentJobContract; hash: string }
  | { ok: false; errors: string[] };

/** Parse + validate a raw contract object (defaults applied by Zod). */
export function parseContract(raw: unknown): ParseContractResult {
  const parsed = PersistentJobContractSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    };
  }
  return { ok: true, contract: parsed.data, hash: computeContractHash(parsed.data) };
}
