import { describe, expect, test } from "bun:test";
import { LiveCounters } from "../src/core/4-telemetry/live-counters";

describe("LiveCounters inference metrics", () => {
  test("kill-switch off: no increments", () => {
    delete process.env.RORA_INFERENCE_METRICS;
    const c = new LiveCounters();
    c.recordClientRequest("chat_completions");
    c.recordUpstreamAttempt();
    c.recordAccepted();
    c.recordCompleted();
    c.recordRejected(429);
    c.recordFailed();
    const s = c.inferenceSnapshot();
    expect(s.client_requests).toBe(0);
    expect(s.upstream_attempts).toBe(0);
    expect(s.accepted).toBe(0);
    expect(s.completed).toBe(0);
    expect(s.failed).toBe(0);
    expect(s.rejected["429"]).toBe(0);
  });

  test("kill-switch on: counters increment, bounded maps", () => {
    process.env.RORA_INFERENCE_METRICS = "true";
    const c = new LiveCounters();
    c.recordClientRequest("chat_completions");
    c.recordUpstreamAttempt();
    c.recordAccepted();
    c.recordCompleted();
    c.recordRejected(429);
    c.recordRejected(400);
    c.recordRejected(503);
    const s = c.inferenceSnapshot();
    expect(s.client_requests).toBe(1);
    expect(s.upstream_attempts).toBe(1);
    expect(s.accepted).toBe(1);
    expect(s.completed).toBe(1);
    expect(s.rejected["429"]).toBe(1);
    expect(s.rejected["400"]).toBe(1);
    expect(s.rejected["503"]).toBe(1);
    expect(s.by_endpoint["chat_completions"]).toBe(1);
    // profile/provider bounded
    for (let i = 0; i < 20; i++) c.recordProfile(`p-${i}`);
    for (let i = 0; i < 20; i++) c.recordProvider(`prov-${i}`);
    const s2 = c.inferenceSnapshot();
    expect(Object.keys(s2.by_profile).length).toBeLessThanOrEqual(16);
    expect(Object.keys(s2.by_provider).length).toBeLessThanOrEqual(16);
    expect(s2.by_profile["unknown"]).toBeDefined();
    delete process.env.RORA_INFERENCE_METRICS;
  });
});
