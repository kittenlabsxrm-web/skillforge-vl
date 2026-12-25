import { createHash } from "node:crypto";
import type { RedactedNetworkEvent } from "../schema/skillpack.js";

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
  "proxy-authorization",
]);

const SENSITIVE_QUERY_PARAM_RE =
  /^(token|key|api[_-]?key|secret|passw(or)?d|access[_-]?token|refresh[_-]?token|id[_-]?token|session|sid|sig|signature|auth|credential)$/i;

const SENSITIVE_KEY_RE =
  /(passw(or)?d|secret|token|api[_-]?key|apikey|authorization|cookie|csrf|xsrf|session[_-]?id|private[_-]?key|client[_-]?secret|credit[_-]?card|cvv|ssn)/i;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const API_KEY_PREFIX_RE = /\b(sk|pk|ghp|gho|ghs|glpat|nvapi|tvly|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/gi;

export interface RedactionContext {
  count: number;
}

export function createRedactionPlaceholder(rawValue: string): string {
  const hash = createHash("sha256").update(rawValue).digest("hex").slice(0, 8);
  return `[REDACTED:${hash}]`;
}

export function redactStringSecrets(value: string, ctx: RedactionContext): string {
  let out = value;
  out = out.replace(BEARER_RE, (match) => {
    ctx.count += 1;
    const scheme = match.split(/\s+/)[0] ?? "Auth";
    return `${scheme} ${createRedactionPlaceholder(match)}`;
  });
  out = out.replace(JWT_RE, (match) => {
    ctx.count += 1;
    return createRedactionPlaceholder(match);
  });
  out = out.replace(API_KEY_PREFIX_RE, (match) => {
    ctx.count += 1;
    return createRedactionPlaceholder(match);
  });
  return out;
}

export function redactUrl(rawUrl: string, ctx: RedactionContext): string {
  try {
    const parsed = new URL(rawUrl);
    let mutated = false;
    for (const [key, val] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, createRedactionPlaceholder(val));
        ctx.count += 1;
        mutated = true;
      } else {
        const cleaned = redactStringSecrets(val, ctx);
        if (cleaned !== val) {
          parsed.searchParams.set(key, cleaned);
          mutated = true;
        }
      }
    }
    return mutated ? parsed.toString() : rawUrl;
  } catch {
    return redactStringSecrets(rawUrl, ctx);
  }
}

export function redactHeaders(
  headers: Record<string, string>,
  ctx: RedactionContext
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const lowerKey = rawKey.toLowerCase();
    if (SENSITIVE_HEADER_NAMES.has(lowerKey)) {
      result[lowerKey] = createRedactionPlaceholder(rawVal);
      ctx.count += 1;
    } else {
      result[lowerKey] = redactStringSecrets(rawVal, ctx);
    }
  }
  return result;
}

export function redactJsonValue(value: unknown, ctx: RedactionContext): unknown {
  if (typeof value === "string") {
    return redactStringSecrets(value, ctx);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, ctx));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(key) && val !== null && val !== undefined && val !== "") {
      out[key] = createRedactionPlaceholder(
        typeof val === "string" ? val : JSON.stringify(val)
      );
      ctx.count += 1;
    } else {
      out[key] = redactJsonValue(val, ctx);
    }
  }
  return out;
}

export function inferJsonSchema(value: unknown, maxDepth = 4): unknown {
  if (maxDepth <= 0) return "any";
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    return [inferJsonSchema(value[0], maxDepth - 1)];
  }
  if (typeof value === "object") {
    const shape: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      shape[key] = inferJsonSchema(val, maxDepth - 1);
    }
    return shape;
  }
  if (typeof value === "string" && value.startsWith("[REDACTED:")) {
    return "redacted_string";
  }
  return typeof value;
}

export function redactInputValue(
  value: string,
  fieldType: string | undefined,
  fieldName: string | undefined
): { value: string; redacted: boolean } {
  const isPasswordType = (fieldType ?? "").toLowerCase() === "password";
  const isSensitiveName = fieldName ? SENSITIVE_KEY_RE.test(fieldName) : false;
  if (isPasswordType || isSensitiveName) {
    return { value: createRedactionPlaceholder(value), redacted: true };
  }
  const ctx: RedactionContext = { count: 0 };
  const cleaned = redactStringSecrets(value, ctx);
  return { value: cleaned, redacted: ctx.count > 0 };
}

export interface RawNetworkEventInput {
  requestId: string;
  timestampIso: string;
  elapsedMs: number;
  resourceType: string;
  method: string;
  url: string;
  status?: number;
  durationMs?: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  requestBodyText?: string;
  responseBodyText?: string;
  relatedStepIndex?: number;
}

function parseBodySafely(
  text: string | undefined,
  ctx: RedactionContext
): { redacted: unknown; schema: unknown } {
  if (!text || text.trim().length === 0) {
    return { redacted: undefined, schema: undefined };
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      const redacted = redactJsonValue(parsed, ctx);
      const schema = inferJsonSchema(redacted);
      return { redacted, schema };
    } catch {
      // Fall through to plain text redaction
    }
  }
  if (trimmed.includes("=") && !trimmed.includes("<")) {
    // Handle application/x-www-form-urlencoded bodies
    try {
      const params = new URLSearchParams(trimmed);
      const obj: Record<string, unknown> = {};
      for (const [k, v] of params.entries()) {
        obj[k] = v;
      }
      const redacted = redactJsonValue(obj, ctx);
      return { redacted, schema: inferJsonSchema(redacted) };
    } catch {
      // Fall through
    }
  }
  const clipped = trimmed.length > 500 ? `${trimmed.slice(0, 500)}...[truncated]` : trimmed;
  return { redacted: redactStringSecrets(clipped, ctx), schema: "text" };
}

export function redactNetworkEvent(raw: RawNetworkEventInput): RedactedNetworkEvent {
  const ctx: RedactionContext = { count: 0 };
  const url = redactUrl(raw.url, ctx);
  const requestHeaders = redactHeaders(raw.requestHeaders, ctx);
  const responseHeaders = redactHeaders(raw.responseHeaders, ctx);
  const reqBody = parseBodySafely(raw.requestBodyText, ctx);
  const resBody = parseBodySafely(raw.responseBodyText, ctx);

  return {
    requestId: raw.requestId,
    timestampIso: raw.timestampIso,
    elapsedMs: raw.elapsedMs,
    resourceType: raw.resourceType,
    method: raw.method.toUpperCase(),
    url,
    status: raw.status,
    durationMs: raw.durationMs,
    requestHeaders,
    responseHeaders,
    requestBodyRedacted: reqBody.redacted,
    requestBodySchema: reqBody.schema,
    responseBodyRedacted: resBody.redacted,
    responseBodySchema: resBody.schema,
    redactedFieldCount: ctx.count,
    relatedStepIndex: raw.relatedStepIndex,
  };
}
