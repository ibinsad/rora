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
import { userInfo } from "node:os";
import { join } from "node:path";

export interface SecretFile {
  path: string;
}

interface IdentityOptions {
  env?: Record<string, string | undefined>;
  resolveIdentity?: () => string;
}

function currentUser({ env = process.env, resolveIdentity = () => userInfo().username }: IdentityOptions = {}): string {
  let raw: string;
  try {
    raw = env.USERNAME ?? env.USER ?? resolveIdentity();
  } catch {
    throw new Error("Cannot resolve Windows identity");
  }
  if (!raw?.trim() || /[\x00-\x1f\x7f-\x9f*?":/]/.test(raw)) {
    throw new Error("Invalid Windows identity");
  }
  const user = raw.trim().toUpperCase();
  // An unrelated but syntactically valid grant can lock out this process.
  if (process.platform === "win32") {
    let actual: string;
    try {
      actual = userInfo().username.trim().toUpperCase();
    } catch {
      throw new Error("Cannot verify Windows identity");
    }
    if (user !== actual) throw new Error("Windows identity mismatch");
  }
  return user;
}

/** Resolve before creating anything; never remove a pre-existing file on wx failure. */
export function createSecretFile(dir: string, name: string, content: string, options?: IdentityOptions): SecretFile {
  const user = process.platform === "win32" || options ? currentUser(options) : undefined;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  if (process.platform === "win32" && user) {
    try {
      // execFileSync throws on non-zero exit. Remove inheritance and grant in one invocation.
      execFileSync("icacls", [path, "/inheritance:r", "/grant:r", `${user}:F`, "SYSTEM:F"], { stdio: "pipe" });
      if (!checkAcl(path, user)) throw new Error("icacls verification failed");
    } catch (error) {
      removeSecretFile(path);
      throw error;
    }
  }
  return { path };
}

export function verifyWindowsAcl(path: string, options?: IdentityOptions): boolean {
  return checkAcl(path, currentUser(options));
}

function checkAcl(path: string, user: string): boolean {
  const out = execFileSync("icacls", [path], { encoding: "utf8" });
  if (!out.startsWith(path + " ")) return false;
  const principals = new Set<string>();
  for (const line of out.slice(path.length).split(/\r?\n/)) {
    if (!line.trim()) break;
    const entry = line.trim().toUpperCase();
    if (!entry.endsWith(":(F)")) return false;
    const principal = entry.slice(0, -4);
    if (principal === "NT AUTHORITY\\SYSTEM" || principal === "SYSTEM") principals.add("system");
    else if (principal === user || (!user.includes("\\") && principal.endsWith(`\\${user}`))) principals.add("user");
    else return false;
  }
  return principals.size === 2;
}

export function removeSecretFile(path: string): void {
  if (existsSync(path)) unlinkSync(path);
}