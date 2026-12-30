/**
 * Secret file ACL helper (Commit 13).
 *
 * Creates the dashboard bootstrap secret OUTSIDE the runner workspace and, on
 * Windows, applies and VERIFIES the effective ACLs with `icacls` (fixed argv,
 * no shell): only the current user and SYSTEM may hold permissions. Do not
 * trust mode 0600 alone on Windows.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SecretFile {
  path: string;
}

function currentUser(): string {
  return (process.env.USERNAME ?? process.env.USER ?? "").toUpperCase();
}

/** Write `content` to `{dir}/{name}` with 0600 and verify Windows ACLs. */
export function createSecretFile(dir: string, name: string, content: string): SecretFile {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  if (process.platform === "win32") applyWindowsAcl(path);
  return { path };
}

function applyWindowsAcl(path: string): void {
  const user = currentUser();
  const args = [path, "/inheritance:r", "/grant:r", `${user}:F`, "SYSTEM:F"];
  execFileSync("icacls", args, { stdio: "pipe" });
  if (!verifyWindowsAcl(path)) {
    throw new Error(`icacls verification failed for ${path}`);
  }
}

/** True when every effective permission line names the current user or SYSTEM. */
export function verifyWindowsAcl(path: string): boolean {
  const out = execFileSync("icacls", [path], { encoding: "utf8" });
  const user = currentUser();
  const lines = out.split(/\r?\n/).filter((l) => /\((F|I)\)/.test(l));
  if (lines.length === 0) return false;
  return lines.every((l) => l.toUpperCase().includes(user) || l.toUpperCase().includes("SYSTEM"));
}

export function removeSecretFile(path: string): void {
  if (existsSync(path)) unlinkSync(path);
}