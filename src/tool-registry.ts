interface Entry { model: string; expires: number }

export class ToolRegistry {
  private entries = new Map<string, Entry>();
  constructor(private cap = 4096, private ttl = 600_000, private clock = () => performance.now()) {
    if (!Number.isSafeInteger(cap) || cap < 1 || !Number.isFinite(ttl) || ttl <= 0) throw new RangeError("invalid registry bounds");
  }

  get(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    if (entry.expires <= this.clock()) return;
    this.entries.set(id, entry);
    return entry;
  }

  publish(ids: string[], model: string) {
    if (!ids.length) return;
    const now = this.clock();
    if (ids.length > this.cap || new Set(ids).size !== ids.length || ids.some(id =>
      typeof id !== "string" || !id.trim() || id.length > 512 || (this.entries.get(id)?.expires ?? -Infinity) > now
    )) throw new Error("invalid_tool_call_id");
    for (const [id, entry] of this.entries) if (entry.expires <= now) this.entries.delete(id);
    for (const id of ids) {
      if (this.entries.size >= this.cap) this.entries.delete(this.entries.keys().next().value!);
      this.entries.set(id, { model, expires: now + this.ttl });
    }
  }
}

export function completionIds(response: {choices?: {message?: {tool_calls?: unknown}}[]}) {
  return (response.choices ?? []).flatMap(({message}) => {
    const calls = message?.tool_calls;
    return Array.isArray(calls) ? calls.map((call: {id: string}) => call.id) : [];
  });
}

interface DeltaEvent {
  choices?: { index?: number; delta?: { tool_calls?: { index: number; id?: string }[] } }[];
}

// Observe a bounded event at a time; original bytes remain on the pull path.
export class ToolEvents {
  private decoder = new TextDecoder("utf-8", { fatal: true });
  private pending = "";
  private slots = new Map<string, string>();
  private done = false;

  feed(bytes: Uint8Array) {
    this.pending += this.decoder.decode(bytes, {stream:true});
    const events = this.pending.split(/\r?\n\r?\n/);
    this.pending = events.pop()!;
    if (this.pending.length > 262144) throw new Error("frame_limit");
    for (const event of events) {
      if (event.length > 262144) throw new Error("frame_limit");
      const data = event.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n").trim();
      if (!data) continue;
      if (this.done) throw new Error("late_event");
      if (data === "[DONE]") {
        const ids = new Set(this.slots.values());
        if (ids.has("") || ids.size !== this.slots.size) throw new Error("invalid_tool_call_id");
        this.done = true;
        continue;
      }
      if (!data.startsWith("{")) continue;
      const parsed: DeltaEvent = JSON.parse(data);
      for (const choice of parsed.choices ?? []) {
        for (const call of choice.delta?.tool_calls ?? []) {
          const i = choice.index ?? 0;
          if (!Number.isSafeInteger(i) || i < 0 || !Number.isSafeInteger(call.index) || call.index < 0) throw new Error("invalid_index");
          const key = `${i}:${call.index}`;
          const id = (this.slots.get(key) ?? "") + (call.id ?? "");
          if (call.id !== undefined && (typeof call.id !== "string" || !call.id.trim())) throw new Error("empty_id");
          if (id.length > 512) throw new Error("id_limit");
          this.slots.set(key, id);
          if (this.slots.size > 256) throw new Error("slot_limit");
        }
      }
    }
  }

  finish() {
    this.decoder.decode();
    if (this.pending.trim() || (this.slots.size && !this.done)) throw new Error("truncated_stream");
    return [...this.slots.values()];
  }
}
