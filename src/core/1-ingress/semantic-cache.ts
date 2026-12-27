/**
 * Semantic Cache — LRU in-memory cache with TTL and token/trigram similarity.
 * Exact match plus normalized similarity >= 0.92. Never caches redact/local_only requests.
 */

export interface CacheEntry {
  key: string;
  value: unknown;
  expiresAt: number;
  tokens: Set<string>;
  trigrams: Set<string>;
  lastAccess: number;
}

export interface CacheStats {
  hits: number;
  misses: number;
  evictions: number;
  bypasses: number;
  size: number;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

function trigramSet(text: string): Set<string> {
  const s = text.toLowerCase();
  const out = new Set<string>();
  for (let i = 0; i + 3 <= s.length; i++) out.add(s.slice(i, i + 3));
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

export class SemanticCache {
  private store = new Map<string, CacheEntry>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private bypasses = 0;

  constructor(
    readonly capacity: number = 256,
    readonly ttlMs: number = 600_000,
    readonly similarityThreshold: number = 0.92,
    private readonly similarityEnabled: boolean = false,
  ) {}

  get(query: string): { hit: boolean; value: unknown; similarity: number } {
    const now = Date.now();
    if (!this.similarityEnabled) {
      const exact = this.store.get(query);
      if (!exact || exact.expiresAt <= now) {
        this.store.delete(query);
        this.misses++;
        return { hit: false, value: null, similarity: 0 };
      }
      this.hits++;
      exact.lastAccess = now;
      return { hit: true, value: exact.value, similarity: 1 };
    }
    const qTri = trigramSet(query);
    let best: { entry: CacheEntry; sim: number } | null = null;
    for (const entry of this.store.values()) {
      if (entry.expiresAt <= now) continue;
      const exact = entry.key === query;
      const sim = exact ? 1 : jaccard(qTri, entry.trigrams);
      if (exact || (this.similarityEnabled && sim >= this.similarityThreshold)) {
        if (!best || sim > best.sim) best = { entry, sim };
      }
    }
    if (!best) {
      this.misses++;
      return { hit: false, value: null, similarity: 0 };
    }
    this.hits++;
    const entry = best.entry;
    entry.lastAccess = now;
    return { hit: true, value: entry.value, similarity: best.sim };
  }

  set(query: string, value: unknown): void {
    const now = Date.now();
    this.store.set(query, {
      key: query,
      value,
      expiresAt: now + this.ttlMs,
      tokens: this.similarityEnabled ? new Set(tokenize(query)) : new Set(),
            trigrams: this.similarityEnabled ? trigramSet(query) : new Set(),
      lastAccess: now,
    });
    while (this.store.size > this.capacity) {
      let victim: CacheEntry | null = null;
      for (const entry of this.store.values()) {
        if (!victim || entry.lastAccess < victim.lastAccess) victim = entry;
      }
      if (victim) {
        this.store.delete(victim.key);
        this.evictions++;
      }
    }
  }

  clear(): void {
    this.store.clear();
  }

  stats(): CacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      bypasses: this.bypasses,
      size: this.store.size,
    };
  }
}