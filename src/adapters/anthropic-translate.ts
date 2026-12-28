/** Pure Anthropic <-> OpenAI translation helpers. Zero external dependencies. */

function safeJsonParse(raw: unknown, fallback: unknown): unknown {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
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
      } else {
        entry.content = text;
      }
      messages.push(entry);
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
  return out;
}

export function openAiToAnthropicResponse(oai: Record<string, unknown>, requestedModel: string): Record<string, unknown> {
  const choices = Array.isArray(oai.choices) ? oai.choices : [];
  const choice = (choices[0] ?? {}) as { message?: unknown; finish_reason?: unknown };
  const msg = (choice.message ?? {}) as { content?: unknown; tool_calls?: unknown };
  const content: unknown[] = [];
  if (typeof msg.content === "string" && msg.content.length > 0) content.push({ type: "text", text: msg.content });
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      const t = (tc ?? {}) as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
      content.push({ type: "tool_use", id: t.id || "toolu_1", name: t.function?.name || "", input: safeJsonParse(t.function?.arguments, {}) });
    }
  }
  const finish = choice.finish_reason;
  const stop_reason = finish === "tool_calls" ? "tool_use" : finish === "length" ? "max_tokens" : "end_turn";
  const usage = (oai.usage ?? {}) as { prompt_tokens?: unknown; completion_tokens?: unknown };
  return {
    id: String(oai.id || "msg_" + Date.now()),
    type: "message",
    role: "assistant",
    model: String(oai.model || requestedModel),
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: usage.prompt_tokens ?? 0, output_tokens: usage.completion_tokens ?? 0 },
  };
}

export function openAiSseToAnthropicSse(openAiStream: ReadableStream<Uint8Array>, requestedModel: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  let started = false;
  let finished = false;
  let outputTokens = 0;
  const out: Uint8Array[] = [];
  const emit = (name: string, data: unknown) => {
    out.push(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
  };
  const startMessage = () => {
    if (started) return;
    started = true;
    emit("message_start", { type: "message_start", message: { id: "msg_" + Date.now(), type: "message", role: "assistant", model: requestedModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
    emit("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  };
  const finishMessage = () => {
    if (finished) return;
    finished = true;
    emit("content_block_stop", { type: "content_block_stop", index: 0 });
    emit("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: outputTokens } });
    emit("message_stop", { type: "message_stop" });
  };
  const reader = openAiStream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (out.length === 0) {
        const { done, value } = await reader.read();
        if (done) {
          startMessage();
          finishMessage();
          while (out.length > 0) controller.enqueue(out.shift()!);
          controller.close();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (payload === "[DONE]") {
              startMessage();
              finishMessage();
              while (out.length > 0) controller.enqueue(out.shift()!);
              await reader.cancel();
              controller.close();
              return;
            }
            try {
              const delta = JSON.parse(payload) as { choices?: { delta?: { content?: unknown } }[] };
              startMessage();
              const c = delta.choices?.[0]?.delta?.content;
              if (typeof c === "string" && c.length > 0) {
                outputTokens += c.length;
                emit("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: c } });
              }
            } catch {
              /* skip malformed SSE payload */
            }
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