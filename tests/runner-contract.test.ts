import { describe, expect, test } from "bun:test";
import {
  computeContractHash,
  parseContract,
  PersistentJobContractSchema,
  TRUSTED_COMMANDS,
  type PersistentJobContract,
} from "../src/runner/contract";

function baseContract(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "1.0",
    jobId: "job-1",
    gatewayBaseUrl: "http://127.0.0.1:4000",
    workspaceMode: "explicit_dir",
    workspacePath: "/tmp/ws",
    roles: { planner: "p", executor: "e", reviewer: "r" },
    escalationChain: ["e"],
    limits: { maxCostUsd: 0 },
    verifyCommands: [{ name: "tests", argv: ["bun", "test"] }],
    ...overrides,
  };
}

describe("runner contract schema", () => {
  test("valid contract parses and applies defaults", () => {
    const res = parseContract(baseContract());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.contract.verifierIsolation).toBe("strict_os_sandbox");
    expect(res.contract.billing).toBe("included");
    expect(res.contract.billingConsent).toBe(false);
    expect(res.contract.limits.maxSteps).toBe(50);
    expect(res.contract.verifyCommands[0].timeoutMs).toBe(60_000);
    expect(res.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("gatewayBaseUrl accepts only literal loopback (127.0.0.1 / [::1])", () => {
    for (const url of ["http://127.0.0.1:4000", "https://127.0.0.1", "http://[::1]:8080"]) {
      expect(parseContract(baseContract({ gatewayBaseUrl: url })).ok).toBe(true);
    }
    for (const url of [
      "http://localhost:4000",
      "http://0.0.0.0:4000",
      "http://127.0.0.2:4000",
      "http://[::ffff:127.0.0.1]:4000",
      "http://user:pass@127.0.0.1:4000",
      "http://127.0.0.1:4000/#frag",
      "https://example.com",
      "ftp://127.0.0.1",
    ]) {
      const res = parseContract(baseContract({ gatewayBaseUrl: url }));
      expect(res.ok).toBe(false);
    }
  });

  test("unknown top-level keys are rejected (strict schema)", () => {
    const res = parseContract(baseContract({ extra: true }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors.join(" ")).toContain("extra");
  });

  test("limits.maxCostUsd must be >= 0 (0 is valid, negative rejected)", () => {
    expect(parseContract(baseContract({ limits: { maxCostUsd: 0 } })).ok).toBe(true);
    expect(parseContract(baseContract({ limits: { maxCostUsd: -1 } })).ok).toBe(false);
    // > 0 parses (policy rejects it later, not the schema)
    expect(parseContract(baseContract({ limits: { maxCostUsd: 5 } })).ok).toBe(true);
  });

  test("verifyCommands argv: trusted bare names and absolute paths only", () => {
    for (const program of ["bun", "node", "git", "python3"]) {
      expect(TRUSTED_COMMANDS as readonly string[]).toContain(program);
      expect(
        parseContract(baseContract({ verifyCommands: [{ name: "c", argv: [program, "arg"] }] })).ok
      ).toBe(true);
    }
    expect(
      parseContract(baseContract({ verifyCommands: [{ name: "c", argv: ["/usr/bin/env", "true"] }] })).ok
    ).toBe(true);
    expect(
      parseContract(baseContract({ verifyCommands: [{ name: "c", argv: ["C:\\tools\\run.exe", "x"] }] })).ok
    ).toBe(true);

    for (const argv of [
      ["sh", "-c", "echo hi"],
      ["./run.sh"],
      ["../bin/tool"],
      ["bun;rm -rf /"],
      ["bun", "$(whoami)"],
      ["bun", "`id`"],
    ]) {
      const res = parseContract(baseContract({ verifyCommands: [{ name: "c", argv }] }));
      expect(res.ok).toBe(false);
    }
  });

  test("jobId must be a safe identifier", () => {
    for (const bad of ["", "..", "a/b", "a b", "-x"]) {
      expect(parseContract(baseContract({ jobId: bad })).ok).toBe(false);
    }
    expect(parseContract(baseContract({ jobId: "job_1.2-x" })).ok).toBe(true);
  });

  test("contract hash is stable across key order (canonical JSON)", () => {
    const a = PersistentJobContractSchema.parse(baseContract());
    const b = PersistentJobContractSchema.parse({
      ...baseContract(),
      // same values, different insertion order for nested objects
      limits: { maxCostUsd: 0, maxMicrousdPerOp: 50_000, maxWallClockMs: 3_600_000, maxSteps: 50 },
    });
    expect(computeContractHash(a)).toBe(computeContractHash(b));
    const c = PersistentJobContractSchema.parse(baseContract({ jobId: "job-2" }));
    expect(computeContractHash(a)).not.toBe(computeContractHash(c));
  });

  test("parse errors are reported with paths", () => {
    const res = parseContract({ schemaVersion: "2.0" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.length).toBeGreaterThan(0);
      expect(res.errors.join(" ")).toContain("schemaVersion");
    }
  });

  test("trusted_local_host requires explicit opt-in value", () => {
    const ok = parseContract(baseContract({ verifierIsolation: "trusted_local_host" }));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.contract.verifierIsolation).toBe("trusted_local_host");
    expect(parseContract(baseContract({ verifierIsolation: "sandbox" })).ok).toBe(false);
  });

  test("contract type is usable as a typed value", () => {
    const contract: PersistentJobContract = PersistentJobContractSchema.parse(baseContract());
    expect(contract.jobId).toBe("job-1");
  });
});
