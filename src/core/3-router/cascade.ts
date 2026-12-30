/**
 * Deterministic schema/tool cascade (Commit 10,
 * `cascade_on_schema_error: false`, `cascade_max_attempts: 1`).
 *
 * Applies ONLY to `stream: false` requests that asked for
 * `response_format: json_schema` or declared `tools`, and only when a `200`
 * response is semantically invalid. A `200` is never returned invalid: when no
 * admissible higher-tier target exists the caller must surface an explicit
 * error.
 *
 * The escalation target must be a HIGHER tier in the SAME billing class with
 * the same constraints (privacy, family exclusion, capabilities, tier floor).
 *
 * Validation uses the bounded local JSON Schema subset in schema-validator.ts:
 * no eval, no fetch, no remote $ref. Unsupported schemas are rejected
 * pre-dispatch, never silently passed.
 *
 * Nothing here performs I/O; it only decides.
 */

import { checkSchemaSupport, validateAgainstSchema, validateToolCalls } from "./schema-validator";

export type CascadeReason =
  | "disabled"
  | "not_non_stream"
  | "no_schema_or_tools"
  | "status_not_200"
  | "attempts_exhausted"
  | "schema_invalid"
  | "tool_invalid";

export interface CascadeDecision {
  cascade: boolean;
  reason: CascadeReason | null;
  errors: string[];
}

export interface CascadeRequestShape {
  stream: boolean;
  hasJsonSchema: boolean;
  hasTools: boolean;
}

export interface CascadeInput extends CascadeRequestShape {
  /** `routing.optimizations.cascade_on_schema_error`; default false. */
  enabled: boolean;
  status: number;
  /** Parsed `200` body (OpenAI chat completion shape). */
  response: unknown;
  /** Requested JSON Schema when `hasJsonSchema` is true. */
  schema?: unknown;
  /** Declared tools when `hasTools` is true. */
  tools?: readonly { name: string; parameters?: unknown }[];
  /** Physical attempts already spent from the shared budget. */
  attemptsUsed: number;
  /** `cascade_max_attempts` (1..3). */
  maxAttempts: number;
}

function assistantMessage(response: unknown): { content: unknown; toolCalls: unknown } {
  const choice = (response as { choices?: { message?: { content?: unknown; tool_calls?: unknown } }[] } | null)?.choices?.[0];
  return { content: choice?.message?.content ?? null, toolCalls: choice?.message?.tool_calls ?? null };
}

/** Is the requested schema within the supported, bounded subset? */
export function cascadeSupported(input: Pick<CascadeInput, "hasJsonSchema" | "schema" | "hasTools" | "tools">): boolean {
  if (input.hasJsonSchema && !checkSchemaSupport(input.schema).supported) return false;
  return !input.hasTools || (input.tools ?? []).every((tool) =>
    tool.parameters === undefined || checkSchemaSupport(tool.parameters).supported);
}

export function decideCascade(input: CascadeInput): CascadeDecision {
  const stop = (reason: CascadeReason): CascadeDecision => ({ cascade: false, reason, errors: [] });
  if (!input.enabled) return stop("disabled");
  if (input.stream) return stop("not_non_stream");
  if (!input.hasJsonSchema && !input.hasTools) return stop("no_schema_or_tools");
  if (input.status !== 200) return stop("status_not_200");
  const invalid = (reason: "schema_invalid" | "tool_invalid", errors: string[]): CascadeDecision => {
    const canRetry = input.attemptsUsed < Math.max(1, input.maxAttempts);
    return { cascade: canRetry, reason: canRetry ? reason : "attempts_exhausted", errors };
  };

  const { content, toolCalls } = assistantMessage(input.response);

  if (input.hasTools) {
    const declared = input.tools ?? [];
    // A tools request that returned no tool calls at all is not a schema
    // failure: the model legitimately answered in prose.
    if (toolCalls !== null && toolCalls !== undefined) {
      const check = validateToolCalls(toolCalls, declared);
      if (!check.ok) return invalid("tool_invalid", check.errors);
    }
  }

  if (input.hasJsonSchema) {
    if (typeof content !== "string" || content.length === 0) {
      return invalid("schema_invalid", ["empty_content"]);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return invalid("schema_invalid", ["invalid_json"]);
    }
    const check = validateAgainstSchema(parsed, input.schema);
    if (!check.ok) return invalid("schema_invalid", check.errors);
  }

  return { cascade: false, reason: null, errors: [] };
}

export interface CascadeCandidate {
  tier: number;
  billing: string;
  family: string;
  privacy: string;
  capabilities: readonly string[];
}

/**
 * Pick the escalation target: strictly higher tier, same billing class, same
 * family/privacy/capability constraints. Returns null when none qualifies —
 * the caller then surfaces an explicit error instead of a `200`.
 */
export function pickCascadeTarget(
  current: CascadeCandidate,
  candidates: readonly CascadeCandidate[],
  opts: { excludeFamily?: string | null; requiredCapabilities?: readonly string[] } = {},
): CascadeCandidate | null {
  const eligible = candidates.filter((c) => {
    const caps = opts.requiredCapabilities ?? [];
    return c.tier > current.tier &&
      c.billing === current.billing &&
      c.privacy === current.privacy &&
      c.family === current.family &&
      (!opts.excludeFamily || c.family !== opts.excludeFamily) &&
      // Same constraints as the current target, not only the caller's extras.
      current.capabilities.every((cap) => c.capabilities.includes(cap)) &&
      caps.every((cap) => c.capabilities.includes(cap));
  });
  if (!eligible.length) return null;
  eligible.sort((a, b) => (a.tier - b.tier) || a.family.localeCompare(b.family));
  return eligible[0]!;
}
