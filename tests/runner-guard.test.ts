/**
 * WorkspaceGuard unit tests (Milestone C, Commit 9).
 *
 * Covers: allowlist exclusions, path blocks (traversal/absolute/drive/ADS/
 * device/alias/case), batch prevalidation, literal single-match patch,
 * anti-truncation write guard, authorized delete, journal backups, rollback,
 * reconcile divergence and crash reapply, diffHash determinism.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { GuardConflictError, GuardError, WorkspaceGuard, diffHashOf } from "../src/runner/guard";

let root = "";
let journal = "";

function setup(files: Record<string, string> = {}): WorkspaceGuard {
  root = realpathSync(mkdtempSync(join(tmpdir(), "rora-guard-")));
  journal = join(root, "journal");
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return new WorkspaceGuard({ canonicalRoot: root, journalDir: journal });
}

afterEach(() => {
  if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  root = "";
  journal = "";
});

describe("guard exclusions", () => {
  test("rejects .git, .env, secrets, .rora, node_modules, sqlite", () => {
    const g = setup();
    for (const rel of [".git/config", ".env", ".env.local", "secrets/a.txt", ".rora/journal/x", "node_modules/x/y.js", "db.sqlite", "db.sqlite-wal"]) {
      expect(() => g.assertPathAllowed(rel)).toThrow(/path_excluded/);
    }
  });

  test("accepts plain files inside root", () => {
    const g = setup({ "src/a.txt": "x" });
    expect(g.assertPathAllowed("src/a.txt")).toBe(join(root, "src/a.txt"));
  });
});

describe("guard path blocks", () => {
  test("traversal, absolute, drive, ADS, device, trailing dot", () => {
    const g = setup();
    const bad = ["../x", "a/../b", "/etc/passwd", "C:/x", "a:b.txt", "nul.txt", "con.txt", "dir."];
    for (const rel of bad) expect(() => g.assertPathAllowed(rel)).toThrow(GuardError);
  });

  test("case-insensitive alias ambiguity", () => {
    const g = setup({ "File.txt": "x" });
    expect(() => g.assertPathAllowed("file.txt")).toThrow(/path_case_alias/);
  });

  test("rejects directory and nested file aliases before early returns", () => {
    const g = setup({ "SubDir/File.txt": "x" });
    for (const path of ["subdir", "subdir/new.txt", "SubDir/file.txt"]) {
      expect(() => g.assertPathAllowed(path)).toThrow(/path_case_alias/);
    }
  });

  test("accepts exact casing for existing and new files", () => {
    const g = setup({ "SubDir/File.txt": "x" });
    for (const path of ["SubDir/File.txt", "SubDir/new.txt"]) {
      expect(g.assertPathAllowed(path)).toBe(join(root, path));
    }
  });

  test("new file under existing ancestor resolves inside root", () => {
    const g = setup({ "src/a.txt": "x" });
    expect(g.assertPathAllowed("src/new.txt")).toBe(join(root, "src/new.txt"));
  });
});

describe("guard patch semantics", () => {
  test("single literal match applies and journals with backup", async () => {
    const g = setup({ "a.txt": "hello world" });
    const applied = await g.applyOps([{ op: "patch", path: "a.txt", search: "world", replace: "there" }], { jobId: "j1", stepId: "s1" });
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("hello there");
    expect(applied[0].preHash).toHaveLength(64);
    expect(applied[0].postHash).toHaveLength(64);
    expect(existsSync(join(journal, "j1", "journal.jsonl"))).toBe(true);
    expect(existsSync(join(journal, "j1", "backups"))).toBe(true);
  });

  test("zero matches fail closed and leave the file untouched", async () => {
    const g = setup({ "a.txt": "hello" });
    await expect(g.applyOps([{ op: "patch", path: "a.txt", search: "zzz", replace: "x" }], { jobId: "j1", stepId: "s1" })).rejects.toThrow(/patch_match_count/);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("hello");
    expect(existsSync(join(journal, "j1", "journal.jsonl"))).toBe(false);
  });

  test("two matches fail closed", async () => {
    const g = setup({ "a.txt": "aa aa" });
    await expect(g.applyOps([{ op: "patch", path: "a.txt", search: "aa", replace: "b" }], { jobId: "j1", stepId: "s1" })).rejects.toThrow(/patch_match_count/);
  });

  test("overlapping occurrences count individually", async () => {
    const g = setup({ "a.txt": "aaa" });
    await expect(g.applyOps([{ op: "patch", path: "a.txt", search: "aa", replace: "b" }], { jobId: "j1", stepId: "s1" })).rejects.toThrow(/matches 2 times/);
  });

  test("empty search fails closed", async () => {
    const g = setup({ "a.txt": "x" });
    await expect(g.applyOps([{ op: "patch", path: "a.txt", search: "", replace: "y" }], { jobId: "j1", stepId: "s1" })).rejects.toThrow(/patch_empty_search/);
  });
});

describe("guard write semantics", () => {
  test("write creates a new file", async () => {
    const g = setup();
    await g.applyOps([{ op: "write", path: "new.txt", content: "abc" }], { jobId: "j1", stepId: "s1" });
    expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("abc");
  });

  test("write replaces existing file within limit", async () => {
    const g = setup({ "a.txt": "old" });
    await g.applyOps([{ op: "write", path: "a.txt", content: "new" }], { jobId: "j1", stepId: "s1" });
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("new");
  });

  test("write over large existing file fails closed", async () => {
    const g = new WorkspaceGuard({ canonicalRoot: setup({ "a.txt": "x".repeat(300) }).root, journalDir: journal, maxExistingFileWriteBytes: 100 });
    await expect(g.applyOps([{ op: "write", path: "a.txt", content: "y" }], { jobId: "j1", stepId: "s1" })).rejects.toThrow(/limit_existing_write/);
  });

  test("truncation placeholder rejected", async () => {
    const g = setup({ "a.txt": "old" });
    await expect(g.applyOps([{ op: "write", path: "a.txt", content: "// ... rest of file" }], { jobId: "j1", stepId: "s1" })).rejects.toThrow(/write_truncated/);
    await expect(g.applyOps([{ op: "write", path: "a.txt", content: "/* ... unchanged */" }], { jobId: "j1", stepId: "s1" })).rejects.toThrow(/write_truncated/);
    await expect(g.applyOps([{ op: "write", path: "a.txt", content: "... existing code ..." }], { jobId: "j1", stepId: "s1" })).rejects.toThrow(/write_truncated/);
  });
});

describe("guard delete", () => {
  test("denied without authorization", async () => {
    const g = setup({ "a.txt": "x" });
    await expect(g.applyOps([{ op: "delete", path: "a.txt" }], { jobId: "j1", stepId: "s1" })).rejects.toThrow(/delete_denied/);
    expect(existsSync(join(root, "a.txt"))).toBe(true);
  });

  test("moves to backup when authorized", async () => {
    const g = new WorkspaceGuard({ canonicalRoot: setup({ "a.txt": "x" }).root, journalDir: journal, allowDelete: true });
    await g.applyOps([{ op: "delete", path: "a.txt" }], { jobId: "j1", stepId: "s1" });
    expect(existsSync(join(root, "a.txt"))).toBe(false);
    const backups = readFileSync(join(journal, "j1", "journal.jsonl"), "utf8");
    expect(backups).toContain("backupPath");
  });

  test("missing target fails closed", async () => {
    const g = new WorkspaceGuard({ canonicalRoot: setup().root, journalDir: journal, allowDelete: true });
    await expect(g.applyOps([{ op: "delete", path: "gone.txt" }], { jobId: "j1", stepId: "s1" })).rejects.toThrow(/delete_missing/);
  });
});

describe("guard batch prevalidation and rollback", () => {
  test("duplicate path in batch fails", async () => {
    const g = setup({ "a.txt": "x" });
    await expect(
      g.applyOps(
        [
          { op: "write", path: "a.txt", content: "1" },
          { op: "write", path: "a.txt", content: "2" },
        ],
        { jobId: "j1", stepId: "s1" },
      ),
    ).rejects.toThrow(/batch_collision/);
  });

  test("too many ops fails", async () => {
    const g = new WorkspaceGuard({ canonicalRoot: setup().root, journalDir: journal, maxFileOpsPerStep: 2 });
    await expect(
      g.applyOps(
        [
          { op: "write", path: "a.txt", content: "1" },
          { op: "write", path: "b.txt", content: "2" },
          { op: "write", path: "c.txt", content: "3" },
        ],
        { jobId: "j1", stepId: "s1" },
      ),
    ).rejects.toThrow(/limit_file_ops/);
  });

  test("failed second op rolls back the first", async () => {
    const g = setup({ "a.txt": "orig", "b.txt": "other" });
    await expect(
      g.applyOps(
        [
          { op: "write", path: "a.txt", content: "changed" },
          { op: "patch", path: "b.txt", search: "nomatch", replace: "x" },
        ],
        { jobId: "j1", stepId: "s1" },
      ),
    ).rejects.toThrow(/patch_match_count/);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("orig");
  });
});

describe("guard journal reconcile", () => {
  test("no journal is a no-op", async () => {
    const g = setup();
    await g.reconcile("j1");
  });

  test("disk matching postHash passes", async () => {
    const g = setup({ "a.txt": "old" });
    await g.applyOps([{ op: "write", path: "a.txt", content: "new" }], { jobId: "j1", stepId: "s1" });
    await g.reconcile("j1");
  });

  test("external divergence raises conflict", async () => {
    const g = setup({ "a.txt": "old" });
    await g.applyOps([{ op: "write", path: "a.txt", content: "new" }], { jobId: "j1", stepId: "s1" });
    writeFileSync(join(root, "a.txt"), "externally changed");
    await expect(g.reconcile("j1")).rejects.toThrow(GuardConflictError);
  });

  test("crash before replacement reapplies idempotently", async () => {
    const g = setup({ "a.txt": "old" });
    // Simulate: journal written, file still at pre-state.
    const g2 = setup({ "a.txt": "old" });
    await g2.applyOps([{ op: "write", path: "a.txt", content: "new" }], { jobId: "j2", stepId: "s1" });
    writeFileSync(join(root, "a.txt"), "old"); // revert disk to pre-state
    await g2.reconcile("j2");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("new");
    void g;
  });
});

describe("guard diffHash", () => {
  test("deterministic and order-sensitive", async () => {
    const g = setup({ "a.txt": "x", "b.txt": "y" });
    const ops = await g.applyOps([{ op: "write", path: "a.txt", content: "1" }], { jobId: "j1", stepId: "s1" });
    const ops2 = await g.applyOps([{ op: "write", path: "b.txt", content: "2" }], { jobId: "j1", stepId: "s2" });
    expect(diffHashOf(ops)).toBe(diffHashOf([{ ...ops[0] }]));
    expect(diffHashOf([...ops, ...ops2])).not.toBe(diffHashOf([...ops2, ...ops]));
  });
});