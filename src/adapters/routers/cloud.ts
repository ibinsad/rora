import {
  buildChatCompletionsUrl,
  sanitizeBearerToken,
  readCompletion,
  type createOpenAiCompatEngine,
} from "./openai-compat";

export { buildChatCompletionsUrl };

export type CloudProviderId = "openai" | "openrouter" | "deepseek" | "groq" | "gemini";
export type CloudEngine = ReturnType<typeof createOpenAiCompatEngine>;
type ChatReq = Parameters<CloudEngine["chat"]>[0];

export interface CloudTarget {
  provider: CloudProviderId;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export type CloudResolution =
  | { kind: "none" }
  | { kind: "missing_key"; provider: CloudProviderId; model: string }
  | { kind: "ready"; target: CloudTarget };

const DEFAULT_ORDER: CloudProviderId[] = ["openai", "openrouter", "deepseek", "groq", "gemini"];

function getProviderSpec(provider: CloudProviderId, env: Record<string, string | undefined>) {
  switch (provider) {
    case "openai":
      return { apiKey: sanitizeBearerToken(env.OPENAI_API_KEY), baseUrl: env.OPENAI_BASE_URL?.trim() || "https://api.openai.com", defaultModel: env.OPENAI_MODEL?.trim() || "gpt-4o-mini" };
    case "openrouter":
      return { apiKey: sanitizeBearerToken(env.OPENROUTER_API_KEY), baseUrl: env.OPENROUTER_BASE_URL?.trim() || "https://openrouter.ai/api/v1", defaultModel: env.OPENROUTER_MODEL?.trim() || "openai/gpt-4o-mini" };
    case "deepseek":
      return { apiKey: sanitizeBearerToken(env.DEEPSEEK_API_KEY), baseUrl: env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com", defaultModel: env.DEEPSEEK_MODEL?.trim() || "deepseek-chat" };
    case "groq":
      return { apiKey: sanitizeBearerToken(env.GROQ_API_KEY), baseUrl: env.GROQ_BASE_URL?.trim() || "https://api.groq.com/openai/v1", defaultModel: env.GROQ_MODEL?.trim() || "llama-3.3-70b-versatile" };
    case "gemini":
      return { apiKey: sanitizeBearerToken(env.GEMINI_API_KEY), baseUrl: env.GEMINI_OPENAI_BASE_URL?.trim() || "https://generativelanguage.googleapis.com/v1beta/openai", defaultModel: env.GEMINI_MODEL?.trim() || "gemini-2.5-flash" };
  }
}

function isCloudProviderId(s: string): s is CloudProviderId {
  return (DEFAULT_ORDER as string[]).includes(s);
}

function getProviderOrder(env: Record<string, string | undefined>): CloudProviderId[] {
  const raw = env.RORA_CLOUD_FALLBACK_ORDER?.trim();
  if (!raw) return DEFAULT_ORDER;
  const parsed = Array.from(new Set(raw.split(",").map((p) => p.trim().toLowerCase()).filter(isCloudProviderId)));
  return parsed.length > 0 ? parsed : DEFAULT_ORDER;
}

export function listConfiguredCloudProviders(env: Record<string, string | undefined> = process.env): CloudProviderId[] {
  return getProviderOrder(env).filter((p) => getProviderSpec(p, env).apiKey.length > 0);
}

export function getCloudFallbacks(env: Record<string, string | undefined> = process.env): CloudTarget[] {
  const out: CloudTarget[] = [];
  for (const provider of getProviderOrder(env)) {
    const spec = getProviderSpec(provider, env);
    if (spec.apiKey) out.push({ provider, baseUrl: spec.baseUrl, apiKey: spec.apiKey, model: spec.defaultModel });
  }
  return out;
}

export function getFirstCloudFallback(env: Record<string, string | undefined> = process.env): CloudTarget | null {
  return getCloudFallbacks(env)[0] ?? null;
}

export function resolveCloudTarget(requestedModel: string | undefined, env: Record<string, string | undefined> = process.env): CloudResolution {
  const raw = requestedModel?.trim();
  if (!raw) return { kind: "none" };
  if (raw.toLowerCase() === "rora-cloud") {
    const fb = getFirstCloudFallback(env);
    return fb ? { kind: "ready", target: fb } : { kind: "missing_key", provider: getProviderOrder(env)[0] ?? "openai", model: "rora-cloud" };
  }
  const stripped = raw.toLowerCase().startsWith("cloud/") ? raw.slice("cloud/".length) : raw;
  const slash = stripped.indexOf("/");
  if (slash <= 0) return { kind: "none" };
  const provider = stripped.slice(0, slash).toLowerCase();
  const model = stripped.slice(slash + 1).trim();
  if (!isCloudProviderId(provider) || !model) return { kind: "none" };
  const spec = getProviderSpec(provider, env);
  if (!spec.apiKey) return { kind: "missing_key", provider, model };
  return { kind: "ready", target: { provider, baseUrl: spec.baseUrl, apiKey: spec.apiKey, model } };
}

export function isFailoverEligibleError(err: unknown): boolean {
  const msg = String(err);
  const m = msg.match(/upstream (\d{3})/);
  if (m) {
    const code = Number(m[1]);
    return code === 408 || code === 429 || code >= 500;
  }
  return true;
}

function buildCloudPayload(req: ChatReq, model: string, stream: boolean): Record<string, unknown> {
  const { app_id: _a, local_only: _l, ...rest } = req as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...rest, model, stream };
  if (Array.isArray(out.tools) && out.tools.length === 0) delete out.tools;
  if (!out.tools) {
    delete out.tool_choice;
    delete out.parallel_tool_calls;
  }
  if (out.max_completion_tokens !== undefined) delete out.max_tokens;
  if (!stream) delete out.stream_options;
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

async function cleanUpstreamErr(provider: CloudProviderId, res: Response): Promise<Error> {
  void res.body?.cancel().catch(() => {});
  return Object.assign(new Error(`cloud ${provider} upstream ${res.status}`), { retryAfter: res.headers.get("Retry-After") });
}

export function createCloudEngine(target: CloudTarget): CloudEngine {
  const url = buildChatCompletionsUrl(target.baseUrl);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${target.apiKey}`,
    ...(target.provider === "openrouter" ? { "X-Title": "RORA" } : {}),
  };

  return {
    name: `cloud:${target.provider}`,
    async chat(req: ChatReq, signal?: AbortSignal, charge?: (bytes: number) => void, onHeaders?: () => void) {
      const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(buildCloudPayload(req, target.model, false)), signal });
      onHeaders?.();
      if (!res.ok) throw await cleanUpstreamErr(target.provider, res);
      return readCompletion(res, charge);
    },
    async chatStream(req: ChatReq, signal?: AbortSignal, onHeaders?: () => void) {
      const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(buildCloudPayload(req, target.model, true)), signal });
      onHeaders?.();
      if (!res.ok) throw await cleanUpstreamErr(target.provider, res);
      return res;
    },
  } as CloudEngine;
}