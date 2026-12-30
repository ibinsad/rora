import { expect, test } from "bun:test";
import { DispatchBudget, targetIdentity } from "../src/core/3-router/dispatch-budget";
import { hedgeArbiter, hedgeEligible, type HedgeEligibility } from "../src/core/3-router/hedge";
import { cascadeSupported, decideCascade, pickCascadeTarget } from "../src/core/3-router/cascade";

const completion = (message: Record<string, unknown>) => ({ choices: [{ index: 0, message }] });

test("budget: absolute deadline, shared caps and no target reuse", () => {
  let now = 0;
  const b = new DispatchBudget({ deadlineAtMs: 100, maxPhysicalAttempts: 3, maxCostUsd: 1, maxUpstreamBytes: 10, nowMs: () => now });
  expect(b.spendAttempt("a")).toBeNull();
  expect(b.spendAttempt("a")).toBe("target_reused");
  expect(b.check("b")).toBeNull();
  expect(b.attemptsUsed()).toBe(1);
  now = 50; b.addCost(1);
  expect(b.check("b")).toBe("cost_cap");
  now = 100;
  expect(b.check("b")).toBe("deadline_exceeded");
  expect(b.remainingMs()).toBe(0);
  expect(b.expired()).toBe(true);
  // check() never mutates: the same denial repeats.
  expect(b.check("b")).toBe("deadline_exceeded");
  expect(b.attemptsUsed()).toBe(1);
});

test("budget: attempt cap and byte cap are shared, not per mechanism", () => {
  const b = new DispatchBudget({ deadlineAtMs: Number.POSITIVE_INFINITY, maxPhysicalAttempts: 2, nowMs: () => 0 });
  expect(b.spendAttempt("a")).toBeNull();
  expect(b.spendAttempt("b")).toBeNull();
  expect(b.check("c")).toBe("attempt_cap");
  expect(b.spendAttempt("c")).toBe("attempt_cap");
  expect(b.attemptsUsed()).toBe(2);
  const bytes = new DispatchBudget({ deadlineAtMs: Number.POSITIVE_INFINITY, maxPhysicalAttempts: 5, maxUpstreamBytes: 100, nowMs: () => 0 });
  bytes.addBytes(100);
  expect(bytes.check("a")).toBe("bytes_cap");
  expect(targetIdentity("lms", "lmstudio", "m1")).not.toBe(targetIdentity("lms", "lmstudio", "m2"));
});

test("hedge: every denial path and the single free/distinct allow path", () => {
  const base: HedgeEligibility = {
    hedgeAfterMs: 250, stream: true, billing: ["free", "free"], distinctTargets: true,
    privacy: "passthrough", localOnly: false, sensitive: false, sideEffects: false, attemptsRemaining: 1,
  };
  expect(hedgeEligible(base)).toEqual({ eligible: true, reason: null, afterMs: 250 });
  expect(hedgeEligible({ ...base, hedgeAfterMs: 0 }).reason).toBe("disabled");
  expect(hedgeEligible({ ...base, stream: false }).reason).toBe("not_stream");
  expect(hedgeEligible({ ...base, distinctTargets: false }).reason).toBe("targets_not_distinct");
  expect(hedgeEligible({ ...base, localOnly: true }).reason).toBe("local_only");
  expect(hedgeEligible({ ...base, sensitive: true }).reason).toBe("sensitive_data");
  expect(hedgeEligible({ ...base, sideEffects: true }).reason).toBe("side_effects");
  expect(hedgeEligible({ ...base, privacy: "redact" }).reason).toBe("privacy_restricted");
  expect(hedgeEligible({ ...base, billing: ["free", "payg"] }).reason).toBe("billing_not_free");
  expect(hedgeEligible({ ...base, billing: ["included", "free"] }).reason).toBe("billing_not_free");
  expect(hedgeEligible({ ...base, attemptsRemaining: 0 }).reason).toBe("no_budget");
});

test("hedge: single arbiter, abort priority, deterministic tie and zero-byte loser", () => {
  expect(hedgeArbiter([{ leg: "hedge", atMs: 10, bytes: 5 }, { leg: "primary", atMs: 20, bytes: 5 }]).winner).toBe("hedge");
  expect(hedgeArbiter([{ leg: "primary", atMs: 10, bytes: 5 }, { leg: "hedge", atMs: 10, bytes: 5 }]).winner).toBe("primary");
  const lost = hedgeArbiter([{ leg: "hedge", atMs: 1, bytes: 7 }, { leg: "primary", atMs: 9, bytes: 9 }]);
  expect(lost.loser).toBe("primary");
  expect(hedgeArbiter([{ leg: "primary", atMs: 1, bytes: 9 }], true).winner).toBe("abort");
  expect(hedgeArbiter([{ leg: "primary", atMs: 1, bytes: 0 }, { leg: "hedge", atMs: 2, bytes: 0 }]).winner).toBe("abort");
});

test("cascade: gating, invalid 200, valid 200 and unsupported schema", () => {
  const schema = { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false };
  const base = { enabled: true, stream: false, hasJsonSchema: true, hasTools: false, status: 200, schema, attemptsUsed: 0, maxAttempts: 1 };
  expect(decideCascade({ ...base, enabled: false, response: completion({ content: "no" }) }).reason).toBe("disabled");
  expect(decideCascade({ ...base, stream: true, response: completion({ content: "no" }) }).reason).toBe("not_non_stream");
  expect(decideCascade({ ...base, hasJsonSchema: false, response: completion({ content: "no" }) }).reason).toBe("no_schema_or_tools");
  expect(decideCascade({ ...base, status: 500, response: completion({ content: "no" }) }).reason).toBe("status_not_200");
  expect(decideCascade({ ...base, attemptsUsed: 1, response: completion({ content: "no" }) }).reason).toBe("attempts_exhausted");
  expect(decideCascade({ ...base, response: completion({ content: "{not json" }) }).reason).toBe("schema_invalid");
  expect(decideCascade({ ...base, response: completion({ content: JSON.stringify({ n: "x" }) }) }).reason).toBe("schema_invalid");
  const ok = decideCascade({ ...base, response: completion({ content: JSON.stringify({ n: 1 }) }) });
  expect(ok.cascade).toBe(false); expect(ok.reason).toBeNull();
  expect(cascadeSupported({ hasJsonSchema: true, schema: { properties: { a: { $ref: "https://x" } } }, hasTools: false })).toBe(false);
  expect(cascadeSupported({ hasJsonSchema: false, schema: undefined, hasTools: true })).toBe(true);
});

test("cascade: tool validation and prose-only tool answers are not failures", () => {
  const tools = [{ name: "f", parameters: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] } }];
  const base = { enabled: true, stream: false, hasJsonSchema: false, hasTools: true, status: 200, tools, attemptsUsed: 0, maxAttempts: 1 };
  expect(decideCascade({ ...base, response: completion({ content: "prose" }) }).cascade).toBe(false);
  expect(decideCascade({ ...base, response: completion({ tool_calls: [{ function: { name: "f", arguments: "{}" } }] }) }).reason).toBe("tool_invalid");
  expect(decideCascade({ ...base, response: completion({ tool_calls: [{ function: { name: "g", arguments: "{}" } }] }) }).errors).toContain("undeclared_tool");
  expect(decideCascade({ ...base, response: completion({ tool_calls: [{ function: { name: "f", arguments: '{"n":2}' } }] }) }).cascade).toBe(false);
});

test("cascade: escalation only to a higher tier in the same billing class", () => {
  const current = { tier: 2, billing: "free", family: "qwen", privacy: "passthrough", capabilities: ["tools"] };
  const candidates = [
    { ...current, tier: 1 },
    { ...current, tier: 3, billing: "payg" },
    { ...current, tier: 3, family: "llama" },
    { ...current, tier: 3, capabilities: [] },
    { ...current, tier: 3 },
  ];
  expect(pickCascadeTarget(current, candidates)?.tier).toBe(3);
  expect(pickCascadeTarget(current, candidates)?.family).toBe("qwen");
  expect(pickCascadeTarget(current, [{ ...current, tier: 1 }])).toBeNull();
  expect(pickCascadeTarget(current, [{ ...current, tier: 3, billing: "payg" }])).toBeNull();
  expect(pickCascadeTarget(current, [{ ...current, tier: 3, capabilities: [] }])).toBeNull();
});
