import { createHash } from "node:crypto";
import { EventBuffer } from "../../adapters/sse-frames";
import { hasUsefulSseDelta } from "../3-router/sse-pre-ttft";

// Nearest rank over a bounded rolling window. Missing measurements aren't zeroes.
class Samples {
  private values: number[] = [];
  private cursor = 0;
  add(ms: number | undefined) {
    if (ms === undefined || !Number.isFinite(ms) || ms < 0) return;
    this.values[this.cursor++ % 1024] = ms;
  }
  snapshot() {
    const sorted = this.values.slice().sort((a, b) => a - b);
    const count = sorted.length;
    const rank = (p: number) => sorted[Math.ceil(count * p) - 1] ?? null;
    return { count, p50: rank(.5), p95: rank(.95), p99: rank(.99), p99Indicative: count < 1000 };
  }
}

const label = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 20);
export function promptBand(tokens: number) {
  return tokens < 2000 ? "<2k" : tokens <= 8000 ? "2k–8k" : ">8k";
}

type Connection = "new" | "reused" | "unknown";
class Cell {
  queue = new Samples();
  connect = new Samples();
  ttfb = new Samples();
  pre_ttft = new Samples();
  constructor(readonly dimensions: { target: string; model: string; stream: boolean; band: string; connection: Connection }) {}
  snapshot() {
    return { ...this.dimensions, queue: this.queue.snapshot(), connect: this.connect.snapshot(),
      ttfb: this.ttfb.snapshot(), pre_ttft: this.pre_ttft.snapshot() };
  }
}

export class UpstreamStages {
  private cells = new Map<string, Cell>();
  constructor(private now = () => performance.now()) {}
  snapshot() { return Array.from(this.cells.values(), cell => cell.snapshot()); }

  // Bun fetch exposes neither socket reuse nor a handshake timestamp. Never infer
  // either from elapsed time. TTFB includes connection setup when unobservable.
  start(target: string, model: string, stream: boolean, tokens: number, queueMs: number,
    transport?: { connection: Connection; connectMs?: number }) {
    const dimensions = { target: label(target), model: label(model), stream, band: promptBand(tokens),
      connection: transport?.connection ?? "unknown" };
    const key = JSON.stringify(dimensions);
    const started = this.now();
    let headers: number | undefined, useful: number | undefined, finished = false;
    let frames = stream ? new EventBuffer() : null;
    return {
      headers: () => { headers ??= this.now(); },
      chunk: (chunk: Uint8Array) => {
        if (!frames) return;
        try {
          for (const { raw, body } of frames.feed(chunk)) {
            const data = new TextDecoder().decode(raw.subarray(0, body)).split(/\r?\n/)
              .filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
            if (!data || data.trim() === "[DONE]") continue;
            let event: unknown;
            try { event = JSON.parse(data); } catch { continue; }
            if (hasUsefulSseDelta(event)) { useful = this.now(); frames = null; break; }
          }
        } catch { frames = null; } // observation overflow must never cancel transport
      },
      finish: (ok: boolean) => {
        if (finished) return;
        finished = true;
        frames = null;
        let cell = this.cells.get(key);
        if (!cell) {
          if (this.cells.size >= 128) this.cells.delete(this.cells.keys().next().value!);
          cell = new Cell(dimensions);
          this.cells.set(key, cell);
        }
        cell.queue.add(queueMs);
        if (transport?.connection === "new") cell.connect.add(transport.connectMs);
        if (headers !== undefined) {
          cell.ttfb.add(headers - started);
          if (useful !== undefined) cell.pre_ttft.add(useful - headers);
        }
      },
    };
  }
}
