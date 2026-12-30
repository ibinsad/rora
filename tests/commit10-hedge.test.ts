import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { defaultRoutingConfig, ModelInventory } from "../src/core/3-router/model-inventory";
import { createApp } from "../src/server";

// Two distinct free cloud targets (deterministic order: deepseek wins, openai hedges).
const env = {
  RORA_AUTH_REQUIRED: "false",
  RORA_CLOUD_FALLBACK: "false",
  SEMANTIC_ROUTER_URL: "",
  OPENAI_API_KEY: "test-key-openai",
  OPENAI_MODEL: "gpt-4o-mini:free",
  DEEPSEEK_API_KEY: "test-key-deepseek",
  DEEPSEEK_MODEL: "deepseek-chat:free",
};
const original = new Map<string, string | undefined>();

beforeEach(() => {
  for (const [key, value] of Object.entries(env)) {
    original.set(key, process.env[key]);
    process.env[key] = value;
  }
});

afterEach(() => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  original.clear();
});

const WINNER_SSE = 'data: {"choices":[{"delta":{"content":"WINNER-SECONDARY"}}]}\n\ndata: [DONE]\n\n';
const LOSER_MARKER = "PRIMARY-LOSER-BYTES";

interface Send { url: string; signal: AbortSignal | undefined }

function fixture(hedgeAfterMs: number, providers: readonly string[] = ["openai", "deepseek"], beforeHeaders = false, transport?: (url:string, signal?:AbortSignal|null)=>Promise<Response>, duplicate = true, limits = {}) {
  const config = defaultRoutingConfig();
  config.optimizations.hedge_after_ms = hedgeAfterMs;
  config.optimizations.allow_duplicate = duplicate;
  config.optimizations.ewma_scorer = true;
  const configSpy = spyOn(ModelInventory.prototype, "getConfig").mockReturnValue(config);
  const sends: Send[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sends.push({ url, signal: init?.signal });
    if (transport) return transport(url, init?.signal);
    if (url.includes("api.deepseek.com")) {
      if (beforeHeaders) {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          const onAbort = () => reject(new Error("aborted"));
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      // Primary: delayed past the hedge window; its partial event never commits.
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"${LOSER_MARKER}"}}]}\n`));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(WINNER_SSE, { headers: { "content-type": "text/event-stream" } });
  });
  if (!providers.includes("deepseek")) delete process.env.DEEPSEEK_API_KEY;
  const app = createApp(limits);
  const request = (headers: Record<string, string> = {}, signal?: AbortSignal) =>
    app.request("/v1/chat/completions", {
      method: "POST", signal,
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model: "rora:autofrontierfree", stream: true, messages: [{ role: "user", content: "hello" }] }),
    });
  return { sends, request, restore: () => { configSpy.mockRestore(); fetchSpy.mockRestore(); } };
}

for (const beforeHeaders of [false, true]) test(`hedge: delayed primary, secondary wins, primary aborted, two sends, no loser bytes ${beforeHeaders}`, async () => {
  const fx = fixture(10, ["openai", "deepseek"], beforeHeaders);
  try {
    const res = await fx.request();
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Rora-Hedged")).toBe("1");
    expect(res.headers.get("X-Rora-Selected-Target")).toBe("gpt-4o-mini:free");
    const text = await res.text();
    expect(text).toContain("WINNER-SECONDARY");
    expect(text).not.toContain(LOSER_MARKER);
    expect(fx.sends.length).toBe(2);
    const primary = fx.sends.find((s) => s.url.includes("api.deepseek.com"))!;
    expect(primary.signal?.aborted).toBe(true);
  } finally {
    fx.restore();
  }
});

test("hedge: single eligible target sends once with Hedged=0", async () => {
  const fx = fixture(10, ["openai"]);
  try {
    const res = await fx.request();
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Rora-Hedged")).toBe("0");
    expect(await res.text()).toBe(WINNER_SSE);
    expect(fx.sends.length).toBe(1);
  } finally {
    fx.restore();
  }
});

test("hedge: excluded hedge family sends once with Hedged=0", async () => {
  const fx = fixture(10);
  try {
    const res = await fx.request({ "x-rora-exclude-family": "deepseek" });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Rora-Hedged")).toBe("0");
    expect(await res.text()).toBe(WINNER_SSE);
    expect(fx.sends.length).toBe(1);
    expect(fx.sends[0]!.url).toContain("api.openai.com");
  } finally {
    fx.restore();
  }
});

for (const [label, delay, duplicate, maxInFlightTotal] of [
  ["no consent", 5, false, 2], ["disabled", 0, true, 2], ["no free slot", 5, true, 1],
] as const) test(`hedge: ${label} prevents a second physical send`, async () => {
  const fx = fixture(delay, undefined, false, async () => {
    await Bun.sleep(30);
    return new Response(WINNER_SSE);
  }, duplicate, {maxInFlightTotal});
  try {
    const response = await fx.request();
    expect(await response.text()).toBe(WINNER_SSE);
    expect(fx.sends).toHaveLength(1);
  } finally { fx.restore(); }
});

test("hedge: two failures counted once each, no third send", async () => {
  const fx = fixture(2, undefined, false, async () => new Response(null, {status:503}));
  try {
    for (let i=0; i<3; i++) expect((await fx.request()).status).toBe(503);
    expect(fx.sends).toHaveLength(6);
    expect((await fx.request()).status).toBe(503);
    expect(fx.sends).toHaveLength(6);
  } finally { fx.restore(); }
});

test("hedge: partial bytes from loser count against shared limit", async () => {
  const fx = fixture(20, undefined, false, undefined, true, {maxUpstreamBytes: new TextEncoder().encode(WINNER_SSE).length});
  try {
    const res = await fx.request({}, AbortSignal.timeout(1000));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({error:{code:"bytes_cap"}});
  } finally { fx.restore(); }
});

test("hedge: real HTTP client abort cancels both loopback streams", async () => {
  const fetchLocal = globalThis.fetch.bind(globalThis);
  const client = new AbortController();
  let started = 0, closed = 0;
  const server = Bun.serve({hostname:"127.0.0.1", port:0, fetch(req) {
    req.signal.addEventListener("abort", () => { closed++; }, {once:true});
    if (++started === 2) client.abort();
    return new Response(new ReadableStream({start(c) { c.enqueue(new TextEncoder().encode("data: partial")); }}));
  }});
  const fx = fixture(5, undefined, false, (_, signal) => fetchLocal(`http://127.0.0.1:${server.port}/`, {signal, redirect:"manual"}));
  try {
    const response = await fx.request({}, AbortSignal.any([client.signal, AbortSignal.timeout(2000)]));
    expect(response.status).toBe(499);
    expect(started).toBe(2);
    for (let i=0; closed < 2 && i<100; i++) await Bun.sleep(10);
    expect(closed).toBe(2);
  } finally { fx.restore(); server.stop(true); }
});

test("hedged fetch races deepseek primary against openai secondary", async () => {
  const originalFetch = globalThis.fetch.bind(globalThis);
  let accept!: () => void;
  const accepted = new Promise<void>((r) => { accept = r; });
  let cancel!: () => void;
  const cancelled = new Promise<void>((r) => { cancel = r; });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/primary") {
        accept();
        req.signal.addEventListener("abort", () => cancel());
        return new Response(
          new ReadableStream({
            start(c) { c.enqueue(new TextEncoder().encode("data: partial")); },
            cancel() { cancel(); },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      await accepted;
      return new Response(WINNER_SSE);
    },
  });
  const transport = async (url: string, signal?: AbortSignal | null) =>
    originalFetch(`http://127.0.0.1:${server.port}${url.includes("api.deepseek.com") ? "/primary" : "/secondary"}`, { signal: signal ?? undefined, headers: {}, redirect: "manual" });
  const fx = fixture(10, ["openai", "deepseek"], false, transport);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      fx.request(),
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), 2500); }),
    ]);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-rora-hedged")).toBe("1");
    expect(await res.text()).toBe(WINNER_SSE);
    expect(fx.sends.length).toBe(2);
    clearTimeout(timer);
    await Promise.race([cancelled, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), 2500); })]);
  } finally {
    if (timer) clearTimeout(timer);
    fx.restore();
    server.stop(true);
  }
});
