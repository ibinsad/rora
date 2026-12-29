import { describe, expect, test } from "bun:test";
import { PersistentJobContractSchema, computeContractHash } from "../src/runner/contract";
import { evaluatePreStartPolicy, isInsideRoot } from "../src/runner/policy";

function contract(overrides: Record<string, unknown> = {}) {
  return PersistentJobContractSchema.parse({
    schemaVersion: "1.0",
    jobId: "job-1",
    gatewayBaseUrl: "http://127.0.0.1:4000",
    workspaceMode: "explicit_dir",
    workspacePath: "/root/ws",
    billing: "included",
    billingConsent: true,
    allowIncludedOnZeroMarginalCost: true,
    roles: { planner: "p", executor: "e", reviewer: "r" },
    escalationChain: ["e"],
    limits: { maxCostUsd: 0 },
    verifyCommands: [{ name: "tests", argv: ["bun", "test"] }],
    ...overrides,
  });
}

const codes = (violations: Array<{ code: string }>) => violations.map((v) => v.code);

describe("pre-start policy", () => {
  test("clean contract inside the root passes", () => {
    const res = evaluatePreStartPolicy({ contract: contract(), canonicalRoot: "/root" });
    expect(res.ok).toBe(true);
    expect(res.violations).toEqual([]);
  });

  test("billing payg without a positive budget is rejected", () => {
    const res = evaluatePreStartPolicy({
      contract: contract({ billing: "payg", billingConsent: true }),
      canonicalRoot: "/root",
    });
    expect(res.ok).toBe(false);
    expect(codes(res.violations)).toContain("payg_not_allowed");
  });

  test("payg with positive budget plus privacyLock and localOnly passes", () => {
    const res = evaluatePreStartPolicy({
      contract: contract({ billing: "payg", privacyLock: true, localOnly: true, limits: { maxCostUsd: 3 } }),
      canonicalRoot: "/root",
    });
    expect(res.ok).toBe(true);
    expect(res.violations).toEqual([]);
  });

  test("payg with positive budget but missing privacy/local flags is rejected", () => {
    const res = evaluatePreStartPolicy({
      contract: contract({ billing: "payg", privacyLock: true, limits: { maxCostUsd: 3 } }),
      canonicalRoot: "/root",
    });
    expect(res.ok).toBe(false);
    expect(codes(res.violations)).toContain("payg_not_allowed");
  });

  test("positive budget with included billing requires payg", () => {
    const res = evaluatePreStartPolicy({
      contract: contract({ limits: { maxCostUsd: 3 } }),
      canonicalRoot: "/root",
    });
    expect(res.ok).toBe(false);
    expect(codes(res.violations)).toContain("budget_requires_payg");
  });

  test("included billing requires the zero-marginal-cost authorization", () => {
    const res = evaluatePreStartPolicy({
      contract: contract({ allowIncludedOnZeroMarginalCost: false }),
      canonicalRoot: "/root",
    });
    expect(res.ok).toBe(false);
    expect(codes(res.violations)).toContain("included_requires_zero_marginal_cost");
  });

  test("included billing requires explicit consent", () => {
    const res = evaluatePreStartPolicy({
      contract: contract({ billing: "included", billingConsent: false }),
      canonicalRoot: "/root",
    });
    expect(res.ok).toBe(false);
    expect(codes(res.violations)).toContain("included_requires_consent");
  });

  test("workspace outside the canonical root is rejected", () => {
    const res = evaluatePreStartPolicy({
      contract: contract({ workspacePath: "/other/ws" }),
      canonicalRoot: "/root",
    });
    expect(res.ok).toBe(false);
    expect(codes(res.violations)).toContain("workspace_outside_root");
  });

  test("symlink-resolved workspace outside the root is rejected", () => {
    const res = evaluatePreStartPolicy({
      contract: contract({ workspacePath: "/root/ws" }),
      canonicalRoot: "/root",
      workspaceRealPath: "/elsewhere/ws",
    });
    expect(res.ok).toBe(false);
    expect(codes(res.violations)).toContain("workspace_outside_root");
  });

  test("relative workspace path is rejected", () => {
    const res = evaluatePreStartPolicy({
      contract: contract({ workspacePath: "ws" }),
      canonicalRoot: "/root",
    });
    expect(res.ok).toBe(false);
    expect(codes(res.violations)).toContain("workspace_not_absolute");
  });

  test("protected branches main/master are rejected even with explicit_dir", () => {
    for (const branch of ["main", "master"]) {
      const res = evaluatePreStartPolicy({
        contract: contract({ workspaceMode: "explicit_dir" }),
        canonicalRoot: "/root",
        currentBranch: branch,
      });
      expect(res.ok).toBe(false);
      expect(codes(res.violations)).toContain("protected_branch");
    }
    const feature = evaluatePreStartPolicy({
      contract: contract(),
      canonicalRoot: "/root",
      currentBranch: "feat/x",
    });
    expect(feature.ok).toBe(true);
  });

  test("resume with a mutated contract is rejected (frozen hash)", () => {
    const c = contract();
    const bad = evaluatePreStartPolicy({
      contract: c,
      canonicalRoot: "/root",
      resume: { frozenContractHash: "0".repeat(64) },
    });
    expect(bad.ok).toBe(false);
    expect(codes(bad.violations)).toContain("contract_mutated");

    const good = evaluatePreStartPolicy({
      contract: c,
      canonicalRoot: "/root",
      resume: { frozenContractHash: computeContractHash(c) },
    });
    expect(good.ok).toBe(true);
  });

  test("violations accumulate (no early exit)", () => {
    const res = evaluatePreStartPolicy({
      contract: contract({ billing: "payg", billingConsent: false, workspacePath: "/other/ws" }),
      canonicalRoot: "/root",
      currentBranch: "main",
    });
    expect(res.ok).toBe(false);
    expect(codes(res.violations)).toEqual(
      expect.arrayContaining(["payg_not_allowed", "workspace_outside_root", "protected_branch"])
    );
  });
});

describe("isInsideRoot", () => {
  test("same path and nested paths are inside", () => {
    expect(isInsideRoot("/root", "/root")).toBe(true);
    expect(isInsideRoot("/root", "/root/ws")).toBe(true);
    expect(isInsideRoot("/root", "/root/a/b")).toBe(true);
  });

  test("sibling and parent paths are outside", () => {
    expect(isInsideRoot("/root", "/other")).toBe(false);
    expect(isInsideRoot("/root", "/")).toBe(false);
    expect(isInsideRoot("/root/ws", "/root")).toBe(false);
    // prefix-only match must not count as inside
    expect(isInsideRoot("/root", "/rootother")).toBe(false);
  });
});
