/**
 * Deterministic verifier + cascade recovery.
 * verifyResponse: non-empty, valid JSON when required, balanced code fences for "deterministic" mode.
 * executeWithCascade: single retry on the slow path with the failure reason handed to the fallback engine.
 */

export interface VerifyResult {
  ok: boolean;
  reason?: string;
}

export function verifyResponse(content: string, mode: string = "none", expectsJson = false): VerifyResult {
  const trimmed = content.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty_response" };
  if (expectsJson) {
    try {
      JSON.parse(trimmed);
    } catch {
      return { ok: false, reason: "invalid_json" };
    }
  }
  if (mode === "deterministic") {
    const fences = trimmed.match(/```/g)?.length ?? 0;
    if (fences % 2 !== 0) return { ok: false, reason: "unbalanced_code_fences" };
  }
  return { ok: true };
}

export async function executeWithCascade<T>(
  primaryFn: () => Promise<T>,
  fallbackFn: ((reason: string) => Promise<T>) | undefined,
  verifierFn: (content: string) => VerifyResult,
  options: Partial<CascadeOptions<T>> = {},
): Promise<T> {
  const primary = await primaryFn();
  const check = verifierFn(primary as unknown as string);
  if (check.ok) return primary;
  if (!fallbackFn) return primary;
  const reason = check.reason ?? "verifier_failed";
  return fallbackFn(`${reason}${options.retryPromptSuffix ? ` ${options.retryPromptSuffix}` : ""}`);
}

export interface CascadeOptions<T> {
  verifierFn: (content: string) => VerifyResult;
  fallbackFn: (reason: string) => Promise<T>;
  retryPromptSuffix?: string;
}