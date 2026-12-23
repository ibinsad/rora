import type { ExecutionEngine, EngineStep, EngineResult } from "../../core/contracts";

export interface ChatMessage {
  role: string;
  content: unknown;
  name?: string;
  tool_calls?: unknown;
  tool_call_id?: string;
}

export interface ChatRequest {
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
  chat(req: ChatRequest, signal?: AbortSignal): Promise<ChatCompletion>;
  chatStream(req: ChatRequest, signal?: AbortSignal): Promise<Response>;
};

/**
 * Shared OpenAI-compatible chat engine factory. The upstream URL is read at
 * call time from the given env var, falling back to the default.
 */
export function createOpenAiCompatEngine(name: string, urlEnv: string, defaultUrl: string): ChatEngine {
  const url = () => process.env[urlEnv] ?? defaultUrl;
  const post = (req: ChatRequest, stream: boolean, signal?: AbortSignal) =>
    fetch(`${url()}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...req, stream }),
      signal,
    });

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
    async chat(req: ChatRequest, signal?: AbortSignal): Promise<ChatCompletion> {
      const r = await post(req, false, signal);
      if (!r.ok) throw new Error(`upstream ${r.status}`);
      return (await r.json()) as ChatCompletion;
    },
    async chatStream(req: ChatRequest, signal?: AbortSignal): Promise<Response> {
      const r = await post(req, true, signal);
      if (!r.ok) throw new Error(`upstream ${r.status}`);
      return r;
    },
  };
}