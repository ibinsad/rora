/** Canonicalize JSON request data without changing array order or string content. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }
  return value;
}

export interface ExactCacheScope {
  effectiveProvider: string;
  effectiveModel: string;
  effectiveEffort?: string | null;
  /** Profile whose resolved model contributed to this key. */
  effectiveProfile?: string;
  /** Excluded family string (e.g. "qwen") if the user requested X-Rora-Exclude-Family. */
  excludedFamily?: string | null;
  /** Canonical JSON of resolved sampling params (temperature, top_p). Null when none set. */
  sampling?: Record<string, unknown> | null;
  privacyMode: string;
}

/** Hash the complete effective JSON payload, including any optional generation controls. */
export function canonicalCacheKey(scope: ExactCacheScope, payload: object): string {
  const canonical = JSON.stringify(canonicalize({ version: 1, scope, payload }));
  return new Bun.CryptoHasher("sha256").update(canonical).digest("hex");
}
