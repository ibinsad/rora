import { canonicalCacheKey } from "./cache/canonicalKey";

interface ChatMessage { role: string; tool_calls?: unknown; tool_call_id?: unknown }

type Outcome = "resolved" | "ambiguous" | "retry";
interface Entry {
  model: string;
  expires: number;
  origin?: string;
  context?: string;
  result?: string;
  phase?: Outcome | "pending";
}
function digest(payload: object) {
  return canonicalCacheKey({effectiveProvider:"receipt",effectiveModel:"",privacyMode:""}, payload);
}

export class ToolRegistry {
  private entries = new Map<string, Entry>();
  constructor(private cap = 4096, private ttl = 600_000, private clock = () => performance.now()) {
    if (!Number.isSafeInteger(cap) || cap < 1 || !Number.isFinite(ttl) || ttl <= 0) throw new RangeError("invalid registry bounds");
  }

  get(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    if (entry.phase !== "pending" && entry.expires <= this.clock()) return;
    this.entries.set(id, entry);
    return entry;
  }

  publish(ids: string[], model: string, messages?: ChatMessage[]) {
    if (!ids.length) return;
    const now = this.clock();
    if (ids.length > this.cap || new Set(ids).size !== ids.length || ids.some(id =>
      typeof id !== "string" || !id.trim() || id.length > 512 || this.entries.get(id)?.phase === "pending" || (this.entries.get(id)?.expires ?? -Infinity) > now
    )) throw new Error("invalid_tool_call_id");
    const origin = messages && digest(messages);
    const victims: string[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.phase === "pending") continue;
      if (entry.expires <= now) this.entries.delete(id);
      else if (victims.length < ids.length) victims.push(id);
    }
    const needed = this.entries.size + ids.length - this.cap;
    if (needed > victims.length) throw new Error("registry_busy");
    for (let i = 0; i < needed; i++) this.entries.delete(victims[i]!);
    for (const id of ids) this.entries.set(id, { model, expires: now + this.ttl, origin });
  }

  reserve(messages: ChatMessage[], model: string) {
    const pending: {entry: Entry; context: string; result: string}[] = [];
    const seen = new Set<string>();
    let warning = "", tracked = false;
    const declared = messages.some(m => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length);
    let source = -1;
    for (const [i, message] of messages.entries()) {
      if (message.role !== "tool") {
        source = message.role === "assistant" ? i : -1;
        continue;
      }
      const id = typeof message.tool_call_id === "string" ? message.tool_call_id : "";
      const entry = this.get(id);
      const calls = messages[source]?.tool_calls;
      const matches = Array.isArray(calls) && calls.some(call => call?.id === id && id);
      if (!entry) {
        if (!declared) continue; // Legacy isolated results.
        if (!matches) return {error:"tool_call_id_mismatch"};
        warning = "tool_call_untracked_fail_open";
        continue;
      }
      tracked = true;
      if (entry.model !== model) return {error:"tool_call_model_mismatch"};
      if (!matches || seen.has(id) || entry.phase === "pending" || entry.phase === "ambiguous" ||
          (entry.origin && entry.origin !== digest(messages.slice(0, source)))) return {error:"tool_call_replay"};
      seen.add(id);
      const context = digest(messages.slice(0, source + 1)), result = digest(message);
      if (entry.context && (context !== entry.context || result !== entry.result)) return {error:"tool_call_replay"};
      if (entry.phase === "resolved") {
        const reply = messages.findIndex((m, j) => j > i && m.role !== "tool");
        if (messages[reply]?.role !== "assistant" || !messages.slice(reply + 1).some(m =>
          m.role === "user" || m.role === "tool")) return {error:"tool_call_replay"};
      } else pending.push({entry, context, result});
    }
    // Validate the entire batch before making any reservation visible.
    for (const {entry, context, result} of pending) Object.assign(entry, {context, result, phase:"pending"});
    let settled = false;
    return {tracked, warning, finish: (outcome: Outcome) => {
      if (settled) return;
      settled = true;
      for (const {entry} of pending) {
        entry.phase = outcome;
        entry.expires = this.clock() + this.ttl;
      }
    }};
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
