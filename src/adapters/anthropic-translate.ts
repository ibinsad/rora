/** Pure Anthropic <-> OpenAI translation helpers. Zero external dependencies. */
import { sseFrames, TRANSLATED_DONE } from "./sse-frames";

function safeJsonParse(raw: unknown, fallback: unknown): unknown {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** Map Anthropic thinking budget_tokens to a reasoning effort label.
 * Never fabricates a signature: only an explicit enabled switch plus an effort
 * derived from the declared budget. */
function thinkingToReasoning(thinking: unknown): { reasoning_effort?: string } {
  if (thinking && typeof thinking === "object") {
    const t = thinking as { type?: unknown; budget_tokens?: unknown };
    if (t.type === "enabled" && typeof t.budget_tokens === "number" && t.budget_tokens > 0) {
      const effort = t.budget_tokens >= 8192 ? "high" : t.budget_tokens >= 4096 ? "medium" : "low";
      return { reasoning_effort: effort };
    }
  }
  return {};
}

export function anthropicToOpenAiRequest(body: Record<string, unknown>): Record<string, unknown> {
  const model = typeof body.model === "string" && body.model ? body.model : "rora-auto";
  const messages: Record<string, unknown>[] = [];
  const system = body.system;
  if (typeof system === "string" && system) {
    messages.push({ role: "system", content: system });
  } else if (Array.isArray(system)) {
    const text = system
      .filter((b) => b && typeof b === "object" && (b as { type?: unknown }).type === "text")
      .map((b) => (b as { text?: unknown }).text)
      .filter((t) => typeof t === "string" && t)
      .join("\n");
    if (text) messages.push({ role: "system", content: text });
  }
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  for (const m of rawMessages) {
    if (!m || typeof m !== "object") continue;
    const msg = m as { role?: unknown; content?: unknown };
    const role = typeof msg.role === "string" ? msg.role : "user";
    const content = msg.content;
    if (typeof content === "string") {
      messages.push({ role, content });
      continue;
    }
    if (Array.isArray(content)) {
      let text = "";
      const toolCalls: unknown[] = [];
      for (const b of content) {
        if (!b || typeof b !== "object") continue;
        const block = b as { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; content?: unknown };
        if (block.type === "text") {
          text += typeof block.text === "string" ? block.text : "";
        } else if (block.type === "tool_use") {
          toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
        } else if (block.type === "tool_result") {
          messages.push({ role: "tool", tool_call_id: block.tool_use_id, content: typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "") });
        }
      }
      const entry: Record<string, unknown> = { role };
      if (toolCalls.length > 0) {
        entry.tool_calls = toolCalls;
        entry.content = text || null;
        messages.push(entry);
      } else if (text) {
        entry.content = text;
        messages.push(entry);
      }
      continue;
    }
    messages.push({ role, content: null });
  }
  const out: Record<string, unknown> = { model, messages };
  if (typeof body.max_tokens === "number") out.max_tokens = body.max_tokens;
  if (typeof body.temperature === "number") out.temperature = body.temperature;
  if (typeof body.top_p === "number") out.top_p = body.top_p;
  if (typeof body.stream === "boolean") out.stream = body.stream;
  // v0.6.2 Task 2: preserve the local_only privacy flag through the
  // /v1/messages -> /v1/chat/completions delegation (never dropped).
  if (body.local_only === true) out.local_only = true;
  if (Array.isArray(body.stop_sequences)) out.stop = body.stop_sequences;
  const tools = body.tools;
  if (Array.isArray(tools) && tools.length > 0) {
    out.tools = tools.map((t) => {
      const tt = (t ?? {}) as { name?: unknown; description?: unknown; input_schema?: unknown };
      return { type: "function", function: { name: tt.name, description: tt.description, parameters: tt.input_schema ?? { type: "object", properties: {} } } };
    });
  }
  const tc = body.tool_choice;
  if (tc && typeof tc === "object") {
    const t = tc as { type?: unknown; name?: unknown };
    if (t.type === "auto") out.tool_choice = "auto";
    else if (t.type === "any") out.tool_choice = "required";
    else if (t.type === "tool" && typeof t.name === "string") out.tool_choice = { type: "function", function: { name: t.name } };
  }
  // Commit 11b: thinking <-> reasoning mapping, never fabricated.
  Object.assign(out, thinkingToReasoning(body.thinking));
  return out;
}

export function openAiToAnthropicResponse(oai: Record<string, unknown>, requestedModel: string): Record<string, unknown> {
  const choices = Array.isArray(oai.choices) ? oai.choices : [];
  const choice = (choices[0] ?? {}) as { message?: unknown; finish_reason?: unknown };
  const msg = (choice.message ?? {}) as { content?: unknown; tool_calls?: unknown; reasoning_content?: unknown };
  const content: unknown[] = [];
  // Commit 11b: reasoning_content -> thinking block (no opaque/fabricated signature).
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content.length > 0) {
    content.push({ type: "thinking", thinking: msg.reasoning_content });
  }
  if (typeof msg.content === "string" && msg.content.length > 0) content.push({ type: "text", text: msg.content });
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      const t = (tc ?? {}) as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
      content.push({ type: "tool_use", id: t.id || "toolu_1", name: t.function?.name || "", input: safeJsonParse(t.function?.arguments, {}) });
    }
  }
  const finish = choice.finish_reason;
  const stop_reason = finish === "tool_calls" ? "tool_use" : finish === "length" ? "max_tokens" : "end_turn";
  const out: Record<string, unknown> = {
    id: String(oai.id || "msg_" + Date.now()),
    type: "message",
    role: "assistant",
    model: String(oai.model || requestedModel),
    content,
    stop_reason,
    stop_sequence: null,
  };
  // Commit 11b: usage propagated only when upstream provided it (no fabricated zeros).
  // Real shapes vary: top-level `usage` (OpenAI) or per-choice `usage` (openai-compat backends).
  const choiceUsage = Array.isArray(oai.choices) ? (oai.choices[0] as { usage?: unknown } | undefined)?.usage : undefined;
  const usage = (oai.usage ?? choiceUsage ?? {}) as { prompt_tokens?: unknown; completion_tokens?: unknown };
  if (typeof usage.prompt_tokens === "number" || typeof usage.completion_tokens === "number") {
    out.usage = { input_tokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0, output_tokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0 };
  }
  return out;
}

export function openAiSseToAnthropicSse(openAiStream: ReadableStream<Uint8Array>, requestedModel: string, maxBytes?: number): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let started = false;
  let finished = false;
  let upstreamUsage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  let stopReason = "end_turn";
  // Commit 11b: sequential content blocks (text / thinking / tool_use); parallel
  // tool calls get distinct indices, no interleaved open blocks.
  let openKind: "text" | "thinking" | "tool" | null = null;
  let openIndex = -1;
  let blockSeq = 0;
  const toolIndexById = new Map<string, number>();
  // C3a: tool_call fragments arrive split across chunks (name split, id only on
  // the first chunk, arguments split without id). Accumulate per stream index.
  interface ToolAcc { id?: string; name: string; args: string; started: boolean; blockIndex: number }
  const toolAccByIndex = new Map<number | string, ToolAcc>();
  let lastToolIndex = -1;
  const out: Uint8Array[] = [];
  const emit = (name: string, data: unknown) => {
    out.push(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
  };
  const startMessage = () => {
    if (started) return;
    started = true;
    emit("message_start", { type: "message_start", message: { id: "msg_" + Date.now(), type: "message", role: "assistant", model: requestedModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
    // Claude Code style streams carry a protocol ping right after message_start.
    emit("ping", { type: "ping" });
  };
  const closeBlock = () => {
    if (openKind === null) return;
    emit("content_block_stop", { type: "content_block_stop", index: openIndex });
    openKind = null;
  };
  const openBlock = (kind: "text" | "thinking" | "tool", id?: string, name?: string) => {
    // Parallel tool calls with distinct ids must open separate blocks.
    const isNewTool = kind === "tool" && id !== undefined && !toolIndexById.has(id);
    if (openKind === kind && !isNewTool) return;
    closeBlock();
    openKind = kind;
    openIndex = blockSeq++;
    if (kind === "text") emit("content_block_start", { type: "content_block_start", index: openIndex, content_block: { type: "text", text: "" } });
    else if (kind === "thinking") emit("content_block_start", { type: "content_block_start", index: openIndex, content_block: { type: "thinking", thinking: "" } });
    else emit("content_block_start", { type: "content_block_start", index: openIndex, content_block: { type: "tool_use", id: id ?? "toolu_1", name: name ?? "", input: {} } });
  };
  const finishMessage = () => {
    if (finished) return;
    finished = true;
    closeBlock();
    emit("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, ...(upstreamUsage && typeof upstreamUsage.completion_tokens === "number" ? { usage: { output_tokens: upstreamUsage.completion_tokens } } : {}) });
    emit("message_stop", { type: "message_stop" });
  };
  const reader = openAiStream.getReader();
  let sawFinishReason = false;
  const frames = sseFrames(reader, maxBytes);
  function validateTools() {
    for (const tool of toolAccByIndex.values()) {
      try {
        if (!tool.name || !tool.id) throw new Error();
        JSON.parse(tool.args);
      } catch {
        void reader.cancel().catch(() => {});
        throw new Error("incomplete_tool_stream");
      }
    }
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (out.length === 0) {
        const { done, value: block } = await frames.next();
        if (done) {
          if (toolAccByIndex.size && !sawFinishReason) throw new Error("incomplete_tool_stream");
          validateTools();
          startMessage();
          finishMessage();
          while (out.length > 0) controller.enqueue(out.shift()!);
          controller.close();
          return;
        }
        for (const line of block.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") {
            validateTools();
            startMessage();
            finishMessage();
            while (out.length > 0) controller.enqueue(out.shift()!);
            await reader.cancel(TRANSLATED_DONE);
            controller.close();
            return;
          }
          try {
            const delta = JSON.parse(payload) as { choices?: { delta?: { content?: unknown; reasoning_content?: unknown; tool_calls?: { index?: number; id?: string; function?: { name?: unknown; arguments?: unknown } }[] }; finish_reason?: unknown; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }[] };
            if (delta.choices?.[0]?.finish_reason) sawFinishReason = true;
            startMessage();
            const ch = delta.choices?.[0];
            if (ch && ch.finish_reason !== undefined) {
              stopReason = ch.finish_reason === "tool_calls" ? "tool_use" : ch.finish_reason === "length" ? "max_tokens" : "end_turn";
            }
            if (ch && ch.usage) {
              upstreamUsage = { prompt_tokens: typeof ch.usage.prompt_tokens === "number" ? ch.usage.prompt_tokens : undefined, completion_tokens: typeof ch.usage.completion_tokens === "number" ? ch.usage.completion_tokens : undefined };
            }
            const c = ch?.delta?.content;
            if (typeof c === "string" && c.length > 0) {
              openBlock("text");
              emit("content_block_delta", { type: "content_block_delta", index: openIndex, delta: { type: "text_delta", text: c } });
            }
            const rc = ch?.delta?.reasoning_content;
            if (typeof rc === "string" && rc.length > 0) {
              openBlock("thinking");
              emit("content_block_delta", { type: "content_block_delta", index: openIndex, delta: { type: "thinking_delta", thinking: rc } });
            }
            const tcs = ch?.delta?.tool_calls;
            if (Array.isArray(tcs)) {
              for (const call of tcs) {
                const id = typeof call.id === "string" && call.id.length > 0 ? call.id : undefined;
                const key = typeof call.index === "number" ? call.index : (id ?? lastToolIndex);
                let acc = toolAccByIndex.get(key);
                if (!acc) {
                  acc = { id, name: "", args: "", started: false, blockIndex: -1 };
                  toolAccByIndex.set(key, acc);
                  if (typeof key === "number") lastToolIndex = key;
                }
                if (id !== undefined && acc.id === undefined) acc.id = id;
                const nm = call.function?.name;
                if (typeof nm === "string") acc.name += nm;
                const args = call.function?.arguments;
                if (typeof args === "string" && args.length > 0) {
                  acc.args += args;
                  if (!acc.started) {
                    openBlock("tool", acc.id, acc.name);
                    acc.started = true;
                    acc.blockIndex = openIndex;
                    if (acc.id !== undefined) toolIndexById.set(acc.id, openIndex);
                  }
                  emit("content_block_delta", { type: "content_block_delta", index: acc.blockIndex, delta: { type: "input_json_delta", partial_json: args } });
                }
              }
            }
          } catch {
            /* skip malformed SSE payload */
          }
        }
      }
      controller.enqueue(out.shift()!);
    },
    async cancel() {
      await reader.cancel();
    },
  }, { highWaterMark: 0 });
}