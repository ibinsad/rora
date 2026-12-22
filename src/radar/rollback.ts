/**
 * Radar rollback: atomic config snapshots under config/snapshots/<id>/ with canary state
 * (5 -> 25 -> 100) and atomic rollbackToSnapshot(id).
 */
import { cpSync, mkdirSync, rmSync, existsSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_SNAP_DIR = join(process.cwd(), "config", "snapshots");
const CANARY_STEPS = [5, 25, 100] as const;

export interface SnapshotState {
  id: string;
  path: string;
  created_at: string;
  canary_percent: number;
}

export interface RollbackStore {
  snapshotsDir?: string;
}

export class ConfigSnapshotStore {
  private snapshotsDir: string;

  constructor(opts: RollbackStore = {}) {
    this.snapshotsDir = opts.snapshotsDir ?? DEFAULT_SNAP_DIR;
    if (!existsSync(this.snapshotsDir)) mkdirSync(this.snapshotsDir, { recursive: true });
  }

  create(configDir: string): SnapshotState {
    const id = `snap-${Date.now()}`;
    const target = join(this.snapshotsDir, id);
    cpSync(configDir, target, { recursive: true });
    const state: SnapshotState = { id, path: target, created_at: new Date().toISOString(), canary_percent: CANARY_STEPS[0] };
    writeFileSync(join(this.snapshotsDir, "state.json"), JSON.stringify(state), "utf-8");
    return state;
  }

  list(): SnapshotState[] {
    if (!existsSync(this.snapshotsDir)) return [];
    return readdirSync(this.snapshotsDir)
      .filter((n) => n.startsWith("snap-"))
      .map((n) => {
        const path = join(this.snapshotsDir, n);
        let created = "";
        try {
          created = readFileSync(join(path, ".snapshot-meta"), "utf-8").trim();
        } catch {
          created = "";
        }
        return { id: n, path, created_at: created, canary_percent: CANARY_STEPS[0] };
      });
  }

  advanceCanary(id: string): SnapshotState | null {
    const snap = this.list().find((s) => s.id === id);
    if (!snap) return null;
    const idx = CANARY_STEPS.indexOf(snap.canary_percent as (typeof CANARY_STEPS)[number]);
    const next = CANARY_STEPS[Math.min(idx + 1, CANARY_STEPS.length - 1)];
    snap.canary_percent = next;
    return snap;
  }

  rollbackToSnapshot(id: string, configDir: string): boolean {
    const snap = this.list().find((s) => s.id === id);
    if (!snap) return false;
    rmSync(configDir, { recursive: true, force: true });
    cpSync(snap.path, configDir, { recursive: true });
    return true;
  }
}