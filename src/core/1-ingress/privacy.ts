/**
 * Privacy redaction — pure, linear regexes only (no catastrophic backtracking).
 * Detects and replaces sensitive tokens with stable placeholders.
 */

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const PHONE_RE = /(?:\+\d{1,3}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g;
const SECRET_RE = /\b(password|passwd|pwd|secret|token|apikey|api_key)\s*[:=]\s*\S+/gi;
const API_KEY_RE = /\b(?:sk|pk|api|key|tok)[-_]?[a-zA-Z0-9]{16,}\b/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._\-]{8,}/g;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

export interface Redaction {
  type: string;
  count: number;
}

export interface RedactionResult {
  redactedText: string;
  redactions: Redaction[];
  placeholders: Record<string, string>;
}

export function redactSensitiveData(text: string): RedactionResult {
  let out = text;
  const redactions: Redaction[] = [];
  const placeholders: Record<string, string> = {};

  const apply = (re: RegExp, base: string, type: string, valueOf?: (m: string) => string, wrap?: (ph: string) => string) => {
    const matches = out.match(re);
    if (matches && matches.length > 0) {
      let n = 0;
      out = out.replace(re, (m) => {
        n += 1;
        const ph = n === 1 ? base : `${base}_${n}`;
        placeholders[ph] = valueOf ? valueOf(m) : m;
        return wrap ? wrap(ph) : ph;
      });
      redactions.push({ type, count: matches.length });
    }
  };

  apply(PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]", "private_key");
  apply(BEARER_RE, "[REDACTED_BEARER]", "bearer");
  apply(API_KEY_RE, "[REDACTED_API_KEY]", "api_key");
  apply(EMAIL_RE, "[REDACTED_EMAIL]", "email");
  apply(SSN_RE, "[REDACTED_SSN]", "ssn");
  {
    const secretMatches = out.match(SECRET_RE);
    if (secretMatches && secretMatches.length > 0) {
      let n = 0;
      out = out.replace(SECRET_RE, (m) => {
        n += 1;
        const ph = n === 1 ? "[REDACTED_SECRET]" : `[REDACTED_SECRET_${n}]`;
        placeholders[ph] = m.split(":").slice(1).join(":") || m.split("=").slice(1).join("=") || m;
        return `${m.split(":")[0].split("=")[0]}=${ph}`;
      });
      redactions.push({ type: "secret", count: secretMatches.length });
    }
  }
  apply(PHONE_RE, "[REDACTED_PHONE]", "phone");

  return { redactedText: out, redactions, placeholders };
}

/**
 * Reversible unmasking — literal split/join only, never regex on the value.
 */
export function unmaskSensitiveData(text: string, placeholders: Record<string, string>): string {
  if (!placeholders || Object.keys(placeholders).length === 0) return text;
  let out = text;
  for (const [ph, value] of Object.entries(placeholders)) {
    out = out.split(ph).join(value);
  }
  return out;
}

/**
 * Unmask choices[].message.content and choices[].message.tool_calls[].function.arguments
 * without mutating the original completion object.
 */
export function unmaskCompletion(completion: Record<string, unknown>, placeholders: Record<string, string>): Record<string, unknown> {
  if (!placeholders || Object.keys(placeholders).length === 0) return completion;
  const out: Record<string, unknown> = { ...completion };
  const choices = completion.choices;
  if (!Array.isArray(choices)) return out;
  out.choices = choices.map((ch) => {
    if (!ch || typeof ch !== "object") return ch;
    const message = (ch as { message?: Record<string, unknown> }).message;
    if (!message || typeof message !== "object") return ch;
    const msg: Record<string, unknown> = { ...message };
    if (typeof msg.content === "string") msg.content = unmaskSensitiveData(msg.content, placeholders);
    const toolCalls = msg.tool_calls;
    if (Array.isArray(toolCalls)) {
      msg.tool_calls = toolCalls.map((tc) => {
        if (!tc || typeof tc !== "object") return tc;
        const fn = (tc as { function?: Record<string, unknown> }).function;
        if (!fn || typeof fn.arguments !== "string") return tc;
        return { ...(tc as object), function: { ...fn, arguments: unmaskSensitiveData(fn.arguments as string, placeholders) } };
      });
    }
    return { ...(ch as object), message: msg };
  });
  return out;
}