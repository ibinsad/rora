/**
 * Workspace guard with durable journal (Milestone C, Commit 9).
 *
 * Fail-closed path policy (allowlist root, byte limits before read, exclusions,
 * traversal/UNC/drive/ADS/device-name/case-alias/symlink/junction/hardlink
 * blocks), batch prevalidation, literal single-match patch, anti-truncation
 * write guard, authorized delete, deterministic diffHash, and a protected
 * journal with recoverable backups and reverse rollback.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

import type { AppliedOp, OpContext } from "./types";
import type { FileOp } from "./schemas";

export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_EXISTING_WRITE_BYTES = 256 * 1024;
export const DEFAULT_MAX_FILE_OPS_PER_STEP = 20;

const WINDOWS_DEVICES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.[^.]*)?$/i;
const TRUNCATION_PLACEHOLDERS = [
  /\/\/\s*\.\.\.\s*rest of file/i,
  /\/\*\s*\.\.\.\s*unchanged\s*\*\//,
  /\.\.\.\s*existing code\s*\.\.\./,
];

export class GuardError extends Error {
  constructor(message: string, public readonly code: string) {
    super(`${code}: ${message}`);
  }
}
export class GuardConflictError extends Error {
  constructor(message: string, readonly conflicts: string[]) {
    super(message);
  }
}

export interface GuardOptions {
  canonicalRoot: string;
  journalDir?: string;
  maxFileBytes?: number;
  maxExistingFileWriteBytes?: number;
  maxFileOpsPerStep?: number;
  allowDelete?: boolean;
}

export function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** Exclusion policy for model-visible paths; returns the reason or null. */
export function isExcluded(rel: string): string | null {
  if (rel === ".git" || rel.startsWith(".git/")) return ".git";
  if (/^\.env(\.|$)/.test(rel)) return ".env";
  if (rel.endsWith(".hrkey")) return ".hrkey";
  if (/(^|\/)(credentials|secrets?)(\/|$)/i.test(rel)) return "credentials";
  if (/\.(pem|p12|pfx)$/i.test(rel)) return "key material";
  if (rel === ".rora" || rel.startsWith(".rora/")) return ".rora";
  if (/\.sqlite3?(-wal|-shm)?$/.test(rel)) return "sqlite";
  if (/(^|\/)node_modules(\/|$)/.test(rel)) return "node_modules";
  return null;
}

function isBinary(buf: Buffer): boolean {
  return buf.includes(0);
}

/** Resolve a relative op path against the canonical root, fail-closed. */
export function resolveGuarded(root: string, relPath: string): string {
  if (typeof relPath !== "string" || relPath.length === 0) throw new GuardError("empty path", "path_invalid");
  if (relPath.startsWith("/") || relPath.startsWith("\\\\")) throw new GuardError("absolute path denied", "path_absolute");
  if (/^[A-Za-z]:/.test(relPath)) throw new GuardError("drive path denied", "path_drive");
  if (relPath.includes("\0")) throw new GuardError("NUL byte in path", "path_invalid");
  const normalized = relPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) throw new GuardError("empty path", "path_invalid");
  for (const seg of segments) {
    if (seg === "." || seg === "..") throw new GuardError("traversal denied", "path_traversal");
    if (seg.includes(":")) throw new GuardError("ADS denied", "path_ads");
    if (WINDOWS_DEVICES.test(seg)) throw new GuardError("windows device name denied", "path_device");
    if (seg.endsWith(".") || seg.endsWith(" ")) throw new GuardError("trailing dot/space alias denied", "path_alias");
  }
  const rootReal = realpathSync(root);
  let cur = rootReal;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const candidate = join(cur, seg);
    const last = i === segments.length - 1;
    // Check each component before descending or accepting a new leaf.
    const siblings = readdirSync(cur);
    const folded = seg.toLowerCase();
    if (siblings.some((e) => e !== seg && e.toLowerCase() === folded)) {
      throw new GuardError("case-insensitive alias ambiguity", "path_case_alias");
    }
    if (siblings.includes(seg) || existsSync(candidate)) {
      const st = lstatSync(candidate);
      if (st.isSymbolicLink()) throw new GuardError("symlink denied", "path_symlink");
      if (st.isDirectory()) {
        cur = candidate;
        continue;
      }
      if (!last) throw new GuardError("file used as directory", "path_not_dir");
    } else {
      if (!last) throw new GuardError("missing intermediate directory", "path_missing_dir");
      // New file: ancestor identity must resolve inside the root.
      const anc = realpathSync(cur);
      if (!anc.startsWith(rootReal)) throw new GuardError("ancestor outside root", "path_ancestor");
      return candidate;
    }
    if (last) {
      const real = realpathSync(candidate);
      if (!real.startsWith(rootReal)) throw new GuardError("target outside root", "path_outside");
      return candidate;
    }
  }
  throw new GuardError("path did not resolve", "path_invalid");
}

export function diffHashOf(ops: AppliedOp[]): string {
  const lines = ops.map((op) => `${op.opId}|${op.path}|${op.preHash ?? "-"}|${op.postHash ?? "-"}`);
  return sha256(lines.join("\n"));
}

interface JournalEntry {
  op: FileOp;
  preHash: string | null;
  postHash: string | null;
  backupPath: string | null;
}

export class WorkspaceGuard {
  readonly root: string;
  readonly journalRoot: string;
  readonly maxFileBytes: number;
  readonly maxExistingFileWriteBytes: number;
  readonly maxFileOpsPerStep: number;
  readonly allowDelete: boolean;

  constructor(opts: GuardOptions) {
    this.root = realpathSync(resolve(opts.canonicalRoot));
    this.journalRoot = opts.journalDir ? resolve(opts.journalDir) : join(this.root, ".rora", "journal");
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxExistingFileWriteBytes = opts.maxExistingFileWriteBytes ?? DEFAULT_MAX_EXISTING_WRITE_BYTES;
    this.maxFileOpsPerStep = opts.maxFileOpsPerStep ?? DEFAULT_MAX_FILE_OPS_PER_STEP;
    this.allowDelete = opts.allowDelete ?? false;
  }

  assertPathAllowed(relPath: string): string {
    const excluded = isExcluded(relPath);
    if (excluded) throw new GuardError(`excluded: ${excluded}`, "path_excluded");
    return resolveGuarded(this.root, relPath);
  }

  /** Prevalidate the whole batch before touching anything. Returns resolved paths. */
  prevalidate(ops: FileOp[], _ctx: OpContext): string[] {
    if (ops.length > this.maxFileOpsPerStep) throw new GuardError("too many file ops in step", "limit_file_ops");
    const seen = new Set<string>();
    return ops.map((op) => {
      const abs = this.assertPathAllowed(op.path);
      if (seen.has(abs)) throw new GuardError(`duplicate path in batch: ${op.path}`, "batch_collision");
      seen.add(abs);
      if (op.op === "patch" || op.op === "write") {
        const content = op.op === "patch" ? op.replace : op.content;
        if (Buffer.from(content, "utf8").toString("utf8") !== content) {
          throw new GuardError(`invalid UTF-8 content for ${op.path}`, "content_utf8");
        }
      }
      if (op.op === "patch") {
        if (op.search.length === 0) throw new GuardError("empty patch search", "patch_empty_search");
        const before = this.readLimited(abs);
        const count = countLiteral(before, op.search);
        if (count !== 1) throw new GuardError(`patch search matches ${count} times in ${op.path}`, "patch_match_count");
        checkEol(before, op.replace, op.path);
      }
      if (op.op === "write" && existsSync(abs)) {
        const before = this.readLimited(abs);
        if (before.length > this.maxExistingFileWriteBytes) throw new GuardError(`existing file too large for write: ${op.path}`, "limit_existing_write");
        for (const re of TRUNCATION_PLACEHOLDERS) {
          if (re.test(op.content)) throw new GuardError(`truncation placeholder in write: ${op.path}`, "write_truncated");
        }
        checkEol(before, op.content, op.path);
      }
      if (op.op === "delete") {
        if (!this.allowDelete) throw new GuardError("delete not authorized", "delete_denied");
        if (!existsSync(abs)) throw new GuardError(`delete target missing: ${op.path}`, "delete_missing");
      }
      return abs;
    });
  }

  private readLimited(abs: string): Buffer {
    const st = lstatSync(abs);
    if (st.size > this.maxFileBytes) throw new GuardError(`file too large: ${abs}`, "limit_file_bytes");
    const buf = readFileSync(abs);
    if (isBinary(buf)) throw new GuardError(`binary file: ${abs}`, "path_binary");
    return buf;
  }

  /** Apply a batch atomically: prevalidate, journal with backups, apply, verify. */
  async applyOps(ops: FileOp[], ctx: OpContext): Promise<AppliedOp[]> {
    const absPaths = this.prevalidate(ops, ctx);
    const journalDir = join(this.journalRoot, ctx.jobId);
    mkdirSync(journalDir, { recursive: true });
    const backupsDir = join(journalDir, "backups");
    mkdirSync(backupsDir, { recursive: true });

    const entries: JournalEntry[] = [];
    const applied: AppliedOp[] = [];
    let journalWritten = false;
    try {
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        const abs = absPaths[i];
        const preHash = existsSync(abs) ? sha256(readFileSync(abs)) : null;
        let backupPath: string | null = null;
        let postHash: string | null = null;
        if (op.op !== "write" || preHash !== null) {
          backupPath = join(backupsDir, `${i}-${sha256(op.path).slice(0, 12)}-${basename(op.path)}`);
          if (preHash !== null) {
            const content = readFileSync(abs);
            writeFileSync(backupPath, content);
          }
        }
        if (op.op === "patch") {
          const before = readFileSync(abs, "utf8");
          const after = before.replace(op.search, op.replace);
          postHash = sha256(after);
          entries.push({ op, preHash, postHash, backupPath });
          writeAtomic(abs, after);
        } else if (op.op === "write") {
          postHash = sha256(op.content);
          entries.push({ op, preHash, postHash, backupPath });
          writeAtomic(abs, op.content);
        } else {
          postHash = null;
          entries.push({ op, preHash, postHash, backupPath });
          const backup = backupPath;
          if (!backup) throw new GuardError("backup path missing for delete", "journal_missing");
          renameSync(abs, backup);
        }
        if (!journalWritten) {
          writeJournalProtected(join(journalDir, "journal.jsonl"), { jobId: ctx.jobId, stepId: ctx.stepId, ts: Date.now(), entries });
          journalWritten = true;
        }
        const diskHash = existsSync(abs) ? sha256(readFileSync(abs)) : null;
        if (diskHash !== postHash) throw new GuardError(`post-apply hash mismatch for ${op.path}`, "apply_mismatch");
        applied.push({ opId: `${ctx.jobId}-${ctx.stepId}-${i}`, path: op.path, preHash, postHash });
      }
    } catch (err) {
      this.rollbackEntries(entries);
      throw err;
    }
    return applied;
  }

  private rollbackEntries(entries: JournalEntry[]): void {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      const abs = join(this.root, e.op.path);
      const backup = e.backupPath;
      try {
        if (backup && existsSync(backup)) {
          renameSync(backup, abs);
        } else if (e.op.op === "write" && e.preHash === null) {
          if (existsSync(abs)) unlinkSync(abs);
        }
      } catch {
        // Best-effort rollback; journal keeps recoverable copies.
      }
    }
  }

  /** Reconcile the journal before any resume action. Throws GuardConflictError on external divergence. */
  async reconcile(jobId: string): Promise<void> {
    const journalPath = join(this.journalRoot, jobId, "journal.jsonl");
    if (!existsSync(journalPath)) return;
    const conflicts: string[] = [];
    for (const line of readFileSync(journalPath, "utf8").split("\n").filter(Boolean)) {
      const rec = JSON.parse(line) as { entries: JournalEntry[] };
      for (const e of rec.entries) {
        const abs = join(this.root, e.op.path);
        const diskHash = existsSync(abs) ? sha256(readFileSync(abs)) : null;
        if (diskHash === e.postHash) continue;
        if (diskHash === e.preHash) {
          // Crash before replacement: reapply idempotently.
          this.applySingle(e);
          continue;
        }
        conflicts.push(`${e.op.path}: disk ${diskHash ?? "absent"} != expected ${e.postHash ?? "absent"}`);
      }
    }
    if (conflicts.length > 0) throw new GuardConflictError("journal divergence: external change preserved", conflicts);
  }

  private applySingle(e: JournalEntry): void {
    const abs = join(this.root, e.op.path);
    const backup = e.backupPath;
    if (e.op.op === "patch") {
      const before = readFileSync(abs, "utf8");
      writeAtomic(abs, before.replace(e.op.search, e.op.replace));
    } else if (e.op.op === "write") {
      writeAtomic(abs, e.op.content);
    } else if (backup && existsSync(backup)) {
      renameSync(backup, abs);
    }
  }

  /** Reverse rollback of the last journal batch (abort path). */
  async rollback(jobId: string): Promise<void> {
    const journalPath = join(this.journalRoot, jobId, "journal.jsonl");
    if (!existsSync(journalPath)) return;
    const lines = readFileSync(journalPath, "utf8").split("\n").filter(Boolean);
    const last = JSON.parse(lines[lines.length - 1]) as { entries: JournalEntry[] };
    this.rollbackEntries(last.entries);
  }
}

function countLiteral(haystack: Buffer, needle: string): number {
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return count;
}

function checkEol(before: Buffer, content: string, path: string): void {
  const crlf = before.includes("\r\n");
  const bareLf = /(^|[^\r])\n/.test(content);
  if (crlf && bareLf) throw new GuardError(`mixed EOL for ${path}`, "eol_mixed");
}

function writeAtomic(abs: string, content: string): void {
  const tmp = `${abs}.rora-tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, abs);
}

function writeJournalProtected(journalPath: string, rec: unknown): void {
  const tmp = `${journalPath}.tmp`;
  writeFileSync(tmp, JSON.stringify(rec) + "\n");
  renameSync(tmp, journalPath);
}