export interface BifrostTool {
  name: string;
  description?: string;
}

export class BifrostError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "BifrostError";
  }
}

export class BifrostAdapter {
  readonly name = "bifrost";

  private url(): string {
    return process.env.BIFROST_URL ?? "http://localhost:8080";
  }

  async listTools(signal?: AbortSignal): Promise<BifrostTool[]> {
    const timeoutSignal = AbortSignal.timeout(200);
    const merged = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(`${this.url()}/tools`, { signal: merged });
    if (!res.ok) throw new BifrostError(`bifrost ${res.status}`, res.status);
    const data = (await res.json()) as { tools?: unknown };
    return Array.isArray(data?.tools) ? data.tools : [];
  }

  async filterTools(prompt: string, maxTools = 5, signal?: AbortSignal): Promise<BifrostTool[]> {
    const listP = this.listTools(signal).catch(() => [] as BifrostTool[]);
    const delayP = new Promise<null>((r) => setTimeout(() => r(null), 200));
    const tools = await Promise.race([listP, delayP]);
    if (!tools) return [];
    const tokens = prompt.toLowerCase().split(/\W+/).filter(Boolean);
    const scored = tools
      .map((t) => ({ t, score: tokens.filter((tok) => (t.name + " " + (t.description ?? "")).toLowerCase().includes(tok)).length }))
      .sort((a, b) => b.score - a.score);
    return scored.slice(0, maxTools).map((s) => s.t);
  }

  async invokeTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; output?: unknown; error?: string }> {
    try {
      const res = await fetch(`${this.url()}/tools/${encodeURIComponent(name)}/invoke`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(args),
        signal,
      });
      if (!res.ok) return { ok: false, error: `bifrost ${res.status}` };
      return { ok: true, output: await res.json() };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }
}