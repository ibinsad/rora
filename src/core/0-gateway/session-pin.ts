/**
 * Session Pinning — TTL store that pins { model, target, promptVersion }
 * across turns of the same session (header X-Rora-Session-Id) to preserve prompt caching.
 */

export interface SessionPin {
  model: string;
  target: string;
  promptVersion: string;
}

interface PinRecord {
  pin: SessionPin;
  expiresAt: number;
}

export class SessionPinStore {
  private store = new Map<string, PinRecord>();

  constructor(readonly ttlMs: number = 1_800_000) {}

  get(sessionId: string): SessionPin | null {
    const rec = this.store.get(sessionId);
    if (!rec) return null;
    if (rec.expiresAt <= Date.now()) {
      this.store.delete(sessionId);
      return null;
    }
    return rec.pin;
  }

  set(sessionId: string, pin: SessionPin): void {
    this.store.set(sessionId, { pin, expiresAt: Date.now() + this.ttlMs });
  }

  clear(): void {
    this.store.clear();
  }
}