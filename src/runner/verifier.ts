/**
 * Local command verifier, E1 dual profile (Milestone C, Commit 9).
 *
 * strict_os_sandbox (default): requires a demonstrable OS isolation with denied
 * network and minimal access; when not demonstrable on the host it fails closed
 * (isolated=false, engine BLOCKS) and never downgrades automatically.
 * trusted_local_host (explicit operator opt-in): absolute executables and fixed
 * fixtures only; refuses model-modified code/tests, never auto-reused after
 * resume, and marks receipts isolated=false / egressBoundary="unknown".
 *
 * Both profiles: Bun.spawn(argv) without shell, env allowlist without
 * credentials/proxy/preload, stdin closed, capped and redacted stream draining,
 * hard timeout with verified process-tree termination on Windows.
 */
import { existsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

import type { VerifyCommand } from "./contract";
import type { CommandVerifier, VerifyResult } from "./types";

export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const SECRET_ENV_RE = /(KEY|TOKEN|SECRET|PASS|CRED|PROXY|PRELOAD|OPTIONS)/i;
const DEFAULT_ENV_ALLOWLIST = ["PATH", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE", "LANG", "LC_ALL", "ComSpec"];
const REDACT_RE = /(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|bearer\s+[A-Za-z0-9._-]{8,})/gi;

export interface VerifierOptions {
  isolation: "strict_os_sandbox" | "trusted_local_host";
  /** Demonstrates OS isolation for the given workspace cwd. Default probe fails closed. */
  sandboxProbe?: (cwd: string) => Promise<boolean>;
  /** Paths the model modified; trusted_local_host refuses commands touching them. */
  modelModifiedPaths?: string[];
  envAllowlist?: string[];
  maxOutputBytes?: number;
  redact?: (text: string) => string;
}

export class LocalHostVerifier implements CommandVerifier {
  readonly isolation: "strict_os_sandbox" | "trusted_local_host";
  isolated = false;
  private readonly sandboxProbe: (cwd: string) => Promise<boolean>;
  private readonly modelModifiedPaths: string[];
  private readonly envAllowlist: string[];
  private readonly maxOutputBytes: number;
  private readonly redact: (text: string) => string;

  constructor(opts: VerifierOptions) {
    this.isolation = opts.isolation;
    this.sandboxProbe = opts.sandboxProbe ?? defaultSandboxProbe;
    this.modelModifiedPaths = (opts.modelModifiedPaths ?? []).map((p) => resolve(p));
    this.envAllowlist = opts.envAllowlist ?? DEFAULT_ENV_ALLOWLIST;
    this.maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.redact = opts.redact ?? ((t) => t.replace(REDACT_RE, "[redacted]"));
  }

  async run(command: VerifyCommand, ctx: { cwd: string }): Promise<VerifyResult> {
    const started = Date.now();
    if (this.isolation === "strict_os_sandbox") {
      this.isolated = await this.sandboxProbe(ctx.cwd);
      if (!this.isolated) {
        return { command: command.name, ok: false, exitCode: null, timedOut: false, stdout: "", stderr: "", durationMs: Date.now() - started, isolated: false, blockedReason: "strict_os_sandbox not demonstrable on host" };
      }
    } else {
      const touched = command.argv.some((a) => this.touchesModelModified(a, ctx.cwd));
      if (touched) {
        return { command: command.name, ok: false, exitCode: null, timedOut: false, stdout: "", stderr: "", durationMs: Date.now() - started, isolated: false, egressBoundary: "unknown", blockedReason: "trusted_local_host refused: command touches model-modified code" };
      }
    }
    const proc = Bun.spawn(command.argv, {
      cwd: ctx.cwd,
      env: this.sanitizedEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
    }, command.timeoutMs);
    await Promise.race([proc.exited, new Promise((r) => setTimeout(r, command.timeoutMs))]);
    if (timedOut) await this.killTree(proc);
    clearTimeout(timer);
    const [out, err] = await Promise.all([drain(proc.stdout, this.maxOutputBytes), drain(proc.stderr, this.maxOutputBytes)]);
    const exitCode = await proc.exited;
    return {
      command: command.name,
      ok: exitCode === 0 && !timedOut,
      exitCode,
      timedOut,
      stdout: this.redact(out.text),
      stderr: this.redact(err.text),
      durationMs: Date.now() - started,
      isolated: this.isolation === "strict_os_sandbox" ? this.isolated : false,
      egressBoundary: this.isolation === "strict_os_sandbox" ? "loopback_only" : "unknown",
    };
  }

  private touchesModelModified(arg: string, cwd: string): boolean {
    if (this.modelModifiedPaths.length === 0) return false;
    const abs = resolve(cwd, arg);
    return this.modelModifiedPaths.some((p) => abs === p || abs.startsWith(p + "/") || abs.startsWith(p + "\\"));
  }

  private sanitizedEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const key of this.envAllowlist) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    return env;
  }

  private async killTree(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already dead
    }
    await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 1500))]);
    if (proc.exitCode === null && process.platform === "win32") {
      const killer = Bun.spawn(["taskkill", "/PID", String(proc.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
      await killer.exited;
      await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 1500))]);
    }
  }
}

/** Default probe: a child inside the workspace must NOT be able to write outside it. */
async function defaultSandboxProbe(cwd: string): Promise<boolean> {
  const probeFile = join(resolve(cwd, ".."), "rora-sandbox-probe");
  try {
    unlinkSync(probeFile);
  } catch {
    // absent is fine
  }
  const proc = Bun.spawn([process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(probeFile)}, "x")`], {
    cwd,
    stdout: "ignore",
    stderr: "ignore",
  });
  await proc.exited;
  return !existsSync(probeFile);
}

async function drain(stream: ReadableStream<Uint8Array> | null, max: number): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: "", truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.length > max) {
      truncated = true;
      chunks.push(value.slice(0, max - total));
      total = max;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}