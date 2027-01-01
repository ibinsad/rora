/**
 * Persistent job store (Milestone C, Commit 7).
 *
 * SQLite (bun:sqlite) in WAL mode, used only by the external runner. Design
 * guarantees that the rest of the runner relies on:
 *
 *  - **Monotonic fencing token** per job, bumped on every acquisition. Every
 *    mutation is a transactional compare-and-set on `fencing_token`, so a stale
 *    lease holder can never transition state or spend budget.
 *  - **Integer micro-USD accounting**: `spent_microusd` + `reserved_microusd`
 *    never exceed `cap_microusd`. Reservations are recorded per `opId` and
 *    reconciled exactly once (a second reconciliation returns false).
 *  - **No open transaction across I/O**: every public method is synchronous and
 *    closes its transaction before returning; callers never hold a transaction
 *    while performing HTTP calls or spawning commands. `inTransaction` exposes
 *    the raw SQLite autocommit flag so tests can assert this.
 *  - **OS exclusive lock on the canonical root**, keyed on the root (not the DB
 *    path), so two different DBs pointing at the same root cannot both run.
 *  - **Windows-safe close**: prepared statements are finalized, the WAL is
 *    checkpointed, `close(true)` is forced, and stray -wal/-shm files are
 *    removed, so the DB directory is deletable after `close()`.
 */
import { Database, type Statement } from "bun:sqlite";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const JOB_STATES = [
  "INIT",
  "PLANNING",
  "EXECUTING",
  "VERIFYING",
  "REVIEWING",
  "READY_FOR_REVIEW",
  "REPAIRING",
  "ESCALATING",
  "WAITING_COOLDOWN",
  "BLOCKED",
  "BUDGET_EXHAUSTED",
  "TIMEOUT",
  "ABORTED",
] as const;

export type JobState = (typeof JOB_STATES)[number];

export const TERMINAL_STATES: readonly JobState[] = [
  "READY_FOR_REVIEW",
  "BLOCKED",
  "BUDGET_EXHAUSTED",
  "TIMEOUT",
  "ABORTED",
];

const TERMINAL_SQL = TERMINAL_STATES.map((s) => `'${s}'`).join(", ");

export interface JobStoreOptions {
  dbPath: string;
  /** Canonical root the job is authorized to write to; the OS lock is keyed here. */
  canonicalRoot: string;
  busyTimeoutMs?: number;
  /** Injectable clock (ms since epoch) for deterministic tests. */
  now?: () => number;
  /** Set false to skip the exclusive root lock (read-only inspection only). */
  lockRoot?: boolean;
}

export interface JobRow {
  job_id: string;
  contract_hash: string;
  state: JobState;
  fencing_token: number;
  lease_expires_at: number | null;
  spent_microusd: number;
  reserved_microusd: number;
  cap_microusd: number;
  abort_requested: number;
  created_at: number;
  updated_at: number;
}

export interface Accounting {
  spentMicrousd: number;
  reservedMicrousd: number;
  capMicrousd: number;
  abortRequested: boolean;
}

interface LockFileContent {
  pid: number;
  startedAt: number;
  dbPath: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but is owned by someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Exclusive lock file on the canonical root, shared between different DBs.
 * A stale lock whose owner pid is gone is reclaimed once.
 */
export class OsRootLock {
  readonly path: string;
  private held = false;
  private fd: number | null = null;

  constructor(canonicalRoot: string, private readonly dbPath: string) {
    this.path = join(resolve(canonicalRoot), ".rora", "runner.lock");
  }

  get isHeld(): boolean {
    return this.held;
  }

  acquire(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const payload: LockFileContent = { pid: process.pid, startedAt: Date.now(), dbPath: this.dbPath };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(this.path, "wx");
        writeFileSync(fd, JSON.stringify(payload));
        this.fd = fd;
        this.held = true;
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const owner = this.readOwner();
        if (owner && pidAlive(owner.pid)) {
          throw new Error(
            `canonical root already locked by pid ${owner.pid} (db: ${owner.dbPath})`
          );
        }
        // Stale lock (owner gone or unreadable): reclaim once.
        try {
          unlinkSync(this.path);
        } catch {
          /* another process won the race; the next attempt will report EEXIST */
        }
      }
    }
    throw new Error(`unable to acquire canonical root lock: ${this.path}`);
  }

  private readOwner(): LockFileContent | null {
    try {
      return JSON.parse(readFileSync(this.path, "utf8")) as LockFileContent;
    } catch {
      return null;
    }
  }

  release(): void {
    if (this.fd !== null) {
      try {
        closeSync(this.fd);
      } catch {
        /* already closed */
      }
      this.fd = null;
    }
    if (this.held) {
      this.held = false;
      try {
        unlinkSync(this.path);
      } catch {
        /* best effort */
      }
    }
  }
}

export class JobStore {
  private readonly db: Database;
  private readonly statements = new Map<string, Statement>();
  private readonly rootLock: OsRootLock | null;
  private readonly dbPath: string;
  private readonly now: () => number;
  private closed = false;

  constructor(opts: JobStoreOptions) {
    this.dbPath = opts.dbPath;
    this.now = opts.now ?? (() => Date.now());
    mkdirSync(dirname(opts.dbPath), { recursive: true });
    this.rootLock = opts.lockRoot === false ? null : new OsRootLock(opts.canonicalRoot, opts.dbPath);
    this.rootLock?.acquire();
    try {
      this.db = new Database(opts.dbPath, { create: true });
      this.db.exec(`PRAGMA journal_mode=WAL;`);
      this.db.exec(`PRAGMA busy_timeout=${opts.busyTimeoutMs ?? 5000};`);
      this.db.exec(`PRAGMA foreign_keys=ON;`);
      this.migrate();
    } catch (err) {
      this.rootLock?.release();
      throw err;
    }
  }

  /** Raw SQLite autocommit flag: false only while a transaction is open. */
  get inTransaction(): boolean {
    return (this.db as unknown as { inTransaction: boolean }).inTransaction;
  }

  get lockPath(): string | null {
    return this.rootLock?.path ?? null;
  }

  get isLockHeld(): boolean {
    return this.rootLock?.isHeld ?? false;
  }

  private prep(sql: string): Statement {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  /** Transactional, idempotent migrations keyed on SQLite `user_version`. */
  migrate(): void {
    const current = (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (current >= 1) return;
    const tx = this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS jobs (
          job_id            TEXT PRIMARY KEY,
          contract_hash     TEXT NOT NULL,
          state             TEXT NOT NULL,
          fencing_token     INTEGER NOT NULL DEFAULT 0,
          lease_expires_at  INTEGER,
          spent_microusd    INTEGER NOT NULL DEFAULT 0,
          reserved_microusd INTEGER NOT NULL DEFAULT 0,
          cap_microusd      INTEGER NOT NULL DEFAULT 0,
          abort_requested   INTEGER NOT NULL DEFAULT 0,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS transitions (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id        TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
          from_state    TEXT NOT NULL,
          to_state      TEXT NOT NULL,
          fencing_token INTEGER NOT NULL,
          at            INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS budget_ops (
          op_id            TEXT PRIMARY KEY,
          job_id           TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
          reserved_microusd INTEGER NOT NULL,
          actual_microusd  INTEGER,
          state            TEXT NOT NULL,
          created_at       INTEGER NOT NULL,
          updated_at       INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_transitions_job ON transitions(job_id);
        CREATE INDEX IF NOT EXISTS idx_budget_ops_job ON budget_ops(job_id);
      `);
      this.db.exec("PRAGMA user_version=1;");
    });
    tx();
  }

  registerJob(args: { jobId: string; contractHash: string; capMicrousd: number }): boolean {
    const ts = this.now();
    const run = this.db.prepare(
      `INSERT OR IGNORE INTO jobs (job_id, contract_hash, state, fencing_token, spent_microusd,
         reserved_microusd, cap_microusd, abort_requested, created_at, updated_at)
       VALUES (?, ?, 'INIT', 0, 0, 0, ?, 0, ?, ?)`
    );
    const res = run.run(args.jobId, args.contractHash, args.capMicrousd, ts, ts);
    return res.changes === 1;
  }

  getJob(jobId: string): JobRow | null {
    return (this.prep(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId) as JobRow | null) ?? null;
  }

  /** All jobs, oldest first (read-only inspection for `rora job list`). */
  listJobs(): JobRow[] {
    return this.prep(`SELECT * FROM jobs ORDER BY created_at, job_id`).all() as JobRow[];
  }

  /** Acquire the lease: bumps the fencing token (monotonic) and returns it. */
  acquire(jobId: string, contractHash: string, leaseMs: number): number | null {
    const tx = this.db.transaction(() => {
      const row = this.getJob(jobId);
      if (!row) return null;
      if (row.contract_hash !== contractHash) return null;
      if (TERMINAL_STATES.includes(row.state)) return null;
      const token = row.fencing_token + 1;
      const ts = this.now();
      const res = this.prep(
        `UPDATE jobs SET fencing_token = ?, lease_expires_at = ?, updated_at = ?
         WHERE job_id = ? AND fencing_token = ? AND state NOT IN (${TERMINAL_SQL})`
      ).run(token, ts + leaseMs, ts, jobId, row.fencing_token);
      return res.changes === 1 ? token : null;
    });
    return tx();
  }

  /** Renew the lease: CAS on the current fencing token. */
  renew(jobId: string, fencingToken: number, leaseMs: number): boolean {
    const ts = this.now();
    const res = this.prep(
      `UPDATE jobs SET lease_expires_at = ?, updated_at = ?
       WHERE job_id = ? AND fencing_token = ? AND state NOT IN (${TERMINAL_SQL})`
    ).run(ts + leaseMs, ts, jobId, fencingToken);
    return res.changes === 1;
  }

  /** State transition: CAS on fencing token, refused from terminal states. */
  transition(jobId: string, fencingToken: number, to: JobState): boolean {
    if (!JOB_STATES.includes(to)) throw new Error(`unknown job state: ${to}`);
    const tx = this.db.transaction(() => {
      const row = this.getJob(jobId);
      if (!row) return false;
      if (row.fencing_token !== fencingToken) return false;
      if (TERMINAL_STATES.includes(row.state)) return false;
      const ts = this.now();
      const res = this.prep(
        `UPDATE jobs SET state = ?, updated_at = ?
         WHERE job_id = ? AND fencing_token = ? AND state NOT IN (${TERMINAL_SQL})`
      ).run(to, ts, jobId, fencingToken);
      if (res.changes !== 1) return false;
      this.prep(
        `INSERT INTO transitions (job_id, from_state, to_state, fencing_token, at) VALUES (?, ?, ?, ?, ?)`
      ).run(jobId, row.state, to, fencingToken, ts);
      return true;
    });
    return tx();
  }

  /**
   * Reserve the upper bound of one operation's cost. Fails when the reservation
   * would exceed the cap, when the token is stale, when the job is aborted, or
   * when the opId was already reserved (no double reservation).
   */
  reserveBudget(
    jobId: string,
    fencingToken: number,
    opId: string,
    upperBoundMicrousd: number
  ): boolean {
    if (!Number.isInteger(upperBoundMicrousd) || upperBoundMicrousd < 0) {
      throw new Error(`upperBoundMicrousd must be a non-negative integer: ${upperBoundMicrousd}`);
    }
    try {
      const tx = this.db.transaction(() => {
        const ts = this.now();
        const res = this.prep(
          `UPDATE jobs
             SET reserved_microusd = reserved_microusd + ?, updated_at = ?
           WHERE job_id = ? AND fencing_token = ? AND abort_requested = 0
             AND state NOT IN (${TERMINAL_SQL})
             AND spent_microusd + reserved_microusd + ? <= cap_microusd`
        ).run(upperBoundMicrousd, ts, jobId, fencingToken, upperBoundMicrousd);
        if (res.changes !== 1) return false;
        // Duplicate opId throws -> the whole transaction (including the
        // reservation above) rolls back, so no double reservation survives.
        this.prep(
          `INSERT INTO budget_ops (op_id, job_id, reserved_microusd, state, created_at, updated_at)
           VALUES (?, ?, ?, 'reserved', ?, ?)`
        ).run(opId, jobId, upperBoundMicrousd, ts, ts);
        return true;
      });
      return tx();
    } catch {
      return false;
    }
  }

  /**
   * Reconcile one reserved operation with its observed cost. Returns false when
   * the opId is unknown or was already reconciled (never double-counted).
   */
  reconcileBudget(
    jobId: string,
    fencingToken: number,
    opId: string,
    actualMicrousd: number
  ): boolean {
    if (!Number.isInteger(actualMicrousd) || actualMicrousd < 0) {
      throw new Error(`actualMicrousd must be a non-negative integer: ${actualMicrousd}`);
    }
    try {
      const tx = this.db.transaction(() => {
        const op = this.prep(
          `SELECT op_id, reserved_microusd, state FROM budget_ops WHERE op_id = ? AND job_id = ?`
        ).get(opId, jobId) as { op_id: string; reserved_microusd: number; state: string } | null;
        if (!op || op.state !== "reserved") return false;
        const ts = this.now();
        const marked = this.prep(
          `UPDATE budget_ops SET state = 'reconciled', actual_microusd = ?, updated_at = ?
           WHERE op_id = ? AND state = 'reserved'`
        ).run(actualMicrousd, ts, opId);
        if (marked.changes !== 1) return false;
        const res = this.prep(
          `UPDATE jobs
             SET reserved_microusd = reserved_microusd - ?, spent_microusd = spent_microusd + ?, updated_at = ?
           WHERE job_id = ? AND fencing_token = ?`
        ).run(op.reserved_microusd, actualMicrousd, ts, jobId, fencingToken);
        if (res.changes !== 1) {
          // Stale token: throw so the opId marker rolls back too and the
          // reservation stays reconcilable by the current lease holder.
          throw new Error("stale fencing token");
        }
        return true;
      });
      return tx();
    } catch {
      return false;
    }
  }

  /** Flag the job for cooperative abort (also valid from terminal states). */
  requestAbort(jobId: string, fencingToken: number): boolean {
    const res = this.prep(
      `UPDATE jobs SET abort_requested = 1, updated_at = ? WHERE job_id = ? AND fencing_token = ?`
    ).run(this.now(), jobId, fencingToken);
    return res.changes === 1;
  }

  isAbortRequested(jobId: string): boolean {
    const row = this.getJob(jobId);
    return row ? row.abort_requested === 1 : false;
  }

  /** Reservations still unreconciled (post-crash recovery needs these). */
  listUncertainOps(jobId: string): Array<{ opId: string; reservedMicrousd: number }> {
    const rows = this.prep(
      `SELECT op_id, reserved_microusd FROM budget_ops WHERE job_id = ? AND state = 'reserved' ORDER BY created_at`
    ).all(jobId) as Array<{ op_id: string; reserved_microusd: number }>;
    return rows.map((r) => ({ opId: r.op_id, reservedMicrousd: r.reserved_microusd }));
  }

  /**
   * Reconcile reservations older than `maxAgeMs` that survived a crash and were
   * never reconciled.  Marks them as `released` in `budget_ops` and subtracts the
   * reserved amount back from the owning job, so a restart never freezes the
   * daily/weekly quota permanently.
   * Returns the list of released operations (opId + released micro‑usd).
   */
  cleanupStaleReservations(
    maxAgeMs: number = 24 * 60 * 60 * 1000
  ): Array<{ opId: string; reservedMicrousd: number }> {
    const nowMs = this.now();
    const released: Array<{ opId: string; reservedMicrousd: number }> = [];
    const tx = this.db.transaction(() => {
      const stale = this.prep(
        `SELECT op_id, reserved_microusd, job_id FROM budget_ops
         WHERE state = 'reserved' AND created_at < ?`
      ).all(nowMs - maxAgeMs) as Array<{
        op_id: string;
        reserved_microusd: number;
        job_id: string;
      }>;
      for (const row of stale) {
        this.prep(
          `UPDATE budget_ops SET state = 'released', updated_at = ? WHERE op_id = ? AND state = 'reserved'`
        ).run(nowMs, row.op_id);
        this.prep(
          `UPDATE jobs SET reserved_microusd = reserved_microusd - ?, updated_at = ? WHERE job_id = ? AND reserved_microusd >= ?`
        ).run(row.reserved_microusd, nowMs, row.job_id, row.reserved_microusd);
        released.push({ opId: row.op_id, reservedMicrousd: row.reserved_microusd });
      }
    });
    tx();
    return released;
  }

  getAccounting(jobId: string): Accounting | null {
    const row = this.getJob(jobId);
    if (!row) return null;
    return {
      spentMicrousd: row.spent_microusd,
      reservedMicrousd: row.reserved_microusd,
      capMicrousd: row.cap_microusd,
      abortRequested: row.abort_requested === 1,
    };
  }

  listTransitions(jobId: string): Array<{ from: string; to: string; token: number }> {
    const rows = this.prep(
      `SELECT from_state, to_state, fencing_token FROM transitions WHERE job_id = ? ORDER BY id`
    ).all(jobId) as Array<{ from_state: string; to_state: string; fencing_token: number }>;
    return rows.map((r) => ({ from: r.from_state, to: r.to_state, token: r.fencing_token }));
  }

  /**
   * Finalize statements, checkpoint the WAL, force-close and drop stray
   * -wal/-shm files, then release the root lock. Idempotent.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stmt of this.statements.values()) {
      try {
        stmt.finalize();
      } catch {
        /* already finalized */
      }
    }
    this.statements.clear();
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      /* best effort */
    }
    try {
      this.db.close(true);
    } catch {
      /* already closed */
    }
    for (const suffix of ["-wal", "-shm"]) {
      const p = `${this.dbPath}${suffix}`;
      if (existsSync(p)) {
        try {
          unlinkSync(p);
        } catch {
          /* best effort */
        }
      }
    }
    this.rootLock?.release();
  }
}
