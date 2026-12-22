import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type HitlStatus = "pending" | "approved" | "rejected" | "auto_resolved";

export interface HitlSession {
  id: string;
  request_id: string;
  prompt: string;
  reason: string;
  risk_level: "low" | "medium" | "high";
  status: HitlStatus;
  resolution?: string;
  resolved_by?: string;
  created_at: string;
  updated_at: string;
}

export interface HitlSessionStore {
  create(session: Omit<HitlSession, "id" | "created_at" | "updated_at" | "status"> & { status?: HitlStatus }): HitlSession;
  get(id: string): HitlSession | null;
  list(filter?: { status?: HitlStatus }): HitlSession[];
  resolve(id: string, patch: { status: HitlStatus; resolution?: string; resolved_by?: string }): HitlSession | null;
}

export class InMemoryHitlStore implements HitlSessionStore {
  private sessions = new Map<string, HitlSession>();
  private seq = 0;

  create(input: Omit<HitlSession, "id" | "created_at" | "updated_at" | "status"> & { status?: HitlStatus }): HitlSession {
    const now = new Date().toISOString();
    const session: HitlSession = {
      ...input,
      id: `hitl-${++this.seq}`,
      status: input.status ?? "pending",
      created_at: now,
      updated_at: now,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  get(id: string): HitlSession | null {
    return this.sessions.get(id) ?? null;
  }

  list(filter?: { status?: HitlStatus }): HitlSession[] {
    const all = [...this.sessions.values()];
    return filter?.status ? all.filter((s) => s.status === filter.status) : all;
  }

  resolve(id: string, patch: { status: HitlStatus; resolution?: string; resolved_by?: string }): HitlSession | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    const updated: HitlSession = { ...s, ...patch, updated_at: new Date().toISOString() };
    this.sessions.set(id, updated);
    return updated;
  }
}

export class FileHitlStore implements HitlSessionStore {
  constructor(private readonly path: string = join(process.cwd(), "data", "hitl-sessions.json")) {}

  private load(): Map<string, HitlSession> {
    if (!existsSync(this.path)) return new Map();
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf-8")) as HitlSession[];
      return new Map(raw.map((s) => [s.id, s]));
    } catch {
      return new Map();
    }
  }

  private save(sessions: Map<string, HitlSession>): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify([...sessions.values()], null, 2), "utf-8");
  }

  create(input: Omit<HitlSession, "id" | "created_at" | "updated_at" | "status"> & { status?: HitlStatus }): HitlSession {
    const sessions = this.load();
    const now = new Date().toISOString();
    const id = `hitl-${sessions.size + 1}-${Date.now()}`;
    const session: HitlSession = { ...input, id, status: input.status ?? "pending", created_at: now, updated_at: now };
    sessions.set(id, session);
    this.save(sessions);
    return session;
  }

  get(id: string): HitlSession | null {
    return this.load().get(id) ?? null;
  }

  list(filter?: { status?: HitlStatus }): HitlSession[] {
    const all = [...this.load().values()];
    return filter?.status ? all.filter((s) => s.status === filter.status) : all;
  }

  resolve(id: string, patch: { status: HitlStatus; resolution?: string; resolved_by?: string }): HitlSession | null {
    const sessions = this.load();
    const s = sessions.get(id);
    if (!s) return null;
    const updated: HitlSession = { ...s, ...patch, updated_at: new Date().toISOString() };
    sessions.set(id, updated);
    this.save(sessions);
    return updated;
  }
}