/** Pure OpenAI Responses API <-> chat completions translation. Zero external dependencies. */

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

/** Translate a chat completions response into an OpenAI Responses API response.
 * Real usage is propagated; usage is omitted when upstream provided none (no fabricated zeros). */
export function openAiToResponsesResponse(oai: Record<string, unknown>, requestedModel: string): Record<string, unknown> {
  const choices = Array.isArray(oai.choices) ? oai.choices : [];
  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  const rawText = first?.message?.content;
  const text = typeof rawText === "string" ? rawText : "";

  const response: Record<string, unknown> = {
    id: `resp_${randomUUID()}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: requestedModel,
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    output_text: text,
  };

  // Propagate real usage only; never fabricate zeros.
  const usage = oai.usage as { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown } | undefined;
  if (usage && (typeof usage.prompt_tokens === "number" || typeof usage.completion_tokens === "number" || typeof usage.total_tokens === "number")) {
    response.usage = {
      prompt_tokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0,
      completion_tokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0,
      total_tokens: typeof usage.total_tokens === "number" ? usage.total_tokens : 0,
    };
  }

  return response;
}

/** Translate an OpenAI SSE stream into Responses API SSE events:
 * response.created -> response.output_text.delta ... -> response.completed. */
export function openAiSseToResponsesSse(openAiStream: ReadableStream<Uint8Array>, requestedModel: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  let started = false;
  let finished = false;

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
        id: "resp_" + randomUUID(),
        object: "response",
        model: requestedModel,
        status: "in_progress",
      },
    });
  };

  const finishResponse = () => {
    if (finished) return;
    finished = true;
    emit("response.completed", {
      type: "response.completed",
      response: {
        id: "resp_" + randomUUID(),
        object: "response",
        model: requestedModel,
        status: "completed",
      },
    });
  };

  const reader = openAiStream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (out.length === 0) {
        const { done, value } = await reader.read();
        if (done) {
          startResponse();
          finishResponse();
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
              startResponse();
              finishResponse();
              while (out.length > 0) controller.enqueue(out.shift()!);
              await reader.cancel();
              controller.close();
              return;
            }
            try {
              const delta = JSON.parse(payload) as { choices?: { delta?: { content?: unknown } }[] };
              startResponse();
              const c = delta.choices?.[0]?.delta?.content;
              if (typeof c === "string" && c.length > 0) {
                emit("response.output_text.delta", {
                  type: "response.output_text.delta",
                  response_id: "resp_" + randomUUID(),
                  index: 0,
                  delta: { type: "text_delta", text: c },
                });
              }
            } catch {
              // skip malformed SSE payload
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
