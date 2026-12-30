/**
 * Limited JSON Schema subset validator for the deterministic cascade (Commit 10).
 *
 * Supported keywords: type, properties, required, enum, const, items,
 * additionalProperties (boolean), minimum, maximum, minLength, maxLength.
 * Hard caps: maxDepth 8, maxNodes 512, maxSchemaBytes 8192. No eval, no
 * fetch, no remote $ref — an unsupported keyword makes the schema
 * unsupported (pre-dispatch rejection), never a silent pass.
 */

export interface SchemaValidation { ok: boolean; errors: string[]; }
export interface SchemaSupport { supported: boolean; reason: string | null; }

const MAX_DEPTH = 8;
const MAX_NODES = 512;
const MAX_BYTES = 8192;
const SUPPORTED = new Set(["type", "properties", "required", "enum", "const", "items", "additionalProperties", "minimum", "maximum", "minLength", "maxLength"]);

export function checkSchemaSupport(schema: unknown): SchemaSupport {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return { supported: false, reason: "schema_not_object" };
  try {
    if (Buffer.byteLength(JSON.stringify(schema)) > MAX_BYTES) return { supported: false, reason: "schema_too_large" };
  } catch { return { supported: false, reason: "invalid_schema" }; }
  let nodes = 0;
  const walk = (node: unknown, depth: number): boolean => {
    if (depth > MAX_DEPTH) return false;
    if (typeof node !== "object" || node === null || Array.isArray(node)) return false;
    nodes += 1;
    if (nodes > MAX_NODES) return false;
    for (const [key, value] of Object.entries(node)) {
      if (!SUPPORTED.has(key)) return false;
      const scalar = (v: unknown) => v === null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v);
      switch (key) {
        case "properties":
          if (!value || typeof value !== "object" || Array.isArray(value) || !Object.values(value).every(v => walk(v, depth + 1))) return false;
          break;
        case "items": if (!walk(value, depth + 1)) return false; break;
        case "type": if (typeof value !== "string" || !["object","array","string","integer","number","boolean","null"].includes(value)) return false; break;
        case "required": if (!Array.isArray(value) || !value.every(v => typeof v === "string")) return false; break;
        case "additionalProperties": if (typeof value !== "boolean") return false; break;
        case "enum": if (!Array.isArray(value) || !value.length || !value.every(scalar)) return false; break;
        case "const": if (!scalar(value)) return false; break;
        case "minimum": case "maximum": if (!Number.isFinite(value)) return false; break;
        case "minLength": case "maxLength": if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return false; break;
        default: return false;
      }
    }
    return true;
  };
  return walk(schema, 0) ? { supported: true, reason: null } : { supported: false, reason: "unsupported_keyword_or_limit" };
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function validateNode(value: unknown, schema: Record<string, unknown>, path: string, errors: string[]): void {
  const t = schema.type;
  if (t !== undefined) {
    const types = Array.isArray(t) ? t : [t];
    if (!types.includes(typeOf(value)) && !(types.includes("integer") && Number.isInteger(value))) { errors.push(`${path}: expected ${types.join("|")}, got ${typeOf(value)}`); return; }
  }
  if ("const" in schema && value !== schema.const) errors.push(`${path}: const mismatch`);
  if ("enum" in schema && Array.isArray(schema.enum) && !schema.enum.includes(value)) errors.push(`${path}: enum mismatch`);
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(`${path}: below minimum`);
    if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(`${path}: above maximum`);
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(`${path}: too short`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push(`${path}: too long`);
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, i) => validateNode(item, schema.items as Record<string, unknown>, `${path}[${i}]`, errors));
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, unknown>;
    for (const [key, sub] of Object.entries(props)) {
      if (Object.hasOwn(obj, key)) validateNode(obj[key], sub as Record<string, unknown>, `${path}.${key}`, errors);
    }
    for (const req of (schema.required as string[] | undefined) ?? []) {
      if (!Object.hasOwn(obj, req)) errors.push(`${path}: missing required ${req}`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) if (!Object.hasOwn(props, key)) errors.push(`${path}: unexpected property ${key}`);
    }
  }
}

export function validateAgainstSchema(value: unknown, schema: unknown): SchemaValidation {
  if (!checkSchemaSupport(schema).supported) return { ok: false, errors: ["unsupported_schema"] };
  const errors: string[] = [];
  validateNode(value, schema as Record<string, unknown>, "$", errors);
  return { ok: errors.length === 0, errors };
}

/** Tool-call validation: declared name + JSON-object arguments. */
export function validateToolCalls(toolCalls: unknown, declared: readonly { name: string; parameters?: unknown }[]): SchemaValidation {
  const errors: string[] = [];
  if (!Array.isArray(toolCalls) || !toolCalls.length || toolCalls.length > 128) return { ok: false, errors: ["invalid_tool_calls"] };
  const names = new Map(declared.map((t) => [t.name, t]));
  for (const call of toolCalls) {
    const fn = (call as { function?: { name?: string; arguments?: string } } | null)?.function;
    if (!fn || typeof fn.name !== "string" || !names.has(fn.name)) { errors.push("undeclared_tool"); continue; }
    const schema = names.get(fn.name)?.parameters;
    try {
      if (typeof fn.arguments !== "string") throw new Error();
      const args = JSON.parse(fn.arguments);
      if (!args || typeof args !== "object" || Array.isArray(args) ||
          (schema !== undefined && !validateAgainstSchema(args, schema).ok)) errors.push("invalid_tool_arguments");
    } catch { errors.push("invalid_tool_arguments"); }
  }
  return { ok: errors.length === 0, errors };
}