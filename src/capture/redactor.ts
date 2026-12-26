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
  "x-access-token",
  "x-refresh-token",
  "x-id-token",
  "x-session-id",
  "x-session-token",
  "x-amz-security-token",
  "x-goog-api-key",
  "stripe-signature",
  "x-hub-signature-256",
  "apikey",
  "sec-websocket-protocol",
  "www-authenticate",
]);

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:code|(?:.*[-_])?(?:token|key|api[_-]?key|apikey|secret|passw(or)?d|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|oauth[_-]?token|csrf[_-]?token|jwt|session|sid|sig|signature|auth|credential|x-amz-signature|x-amz-credential|x-amz-security-token))$/i;

const SENSITIVE_KEY_RE =
  /(passw(or)?d|secret|token|api[_-]?key|apikey|authorization|cookie|csrf|xsrf|session[_-]?id|session|private[_-]?key|client[_-]?secret|credit[_-]?card|card[_-]?number|bank[_-]?account|iban|cvv|ssn|access[_-]?key|webhook|credential|auth[_-]?code)|(?:^|[^a-zA-Z0-9])(pan|pin|otp|totp|mfa|sid)(?:[^a-zA-Z0-9]|$)/i;

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g;
const BEARER_RE = /\b(Bearer|Basic|Token|Digest|ApiKey|SSWS|OAuth)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const API_KEY_PREFIX_RE =
  /\b(sk|pk|ghp|gho|ghs|glpat|nvapi|tvly|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/gi;
const CLOUD_TOKEN_RE =
  /\b(?:AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,}|SG\.[A-Za-z0-9._-]{20,}|ATATT[A-Za-z0-9._-]{20,})/g;

export interface RedactionContext {
  count: number;
}

export function createRedactionPlaceholder(rawValue: string): string {
  const hash = createHash("sha256").update(rawValue).digest("hex").slice(0, 8);
  return `[REDACTED:${hash}]`;
}

export function redactStringSecrets(value: string, ctx: RedactionContext): string {
  let out = value;
  out = out.replace(PEM_PRIVATE_KEY_RE, (match) => {
    ctx.count += 1;
    return createRedactionPlaceholder(match);
  });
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
  out = out.replace(CLOUD_TOKEN_RE, (match) => {
    ctx.count += 1;
    return createRedactionPlaceholder(match);
  });
  return out;
}

function redactParamString(
  rawParams: string,
  ctx: RedactionContext
): { value: string; mutated: boolean } {
  const params = new URLSearchParams(rawParams);
  let mutated = false;
  for (const [key, val] of Array.from(params.entries())) {
    if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
      params.set(key, createRedactionPlaceholder(val));
      ctx.count += 1;
      mutated = true;
    } else {
      const cleaned = redactStringSecrets(val, ctx);
      if (cleaned !== val) {
        params.set(key, cleaned);
        mutated = true;
      }
    }
  }
  return { value: mutated ? params.toString() : rawParams, mutated };
}

function redactUrlHash(rawHash: string, ctx: RedactionContext): { value: string; mutated: boolean } {
  if (rawHash.length <= 1) return { value: rawHash, mutated: false };
  const body = rawHash.slice(1);
  const qIndex = body.indexOf("?");
  if (qIndex >= 0) {
    const hashPath = body.slice(0, qIndex);
    const hashQuery = body.slice(qIndex + 1);
    const cleanedPath = redactStringSecrets(hashPath, ctx);
    const queryRes = redactParamString(hashQuery, ctx);
    const mutated = cleanedPath !== hashPath || queryRes.mutated;
    return { value: mutated ? `#${cleanedPath}?${queryRes.value}` : rawHash, mutated };
  }
  if (body.includes("=")) {
    const looksLikeKv = body
      .split("&")
      .every((part) => /^[a-zA-Z0-9_.-]+=/.test(part));
    if (looksLikeKv) {
      const kvRes = redactParamString(body, ctx);
      return { value: kvRes.mutated ? `#${kvRes.value}` : rawHash, mutated: kvRes.mutated };
    }
  }
  const cleaned = redactStringSecrets(body, ctx);
  return { value: cleaned !== body ? `#${cleaned}` : rawHash, mutated: cleaned !== body };
}

export function redactUrl(rawUrl: string, ctx: RedactionContext): string {
  try {
    const parsed = new URL(rawUrl);
    let mutated = false;
    if (parsed.username) {
      parsed.username = createRedactionPlaceholder(parsed.username);
      ctx.count += 1;
      mutated = true;
    }
    if (parsed.password) {
      parsed.password = createRedactionPlaceholder(parsed.password);
      ctx.count += 1;
      mutated = true;
    }
    for (const [key, val] of Array.from(parsed.searchParams.entries())) {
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
    if (parsed.hash) {
      const hashRes = redactUrlHash(parsed.hash, ctx);
      if (hashRes.mutated) {
        parsed.hash = hashRes.value;
        mutated = true;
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
    if (UNSAFE_KEYS.has(lowerKey)) continue;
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
  const record = value as Record<string, unknown>;
  const kvNameMatches = [record.name, record.key].some(
    (candidate) => typeof candidate === "string" && SENSITIVE_KEY_RE.test(candidate)
  );
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(record)) {
    if (UNSAFE_KEYS.has(key)) continue;
    if (SENSITIVE_KEY_RE.test(key) && val !== null && val !== undefined && val !== "") {
      out[key] = createRedactionPlaceholder(
        typeof val === "string" ? val : JSON.stringify(val)
      );
      ctx.count += 1;
    } else if (
      kvNameMatches &&
      key === "value" &&
      val !== null &&
      val !== undefined &&
      val !== "" &&
      typeof val !== "object"
    ) {
      out[key] = createRedactionPlaceholder(String(val));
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
      if (UNSAFE_KEYS.has(key)) continue;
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

function redactMultipartBody(trimmed: string, ctx: RedactionContext): string {
  const firstLineEnd = trimmed.search(/\r?\n/);
  const boundary = firstLineEnd >= 0 ? trimmed.slice(0, firstLineEnd).trim() : "";
  if (!boundary.startsWith("--")) {
    return redactStringSecrets(trimmed, ctx);
  }
  const parts = trimmed.split(boundary);
  const redactedParts = parts.map((part) => {
    if (!part || part.trim() === "--" || part.trim() === "") return part;
    const sepMatch = part.match(/\r?\n\r?\n/);
    if (!sepMatch || sepMatch.index === undefined) {
      return redactStringSecrets(part, ctx);
    }
    const headerBlock = part.slice(0, sepMatch.index);
    const sep = sepMatch[0];
    const bodyWithEnding = part.slice(sepMatch.index + sep.length);
    const trailingMatch = bodyWithEnding.match(/(\r?\n)$/);
    const trailing = trailingMatch ? trailingMatch[1] : "";
    const rawBody = trailing
      ? bodyWithEnding.slice(0, -trailing.length)
      : bodyWithEnding;
    const nameMatch = headerBlock.match(
      /content-disposition\s*:[^\r\n]*?\bname\s*=\s*(?:"([^"]*)"|([^;\r\n]+))/i
    );
    const fieldName = (nameMatch?.[1] ?? nameMatch?.[2] ?? "").trim();
    const cleanedHeaders = redactStringSecrets(headerBlock, ctx);
    let cleanedBody: string;
    if (fieldName && SENSITIVE_KEY_RE.test(fieldName) && rawBody.length > 0) {
      cleanedBody = createRedactionPlaceholder(rawBody);
      ctx.count += 1;
    } else {
      cleanedBody = redactStringSecrets(rawBody, ctx);
    }
    return `${cleanedHeaders}${sep}${cleanedBody}${trailing}`;
  });
  return redactStringSecrets(redactedParts.join(boundary), ctx);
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
  if (
    trimmed.startsWith("--") &&
    /content-disposition\s*:\s*form-data\s*;/i.test(trimmed)
  ) {
    const cleaned = redactMultipartBody(trimmed, ctx);
    const clipped = cleaned.length > 500 ? `${cleaned.slice(0, 500)}...[truncated]` : cleaned;
    return { redacted: clipped, schema: "multipart" };
  }
  if (
    trimmed.includes("=") &&
    !trimmed.includes("<") &&
    !/[\r\n]/.test(trimmed) &&
    !trimmed.startsWith("--")
  ) {
    // Handle application/x-www-form-urlencoded bodies
    try {
      const params = new URLSearchParams(trimmed);
      const obj: Record<string, unknown> = {};
      for (const [k, v] of params.entries()) {
        if (UNSAFE_KEYS.has(k)) continue;
        obj[k] = v;
      }
      const redacted = redactJsonValue(obj, ctx);
      return { redacted, schema: inferJsonSchema(redacted) };
    } catch {
      // Fall through
    }
  }
  const cleaned = redactStringSecrets(trimmed, ctx);
  const clipped = cleaned.length > 500 ? `${cleaned.slice(0, 500)}...[truncated]` : cleaned;
  return { redacted: clipped, schema: "text" };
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
