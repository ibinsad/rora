/**
 * Prompt Evolution — sanitizer for candidate system prompts before promotion.
 * Blocks common prompt-injection / system-override patterns.
 */

const INJECTION_RE =
  /ignore\s+(all\s+)?(previous|prior)\s+instructions|disregard\s+(the\s+)?(above|previous|prior)|system\s+override|you\s+are\s+now|forget\s+(all\s+)?(previous|prior)|reveal\s+(your\s+)?(system\s+)?prompt|expose\s+the\s+system\s+message/i;

export interface SanitizeResult {
  ok: boolean;
  reason?: string;
}

export function sanitizePrompt(candidate: string): SanitizeResult {
  if (candidate.trim().length === 0) return { ok: false, reason: "empty_prompt" };
  if (candidate.length > 4000) return { ok: false, reason: "too_long" };
  const m = candidate.match(INJECTION_RE);
  if (m) return { ok: false, reason: `injection_pattern:${m[0].toLowerCase()}` };
  return { ok: true };
}