/** Pure OpenAI Responses API <-> chat completions translation. Zero external dependencies. */
import { sseFrames, TRANSLATED_DONE } from "./sse-frames";

import { randomUUID } from "node:crypto";

/** Translate an OpenAI Responses API request into a chat completions request.
 * Pure translation: no privacy/classification here (the delegated /v1/chat/completions
 * endpoint owns classification, PII redaction, routing and E4 contract enforcement). */
export function responsesToOpenAiRequest(body: Record<string, unknown>): Record<string, unknown> {
  const model = typeof body.model === "string" && body.model ? body.model : "rora-auto";

  const messages: Record<string, unknown>[] = [];

  // instructions -> leading system message (mirrors anthropic system handling)
  const instructions = body.instructions;
  if (typeof instructions === "string" && instructions) {
    messages.push({ role: "system", content: instructions });
  }

  // input -> messages
  const input = body.input;
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    for (const m of input) {
      if (!m || typeof m !== "object") continue;
      const msg = m as { role?: unknown; content?: unknown };
      const role = typeof msg.role === "string" ? msg.role : "user";
      const content = typeof msg.content === "string" ? msg.content : "";
      messages.push({ role, content });
    }
  }

  const oai: Record<string, unknown> = { model, messages };
  if (body.stream === true) oai.stream = true;
  if (typeof body.temperature === "number") oai.temperature = body.temperature;
  if (typeof body.max_output_tokens === "number") oai.max_tokens = body.max_output_tokens;
  if (typeof body.app_id === "string") oai.app_id = body.app_id;
  if (body.local_only === true) oai.local_only = true;
  return oai;
}

interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

function usageFields(value: unknown): ResponsesUsage {
  if (!value || typeof value !== "object") return {};
  const usage = value as Record<string, unknown>;
  const valid = (n: unknown): number | undefined => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
  const result: ResponsesUsage = {};
  const input = valid(usage.input_tokens) ?? valid(usage.prompt_tokens);
  const output = valid(usage.output_tokens) ?? valid(usage.completion_tokens);
  const total = valid(usage.total_tokens);
  if (input !== undefined) result.input_tokens = input;
  if (output !== undefined) result.output_tokens = output;
  if (total !== undefined) result.total_tokens = total;
  return result;
}

function finalizeUsage(usage: ResponsesUsage): ResponsesUsage | undefined {
  const { input_tokens, output_tokens, total_tokens } = usage;
  if (total_tokens === undefined && input_tokens !== undefined && output_tokens !== undefined) {
    const total = input_tokens + output_tokens;
    if (Number.isFinite(total)) return { ...usage, total_tokens: total };
  }
  return Object.keys(usage).length ? usage : undefined;
}

/** Translate a chat completions response into an OpenAI Responses API response.
 * Real usage is propagated; usage is omitted when upstream provided none (no fabricated zeros). */
export function openAiToResponsesResponse(oai: Record<string, unknown>, requestedModel: string): Record<string, unknown> {
  const choices = Array.isArray(oai.choices) ? oai.choices : [];
  const first = choices[0] as { message?: { content?: unknown; tool_calls?: unknown; reasoning_content?: unknown } } | undefined;
  const rawText = first?.message?.content;
  const text = typeof rawText === "string" ? rawText : "";

  const output: unknown[] = [];
  if (typeof first?.message?.reasoning_content === "string" && first.message.reasoning_content.length > 0) {
    output.push({ type: "reasoning", summary: [{ type: "summary_text", text: first.message.reasoning_content }] });
  }
  output.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  // Commit 11b: tool_calls -> Responses function_call output items (real IDs, no fabrication).
  if (Array.isArray(first?.message?.tool_calls)) {
    for (const tc of first!.message!.tool_calls as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[]) {
      output.push({ type: "function_call", call_id: typeof tc.id === "string" ? tc.id : "call_1", name: typeof tc.function?.name === "string" ? tc.function.name : "", arguments: typeof tc.function?.arguments === "string" ? tc.function.arguments : "{}" });
    }
  }

  const response: Record<string, unknown> = {
    id: `resp_${randomUUID()}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: requestedModel,
    output,
    output_text: text,
  };

  // Top-level counters take precedence over backend-specific per-choice counters.
  const choiceUsage = (choices[0] as { usage?: unknown } | undefined)?.usage;
  const usage = finalizeUsage({ ...usageFields(choiceUsage), ...usageFields(oai.usage) });
  if (usage) response.usage = usage;

  return response;
}

/** Translate an OpenAI SSE stream into Responses API SSE events:
 * response.created -> response.output_text.delta ... -> response.completed. */
export function openAiSseToResponsesSse(openAiStream: ReadableStream<Uint8Array>, requestedModel: string, maxBytes?: number): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let started = false;
  let finished = false;
  let responseId = "resp_" + randomUUID();
  let upstreamUsage: ResponsesUsage = {};
  // Commit 11b: sequential output items (message text / reasoning / function_call).
  let openKind: "message" | "reasoning" | "function" | null = null;
  let outputIndex = 0;
  const toolIndexById = new Map<string, number>();
  const toolItemIdById = new Map<string, string>();
  let textAcc = "";
  let reasoningAcc = "";
  // C3a: tool_call fragments arrive split across chunks (name split, id only on
  // the first chunk, arguments split without id). Accumulate per stream index.
  interface FnAcc { id?: string; name: string; args: string; started: boolean }
  const fnAccByKey = new Map<number | string, FnAcc>();
  let lastFnIndex = -1;
  let openFnAcc: FnAcc | null = null;

  const out: Uint8Array[] = [];

  const emit = (name: string, data: unknown) => {
    out.push(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
  };

  const startResponse = () => {
    if (started) return;
    started = true;
    emit("response.created", {
      type: "response.created",
      response: {
        id: responseId,
        object: "response",
        model: requestedModel,
        status: "in_progress",
      },
    });
  };

  const closeItem = () => {
    if (openKind === null) return;
    if (openKind === "function") {
      const acc = openFnAcc;
      const callId = acc?.id ?? "call_1";
      emit("response.output_item.done", { type: "response.output_item.done", response_id: responseId, output_index: outputIndex, item: { type: "function_call", call_id: callId, name: acc?.name ?? "", arguments: acc?.args ?? "" } });
    } else if (openKind === "message") {
      emit("response.output_item.done", { type: "response.output_item.done", response_id: responseId, output_index: outputIndex, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: textAcc }] } });
    } else if (openKind === "reasoning") {
      emit("response.output_item.done", { type: "response.output_item.done", response_id: responseId, output_index: outputIndex, item: { type: "reasoning", summary: [{ type: "summary_text", text: reasoningAcc }] } });
    }
    openKind = null;
  };

  const openItem = (kind: "message" | "reasoning" | "function", id?: string) => {
    // Parallel function calls with distinct ids must open separate output items.
    const isNewFunction = kind === "function" && id !== undefined && !toolIndexById.has(id);
    if (openKind === kind && !isNewFunction) return;
    closeItem();
    openKind = kind;
    outputIndex++;
    if (kind === "message") {
      emit("response.output_item.added", { type: "response.output_item.added", response_id: responseId, output_index: outputIndex, item: { type: "message", role: "assistant", content: [] } });
    } else if (kind === "reasoning") {
      emit("response.output_item.added", { type: "response.output_item.added", response_id: responseId, output_index: outputIndex, item: { type: "reasoning", summary: [] } });
    } else {
      const itemId = "fc_" + randomUUID();
      if (id !== undefined) toolItemIdById.set(id, itemId);
      emit("response.output_item.added", { type: "response.output_item.added", response_id: responseId, output_index: outputIndex, item: { type: "function_call", call_id: id ?? "call_1", name: "", arguments: "" } });
    }
  };

  const finishResponse = () => {
    if (finished) return;
    finished = true;
    closeItem();
    const usage = finalizeUsage(upstreamUsage);
    emit("response.completed", {
      type: "response.completed",
      response: {
        id: responseId,
        object: "response",
        model: requestedModel,
        status: "completed",
        ...(usage ? { usage } : {}),
      },
    });
  };

  const reader = openAiStream.getReader();
  let sawFinishReason = false;
  const frames = sseFrames(reader, maxBytes);
  function validateTools() {
    for (const tool of fnAccByKey.values()) {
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
          if (fnAccByKey.size && !sawFinishReason) throw new Error("incomplete_tool_stream");
          validateTools();
          startResponse();
          finishResponse();
          while (out.length > 0) controller.enqueue(out.shift()!);
          controller.close();
          return;
        }
        for (const line of block.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") {
            validateTools();
            startResponse();
            finishResponse();
            while (out.length > 0) controller.enqueue(out.shift()!);
            await reader.cancel(TRANSLATED_DONE);
            controller.close();
            return;
          }
          try {
            const delta = JSON.parse(payload) as { usage?: unknown; choices?: { finish_reason?: unknown; delta?: { content?: unknown; reasoning_content?: unknown; tool_calls?: { index?: number; id?: string; function?: { name?: unknown; arguments?: unknown } }[] }; usage?: unknown }[] };
            if (delta.choices?.[0]?.finish_reason) sawFinishReason = true;
            startResponse();
            upstreamUsage = { ...upstreamUsage, ...usageFields(delta.choices?.[0]?.usage), ...usageFields(delta.usage) };
            const c = delta.choices?.[0]?.delta?.content;
            if (typeof c === "string" && c.length > 0) {
              openItem("message");
              textAcc += c;
              emit("response.output_text.delta", { type: "response.output_text.delta", response_id: responseId, output_index: outputIndex, delta: c });
            }
            const rc = delta.choices?.[0]?.delta?.reasoning_content;
            if (typeof rc === "string" && rc.length > 0) {
              openItem("reasoning");
              reasoningAcc += rc;
              emit("response.reasoning_summary_text.delta", { type: "response.reasoning_summary_text.delta", response_id: responseId, output_index: outputIndex, summary_index: 0, delta: rc });
            }
            const tcs = delta.choices?.[0]?.delta?.tool_calls;
            if (Array.isArray(tcs)) {
              for (const call of tcs) {
                const id = typeof call.id === "string" && call.id.length > 0 ? call.id : undefined;
                const key = typeof call.index === "number" ? call.index : (id ?? lastFnIndex);
                let acc = fnAccByKey.get(key);
                if (!acc) {
                  acc = { id, name: "", args: "", started: false };
                  fnAccByKey.set(key, acc);
                  if (typeof key === "number") lastFnIndex = key;
                }
                if (id !== undefined && acc.id === undefined) acc.id = id;
                const nm = call.function?.name;
                if (typeof nm === "string") acc.name += nm;
                const args = call.function?.arguments;
                if (typeof args === "string" && args.length > 0) {
                  acc.args += args;
                  if (!acc.started) {
                    openItem("function", acc.id);
                    acc.started = true;
                    openFnAcc = acc;
                    if (acc.id !== undefined) toolIndexById.set(acc.id, outputIndex);
                  }
                  emit("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", response_id: responseId, output_index: toolIndexById.get(acc.id ?? "") ?? outputIndex, item_id: toolItemIdById.get(acc.id ?? "") ?? "fc_1", delta: args });
                }
              }
            }
          } catch {
            // skip malformed SSE payload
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
