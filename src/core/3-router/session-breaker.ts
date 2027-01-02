// #2 Per-session circuit breaker for degenerate agent loops. In-memory; only SHA-256
// digests and timestamps are retained, never session ids or message content.
import { createHash } from "node:crypto";

export interface SessionBreakerConfig { threshold: number; window_ms: number }

interface Message { role: string; content?: unknown; tool_calls?: unknown }

const MAX_PERIOD = 4;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

/**
 * Occurrence ids of the tool cycles that end the transcript in a repeating
 * pattern. A cycle is one assistant tool-call turn plus its results; a user or
 * plain assistant turn is progress and starts over. Ids differ between a new
 * repetition and a resent one, so client retries never add evidence.
 */
export function trailingLoop(messages: readonly Message[]): string[] {
  const cycles: { signature: string; id: string }[] = [];
  let open: { calls: unknown[]; ids: unknown[]; results: unknown[] } | null = null;
  let ordinal = 0;
  const close = () => {
    if (open && open.results.length > 0) {
      cycles.push({ signature: digest([open.calls, open.results]), id: digest([ordinal++, open.ids]) });
    }
    open = null;
  };
  for (const message of messages) {
    if (message.role === "tool") { open?.results.push(message.content ?? null); continue; }
    close();
    if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const calls = message.tool_calls as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[];
      open = { calls: calls.map(c => [c?.function?.name, c?.function?.arguments]), ids: calls.map(c => c?.id), results: [] };
    } else if (message.role !== "system") cycles.length = 0;
  }
  close();
  let best: string[] = [];
  let bestRepeats = 1;
  const n = cycles.length;
  for (let period = 1; period <= MAX_PERIOD && period * 2 <= n; period++) {
    let matched = period;
    while (matched < n && cycles[n - 1 - matched]!.signature === cycles[n - 1 - matched + period]!.signature) matched++;
    const repeats = Math.floor(matched / period);
    if (repeats > bestRepeats) {
      bestRepeats = repeats;
      // One id per repetition: the last cycle of each block.
      best = Array.from({ length: repeats }, (_, i) => cycles[n - 1 - i * period]!.id);
    }
  }
  return best;
}

interface Session { openUntil: number; seen: Map<string, number> }

export class SessionBreaker {
  private sessions = new Map<string, Session>();
  private trips = 0;
  private rejected = 0;

  constructor(private maxSessions = 1000) {}

  /** Milliseconds the session must stay blocked; 0 lets the request through. */
  check(sessionKey: string, messages: readonly Message[], config: SessionBreakerConfig, now = performance.now()): number {
    const key = digest(sessionKey);
    let session = this.sessions.get(key);
    if (session && session.openUntil > now) {
      this.rejected++;
      return session.openUntil - now;
    }
    const loop = trailingLoop(messages);
    if (loop.length < 2) return 0;
    session ??= { openUntil: 0, seen: new Map() };
    // Re-insert for least-recently-used eviction.
    this.sessions.delete(key);
    this.sessions.set(key, session);
    if (this.sessions.size > this.maxSessions) this.sessions.delete(this.sessions.keys().next().value!);
    let recent = 0;
    for (const id of loop) {
      let at = session.seen.get(id);
      if (at === undefined) session.seen.set(id, at = now);
      if (now - at < config.window_ms) recent++;
    }
    while (session.seen.size > 256) session.seen.delete(session.seen.keys().next().value!);
    if (recent < config.threshold) return 0;
    session.openUntil = now + config.window_ms;
    this.trips++;
    this.rejected++;
    return config.window_ms;
  }

  clear(): void { this.sessions.clear(); }

  size(): number { return this.sessions.size; }

  snapshot(now = performance.now()) {
    let open = 0;
    for (const session of this.sessions.values()) if (session.openUntil > now) open++;
    return { open, trips: this.trips, rejected: this.rejected };
  }
}
