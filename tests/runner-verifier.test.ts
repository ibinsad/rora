/**
 * LocalHostVerifier tests (Milestone C, Commit 9): E1 dual profile fail-closed,
 * no-shell spawn, env allowlist, stdin closed, timeout with tree kill,
 * output cap and redaction.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { LocalHostVerifier } from "../src/runner/verifier";

let cwd = "";

afterEach(() => {
  if (cwd && existsSync(cwd)) rmSync(cwd, { recursive: true, force: true });
  cwd = "";
});

function ws(): string {
  cwd = mkdtempSync(join(tmpdir(), "rora-verifier-"));
  return cwd;
}

const OK_CMD = { name: "ok", argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5000 };

describe("strict_os_sandbox profile", () => {
  test("fails closed when isolation not demonstrable", async () => {
    const v = new LocalHostVerifier({ isolation: "strict_os_sandbox", sandboxProbe: async () => false });
    const res = await v.run(OK_CMD, { cwd: ws() });
    expect(res.ok).toBe(false);
    expect(res.blockedReason).toBe("strict_os_sandbox not demonstrable on host");
    expect(res.isolated).toBe(false);
  });

  test("runs and reports loopback_only when demonstrable", async () => {
    const v = new LocalHostVerifier({ isolation: "strict_os_sandbox", sandboxProbe: async () => true });
    const res = await v.run(OK_CMD, { cwd: ws() });
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.isolated).toBe(true);
    expect(res.egressBoundary).toBe("loopback_only");
  });
});

describe("trusted_local_host profile", () => {
  test("refuses commands touching model-modified code", async () => {
    const dir = ws();
    writeFileSync(join(dir, "gen.ts"), "x");
    const v = new LocalHostVerifier({ isolation: "trusted_local_host", modelModifiedPaths: [join(dir, "gen.ts")] });
    const res = await v.run({ name: "run", argv: [process.execPath, "gen.ts"], timeoutMs: 5000 }, { cwd: dir });
    expect(res.ok).toBe(false);
    expect(res.blockedReason).toContain("model-modified");
    expect(res.isolated).toBe(false);
    expect(res.egressBoundary).toBe("unknown");
  });

  test("runs fixed commands and marks isolation unknown", async () => {
    const v = new LocalHostVerifier({ isolation: "trusted_local_host" });
    const res = await v.run(OK_CMD, { cwd: ws() });
    expect(res.ok).toBe(true);
    expect(res.isolated).toBe(false);
    expect(res.egressBoundary).toBe("unknown");
  });
});

describe("execution hygiene", () => {
  test("hard timeout kills the process tree", async () => {
    const v = new LocalHostVerifier({ isolation: "trusted_local_host" });
    const res = await v.run({ name: "sleep", argv: [process.execPath, "-e", "await new Promise(r => setTimeout(r, 4000))"], timeoutMs: 200 }, { cwd: ws() });
    expect(res.timedOut).toBe(true);
    expect(res.ok).toBe(false);
  });

  test("stdin is closed so readers exit immediately", async () => {
    const v = new LocalHostVerifier({ isolation: "trusted_local_host" });
    const res = await v.run({ name: "stdin", argv: [process.execPath, "-e", "console.log(process.stdin.read() === null ? 'closed' : 'open')"], timeoutMs: 3000 }, { cwd: ws() });
    expect(res.ok).toBe(true);
    expect(res.stdout.trim()).toBe("closed");
    expect(res.durationMs).toBeLessThan(2500);
  });

  test("output is capped and secrets redacted", async () => {
    const v = new LocalHostVerifier({ isolation: "trusted_local_host", maxOutputBytes: 40 });
    const res = await v.run({ name: "out", argv: [process.execPath, "-e", "console.log('sk-abcdef1234567890'.padEnd(200, 'x'))"], timeoutMs: 5000 }, { cwd: ws() });
    expect(res.stdout.length).toBeLessThanOrEqual(40);
    expect(res.stdout).toContain("[redacted]");
  });

  test("env allowlist excludes credential-like vars", async () => {
    process.env.RORA_TEST_SECRET = "***";
    const v = new LocalHostVerifier({ isolation: "trusted_local_host" });
    const res = await v.run({ name: "env", argv: [process.execPath, "-e", "console.log(process.env.RORA_TEST_SECRET ?? 'absent')"], timeoutMs: 5000 }, { cwd: ws() });
    expect(res.stdout.trim()).toBe("absent");
    delete process.env.RORA_TEST_SECRET;
  });
});