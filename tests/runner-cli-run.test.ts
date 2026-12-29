/**
 * Runner CLI tests (Milestone C, Commit 9): rora run / rora job, dry-run
 * read-only boundary, exit codes, policy violations, end-to-end BLOCKED on
 * preflight failure against a closed loopback port.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { runRunnerCommand } from "../src/cli/run";

let root = "";
let ws = "";
let closedPort = 0;

function setup(): { contractPath: string } {
  root = mkdtempSync(join(tmpdir(), "rora-cli-"));
  ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  closedPort = probe.port;
  probe.stop();
  const contractPath = join(root, "contract.json");
  writeFileSync(contractPath, JSON.stringify(contractFixture()));
  return { contractPath };
}

function contractFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "1.0",
    jobId: "job-cli",
    gatewayBaseUrl: `http://127.0.0.1:${closedPort}`,
    workspaceMode: "explicit_dir",
    workspacePath: ws,
    roles: { planner: "planner", executor: "codex", reviewer: "claude-code" },
    escalationChain: ["ops"],
    limits: { maxCostUsd: 0 },
    billingConsent: true,
    allowIncludedOnZeroMarginalCost: true,
    verifyCommands: [{ name: "noop", argv: [process.execPath, "-e", "process.exitCode=0"], timeoutMs: 5000 }],
    ...overrides,
  };
}

afterEach(() => {
  if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  root = "";
  ws = "";
});

describe("rora run", () => {
  test("dry-run is read-only and exits 0", async () => {
    const { contractPath } = setup();
    const res = await runRunnerCommand(["bun", "rora", "run", "--contract", contractPath, "--dry-run"], { cwd: root });
    expect(res.exitCode).toBe(0);
    expect((res.report as { jobId: string }).jobId).toBe("job-cli");
    expect(existsSync(join(ws, ".rora"))).toBe(false);
  });

  test("missing contract exits 1", async () => {
    setup();
    const res = await runRunnerCommand(["bun", "rora", "run", "--contract", "nope.json"], { cwd: root });
    expect(res.exitCode).toBe(1);
  });

  test("invalid contract exits 2", async () => {
    setup();
    writeFileSync(join(root, "bad.json"), JSON.stringify({ schemaVersion: "2.0" }));
    const res = await runRunnerCommand(["bun", "rora", "run", "--contract", "bad.json"], { cwd: root });
    expect(res.exitCode).toBe(2);
  });

  test("payg billing violates policy and exits 2", async () => {
    setup();
    writeFileSync(join(root, "payg.json"), JSON.stringify(contractFixture({ billing: "payg" })));
    const res = await runRunnerCommand(["bun", "rora", "run", "--contract", "payg.json"], { cwd: root });
    expect(res.exitCode).toBe(2);
    expect((res.report as { violations: Array<{ code: string }> }).violations.some((v) => v.code === "payg_not_allowed")).toBe(true);
  });

  test("preflight failure ends BLOCKED with exit 2", async () => {
    const { contractPath } = setup();
    const res = await runRunnerCommand(["bun", "rora", "run", "--contract", contractPath], { cwd: root });
    expect(res.exitCode).toBe(2);
    const outcome = res.report as { terminal: string; reason: string };
    expect(outcome.terminal).toBe("BLOCKED");
    expect(outcome.reason).toContain("preflight failed");
    expect(existsSync(join(ws, ".rora", "jobs.sqlite"))).toBe(true);
  });
});

describe("rora job", () => {
  test("list on empty store exits 0", async () => {
    setup();
    const res = await runRunnerCommand(["bun", "rora", "job", "list"], { cwd: root });
    expect(res.exitCode).toBe(0);
    expect((res.report as { jobs: unknown[] }).jobs).toEqual([]);
  });

  test("status on unknown job exits 1", async () => {
    setup();
    const res = await runRunnerCommand(["bun", "rora", "job", "status", "nope"], { cwd: root });
    expect(res.exitCode).toBe(1);
  });

  test("abort on unknown job exits 1", async () => {
    setup();
    const res = await runRunnerCommand(["bun", "rora", "job", "abort", "nope"], { cwd: root });
    expect(res.exitCode).toBe(1);
  });
});