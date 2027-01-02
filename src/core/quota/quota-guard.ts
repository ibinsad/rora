import { Database } from "bun:sqlite";
import { realpathSync, rmSync } from "node:fs";

type Operation = { owner: string | null; state: string; microusd: number };
const localOwners = new Set<string>();

export interface QuotaLimits {
  dailyCapMicrousd: number;
  weeklyCapMicrousd: number;
  ratelimitRemainingMicrousd: number | null;
  cooldownUntilMs: number | null;
}

export interface QuotaDecision {
  allowed: boolean;
  status: "ok" | "saving" | "blocked";
  reason?: string;
  reservedMicrousd?: number;
}

export interface QuotaSnapshot {
  dailyRemaining: number | null;
  weeklyRemaining: number | null;
  ratelimitRemaining: number | null;
  cooldownUntilMs: number | null;
}

const isQuotaEnabled = () =>
  process.env.RORA_QUOTA_GUARD_ENABLED === "true" || process.env.RORA_QUOTA_GUARD_ENABLED === "1";

export class QuotaGuard {
  private readonly db: Database;
  private readonly path: string | null;
  private readonly owner = crypto.randomUUID();
  private lease?: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    try {
      this.path = dbPath === ":memory:" ? null : realpathSync(dbPath);
      this.db.exec("PRAGMA busy_timeout=250");
      this.db.exec("PRAGMA journal_mode=WAL");
      this.db.exec("PRAGMA synchronous=FULL");
      this.db.transaction(() => {
        this.db.exec(`CREATE TABLE IF NOT EXISTS quota_windows (
          window TEXT NOT NULL, day TEXT NOT NULL,
          spent_microusd INTEGER NOT NULL DEFAULT 0,
          reserved_microusd INTEGER NOT NULL DEFAULT 0,
          cap_microusd INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (window, day))`);
        this.db.exec(`CREATE TABLE IF NOT EXISTS quota_reservations (
          op_id TEXT NOT NULL, window TEXT NOT NULL, day TEXT NOT NULL,
          microusd INTEGER NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY (op_id, window))`);
        this.db.exec(`CREATE TABLE IF NOT EXISTS quota_operations (
          op_id TEXT PRIMARY KEY NOT NULL, owner TEXT, state TEXT NOT NULL,
          microusd INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
        this.db.exec(`INSERT OR IGNORE INTO quota_operations
          SELECT op_id, NULL, 'ambiguous', MAX(microusd), MIN(created_at)
          FROM quota_reservations GROUP BY op_id`);
      }).immediate();
      this.reconcile();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private leasePath(owner: string): string {
    return `${this.path}.owner-${owner}.sqlite`;
  }

  private beginLease(): void {
    if (!this.path || this.lease) return;
    const path = this.leasePath(this.owner);
    const lease = new Database(path);
    try {
      lease.exec("CREATE TABLE owner (id TEXT PRIMARY KEY NOT NULL)");
      lease.query("INSERT INTO owner VALUES (?)").run(this.owner);
      // A lifetime OS-backed writer lock in a separate DB does not block ledger writers.
      lease.exec("BEGIN IMMEDIATE");
      localOwners.add(path);
      this.lease = lease;
    } catch (error) {
      lease.close();
      throw error;
    }
  }

  private ownerInactive(owner: string): boolean {
    if (!this.path || !/^[0-9a-f-]{36}$/.test(owner)) return false;
    const path = this.leasePath(owner);
    if (localOwners.has(path)) return false;
    let lease: Database | undefined;
    try {
      lease = new Database(path, { create: false, readwrite: true });
      lease.exec("BEGIN IMMEDIATE");
      return (lease.query("SELECT id FROM owner").get() as { id: string } | null)?.id === owner;
    } catch {
      // Missing, unreadable, corrupt, or locked is not proof of death.
      return false;
    } finally { lease?.close(); }
  }

  private reconcile(): void {
    const inactive = this.db.transaction(() => {
      const owners = this.db.query("SELECT DISTINCT owner FROM quota_operations WHERE owner IS NOT NULL AND state IN ('reserved','dispatch_possible')").all() as { owner: string }[];
      const inactive: string[] = [];
      for (const { owner } of owners) {
        if (!this.ownerInactive(owner)) continue;
        const preDispatch = this.db.query("SELECT op_id FROM quota_operations WHERE owner=? AND state='reserved'").all(owner) as { op_id: string }[];
        for (const { op_id } of preDispatch) this.settleRows(op_id, null);
        this.db.query("UPDATE quota_operations SET state='recovered' WHERE owner=? AND state='reserved'").run(owner);
        this.db.query("UPDATE quota_operations SET state='ambiguous' WHERE owner=? AND state='dispatch_possible'").run(owner);
        inactive.push(owner);
      }
      return inactive;
    }).immediate();
    for (const owner of inactive) this.removeLease(owner);
  }

  private removeLease(owner: string): void {
    if (!this.path) return;
    // Another recovering process can still have a temporary open handle on Windows.
    try { rmSync(this.leasePath(owner), { force: true }); } catch { /* no effect on ledger */ }
  }

  static dayKey(now: number): string {
    const d = new Date(now);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }

  static weekKey(now: number): string {
    const d = new Date(now);
    const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const dayNr = (target.getUTCDay() + 6) % 7;
    target.setUTCDate(target.getUTCDate() - dayNr + 3);
    const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
    const week = 1 + Math.round((target.getTime() - firstThursday.getTime()) / (7 * 86400000));
    return `${target.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
  }

  get isEnabled(): boolean {
    return isQuotaEnabled();
  }

  private ensureWindow(window: string, day: string, cap: number): void {
    const row = this.db.query("SELECT 1 FROM quota_windows WHERE window=? AND day=?").get(window, day);
    if (!row) {
      this.db.query("INSERT INTO quota_windows (window, day, spent_microusd, reserved_microusd, cap_microusd) VALUES (?,?,0,0,?)").run(window, day, cap);
    } else {
      this.db.query("UPDATE quota_windows SET cap_microusd=? WHERE window=? AND day=?").run(cap, window, day);
    }
  }

  reserve(opId: string, _profile: string, microusd: number, limits: QuotaLimits, scoped: readonly { window: string; dailyCap: number; weeklyCap: number }[] = []): QuotaDecision {
    if (!isQuotaEnabled()) {
      return { allowed: true, status: "ok", reason: "quota_guard_disabled" };
    }
    if (limits.cooldownUntilMs != null && Date.now() < limits.cooldownUntilMs) {
      return { allowed: false, status: "blocked", reason: "cooldown_until" };
    }
    const now = Date.now();
    const dailyKey = QuotaGuard.dayKey(now);
    const weeklyKey = QuotaGuard.weekKey(now);
    const dc = limits.dailyCapMicrousd ?? 0;
    const wc = limits.weeklyCapMicrousd ?? 0;
    const db = this.db;

    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.operation(opId);
      if (existing) {
        db.exec("ROLLBACK");
        if (existing.owner === this.owner && existing.state === "reserved" && existing.microusd === microusd) {
          return { allowed: true, status: "ok", reservedMicrousd: microusd };
        }
        return { allowed: false, status: "blocked", reason: "quota_operation_conflict" };
      }
      this.ensureWindow("daily", dailyKey, dc);
      this.ensureWindow("weekly", weeklyKey, wc);
      for (const s of scoped) {
        this.ensureWindow(`${s.window}:daily`, dailyKey, s.dailyCap);
        this.ensureWindow(`${s.window}:weekly`, weeklyKey, s.weeklyCap);
      }
      const dr = db.query("SELECT spent_microusd AS s, reserved_microusd AS r FROM quota_windows WHERE window='daily' AND day=?").get(dailyKey) as {
        s: number;
        r: number;
      };
      const wr = db.query("SELECT spent_microusd AS s, reserved_microusd AS r FROM quota_windows WHERE window='weekly' AND day=?").get(weeklyKey) as {
        s: number;
        r: number;
      };

      if (dc <= 0 || wc <= 0 || dr.s + dr.r + microusd > dc || wr.s + wr.r + microusd > wc) {
        db.exec("ROLLBACK");
        return { allowed: false, status: "blocked", reason: "quota_guard_blocked" };
      }
      for (const s of scoped) {
        for (const [win, day, cap] of [[`${s.window}:daily`, dailyKey, s.dailyCap], [`${s.window}:weekly`, weeklyKey, s.weeklyCap]] as const) {
          const row = db.query("SELECT spent_microusd AS s, reserved_microusd AS r FROM quota_windows WHERE window=? AND day=?").get(win, day) as { s: number; r: number };
          if (cap <= 0 || row.s + row.r + microusd > cap) {
            db.exec("ROLLBACK");
            return { allowed: false, status: "blocked", reason: "quota_guard_blocked" };
          }
        }
      }

      this.beginLease();
      db.query("INSERT INTO quota_operations VALUES (?,?,'reserved',?,?)").run(opId, this.owner, microusd, now);
      db.query("UPDATE quota_windows SET reserved_microusd = reserved_microusd + ? WHERE window='daily' AND day=?").run(microusd, dailyKey);
      db.query("UPDATE quota_windows SET reserved_microusd = reserved_microusd + ? WHERE window='weekly' AND day=?").run(microusd, weeklyKey);
      db.query("INSERT INTO quota_reservations (op_id, window, day, microusd, created_at) VALUES (?,?,?,?,?)").run(opId, "daily", dailyKey, microusd, now);
      db.query("INSERT INTO quota_reservations (op_id, window, day, microusd, created_at) VALUES (?,?,?,?,?)").run(opId, "weekly", weeklyKey, microusd, now);
      for (const s of scoped) {
        db.query("UPDATE quota_windows SET reserved_microusd = reserved_microusd + ? WHERE window=? AND day=?").run(microusd, `${s.window}:daily`, dailyKey);
        db.query("UPDATE quota_windows SET reserved_microusd = reserved_microusd + ? WHERE window=? AND day=?").run(microusd, `${s.window}:weekly`, weeklyKey);
        db.query("INSERT INTO quota_reservations (op_id, window, day, microusd, created_at) VALUES (?,?,?,?,?)").run(opId, `${s.window}:daily`, dailyKey, microusd, now);
        db.query("INSERT INTO quota_reservations (op_id, window, day, microusd, created_at) VALUES (?,?,?,?,?)").run(opId, `${s.window}:weekly`, weeklyKey, microusd, now);
      }
      db.exec("COMMIT");

      const util = Math.max(
        dc > 0 ? ((dr.s + dr.r + microusd) / dc) * 100 : 0,
        wc > 0 ? ((wr.s + wr.r + microusd) / wc) * 100 : 0
      );
      const status: QuotaDecision["status"] = util >= 100 ? "blocked" : util >= 70 ? "saving" : "ok";
      return { allowed: true, status, reservedMicrousd: microusd };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  private operation(opId: string): Operation | null {
    return this.db.query("SELECT owner, state, microusd FROM quota_operations WHERE op_id=?").get(opId) as Operation | null;
  }

  markDispatchPossible(opId: string): void {
    const update = this.db.query("UPDATE quota_operations SET state='dispatch_possible' WHERE op_id=? AND owner=? AND state='reserved'").run(opId, this.owner);
    if (update.changes !== 1) throw new Error("Quota dispatch requires a live reservation");
  }

  private settleRows(opId: string, actualMicrousd: number | null): void {
    const rows = this.db.query("SELECT window, day, microusd FROM quota_reservations WHERE op_id=?").all(opId) as {
      window: string; day: string; microusd: number;
    }[];
    const update = this.db.query("UPDATE quota_windows SET reserved_microusd=reserved_microusd-?, spent_microusd=spent_microusd+? WHERE window=? AND day=?");
    for (const row of rows) update.run(row.microusd, actualMicrousd ?? 0, row.window, row.day);
    this.db.query("DELETE FROM quota_reservations WHERE op_id=?").run(opId);
  }

  private settle(opId: string, actualMicrousd: number | null): void {
    this.db.transaction(() => {
      const op = this.operation(opId);
      if (!op) return;
      if (op.owner !== this.owner && op.state !== "dispatch_possible") return;
      if (!["reserved", "dispatch_possible"].includes(op.state)) return;
      this.settleRows(opId, actualMicrousd);
      this.db.query("UPDATE quota_operations SET state=? WHERE op_id=?").run(actualMicrousd === null ? "released" : "consumed", opId);
    }).immediate();
  }

  release(opId: string): void { this.settle(opId, null); }
  consume(opId: string, actualMicrousd: number): void { this.settle(opId, actualMicrousd); }

  ambiguousReservations(): number {
    const row = this.db.query("SELECT COUNT(DISTINCT op_id) AS n FROM quota_operations WHERE state='ambiguous'").get() as { n: number };
    return row.n;
  }

  openReservations(): number {
    // Daily and weekly rows represent one logical reservation.
    const row = this.db.query("SELECT COUNT(DISTINCT op_id) AS n FROM quota_reservations").get() as { n: number };
    return row.n;
  }

  peek(_profile: string, limits?: QuotaLimits): QuotaSnapshot {
    const now = Date.now();
    const dailyRow = this.db
      .query("SELECT cap_microusd AS cap, spent_microusd AS spent, reserved_microusd AS reserved FROM quota_windows WHERE window='daily' AND day=?")
      .get(QuotaGuard.dayKey(now)) as { cap: number; spent: number; reserved: number } | null;
    const weeklyRow = this.db
      .query("SELECT cap_microusd AS cap, spent_microusd AS spent, reserved_microusd AS reserved FROM quota_windows WHERE window='weekly' AND day=?")
      .get(QuotaGuard.weekKey(now)) as { cap: number; spent: number; reserved: number } | null;
    return {
      dailyRemaining: dailyRow ? (limits?.dailyCapMicrousd ?? dailyRow.cap) - dailyRow.spent - dailyRow.reserved : limits?.dailyCapMicrousd ?? null,
      weeklyRemaining: weeklyRow ? (limits?.weeklyCapMicrousd ?? weeklyRow.cap) - weeklyRow.spent - weeklyRow.reserved : limits?.weeklyCapMicrousd ?? null,
      ratelimitRemaining: null,
      cooldownUntilMs: null,
    };
  }

  close(): void {
    try {
      if (this.lease) {
        this.lease.close();
        this.lease = undefined;
        localOwners.delete(this.leasePath(this.owner));
        this.reconcile();
        this.removeLease(this.owner);
      }
    } finally { this.db.close(); }
  }
}
