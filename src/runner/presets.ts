/**
 * Runner presets (Commit 12).
 *
 * Presets are pure configuration: they tune guard limits and propose
 * verifyCommands for common job shapes (fix-tests, refactor-safe,
 * audit-readonly). They never touch the pre-start policy or contract.
 *
 * E1 invariant: a preset MUST NEVER weaken policy, and MUST NEVER implicitly
 * enable `trusted_local_host`. Presets only propose guard options (file-op
 * limits) and verify commands; `verifierIsolation`, `billing`,
 * `billingConsent`, `privacyLock`, `localOnly`,
 * `allowIncludedOnZeroMarginalCost` and `gatewayBaseUrl` remain exclusively
 * governed by the contract schema (contract.ts) and pre-start policy
 * (policy.ts). `validatePreset`/`validateAllPresets` assert this at the
 * object-shape level so a future edit cannot silently add one of those keys
 * to a preset definition.
 */
import type { GuardOptions } from "./guard";
import type { VerifyCommand } from "./contract";

export type PresetId = "fix-tests" | "refactor-safe" | "audit-readonly";

/** Security-relevant contract fields a preset must never set (E1). */
export const FORBIDDEN_PRESET_FIELDS = [
  "verifierIsolation",
  "billing",
  "billingConsent",
  "privacyLock",
  "localOnly",
  "allowIncludedOnZeroMarginalCost",
  "gatewayBaseUrl",
] as const;

export interface RunnerPreset {
  readonly id: PresetId;
  readonly description: string;
  /** Guard options tuning file-op limits; never contract security fields. */
  readonly guard: Pick<GuardOptions, "maxFileOpsPerStep" | "allowDelete">;
  /** Proposed verify commands (name + argv [+ timeoutMs]). */
  readonly verifyCommands: ReadonlyArray<Pick<VerifyCommand, "name" | "argv"> & { timeoutMs?: number }>;
  /** True only when maxFileOpsPerStep is 0: the preset expects no file edits. */
  readonly readOnly: boolean;
}

/** Flags typically used to make a CLI mutate files on disk (defence in depth). */
const WRITING_FLAG_PATTERNS: RegExp[] = [
  /^--fix$/i,
  /^--write$/i,
  /^-w$/i,
  /^--in-place$/i,
  /^-i$/i,
  /^--apply$/i,
  /^--update(-snapshot)?$/i,
  /^-u$/i,
];

/** True when any argv entry looks like a file-mutating flag. */
export function isWritingCommand(argv: readonly string[]): boolean {
  return argv.some((arg) => WRITING_FLAG_PATTERNS.some((re) => re.test(arg)));
}

export const PRESETS: Readonly<Record<PresetId, RunnerPreset>> = Object.freeze({
  "fix-tests": Object.freeze({
    id: "fix-tests",
    description: "Run the test suite and apply minimal patches until it passes.",
    guard: { maxFileOpsPerStep: 5, allowDelete: false },
    verifyCommands: [{ name: "tests", argv: ["bun", "test"] }],
    readOnly: false,
  }),
  "refactor-safe": Object.freeze({
    id: "refactor-safe",
    description: "Incremental refactors verified by typecheck and tests on every step.",
    guard: { maxFileOpsPerStep: 10, allowDelete: false },
    verifyCommands: [
      { name: "typecheck", argv: ["bun", "run", "typecheck"] },
      { name: "tests", argv: ["bun", "test"] },
    ],
    readOnly: false,
  }),
  "audit-readonly": Object.freeze({
    id: "audit-readonly",
    description: "Read-only audit: zero file ops and zero writing verify commands; inspects and reports only.",
    guard: { maxFileOpsPerStep: 0, allowDelete: false },
    verifyCommands: [
      { name: "typecheck", argv: ["bun", "run", "typecheck"] },
      { name: "tests", argv: ["bun", "test"] },
      { name: "diff-check", argv: ["git", "diff", "--check"] },
    ],
    readOnly: true,
  }),
} satisfies Record<PresetId, RunnerPreset>);

export interface PresetViolation {
  preset: PresetId;
  code: "forbidden_field" | "audit_not_readonly" | "writing_command";
  message: string;
}

/**
 * Validate one preset against the E1 invariant and, for audit-readonly,
 * the zero-file-ops / zero-writing-commands constraints. Pure: never
 * touches the filesystem or network.
 */
export function validatePreset(preset: RunnerPreset): PresetViolation[] {
  const violations: PresetViolation[] = [];
  const asRecord = preset as unknown as Record<string, unknown>;
  for (const field of FORBIDDEN_PRESET_FIELDS) {
    if (field in asRecord) {
      violations.push({
        preset: preset.id,
        code: "forbidden_field",
        message: `preset must not set '${field}' (E1: never weaken policy or implicitly enable trusted_local_host)`,
      });
    }
  }
  if (preset.id === "audit-readonly") {
    if (preset.guard.maxFileOpsPerStep !== 0) {
      violations.push({
        preset: preset.id,
        code: "audit_not_readonly",
        message: "audit-readonly must set guard.maxFileOpsPerStep to 0",
      });
    }
    for (const cmd of preset.verifyCommands) {
      if (isWritingCommand(cmd.argv)) {
        violations.push({
          preset: preset.id,
          code: "writing_command",
          message: `audit-readonly verify command '${cmd.name}' contains a writing flag: ${cmd.argv.join(" ")}`,
        });
      }
    }
  }
  return violations;
}

/** Validate every built-in preset; empty array means all presets are clean. */
export function validateAllPresets(): PresetViolation[] {
  return Object.values(PRESETS).flatMap((p) => validatePreset(p));
}

export function getPreset(id: PresetId): RunnerPreset {
  return PRESETS[id];
}

/**
 * True when a step with zero file ops must be exempt from the engine's
 * stall detector. Only applies to read-only presets whose
 * `guard.maxFileOpsPerStep` is 0: for those, a step legitimately carrying
 * no file ops is the preset's normal shape, not stagnation. Any other
 * preset (or a non-zero-op step) is never exempt — the caller (engine)
 * still applies its ordinary fingerprint-based stall check.
 */
export function isStallExemptForEmptyFileOps(preset: RunnerPreset, stepFileOpsCount: number): boolean {
  return preset.readOnly && preset.guard.maxFileOpsPerStep === 0 && stepFileOpsCount === 0;
}
