/**
 * Privacy redaction — pure, linear regexes only (no catastrophic backtracking).
 * Detects and replaces sensitive tokens with stable placeholders.
 */

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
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

  const apply = (re: RegExp, placeholder: string, type: string) => {
    const matches = out.match(re);
    if (matches && matches.length > 0) {
      out = out.replace(re, placeholder);
      redactions.push({ type, count: matches.length });
    }
  };

  apply(PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]", "private_key");
  apply(BEARER_RE, "[REDACTED_BEARER]", "bearer");
  apply(API_KEY_RE, "[REDACTED_API_KEY]", "api_key");
  apply(EMAIL_RE, "[REDACTED_EMAIL]", "email");
  apply(SSN_RE, "[REDACTED_SSN]", "ssn");

  return { redactedText: out, redactions };
}