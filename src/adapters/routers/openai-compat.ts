import type { ExecutionEngine, EngineStep, EngineResult } from "../../core/contracts";

export interface ChatMessage {
  role: string;
  content: unknown;
  name?: string;
  tool_calls?: unknown;
  tool_call_id?: string;
}

import { assertLoopbackUrl } from "../../core/0-gateway/resilience";

export interface ChatRequest {
  loopbackOnly?: boolean;
  model?: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  tools?: unknown[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  response_format?: Record<string, unknown>;
  stream_options?: Record<string, unknown>;
  stop?: string | string[];
  seed?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
}

export interface ChatCompletion {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: { index: number; message: ChatMessage; finish_reason: string }[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

export type ChatEngine = ExecutionEngine & {
  chat(req: ChatRequest, signal?: AbortSignal, charge?: (bytes: number) => void, onHeaders?: () => void): Promise<ChatCompletion>;
  chatStream(req: ChatRequest, signal?: AbortSignal, onHeaders?: () => void): Promise<Response>;
};

export function sanitizeBearerToken(raw: string | undefined): string {
  return (raw?.trim() || "").replace(/^Bearer\s+/i, "").trim();
}

export function resolveLocalApiKey(env: Record<string, string | undefined> = process.env): string | undefined {
  for (const k of ["LOCAL_LLM_API_KEY", "LMSTUDIO_API_KEY", "SEPPIA_API_KEY", "STRATA_API_KEY", "BASALT_API_KEY", "VLLM_API_KEY"]) {
    const val = sanitizeBearerToken(env[k]);
    if (val) return val;
  }
  return undefined;
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  if (clean.endsWith("/chat/completions")) return clean;
  if (clean.endsWith("/v1") || clean.endsWith("/openai")) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

export function buildModelsUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  if (clean.endsWith("/models")) return clean;
  if (clean.endsWith("/v1") || clean.endsWith("/openai")) return `${clean}/models`;
  return `${clean}/v1/models`;
}

/**
 * Shared OpenAI-compatible chat engine factory. The upstream URL is read at
 * call time from the given env var, falling back to the default.
 */
export function createOpenAiCompatEngine(name: string, urlEnv: string, defaultUrl: string): ChatEngine {
  const url = () => buildChatCompletionsUrl(process.env[urlEnv] ?? defaultUrl);
  const post = (req: ChatRequest, stream: boolean, signal?: AbortSignal) => {
    const localKey = urlEnv === "OLLAMA_URL" ? resolveLocalApiKey() : undefined;
    const { loopbackOnly, ...request } = req;
    const endpoint = url();
    if (loopbackOnly) assertLoopbackUrl(endpoint);
    return fetch(endpoint, {
      redirect: "error",
      method: "POST",
      headers: localKey ? { "content-type": "application/json", authorization: `Bearer ${localKey}` } : { "content-type": "application/json" },
      body: JSON.stringify({ ...request, stream }),
      signal,
    });
  };

  return {
    name,
    async run(step: EngineStep, signal?: AbortSignal): Promise<EngineResult> {
      try {
        const res = await this.chat(
          {
            model: typeof step.input.model === "string" ? step.input.model : undefined,
            messages: step.input.messages as ChatMessage[],
          },
          signal,
        );
        return { step_id: step.id, ok: true, output: res.choices[0]?.message?.content ?? "" };
      } catch (e) {
        return { step_id: step.id, ok: false, error: String(e) };
      }
    },
    async chat(req: ChatRequest, signal?: AbortSignal, charge?: (bytes: number) => void, onHeaders?: () => void): Promise<ChatCompletion> {
      const r = await post(req, false, signal);
      onHeaders?.();
      if (!r.ok) {
        void r.body?.cancel().catch(() => {});
        throw Object.assign(new Error(`upstream ${r.status}`), { retryAfter: r.headers.get("Retry-After") });
      }
      const completion = await readCompletion(r, charge);
      if (!Array.isArray(completion?.choices) || completion.choices.length === 0) {
        void r.body?.cancel().catch(() => {});
        throw Object.assign(new Error(`upstream 502 empty completion body`), { retryAfter: r.headers.get("Retry-After") });
      }
      return completion;
    },
    async chatStream(req: ChatRequest, signal?: AbortSignal, onHeaders?: () => void): Promise<Response> {
      const r = await post(req, true, signal);
      onHeaders?.();
      if (!r.ok) {
        void r.body?.cancel().catch(() => {});
        throw Object.assign(new Error(`upstream ${r.status}`), { retryAfter: r.headers.get("Retry-After") });
      }
      return r;
    },
  };
}

/** Charge physical response chunks before decoding (including insignificant JSON whitespace). */
export async function readCompletion(response: Response, charge?: (bytes: number) => void): Promise<ChatCompletion> {
  if (!charge) return response.json() as Promise<ChatCompletion>;
  if (!response.body) throw new Error("missing upstream body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      charge(chunk.value.byteLength);
      parts.push(decoder.decode(chunk.value, { stream: true }));
    }
    parts.push(decoder.decode());
    return JSON.parse(parts.join(""));
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}