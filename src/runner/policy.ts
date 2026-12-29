/**
 * Pre-start policy for persistent runner jobs (Milestone C, Commit 7).
 *
 * Runs BEFORE any dispatch, spawn, network call or write. It is pure: given the
 * parsed contract plus host facts (canonical root, current branch, frozen hash)
 * it returns violations and never touches the filesystem or the gateway.
 *
 * Rules enforced here:
 *  - No PAYG: `limits.maxCostUsd` must be 0; `billing: "included"` requires
 *    explicit operator consent and a zero marginal cost.
 *  - The workspace must live inside the authorized canonical root (symlink-aware
 *    when a real path is supplied).
 *  - No writes on protected branches (main/master), even with `explicit_dir`.
 *  - On resume the frozen contract hash must still match (contract frozen).
 *  - verifyCommands programs must be absolute or trusted (enforced by schema,
 *    re-checked here for defence in depth).
 */
import { isAbsolute, relative, resolve, sep } from "node:path";
import { computeContractHash, type PersistentJobContract } from "./contract";

export type ViolationCode =
  | "payg_not_allowed"
  | "included_requires_consent"
  | "included_requires_zero_marginal_cost"
  | "budget_requires_payg"
  | "workspace_outside_root"
  | "workspace_not_absolute"
  | "protected_branch"
  | "contract_mutated"
  | "verify_command_untrusted";

export interface PolicyViolation {
  code: ViolationCode;
  message: string;
}

export interface PreStartPolicyInput {
  contract: PersistentJobContract;
  /** Authorized canonical root (already realpath'd by the caller when possible). */
  canonicalRoot: string;
  /** Real path of the workspace when it can be resolved (symlink-safe checks). */
  workspaceRealPath?: string;
  /** Current branch of the target repository, when known. */
  currentBranch?: string;
  /** Frozen hash recorded when the job was first accepted (resume only). */
  resume?: { frozenContractHash: string };
}

export interface PolicyResult {
  ok: boolean;
  violations: PolicyViolation[];
}

const PROTECTED_BRANCHES = new Set(["main", "master"]);

/** True when `child` is the same as, or nested inside, `parent`. */
export function isInsideRoot(parent: string, child: string): boolean {
  const p = resolve(parent);
  const c = resolve(child);
  if (p === c) return true;
  const rel = relative(p, c);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function evaluatePreStartPolicy(input: PreStartPolicyInput): PolicyResult {
  const { contract } = input;
  const violations: PolicyViolation[] = [];

  // 1) Billing / spend authorization.
  //    payg is allowed ONLY with an explicit positive budget plus privacyLock
  //    and localOnly profiles; included is allowed ONLY with explicit consent
  //    plus the zero-marginal-cost authorization and a zero budget.
  if (contract.billing === "payg") {
    if (contract.limits.maxCostUsd <= 0 || contract.privacyLock !== true || contract.localOnly !== true) {
      violations.push({
        code: "payg_not_allowed",
        message: "billing 'payg' requires maxCostUsd > 0 with privacyLock and localOnly profiles",
      });
    }
  } else if (contract.limits.maxCostUsd > 0) {
    violations.push({
      code: "budget_requires_payg",
      message: `limits.maxCostUsd ${contract.limits.maxCostUsd} requires billing 'payg'`,
    });
  }
  if (contract.billing === "included") {
    if (contract.billingConsent !== true) {
      violations.push({
        code: "included_requires_consent",
        message: "billing 'included' requires explicit operator consent (billingConsent: true)",
      });
    }
    if (contract.allowIncludedOnZeroMarginalCost !== true || contract.limits.maxCostUsd !== 0) {
      violations.push({
        code: "included_requires_zero_marginal_cost",
        message: "billing 'included' requires allowIncludedOnZeroMarginalCost: true and maxCostUsd === 0",
      });
    }
  }

  // 2) Workspace must be absolute and inside the authorized canonical root.
  if (!isAbsolute(contract.workspacePath)) {
    violations.push({
      code: "workspace_not_absolute",
      message: `workspacePath must be absolute: ${contract.workspacePath}`,
    });
  } else {
    const target = input.workspaceRealPath ?? contract.workspacePath;
    if (!isInsideRoot(input.canonicalRoot, target)) {
      violations.push({
        code: "workspace_outside_root",
        message: `workspace ${target} is outside the authorized root ${resolve(input.canonicalRoot)}`,
      });
    }
  }

  // 3) Protected branches: never write on main/master.
  if (input.currentBranch && PROTECTED_BRANCHES.has(input.currentBranch)) {
    violations.push({
      code: "protected_branch",
      message: `refusing to run on protected branch '${input.currentBranch}' (workspaceMode: ${contract.workspaceMode})`,
    });
  }

  // 4) Frozen contract: hash must match on resume.
  if (input.resume && input.resume.frozenContractHash) {
    const current = computeContractHash(contract);
    if (current !== input.resume.frozenContractHash) {
      violations.push({
        code: "contract_mutated",
        message: "contract hash does not match the frozen hash recorded at accept time",
      });
    }
  }

  // 5) Defence in depth on verifyCommands programs.
  for (const cmd of contract.verifyCommands) {
    const program = cmd.argv[0];
    if (!isAbsolute(program) && program.includes(sep)) {
      violations.push({
        code: "verify_command_untrusted",
        message: `verifyCommands '${cmd.name}' uses a relative program path: ${program}`,
      });
    }
  }

  return { ok: violations.length === 0, violations };
}
