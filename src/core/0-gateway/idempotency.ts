interface Entry {
  body: unknown;
  expires_at: number;
}

export class IdempotencyCache {
  private entries = new Map<string, Entry>();

  constructor(private readonly ttlMs = 300_000, private readonly maxEntries = 1000) {}

  get(key: string): unknown | null {
    const e = this.entries.get(key);
    if (!e) return null;
    if (Date.now() > e.expires_at) {
      this.entries.delete(key);
      return null;
    }
    return e.body;
  }

  set(key: string, body: unknown): void {
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { body, expires_at: Date.now() + this.ttlMs });
  }
}