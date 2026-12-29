import { test, expect } from "bun:test";
import { RateLimitCooldown } from "../src/core/0-gateway/rate-limit-cooldown";

/**
 * Invariante #4 (RateLimitCooldown) — deterministica, clock iniettato, niente microbenchmark.
 * Copre: Retry-After numerico, missing/invalid header, clamp [1s,60s],
 * successive record429, nowFn expiry, defaultMs applicazione (nessun clamp automatico su missing),
 * clear().
 */

test("Invariante #4: numeric Retry-After sets cooldown in ms with clamp", () => {
  const c = new RateLimitCooldown({ nowFn: () => 1000 });
  const until = c.record429("ollama", "5");
  expect(until).toBe(5_000); // remaining cooldown (until - now = 6000-1000)
  expect(c.remainingMs("ollama")).toBe(5_000);
  expect(c.isCoolingDown("ollama")).toBe(true);
  c.clear("ollama");
  expect(c.remainingMs("ollama")).toBe(0);
});

test("Invariante #4: numeric Retry-After below min clamps to min", () => {
  const c = new RateLimitCooldown({ nowFn: () => 1000 });
  const until = c.record429("ollama", "0"); // 0*1000 = 0 → min 1_000
  expect(until).toBe(1_000); // remaining = 2000-1000
  expect(c.remainingMs("ollama")).toBe(1_000);
});

test("Invariante #4: numeric Retry-After above max clamps to max", () => {
  const c = new RateLimitCooldown({ nowFn: () => 1000 });
  const until = c.record429("ollama", "99999");
  expect(until).toBe(60_000); // remaining = 61000-1000
  expect(c.remainingMs("ollama")).toBe(60_000);
});

test("Invariante #4: missing header falls back to defaultMs", () => {
  const c = new RateLimitCooldown({ nowFn: () => 1000, defaultMs: 3_000 });
  const until = c.record429("ollama", undefined);
  expect(until).toBe(3_000); // remaining = 4000-1000
  expect(c.remainingMs("ollama")).toBe(3_000);
});

test("Invariante #4: invalid string header falls back to defaultMs", () => {
  const c = new RateLimitCooldown({ nowFn: () => 1000, defaultMs: 3_000 });
  const until = c.record429("ollama", "not-a-number");
  expect(until).toBe(3_000); // remaining = 4000-1000
  expect(c.remainingMs("ollama")).toBe(3_000);
});

test("Invariante #4: successive record429 keeps the maximum until", () => {
  const c = new RateLimitCooldown({ nowFn: () => 1000 });
  c.record429("ollama", "5"); // until 6000
  const again = c.record429("ollama", "2"); // 2_000 would set until 3000, but Math.max keeps 6000
  expect(again).toBe(5_000); // 6000 - 1000
  expect(c.remainingMs("ollama")).toBe(5_000);
});

test("Invariante #4: injectable clock expires cooldown", () => {
  let now = 0;
  const c = new RateLimitCooldown({ nowFn: () => now });
  c.record429("ollama", "5"); // until 5000
  expect(c.isCoolingDown("ollama")).toBe(true);
  now = 4_999;
  expect(c.isCoolingDown("ollama")).toBe(true);
  now = 5_001;
  expect(c.isCoolingDown("ollama")).toBe(false);
  expect(c.remainingMs("ollama")).toBe(0);
});

test("Invariante #4: clear removes cooldown", () => {
  const c = new RateLimitCooldown({ nowFn: () => 1000 });
  c.record429("ollama", "5");
  expect(c.isCoolingDown("ollama")).toBe(true);
  c.clear("ollama");
  expect(c.remainingMs("ollama")).toBe(0);
  expect(c.isCoolingDown("ollama")).toBe(false);
});

test("Invariante #4: defaultMs applied when missing header respects custom default", () => {
  const c = new RateLimitCooldown({ nowFn: () => 1000, defaultMs: 7_000 });
  const until = c.record429("ollama", undefined);
  expect(until).toBe(7_000); // remaining = 8000-1000
  expect(c.remainingMs("ollama")).toBe(7_000);
});
