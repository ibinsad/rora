export interface ProviderContext {
  tier: "T0" | "T1" | "T2" | "T3";
  providerKind: string;
  effectiveEffort?: string | null;
}

export function normalizeProviderPayload(originalBody: object, ctx: ProviderContext) {
  const payload: Record<string, unknown> = { ...originalBody };
  const adjustments: string[] = [];
  const principal = ctx.tier === "T0";
  const effort = principal ? ctx.effectiveEffort : null;
  const strict = principal && ctx.providerKind === "openai" && !!effort && effort !== "none";
  const native = strict ? "max_completion_tokens" : "max_tokens";
  const alias = strict ? "max_tokens" : "max_completion_tokens";
  if (payload[alias] !== undefined) {
    payload[native] ??= payload[alias];
    delete payload[alias];
    adjustments.push(`${alias}->${native}`);
  }
  delete payload.reasoning_effort;
  if (principal && ctx.providerKind === "openrouter") {
    if (effort) payload.reasoning = { ...payload.reasoning as object, effort };
  } else {
    delete payload.reasoning;
    if (principal && ctx.providerKind === "openai" && effort) payload.reasoning_effort = effort;
  }
  if (strict) {
    delete payload.temperature;
    delete payload.top_p;
  }
  const floor = effort === "medium" ? 1024 : effort === "high" || effort === "xhigh" ? 2048 : 0;
  const limit = payload[native];
  if (floor && typeof limit === "number" && limit < floor) {
    payload[native] = floor;
    adjustments.push(`${native}:floor:${floor}`);
  }
  return { payload, appliedEffort: effort ?? "none", adjustments };
}
