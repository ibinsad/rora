import { randomUUID } from "node:crypto";

export type Span = {
  traceId: string;
  name: string;
  startedAt: number;
  durationMs: number;
  status: "ok" | "error";
  attributes: Record<string, string | number | boolean>;
};

export class TelemetryExporter {
  private buffer: Span[] = [];
  constructor(private readonly limit = 100) {}
  record(span: Span): void {
    this.buffer.push(span);
    if (this.buffer.length > this.limit) this.buffer.shift();
    void this.export(span);
  }
  recent(limit = 20): Span[] {
    return this.buffer.slice(-limit);
  }
  clear(): void {
    this.buffer = [];
  }
  private async export(span: Span): Promise<void> {
    const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    if (!endpoint) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 150);
    try {
      await fetch(`${endpoint}/v1/traces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] }),
        signal: controller.signal,
      });
    } catch {
      // graceful: never block requests on telemetry failures
    } finally {
      clearTimeout(timer);
    }
  }
}

export function newSpan(name: string, attributes: Record<string, string | number | boolean> = {}): Span {
  return {
    traceId: randomUUID(),
    name,
    startedAt: Date.now(),
    durationMs: 0,
    status: "ok",
    attributes,
  };
}