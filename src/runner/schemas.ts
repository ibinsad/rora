/**
 * Runner model-output schemas (Milestone C, Commit 8).
 *
 * Every model response is parsed with Zod before it can influence the
 * workspace. Unknown fields are rejected (`strict`), so a model cannot smuggle
 * extra instructions past the state machine.
 */
import { z } from "zod";

export const FileOpSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("patch"),
      path: z.string().min(1),
      search: z.string().min(1),
      replace: z.string(),
    })
    .strict(),
  z
    .object({
      op: z.literal("write"),
      path: z.string().min(1),
      content: z.string(),
    })
    .strict(),
  z
    .object({
      op: z.literal("delete"),
      path: z.string().min(1),
    })
    .strict(),
]);

export type FileOp = z.infer<typeof FileOpSchema>;

export const PlanStepSchema = z
  .object({
    id: z.string().min(1),
    intent: z.string().min(1),
    ops: z.array(FileOpSchema).min(1),
  })
  .strict();

export const PlanningSchema = z
  .object({
    steps: z.array(PlanStepSchema).min(1).max(50),
  })
  .strict();

export const ExecutingSchema = z
  .object({
    stepId: z.string().min(1),
    ops: z.array(FileOpSchema).min(1),
    summary: z.string().min(1),
  })
  .strict();

export const ReviewingSchema = z
  .object({
    verdict: z.enum(["approve", "request_changes", "blocked"]),
    findings: z.array(z.string()),
    /** Model family the reviewer declares; must differ from the executor's. */
    reviewerFamily: z.string().min(1),
  })
  .strict();

export type Planning = z.infer<typeof PlanningSchema>;
export type Executing = z.infer<typeof ExecutingSchema>;
export type Reviewing = z.infer<typeof ReviewingSchema>;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

function parseWith<T>(schema: z.ZodType<T>, raw: unknown): ParseResult<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    };
  }
  return { ok: true, value: parsed.data };
}

export const parsePlanning = (raw: unknown): ParseResult<Planning> => parseWith(PlanningSchema, raw);
export const parseExecuting = (raw: unknown): ParseResult<Executing> => parseWith(ExecutingSchema, raw);
export const parseReviewing = (raw: unknown): ParseResult<Reviewing> => parseWith(ReviewingSchema, raw);

/** Extract the first JSON object from a model reply (fenced or bare). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) throw new Error("no JSON object found in reply");
  return JSON.parse(candidate.slice(start, end + 1));
}
