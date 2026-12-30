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
  whoami?: () => string;
}

function principal(raw?: string): string | undefined {
  if (!raw || /[\x00-\x1f\x7f-\x9f*?":;/,=]/.test(raw)) return;
  const name = raw.trim().toUpperCase();
  const parts = name.split("\\");
  if (parts.length > 2 || parts.some(p => !p || p !== p.trim() || p === "UNKNOWN")) return;
  return name;
}

function matches(expected: string, actual: string): boolean {
  const name = principal(actual);
  return name === expected || (!expected.includes("\\") && name?.split("\\")[1] === expected);
}

function systemTool(env: Record<string, string | undefined>, name: string): string {
  const root = env.SystemRoot || env.WINDIR;
  if (root) {
    const path = join(root, "System32", name);
    if (existsSync(path)) return path;
  }
  const fallback = join("C:\\Windows", "System32", name);
  if (existsSync(fallback)) return fallback;
  if (name === "whoami.exe") return name;
  throw new Error("Missing system icacls.exe");
}

function currentUser({ env = process.env, resolveIdentity, whoami }: IdentityOptions = {}): string {
  const candidate = principal(env.USERNAME) ?? principal(env.USER);
  let account: string | undefined;
  try {
    account = principal(resolveIdentity ? resolveIdentity() : userInfo().username);
  } catch {
    // Bun can also return UNKNOWN on cold startup without USERNAME and USER.
  }
  // Verify a grant against the process account, not just the supplied environment.
  // A test resolver replaces the OS lookup; never silently use the host on failure.
  if ((!account || candidate?.includes("\\")) && (whoami || (!resolveIdentity && process.platform === "win32"))) {
    try {
      const binary = systemTool(env, "whoami.exe");
      const system32 = join(env.SystemRoot || env.WINDIR || "C:\\Windows", "System32");
      const output = whoami ? whoami() : execFileSync(binary, [], {
        // Do not search the workspace or inherit PATH on the bare-name fallback.
        ...(binary === "whoami.exe" ? { cwd: system32, env: { SystemRoot: env.SystemRoot, PATH: system32 } } : {}),
        encoding: "utf8", shell: false, timeout: 5000, stdio: "pipe",
      });
      account = principal(output.replace(/\r?\n$/, ""));
    } catch {
      throw new Error("Cannot resolve Windows identity");
    }
  }
  if (!account) throw new Error("Invalid Windows identity");
  if (candidate && !matches(candidate, account)) throw new Error("Windows identity mismatch");
  return candidate ?? account;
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
      execFileSync(systemTool(process.env, "icacls.exe"), [path, "/inheritance:r", "/grant:r", `${user}:F`, "SYSTEM:F"], { shell: false, stdio: "pipe" });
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
  const out = execFileSync(systemTool(process.env, "icacls.exe"), [path], { shell: false, encoding: "utf8" });
  if (!out.startsWith(path + " ")) return false;
  const principals = new Set<string>();
  for (const line of out.slice(path.length).split(/\r?\n/)) {
    if (!line.trim()) break;
    const entry = line.trim().toUpperCase();
    if (!entry.endsWith(":(F)")) return false;
    const principal = entry.slice(0, -4);
    if (principal === "NT AUTHORITY\\SYSTEM" || principal === "SYSTEM") principals.add("system");
    else if (matches(user, principal)) principals.add("user");
    else return false;
  }
  return principals.size === 2;
}

export function removeSecretFile(path: string): void {
  if (existsSync(path)) unlinkSync(path);
}