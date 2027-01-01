import { describe, expect, test, beforeAll, afterAll, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuotaGuard } from "../src/core/quota/quota-guard";
import { type QuotaLimits } from "../src/core/quota/quota-guard";

const dbs: string[] = [];

const previousFlag = process.env.RORA_QUOTA_GUARD_ENABLED;
afterAll(() => {
  if (previousFlag === undefined) delete process.env.RORA_QUOTA_GUARD_ENABLED;
  else process.env.RORA_QUOTA_GUARD_ENABLED = previousFlag;
});
beforeAll(() => {
  process.env.RORA_QUOTA_GUARD_ENABLED = "true";
});

// Every test DB lives under os.tmpdir() (%TEMP%) and is deleted after the test.
afterEach(() => {
  while (dbs.length) {
    const p = dbs.pop()!;
    for (const ext of ["", "-wal", "-shm"]) {
      try {
        rmSync(p + ext, { force: true });
      } catch {
        /* already gone or locked: best-effort cleanup */
      }
    }
  }
});

function mkDb(suffix = "") {
  const p = join(tmpdir(), `quota-guard-${process.pid}-${Date.now()}${suffix}.db`);
  dbs.push(p);
  return p;
}

function mkLimits(cap = 1000): QuotaLimits {
  return { dailyCapMicrousd: cap, weeklyCapMicrousd: cap, ratelimitRemainingMicrousd: null, cooldownUntilMs: null };
}

describe("Quota Guard", () => {
  test("basics: reserve idempotent", () => {
    const dbPath = mkDb();
    const g = new QuotaGuard(dbPath);
    const r1 = g.reserve("op-1", "p", 300, mkLimits());
    const r2 = g.reserve("op-1", "p", 300, mkLimits());
    expect(r1.allowed).toBe(true);
    expect(r1.reservedMicrousd).toBe(300);
    expect(r2.reservedMicrousd).toBe(300);
    const snap = g.peek("p");
    expect(snap.dailyRemaining).toBe(700); // 1000 - 300 reserved
    g.close();
  });

  test("atomic reservation prevents oversubscription", () => {
    const dbPath = mkDb();
    const g = new QuotaGuard(dbPath);
    expect(g.reserve("op-1", "p", 600, mkLimits()).allowed).toBe(true);
    expect(g.reserve("op-2", "p", 300, mkLimits()).allowed).toBe(true);
    const blocked = g.reserve("op-3", "p", 200, mkLimits());
    expect(blocked.allowed).toBe(false);
    expect(blocked.status).toBe("blocked");
    expect(blocked.reason).toBe("quota_guard_blocked");
    g.close();
  });

  test("release frees reserved budget", () => {
    const dbPath = mkDb();
    const g = new QuotaGuard(dbPath);
    g.reserve("op-1", "p", 300, mkLimits());
    expect(g.peek("p").dailyRemaining).toBe(700);
    g.release("op-1");
    expect(g.peek("p").dailyRemaining).toBe(1000); // released back
    g.close();
  });

  test("consume moves reserved to spent", () => {
    const dbPath = mkDb();
    const g = new QuotaGuard(dbPath);
    g.reserve("op-1", "p", 200, mkLimits());
    g.consume("op-1", 150);
    const snap = g.peek("p");
    expect(snap.dailyRemaining).toBe(850); // 1000 - 150 spent
    g.close();
  });

  test("cooldown blocks reservations", () => {
    const dbPath = mkDb();
    const g = new QuotaGuard(dbPath);
    const limits = mkLimits();
    limits.cooldownUntilMs = Date.now() + 60_000;
    const res = g.reserve("op-1", "p", 100, limits);
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe("cooldown_until");
    g.close();
  });

  test("kill-switch disabled: reserve is no-op passthrough", () => {
    const dbPath = mkDb();
    delete process.env.RORA_QUOTA_GUARD_ENABLED;
    const g = new QuotaGuard(dbPath);
    expect(g.isEnabled).toBe(false);
    const limits = mkLimits();
    limits.cooldownUntilMs = Date.now() + 60_000;
    const res = g.reserve("op-1", "p", 100, limits);
    expect(res.allowed).toBe(true);
    expect(res.status).toBe("ok");
    expect(res.reason).toBe("quota_guard_disabled");
    g.close();
    process.env.RORA_QUOTA_GUARD_ENABLED = "true"; // restore for later tests
  });

  test("dayKey/weekKey shape", () => {
    const now = Date.now();
    expect(QuotaGuard.dayKey(now)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(QuotaGuard.weekKey(now)).toMatch(/^\d{4}-W\d{2}$/);
  });

  test("peek does not write (mtime unchanged)", async () => {
    const dbPath = mkDb();
    const g = new QuotaGuard(dbPath);
    g.reserve("op-1", "p", 100, mkLimits());
    const fs = await import("fs");
    const before = await fs.promises.stat(dbPath);
    const s1 = g.peek("p");
    const s2 = g.peek("p");
    const after = await fs.promises.stat(dbPath);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(s1.dailyRemaining).toBe(s2.dailyRemaining);
    g.close();
  });
});
