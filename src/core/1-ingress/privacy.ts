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
}

export function redactSensitiveData(text: string): RedactionResult {
  let out = text;
  const redactions: Redaction[] = [];

  const apply = (re: RegExp, placeholder: string, type: string, replacer?: (m: string) => string) => {
    const matches = out.match(re);
    if (matches && matches.length > 0) {
      out = out.replace(re, replacer ? replacer : () => placeholder);
      redactions.push({ type, count: matches.length });
    }
  };

  apply(PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]", "private_key");
  apply(BEARER_RE, "[REDACTED_BEARER]", "bearer");
  apply(API_KEY_RE, "[REDACTED_API_KEY]", "api_key");
  apply(EMAIL_RE, "[REDACTED_EMAIL]", "email");
  apply(SSN_RE, "[REDACTED_SSN]", "ssn");
  apply(SECRET_RE, "", "secret", (m) => `${m.split(":")[0].split("=")[0]}=[REDACTED_SECRET]`);
  apply(PHONE_RE, "[REDACTED_PHONE]", "phone");

  return { redactedText: out, redactions };
}