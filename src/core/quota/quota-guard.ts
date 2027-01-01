import { Database } from "bun:sqlite";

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
  private db: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA busy_timeout=3000");
    this.db.exec("PRAGMA journal_mode=WAL");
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

  private ensureWindow(win: "daily" | "weekly", day: string, cap: number): void {
    const row = this.db.query("SELECT 1 FROM quota_windows WHERE window=? AND day=?").get(win, day);
    if (!row) {
      this.db.query("INSERT INTO quota_windows (window, day, spent_microusd, reserved_microusd, cap_microusd) VALUES (?,?,0,0,?)").run(win, day, cap);
    } else {
      this.db.query("UPDATE quota_windows SET cap_microusd=? WHERE window=? AND day=?").run(cap, win, day);
    }
  }

  reserve(opId: string, _profile: string, microusd: number, limits: QuotaLimits): QuotaDecision {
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

    const existing = db.query("SELECT microusd FROM quota_reservations WHERE op_id=? AND window='daily'").get(opId) as
      | { microusd: number }
      | null;
    if (existing) {
      return { allowed: true, status: "ok", reservedMicrousd: existing.microusd };
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      this.ensureWindow("daily", dailyKey, dc);
      this.ensureWindow("weekly", weeklyKey, wc);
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

      db.query("UPDATE quota_windows SET reserved_microusd = reserved_microusd + ? WHERE window='daily' AND day=?").run(microusd, dailyKey);
      db.query("UPDATE quota_windows SET reserved_microusd = reserved_microusd + ? WHERE window='weekly' AND day=?").run(microusd, weeklyKey);
      db.query("INSERT INTO quota_reservations (op_id, window, day, microusd, created_at) VALUES (?,?,?,?,?)").run(opId, "daily", dailyKey, microusd, now);
      db.query("INSERT INTO quota_reservations (op_id, window, day, microusd, created_at) VALUES (?,?,?,?,?)").run(opId, "weekly", weeklyKey, microusd, now);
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

  release(opId: string): void {
    if (!isQuotaEnabled()) return;
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const rows = db.query("SELECT window, day, microusd FROM quota_reservations WHERE op_id=?").all(opId) as {
        window: string;
        day: string;
        microusd: number;
      }[];
      for (const row of rows) {
        db.query("UPDATE quota_windows SET reserved_microusd = reserved_microusd - ? WHERE window=? AND day=?").run(row.microusd, row.window, row.day);
      }
      db.query("DELETE FROM quota_reservations WHERE op_id=?").run(opId);
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  consume(opId: string, actualMicrousd: number): void {
    if (!isQuotaEnabled()) return;
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const rows = db.query("SELECT window, day, microusd FROM quota_reservations WHERE op_id=?").all(opId) as {
        window: string;
        day: string;
        microusd: number;
      }[];
      if (rows.length === 0) {
        db.exec("ROLLBACK");
        throw new Error(`No reservation found for opId ${opId}`);
      }
      for (const row of rows) {
        db.query("UPDATE quota_windows SET reserved_microusd = reserved_microusd - ? WHERE window=? AND day=?").run(row.microusd, row.window, row.day);
        db.query("UPDATE quota_windows SET spent_microusd = spent_microusd + ? WHERE window=? AND day=?").run(actualMicrousd, row.window, row.day);
      }
      db.query("DELETE FROM quota_reservations WHERE op_id=?").run(opId);
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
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
    this.db.close();
  }
}
