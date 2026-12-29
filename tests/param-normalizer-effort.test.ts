import { expect, test } from "bun:test";
import {
  EFFORT_LEVELS,
  resolveReasoningEffort,
  resolveSampling,
  assertNoLocalRuntimeDefaultsInHttp,
} from "../src/core/3-router/param-normalizer";

test("effort scale is exactly none..max", () => {
  expect([...EFFORT_LEVELS]).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
});

test("flat reasoning_effort resolves", () => {
  const r = resolveReasoningEffort({ reasoning_effort: "xhigh" });
  expect(r).toEqual({ ok: true, effort: "xhigh", source: "reasoning_effort" });
});

test("nested reasoning.effort resolves", () => {
  const r = resolveReasoningEffort({ reasoning: { effort: "max" } });
  expect(r).toEqual({ ok: true, effort: "max", source: "reasoning.effort" });
});

test("conflict reasoning_effort + reasoning.effort -> 400 code", () => {
  const r = resolveReasoningEffort({ reasoning_effort: "high", reasoning: { effort: "low" } });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.code).toBe("reasoning_effort_conflict");
});

test("invalid effort -> 400 code", () => {
  const r = resolveReasoningEffort({ reasoning_effort: "ultra" });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.code).toBe("reasoning_effort_invalid");
});

test("absent effort -> null", () => {
  expect(resolveReasoningEffort({})).toEqual({ ok: true, effort: null, source: null });
});

test("sampling precedence: request > profile", () => {
  expect(resolveSampling({ temperature: 0.2 }, { temperature: 0.9, top_p: 0.8 })).toEqual({
    temperature: 0.2,
    source: "request",
  });
  expect(resolveSampling({}, { temperature: 0.9, top_p: 0.8 })).toEqual({
    temperature: 0.9,
    top_p: 0.8,
    source: "profile",
  });
  expect(resolveSampling({})).toEqual({ source: null });
});

test("startup_only localRuntimeDefaults never enter HTTP payload assertion", () => {
  expect(assertNoLocalRuntimeDefaultsInHttp({ model: "x" })).toBe(true);
  expect(assertNoLocalRuntimeDefaultsInHttp({ local_runtime_defaults: { apply: "startup_only" } })).toBe(false);
});
