import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobStore, OsRootLock } from "../src/runner/store";

let root = "";
const stores: JobStore[] = [];

function open(dbName = "jobs.sqlite", lockRoot = true): JobStore {
  const store = new JobStore({
    dbPath: join(root, dbName),
    canonicalRoot: root,
    lockRoot,
  });
  stores.push(store);
  return store;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rora-store-"));
});

afterEach(() => {
  while (stores.length) stores.pop()!.close();
  rmSync(root, { recursive: true, force: true });
});

describe("JobStore migrations and schema", () => {
  test("migrate is idempotent, sets user_version=1 and WAL mode", () => {
    const s = open();
    s.migrate(); // second call must be a no-op
    expect(s.getJob("nope")).toBeNull();
    expect(s.inTransaction).toBe(false);
    const db = (s as unknown as { db: { query: (q: string) => { get: () => unknown } } }).db;
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
    expect((db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    expect((db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
  });

  test("registerJob is idempotent per jobId", () => {
    const s = open();
    expect(s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 })).toBe(true);
    expect(s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 })).toBe(false);
    expect(s.getJob("j1")?.state).toBe("INIT");
  });
});

describe("fencing token (monotonic + compare-and-set)", () => {
  test("acquire bumps the token monotonically and is refused on hash mismatch", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    expect(s.acquire("j1", "wrong", 1000)).toBeNull();
    expect(s.acquire("j1", "h1", 1000)).toBe(1);
    expect(s.acquire("j1", "h1", 1000)).toBe(2);
    expect(s.getJob("j1")?.fencing_token).toBe(2);
  });

  test("renew only accepts the current token", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    const t1 = s.acquire("j1", "h1", 1000)!;
    expect(s.renew("j1", t1, 1000)).toBe(true);
    const t2 = s.acquire("j1", "h1", 1000)!;
    expect(t2).toBe(t1 + 1);
    expect(s.renew("j1", t1, 1000)).toBe(false); // stale token
    expect(s.renew("j1", t2, 1000)).toBe(true);
  });

  test("transition requires the current token and logs history", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    const t1 = s.acquire("j1", "h1", 1000)!;
    expect(s.transition("j1", t1 + 5, "PLANNING")).toBe(false);
    expect(s.transition("j1", t1, "PLANNING")).toBe(true);
    expect(s.transition("j1", t1, "EXECUTING")).toBe(true);
    expect(s.listTransitions("j1").map((t) => t.to)).toEqual(["PLANNING", "EXECUTING"]);
  });

  test("terminal states are immutable", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    const t = s.acquire("j1", "h1", 1000)!;
    expect(s.transition("j1", t, "READY_FOR_REVIEW")).toBe(true);
    expect(s.transition("j1", t, "EXECUTING")).toBe(false);
    expect(s.acquire("j1", "h1", 1000)).toBeNull(); // no lease on terminal job
    expect(s.renew("j1", t, 1000)).toBe(false);
    for (const terminal of ["BLOCKED", "BUDGET_EXHAUSTED", "TIMEOUT", "ABORTED"] as const) {
      const s2 = open(`${terminal}.sqlite`, false);
      s2.registerJob({ jobId: "jx", contractHash: "h", capMicrousd: 10 });
      const tx = s2.acquire("jx", "h", 1000)!;
      expect(s2.transition("jx", tx, terminal)).toBe(true);
      expect(s2.transition("jx", tx, "PLANNING")).toBe(false);
    }
  });

  test("unknown target state is rejected", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    const t = s.acquire("j1", "h1", 1000)!;
    expect(() => s.transition("j1", t, "NOPE" as never)).toThrow();
  });
});

describe("integer micro-USD budget accounting", () => {
  test("reserve enforces the cap (spent + reserved <= cap)", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 100 });
    const t = s.acquire("j1", "h1", 1000)!;
    expect(s.reserveBudget("j1", t, "op1", 60)).toBe(true);
    expect(s.reserveBudget("j1", t, "op2", 50)).toBe(false); // 60+50 > 100
    expect(s.reserveBudget("j1", t, "op2", 40)).toBe(true); // 60+40 == 100
    const acct = s.getAccounting("j1")!;
    expect(acct.reservedMicrousd).toBe(100);
    expect(acct.spentMicrousd).toBe(0);
  });

  test("duplicate opId reservation is refused and rolls back", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    const t = s.acquire("j1", "h1", 1000)!;
    expect(s.reserveBudget("j1", t, "op1", 100)).toBe(true);
    expect(s.reserveBudget("j1", t, "op1", 100)).toBe(false);
    expect(s.getAccounting("j1")!.reservedMicrousd).toBe(100);
  });

  test("stale token cannot reserve", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    const t1 = s.acquire("j1", "h1", 1000)!;
    const t2 = s.acquire("j1", "h1", 1000)!;
    expect(s.reserveBudget("j1", t1, "op1", 10)).toBe(false);
    expect(s.reserveBudget("j1", t2, "op1", 10)).toBe(true);
  });

  test("reconcile is applied exactly once per opId", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    const t = s.acquire("j1", "h1", 1000)!;
    expect(s.reserveBudget("j1", t, "op1", 200)).toBe(true);
    expect(s.reconcileBudget("j1", t, "op1", 120)).toBe(true);
    expect(s.reconcileBudget("j1", t, "op1", 120)).toBe(false); // double reconcile
    const acct = s.getAccounting("j1")!;
    expect(acct.reservedMicrousd).toBe(0);
    expect(acct.spentMicrousd).toBe(120);
    expect(s.reconcileBudget("j1", t, "unknown", 1)).toBe(false);
  });

  test("stale token cannot reconcile", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    const t1 = s.acquire("j1", "h1", 1000)!;
    s.reserveBudget("j1", t1, "op1", 200);
    const t2 = s.acquire("j1", "h1", 1000)!;
    expect(s.reconcileBudget("j1", t1, "op1", 100)).toBe(false);
    expect(s.reconcileBudget("j1", t2, "op1", 100)).toBe(true);
  });

  test("unresolved reservations are listed for post-crash recovery", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    const t = s.acquire("j1", "h1", 1000)!;
    s.reserveBudget("j1", t, "op1", 10);
    s.reserveBudget("j1", t, "op2", 20);
    s.reconcileBudget("j1", t, "op1", 5);
    expect(s.listUncertainOps("j1")).toEqual([{ opId: "op2", reservedMicrousd: 20 }]);
  });

  test("abort flag blocks further reservations", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    const t = s.acquire("j1", "h1", 1000)!;
    expect(s.requestAbort("j1", t)).toBe(true);
    expect(s.isAbortRequested("j1")).toBe(true);
    expect(s.reserveBudget("j1", t, "op1", 10)).toBe(false);
    expect(s.requestAbort("j1", t + 99)).toBe(false); // stale token
  });

  test("non-integer budget values are rejected", () => {
    const s = open();
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 1000 });
    const t = s.acquire("j1", "h1", 1000)!;
    expect(() => s.reserveBudget("j1", t, "op1", 1.5)).toThrow();
    expect(() => s.reserveBudget("j1", t, "op1", -1)).toThrow();
    expect(() => s.reconcileBudget("j1", t, "op1", 2.5)).toThrow();
  });
});

describe("no open transaction across calls", () => {
  test("every public mutation leaves autocommit on", () => {
    const s = open();
    expect(s.inTransaction).toBe(false);
    s.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 500 });
    expect(s.inTransaction).toBe(false);
    const t = s.acquire("j1", "h1", 1000)!;
    expect(s.inTransaction).toBe(false);
    s.renew("j1", t, 1000);
    s.transition("j1", t, "PLANNING");
    s.reserveBudget("j1", t, "op1", 10);
    s.reconcileBudget("j1", t, "op1", 7);
    s.listUncertainOps("j1");
    s.getAccounting("j1");
    s.requestAbort("j1", t);
    expect(s.inTransaction).toBe(false);
  });
});

describe("OS exclusive lock on the canonical root", () => {
  test("two stores with different DBs on the same root cannot both lock", () => {
    const s1 = open("a.sqlite");
    expect(s1.isLockHeld).toBe(true);
    expect(() => new JobStore({ dbPath: join(root, "b.sqlite"), canonicalRoot: root })).toThrow(
      /already locked/
    );
    s1.close();
    const s2 = new JobStore({ dbPath: join(root, "b.sqlite"), canonicalRoot: root });
    expect(s2.isLockHeld).toBe(true);
    s2.close();
  });

  test("release removes the lock file and allows re-acquisition", () => {
    const lock = new OsRootLock(root, join(root, "x.sqlite"));
    lock.acquire();
    expect(existsSync(lock.path)).toBe(true);
    expect(() => new OsRootLock(root, join(root, "y.sqlite")).acquire()).toThrow();
    lock.release();
    expect(existsSync(lock.path)).toBe(false);
    const lock2 = new OsRootLock(root, join(root, "y.sqlite"));
    lock2.acquire();
    lock2.release();
  });

  test("a stale lock owned by a dead pid is reclaimed", () => {
    const lockPath = join(root, ".rora", "runner.lock");
    mkdirSync(join(root, ".rora"), { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999_999, startedAt: Date.now(), dbPath: "dead.sqlite" })
    );
    const store = open("fresh.sqlite");
    expect(store.isLockHeld).toBe(true);
    const owner = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number };
    expect(owner.pid).toBe(process.pid);
  });
});

describe("Windows-safe close", () => {
  test("close releases handles: DB dir is removable afterwards", () => {
    const store = open();
    store.registerJob({ jobId: "j1", contractHash: "h1", capMicrousd: 10 });
    const t = store.acquire("j1", "h1", 1000)!;
    store.reserveBudget("j1", t, "op1", 5);
    const dir = join(root, "dbdir");
    mkdirSync(dir, { recursive: true });
    const s2 = new JobStore({ dbPath: join(dir, "nested.sqlite"), canonicalRoot: root, lockRoot: false });
    s2.close();
    expect(() => rmSync(dir, { recursive: true, force: true })).not.toThrow();
    store.close();
    store.close(); // idempotent
    expect(() => rmSync(root, { recursive: true, force: true })).not.toThrow();
  });
});
