import {
  redactJsonValue,
  redactStringSecrets,
} from "../src/capture/redactor.js";
import { enforceEvidenceBindings } from "../src/compiler/skill-compiler.js";
import { buildMcpServerSource } from "../src/generator/skill-emitter.js";
import {
  DEFAULT_LIGHTNING_MODEL,
  DEFAULT_NEBIUS_BASE_URL,
  DEFAULT_SUPER_VL_MODEL,
  LIGHTNING_PRICING_USD_PER_1M,
  SUPER_VL_PRICING_USD_PER_1M,
  assertDirectNebiusBaseUrl,
  estimateCostUsd,
  type ChatContentPart,
  type ModelPricingUsdPer1M,
} from "../src/nebius/client.js";
import {
  SelectorCandidateSchema,
  type CapturedInteraction,
  type LoadedSkillPack,
  type RedactedNetworkEvent,
} from "../src/schema/skillpack.js";
import {
  WorkflowIRSchema,
  type WorkflowIR,
} from "../src/schema/workflow-ir.js";
import {
  executeHostedOrderDeskRefund,
  handleOrderDeskDemo,
} from "./orderdesk-demo.js";

export interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  ASSETS: AssetsBinding;
  NEBIUS_API_KEY?: string;
  TAVILY_API_KEY?: string;
  NEBIUS_BASE_URL?: string;
  NEBIUS_SUPER_VL_MODEL?: string;
  NEBIUS_LIGHTNING_MODEL?: string;
  DAILY_FREE_COMPILE_LIMIT?: string;
}

interface CompileRequestBody {
  mode?: "skillpack" | "mp4_draft";
  skillName?: string;
  interactions?: unknown[];
  network?: unknown[];
  frames?: string[];
  ablationMode?: "multimodal" | "text_only";
  useLightningTriage?: boolean;
  openApiQuery?: string;
  byokNebiusKey?: string;
}

interface TavilyResultItem {
  title: string;
  url: string;
  content: string;
}

interface QuotaState {
  day: string;
  used: number;
  perIp: Map<string, number>;
}

const quotaState: QuotaState = {
  day: "",
  used: 0,
  perIp: new Map<string, number>(),
};

const COMPILE_MAX_BYTES = 6_000_000;
const DOWNLOAD_MCP_MAX_BYTES = 512_000;
const REPLAY_LIVE_MAX_BYTES = 32_768;
const MAX_FRAME_DATA_URL_LENGTH = 1_500_000;
const ALLOWED_FRAME_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;
const ALLOWED_PET_STATUSES = new Set(["available", "pending", "sold"]);

interface ReplayLiveRequestBody {
  flagshipId?: unknown;
  params?: unknown;
}

function readTrimmedString(value: unknown, fallback: string, maxLen: number): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, maxLen);
}

async function safeParseJsonResponse(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function handleReplayLive(request: Request): Promise<Response> {
  if (!isJsonContentType(request)) {
    return jsonResponse(
      { error: "UNSUPPORTED_MEDIA_TYPE", message: "Content-Type must include application/json." },
      415
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await readJsonWithByteLimit(request, REPLAY_LIVE_MAX_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse(
        { error: "PAYLOAD_TOO_LARGE", message: "Maximum payload size is 32 KB." },
        413
      );
    }
    return jsonResponse(
      { error: "INVALID_JSON", message: "Request body must be valid JSON." },
      400
    );
  }

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return jsonResponse(
      { error: "INVALID_JSON", message: "Request body must be a JSON object." },
      400
    );
  }

  const body = rawBody as ReplayLiveRequestBody;
  const flagshipId = typeof body.flagshipId === "string" ? body.flagshipId.trim() : "";
  const params =
    body.params && typeof body.params === "object" && !Array.isArray(body.params)
      ? (body.params as Record<string, unknown>)
      : {};

  const startedAt = Date.now();

  try {
    if (flagshipId === "openstreetmap-search") {
      const query = readTrimmedString(params["query"] ?? params["q"], "Tokyo ramen", 120);
      const verifyUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=jsonv2&limit=5`;
      const jsonRpcRequest = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "openstreetmap_search_places",
          arguments: { query },
        },
      };

      const res = await fetch(verifyUrl, {
        method: "GET",
        headers: {
          "User-Agent": "SkillForge-VL/0.1 (https://skillforge.kittenlabs.dev)",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(10000),
      });
      const runtimeMs = Date.now() - startedAt;
      const payload = await safeParseJsonResponse(res);
      const rawItems = Array.isArray(payload) ? payload.slice(0, 5) : [];
      const places = rawItems.map((item) => {
        const rec =
          item && typeof item === "object" && !Array.isArray(item)
            ? (item as Record<string, unknown>)
            : {};
        return {
          displayName: typeof rec["display_name"] === "string" ? rec["display_name"] : "",
          lat: typeof rec["lat"] === "string" ? rec["lat"] : "",
          lon: typeof rec["lon"] === "string" ? rec["lon"] : "",
          type: typeof rec["type"] === "string" ? rec["type"] : "",
        };
      });
      const readbackVerified = res.ok && Array.isArray(payload);

      logEvent("replay_live", { flagshipId, httpStatus: res.status, runtimeMs, readbackVerified });

      return jsonResponse({
        ok: res.ok,
        flagshipId,
        toolName: "openstreetmap_search_places",
        jsonRpcRequest,
        runtimeMs,
        runtimeLlmCalls: 0,
        runtimeCostUsd: 0,
        httpStatus: res.status,
        readbackVerified,
        verifyUrl,
        summary: res.ok
          ? `Returned ${places.length} OpenStreetMap place(s) for "${query}" with 0 LLM calls.`
          : `OpenStreetMap Nominatim returned HTTP ${res.status}.`,
        resultPreview: { places },
      });
    }

    if (flagshipId === "hn-algolia-research-search") {
      const query = readTrimmedString(params["query"] ?? params["q"], "NVIDIA Blackwell", 120);
      const verifyUrl = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=5`;
      const jsonRpcRequest = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "hn_algolia_search_stories",
          arguments: { query },
        },
      };

      const res = await fetch(verifyUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10000),
      });
      const runtimeMs = Date.now() - startedAt;
      const payload = await safeParseJsonResponse(res);
      const hits =
        payload &&
        typeof payload === "object" &&
        !Array.isArray(payload) &&
        Array.isArray((payload as Record<string, unknown>)["hits"])
          ? ((payload as Record<string, unknown>)["hits"] as unknown[]).slice(0, 5)
          : [];
      const stories = hits.map((hit) => {
        const rec =
          hit && typeof hit === "object" && !Array.isArray(hit)
            ? (hit as Record<string, unknown>)
            : {};
        return {
          title: typeof rec["title"] === "string" ? rec["title"] : "",
          points: typeof rec["points"] === "number" ? rec["points"] : 0,
          url: typeof rec["url"] === "string" ? rec["url"] : "",
        };
      });
      const readbackVerified =
        res.ok &&
        Boolean(
          payload &&
            typeof payload === "object" &&
            !Array.isArray(payload) &&
            Array.isArray((payload as Record<string, unknown>)["hits"])
        );

      logEvent("replay_live", { flagshipId, httpStatus: res.status, runtimeMs, readbackVerified });

      return jsonResponse({
        ok: res.ok,
        flagshipId,
        toolName: "hn_algolia_search_stories",
        jsonRpcRequest,
        runtimeMs,
        runtimeLlmCalls: 0,
        runtimeCostUsd: 0,
        httpStatus: res.status,
        readbackVerified,
        verifyUrl,
        summary: res.ok
          ? `Returned ${stories.length} Hacker News story result(s) for "${query}" with 0 LLM calls.`
          : `HN Algolia returned HTTP ${res.status}.`,
        resultPreview: { stories },
      });
    }

    if (flagshipId === "swagger-petstore-write") {
      let id: number;
      if (params["id"] === undefined || params["id"] === null || params["id"] === "") {
        id = 900000 + Math.floor(Math.random() * 90000);
      } else {
        const parsedId = Number(params["id"]);
        if (!Number.isInteger(parsedId) || parsedId <= 0 || parsedId > 999_999_999) {
          return jsonResponse(
            { error: "INVALID_PARAMS", message: "params.id must be a positive integer." },
            400
          );
        }
        id = parsedId;
      }

      const name = readTrimmedString(params["name"], "SkillForge-Live-Asset", 80);
      const rawStatus = params["status"];
      let status = "available";
      if (rawStatus !== undefined && rawStatus !== null && rawStatus !== "") {
        if (typeof rawStatus !== "string" || !ALLOWED_PET_STATUSES.has(rawStatus)) {
          return jsonResponse(
            {
              error: "INVALID_PARAMS",
              message: 'params.status must be "available", "pending", or "sold".',
            },
            400
          );
        }
        status = rawStatus;
      }

      const createUrl = "https://petstore3.swagger.io/api/v3/pet";
      const verifyUrl = `https://petstore3.swagger.io/api/v3/pet/${id}`;
      const jsonRpcRequest = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "petstore_create_record",
          arguments: { id, name, status },
        },
      };

      const postRes = await fetch(createUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ id, name, photoUrls: [], status }),
        signal: AbortSignal.timeout(10000),
      });
      const createdRecord = await safeParseJsonResponse(postRes);

      const getRes = await fetch(verifyUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10000),
      });
      const readbackRecord = await safeParseJsonResponse(getRes);
      const runtimeMs = Date.now() - startedAt;

      const readbackName =
        readbackRecord && typeof readbackRecord === "object" && !Array.isArray(readbackRecord)
          ? (readbackRecord as Record<string, unknown>)["name"]
          : undefined;
      const readbackVerified = postRes.ok && getRes.ok && readbackName === name;

      logEvent("replay_live", {
        flagshipId,
        httpStatus: postRes.status,
        readbackStatus: getRes.status,
        runtimeMs,
        readbackVerified,
      });

      return jsonResponse({
        ok: postRes.ok && readbackVerified,
        flagshipId,
        toolName: "petstore_create_record",
        jsonRpcRequest,
        runtimeMs,
        runtimeLlmCalls: 0,
        runtimeCostUsd: 0,
        httpStatus: postRes.status,
        readbackVerified,
        verifyUrl,
        summary: readbackVerified
          ? `Created Petstore record #${id} ("${name}") and independently verified via GET read-back.`
          : `Petstore POST HTTP ${postRes.status}, GET read-back HTTP ${getRes.status} (verified=${String(readbackVerified)}).`,
        resultPreview: {
          createdRecord,
          readbackRecord,
        },
      });
    }

    if (flagshipId === "orderdesk-refund") {
      const orderId = readTrimmedString(params["orderId"], "ORD-8802", 32);
      let amount = 64.5;
      if (params["amount"] !== undefined && params["amount"] !== null && params["amount"] !== "") {
        const parsedAmount = Number(params["amount"]);
        if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
          return jsonResponse(
            { error: "INVALID_PARAMS", message: "params.amount must be a finite positive number." },
            400
          );
        }
        amount = parsedAmount;
      }
      const reason = readTrimmedString(params["reason"], "Judge live replay", 120);
      const jsonRpcRequest = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "orderdesk_refund_order",
          arguments: { orderId, amount, reason },
        },
      };

      const result = executeHostedOrderDeskRefund({ orderId, amount, reason });
      const runtimeMs = Date.now() - startedAt;

      if (!result.ok || !result.persistedOrder) {
        return jsonResponse(
          {
            error: "ORDER_NOT_FOUND",
            message: "Order not found in hosted OrderDesk sandbox.",
          },
          result.status
        );
      }

      logEvent("replay_live", {
        flagshipId,
        orderId,
        httpStatus: 200,
        runtimeMs,
        readbackVerified: result.readbackVerified,
      });

      return jsonResponse({
        ok: true,
        flagshipId,
        toolName: "orderdesk_refund_order",
        jsonRpcRequest,
        runtimeMs,
        runtimeLlmCalls: 0,
        runtimeCostUsd: 0,
        httpStatus: 200,
        readbackVerified: result.readbackVerified,
        verifyUrl: "/demo/orderdesk/api/orders",
        summary: `Refunded ${result.persistedOrder.id} ($${Number(result.persistedOrder.refundAmount ?? 0).toFixed(2)}) in hosted OrderDesk sandbox and verified read-back.`,
        resultPreview: {
          persistedOrder: result.persistedOrder,
        },
      });
    }

    return jsonResponse(
      {
        error: "UNSUPPORTED_FLAGSHIP",
        message: "Unsupported flagshipId. Allowed values: openstreetmap-search, hn-algolia-research-search, swagger-petstore-write, orderdesk-refund.",
      },
      400
    );
  } catch (err) {
    logEvent("replay_live_error", { flagshipId, error: String(err).slice(0, 200) });
    return jsonResponse(
      {
        error: "REPLAY_FAILED",
        message: "Upstream live replay failed or timed out.",
      },
      502
    );
  }
}

class PayloadTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`Payload exceeds maximum size of ${maxBytes} bytes.`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

function isJsonContentType(request: Request): boolean {
  return (request.headers.get("content-type") ?? "").toLowerCase().includes("application/json");
}

async function readJsonWithByteLimit(request: Request, maxBytes: number): Promise<unknown> {
  const declaredLenHeader = request.headers.get("content-length");
  if (declaredLenHeader !== null) {
    const declaredLen = Number(declaredLenHeader);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  let bytes: Uint8Array;
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new PayloadTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
    bytes = new Uint8Array(buf);
  }

  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text);
}

function stripMarkdownCodeFences(text: string): string {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function toSyntheticInteractions(items: unknown[]): CapturedInteraction[] {
  const out: CapturedInteraction[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const stepIndex =
      typeof rec["stepIndex"] === "number" &&
      Number.isInteger(rec["stepIndex"]) &&
      rec["stepIndex"] > 0
        ? rec["stepIndex"]
        : i + 1;
    const type: CapturedInteraction["type"] =
      rec["type"] === "click" ||
      rec["type"] === "change" ||
      rec["type"] === "submit" ||
      rec["type"] === "navigate"
        ? rec["type"]
        : "click";

    let element: CapturedInteraction["element"];
    const rawEl = rec["element"];
    if (rawEl && typeof rawEl === "object" && !Array.isArray(rawEl)) {
      const elRec = rawEl as Record<string, unknown>;
      const rawSelectors = Array.isArray(elRec["selectors"]) ? elRec["selectors"] : [];
      const selectors = rawSelectors
        .map((s) => SelectorCandidateSchema.safeParse(s))
        .filter((r) => r.success)
        .map((r) => r.data);
      if (selectors.length > 0) {
        const rawBb = elRec["boundingBox"];
        const bb =
          rawBb && typeof rawBb === "object" && !Array.isArray(rawBb)
            ? (rawBb as Record<string, unknown>)
            : {};
        element = {
          tag: typeof elRec["tag"] === "string" && elRec["tag"] ? elRec["tag"] : "div",
          role: typeof elRec["role"] === "string" ? elRec["role"] : undefined,
          accessibleName:
            typeof elRec["accessibleName"] === "string" ? elRec["accessibleName"] : undefined,
          textPreview:
            typeof elRec["textPreview"] === "string" ? elRec["textPreview"] : undefined,
          attributes:
            elRec["attributes"] &&
            typeof elRec["attributes"] === "object" &&
            !Array.isArray(elRec["attributes"])
              ? (elRec["attributes"] as Record<string, string>)
              : {},
          boundingBox: {
            x: typeof bb["x"] === "number" ? bb["x"] : 0,
            y: typeof bb["y"] === "number" ? bb["y"] : 0,
            width: typeof bb["width"] === "number" && bb["width"] >= 0 ? bb["width"] : 0,
            height: typeof bb["height"] === "number" && bb["height"] >= 0 ? bb["height"] : 0,
          },
          inShadowDom: Boolean(elRec["inShadowDom"]),
          selectors,
        };
      }
    }

    out.push({
      stepIndex,
      timestampIso:
        typeof rec["timestampIso"] === "string"
          ? rec["timestampIso"]
          : new Date().toISOString(),
      elapsedMs:
        typeof rec["elapsedMs"] === "number" &&
        Number.isFinite(rec["elapsedMs"]) &&
        rec["elapsedMs"] >= 0
          ? rec["elapsedMs"]
          : 0,
      type,
      pageUrl: typeof rec["pageUrl"] === "string" ? rec["pageUrl"] : "",
      pageTitle: typeof rec["pageTitle"] === "string" ? rec["pageTitle"] : "",
      inputValue: typeof rec["inputValue"] === "string" ? rec["inputValue"] : undefined,
      inputRedacted: Boolean(rec["inputRedacted"]),
      beforeFrame: typeof rec["beforeFrame"] === "string" ? rec["beforeFrame"] : undefined,
      afterFrame: typeof rec["afterFrame"] === "string" ? rec["afterFrame"] : undefined,
      element,
    });
  }
  return out;
}

function toSyntheticNetworkEvents(items: unknown[]): RedactedNetworkEvent[] {
  const out: RedactedNetworkEvent[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec["method"] !== "string" || typeof rec["url"] !== "string") continue;

    const reqHeaders =
      rec["requestHeaders"] &&
      typeof rec["requestHeaders"] === "object" &&
      !Array.isArray(rec["requestHeaders"])
        ? (rec["requestHeaders"] as Record<string, string>)
        : {};
    const resHeaders =
      rec["responseHeaders"] &&
      typeof rec["responseHeaders"] === "object" &&
      !Array.isArray(rec["responseHeaders"])
        ? (rec["responseHeaders"] as Record<string, string>)
        : {};
    const resourceType =
      typeof rec["resourceType"] === "string" ? rec["resourceType"] : "fetch";

    out.push({
      requestId:
        typeof rec["requestId"] === "string" && rec["requestId"]
          ? rec["requestId"]
          : `req-${i + 1}`,
      timestampIso:
        typeof rec["timestampIso"] === "string"
          ? rec["timestampIso"]
          : new Date().toISOString(),
      elapsedMs:
        typeof rec["elapsedMs"] === "number" &&
        Number.isFinite(rec["elapsedMs"]) &&
        rec["elapsedMs"] >= 0
          ? rec["elapsedMs"]
          : 0,
      resourceType,
      method: rec["method"],
      url: rec["url"],
      status:
        typeof rec["status"] === "number" && Number.isInteger(rec["status"])
          ? rec["status"]
          : undefined,
      durationMs:
        typeof rec["durationMs"] === "number" && rec["durationMs"] >= 0
          ? rec["durationMs"]
          : undefined,
      requestHeaders: reqHeaders,
      responseHeaders: resHeaders,
      requestBodyRedacted: rec["requestBodyRedacted"],
      requestBodySchema: rec["requestBodySchema"],
      responseBodyRedacted: rec["responseBodyRedacted"],
      responseBodySchema: rec["responseBodySchema"],
      redactedFieldCount:
        typeof rec["redactedFieldCount"] === "number" && rec["redactedFieldCount"] >= 0
          ? rec["redactedFieldCount"]
          : 0,
      relatedStepIndex:
        typeof rec["relatedStepIndex"] === "number" &&
        Number.isInteger(rec["relatedStepIndex"]) &&
        rec["relatedStepIndex"] > 0
          ? rec["relatedStepIndex"]
          : undefined,
    });
  }
  return out;
}

function currentUtcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

function ensureQuotaDay(): void {
  const today = currentUtcDay();
  if (quotaState.day !== today) {
    quotaState.day = today;
    quotaState.used = 0;
    quotaState.perIp.clear();
  }
}

function getDailyLimit(env: Env): number {
  const parsed = Number(env.DAILY_FREE_COMPILE_LIMIT ?? "12");
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 12;
}

function getPerIpLimit(env: Env): number {
  return Math.min(6, getDailyLimit(env));
}

function getClientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") || "local";
}

function getRemainingQuota(env: Env, ip?: string): number {
  ensureQuotaDay();
  const globalRemaining = Math.max(0, getDailyLimit(env) - quotaState.used);
  if (!ip) return globalRemaining;
  const ipUsed = quotaState.perIp.get(ip) ?? 0;
  const ipRemaining = Math.max(0, getPerIpLimit(env) - ipUsed);
  return Math.min(globalRemaining, ipRemaining);
}

function consumeFreeQuota(env: Env, ip: string): boolean {
  const remaining = getRemainingQuota(env, ip);
  if (remaining <= 0) return false;
  quotaState.used += 1;
  quotaState.perIp.set(ip, (quotaState.perIp.get(ip) ?? 0) + 1);
  return true;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function logEvent(event: string, meta: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...meta }));
}

async function fetchTavilySources(
  query: string,
  apiKey: string
): Promise<TavilyResultItem[]> {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      query,
      max_results: 3,
      search_depth: "basic",
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  return (data.results ?? []).slice(0, 3).map((r) => ({
    title: r.title ?? "Untitled",
    url: r.url ?? "",
    content: (r.content ?? "").slice(0, 600),
  }));
}

async function callNebiusChat(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  pricing: ModelPricingUsdPer1M;
  messages: Array<{ role: string; content: string | ChatContentPart[] }>;
  maxTokens: number;
  jsonMode?: boolean;
}): Promise<{
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  estimatedCostUsd: number;
}> {
  const started = Date.now();
  const payload: Record<string, unknown> = {
    model: params.model,
    messages: params.messages,
    max_tokens: params.maxTokens,
    temperature: 0,
    chat_template_kwargs: { enable_thinking: false },
  };
  if (params.jsonMode) {
    payload.response_format = { type: "json_object" };
  }

  const res = await fetch(`${params.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45000),
  });
  const latencyMs = Date.now() - started;

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Nebius API HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }

  const raw = (await res.json()) as {
    model?: string;
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const inputTokens = raw.usage?.prompt_tokens ?? 0;
  const outputTokens = raw.usage?.completion_tokens ?? 0;

  return {
    content: raw.choices?.[0]?.message?.content ?? "",
    model: raw.model ?? params.model,
    inputTokens,
    outputTokens,
    latencyMs,
    estimatedCostUsd: estimateCostUsd(inputTokens, outputTokens, params.pricing),
  };
}

function enforceMp4DraftHonesty(ir: WorkflowIR): WorkflowIR {
  return {
    ...ir,
    verificationStatus: "draft_unbound",
    steps: ir.steps.map((step) => ({
      ...step,
      bindingStatus: "unbound",
      apiContract: undefined,
      selectorFallbacks: [],
      unboundReasons:
        step.unboundReasons.length > 0
          ? step.unboundReasons
          : [
              "Raw video-only input has no DOM selector chain or redacted HAR trace. Provide a .skillpack to verify.",
            ],
    })),
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/demo/orderdesk" || url.pathname.startsWith("/demo/orderdesk/")) {
      const demoResponse = await handleOrderDeskDemo(request, url);
      if (demoResponse) return demoResponse;
    }

    if (request.method === "POST" && url.pathname === "/api/replay-live") {
      return handleReplayLive(request);
    }

    const directBaseUrl = assertDirectNebiusBaseUrl(
      env.NEBIUS_BASE_URL ?? DEFAULT_NEBIUS_BASE_URL
    );
    const superVlModel = env.NEBIUS_SUPER_VL_MODEL ?? DEFAULT_SUPER_VL_MODEL;
    const lightningModel = env.NEBIUS_LIGHTNING_MODEL ?? DEFAULT_LIGHTNING_MODEL;

    if (request.method === "GET" && url.pathname === "/api/health") {
      return jsonResponse({
        ok: true,
        service: "skillforge-vl",
        directEndpoint: directBaseUrl,
        models: {
          superVl: superVlModel,
          lightning: lightningModel,
        },
        liveKeyConfigured: Boolean(env.NEBIUS_API_KEY && env.NEBIUS_API_KEY.trim().length > 5),
        tavilyConfigured: Boolean(env.TAVILY_API_KEY && env.TAVILY_API_KEY.trim().length > 5),
        dailyFreeLimit: getDailyLimit(env),
        remainingFreeQuota: getRemainingQuota(env),
      });
    }

    if (request.method === "POST" && url.pathname === "/api/download-mcp") {
      if (!isJsonContentType(request)) {
        return jsonResponse(
          { error: "UNSUPPORTED_MEDIA_TYPE", message: "Content-Type must include application/json." },
          415
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await readJsonWithByteLimit(request, DOWNLOAD_MCP_MAX_BYTES);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          return jsonResponse(
            { error: "PAYLOAD_TOO_LARGE", message: "Maximum payload size is 512 KB." },
            413
          );
        }
        return jsonResponse(
          { error: "INVALID_JSON", message: "Request body must be valid JSON." },
          400
        );
      }

      try {
        const body =
          rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
            ? (rawBody as { ir?: unknown })
            : {};
        const ir = WorkflowIRSchema.parse(body.ir);
        const source = buildMcpServerSource(ir);
        const slug =
          ir.skillName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "skill";
        return new Response(source, {
          status: 200,
          headers: {
            "Content-Type": "text/typescript; charset=utf-8",
            "Content-Disposition": `attachment; filename="${slug}-mcp-server.ts"`,
            "X-Content-Type-Options": "nosniff",
          },
        });
      } catch {
        return jsonResponse(
          {
            error: "INVALID_IR",
            message: "Request body must contain a valid WorkflowIR v1.0 object.",
          },
          400
        );
      }
    }

    if (request.method === "POST" && url.pathname === "/api/compile") {
      if (!isJsonContentType(request)) {
        return jsonResponse(
          { error: "UNSUPPORTED_MEDIA_TYPE", message: "Content-Type must include application/json." },
          415
        );
      }

      let parsedBody: unknown;
      try {
        parsedBody = await readJsonWithByteLimit(request, COMPILE_MAX_BYTES);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          return jsonResponse(
            { error: "PAYLOAD_TOO_LARGE", message: "Maximum upload size is 6 MB." },
            413
          );
        }
        return jsonResponse(
          { error: "INVALID_JSON", message: "Request body must be valid JSON." },
          400
        );
      }

      if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
        return jsonResponse(
          { error: "INVALID_JSON", message: "Request body must be a JSON object." },
          400
        );
      }
      const body = parsedBody as CompileRequestBody;

      if (body.mode !== undefined && body.mode !== "skillpack" && body.mode !== "mp4_draft") {
        return jsonResponse(
          { error: "INVALID_MODE", message: 'mode must be "skillpack" or "mp4_draft".' },
          400
        );
      }

      const byok = (typeof body.byokNebiusKey === "string" ? body.byokNebiusKey : "").trim();
      const serverKey = (env.NEBIUS_API_KEY ?? "").trim();
      const usingByok = byok.length > 5;
      const activeKey = usingByok ? byok : serverKey;

      if (!activeKey || activeKey.length < 5) {
        return jsonResponse(
          {
            error: "NEBIUS_KEY_REQUIRED",
            message:
              "Supply a Nebius Token Factory API key (BYOK) or configure NEBIUS_API_KEY on the Worker.",
          },
          400
        );
      }

      const clientIp = getClientIp(request);
      if (!usingByok && !consumeFreeQuota(env, clientIp)) {
        return jsonResponse(
          {
            error: "DAILY_QUOTA_EXCEEDED",
            message:
              "Daily shared demo quota reached. Enter your own Nebius API key (BYOK) to continue compiling.",
          },
          429
        );
      }

      const mode = body.mode === "skillpack" ? "skillpack" : "mp4_draft";
      const ablationMode = body.ablationMode === "text_only" ? "text_only" : "multimodal";
      const skillName = (typeof body.skillName === "string" ? body.skillName : "compiled-workflow").slice(0, 64);
      const frames = Array.isArray(body.frames)
        ? body.frames
            .filter(
              (f): f is string =>
                typeof f === "string" &&
                f.length <= MAX_FRAME_DATA_URL_LENGTH &&
                ALLOWED_FRAME_DATA_URL_RE.test(f)
            )
            .slice(0, 6)
        : [];
      const useLightningTriage = Boolean(body.useLightningTriage);

      try {
        const redactCtx = { count: 0 };
        const rawInteractions = Array.isArray(body.interactions) ? body.interactions.slice(0, 30) : [];
        const rawNetwork = Array.isArray(body.network) ? body.network.slice(0, 30) : [];
        const redactedInteractions = redactJsonValue(rawInteractions, redactCtx) as unknown[];
        const redactedNetwork = redactJsonValue(rawNetwork, redactCtx) as unknown[];
        const redactedOpenApiQuery =
          typeof body.openApiQuery === "string"
            ? redactStringSecrets(body.openApiQuery.slice(0, 200), redactCtx)
            : "";

        let tavilySources: TavilyResultItem[] = [];
        if (redactedOpenApiQuery && env.TAVILY_API_KEY && env.TAVILY_API_KEY.trim().length > 5) {
          tavilySources = await fetchTavilySources(redactedOpenApiQuery, env.TAVILY_API_KEY);
        }

        const evidenceSummary = JSON.stringify(
          {
            mode,
            skillName,
            interactions: redactedInteractions,
            network: redactedNetwork,
            apiDocs: tavilySources,
          },
          null,
          2
        ).slice(0, 24000);

        let lightningResult:
          | {
              content: string;
              model: string;
              inputTokens: number;
              outputTokens: number;
              latencyMs: number;
              estimatedCostUsd: number;
            }
          | undefined;

        if (useLightningTriage) {
          lightningResult = await callNebiusChat({
            baseUrl: directBaseUrl,
            apiKey: activeKey,
            model: lightningModel,
            pricing: LIGHTNING_PRICING_USD_PER_1M,
            messages: [
              {
                role: "system",
                content:
                  "Summarize the core workflow steps, reusable parameters, and potential API endpoints concisely.",
              },
              { role: "user", content: evidenceSummary },
            ],
            maxTokens: 320,
          });
        }

        const systemPrompt = [
          "You are SkillForge-VL, an observable multimodal skill compiler.",
          "Return strict JSON matching WorkflowIR v1.0 with exact keys:",
          '{"version":"1.0","skillName":"...","description":"...","sourcePackId":"...","verificationStatus":"ready_for_verification|draft_unbound","parameters":[{"name":"...","type":"string|number|boolean|object|array","required":true,"description":"..."}],"steps":[{"id":"step-1","order":1,"title":"...","intent":"...","bindingStatus":"bound_api|bound_ui|unbound","unboundReasons":[],"sourceStepIndices":[1],"selectorFallbacks":[{"kind":"data-testid|role|label|placeholder|id|text|css|xpath","value":"...","score":1}],"apiContract":{"method":"POST","urlTemplate":"...","headersTemplate":{},"bodySchema":{},"expectedStatus":[200,201]},"assertions":[{"id":"a1","kind":"http_status|independent_readback","description":"...","target":"...","expected":{}}]}]}',
          mode === "mp4_draft"
            ? "Input is video-only without DOM or HAR. Set verificationStatus to \"draft_unbound\" and every step bindingStatus to \"unbound\" with explicit unboundReasons, omitting apiContract and selectorFallbacks."
            : "Prefer bound_api when a captured REST/JSON endpoint exists (omit selectorFallbacks). For bound_ui, use ONLY selectors present in the evidence JSON (omit apiContract). Mark missing bindings as \"unbound\".",
        ].join("\n");

        const userParts: ChatContentPart[] = [
          {
            type: "text",
            text: [
              `skillName: ${skillName}`,
              lightningResult ? `Lightning triage:\n${lightningResult.content}` : "",
              `Evidence:\n${evidenceSummary}`,
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
        ];

        let frameCountSent = 0;
        if (ablationMode === "multimodal") {
          for (const frameDataUrl of frames) {
            userParts.push({ type: "image_url", image_url: { url: frameDataUrl } });
            frameCountSent += 1;
          }
        }

        const superVlResult = await callNebiusChat({
          baseUrl: directBaseUrl,
          apiKey: activeKey,
          model: superVlModel,
          pricing: SUPER_VL_PRICING_USD_PER_1M,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userParts },
          ],
          maxTokens: 2200,
          jsonMode: true,
        });

        const cleanedContent = stripMarkdownCodeFences(superVlResult.content);
        const rawCompiled = JSON.parse(cleanedContent) as {
          parameters?: Array<Record<string, unknown>>;
          steps?: Array<Record<string, unknown>>;
          [k: string]: unknown;
        };
        const sanitizedCompiled = {
          ...rawCompiled,
          parameters: Array.isArray(rawCompiled.parameters)
            ? rawCompiled.parameters.map((p) => ({
                ...p,
                sourceStepIndex: p["sourceStepIndex"] === null ? undefined : p["sourceStepIndex"],
              }))
            : [],
          steps: Array.isArray(rawCompiled.steps)
            ? rawCompiled.steps.map((s) => ({
                ...s,
                apiContract: s["apiContract"] === null ? undefined : s["apiContract"],
                selectorFallbacks: s["selectorFallbacks"] === null ? [] : s["selectorFallbacks"],
                assertions: s["assertions"] === null ? [] : s["assertions"],
                unboundReasons: s["unboundReasons"] === null ? [] : s["unboundReasons"],
                healingRules: s["healingRules"] === null ? undefined : s["healingRules"],
              }))
            : [],
        };
        let parsedIr = WorkflowIRSchema.parse({
          ...sanitizedCompiled,
          version: "1.0",
          skillName,
          sourcePackId: mode === "mp4_draft" ? "browser-video-draft" : "uploaded-skillpack",
          telemetry: {
            compilerModel: superVlResult.model,
            inputTokens: superVlResult.inputTokens,
            outputTokens: superVlResult.outputTokens,
            compileLatencyMs: superVlResult.latencyMs,
            estimatedCostUsd: superVlResult.estimatedCostUsd,
          },
        });

        if (mode === "mp4_draft") {
          parsedIr = enforceMp4DraftHonesty(parsedIr);
        } else {
          const syntheticInteractions = toSyntheticInteractions(redactedInteractions);
          const syntheticNetwork = toSyntheticNetworkEvents(redactedNetwork);
          const syntheticPack: LoadedSkillPack = {
            dir: "",
            manifest: {
              version: "1.0",
              packId: "uploaded-skillpack",
              createdAtIso: new Date().toISOString(),
              startUrl: syntheticInteractions[0]?.pageUrl ?? "",
              viewport: { width: 1280, height: 720 },
              browserChannel: "browser-upload",
              interactionCount: syntheticInteractions.length,
              networkEventCount: syntheticNetwork.length,
              frameCount: frames.length,
              totalRedactedFields: redactCtx.count,
              files: {
                interactions: "interactions.json",
                network: "network.json",
                framesDir: "frames",
              },
            },
            interactions: syntheticInteractions,
            network: syntheticNetwork,
          };
          parsedIr = enforceEvidenceBindings(parsedIr, syntheticPack);
          parsedIr = {
            ...parsedIr,
            steps: parsedIr.steps.map((step) =>
              step.bindingStatus === "unbound"
                ? { ...step, apiContract: undefined, selectorFallbacks: [] }
                : step
            ),
            verificationStatus:
              parsedIr.verificationStatus === "ready_for_verification"
                ? "ready_for_verification"
                : "draft_unbound",
          };
        }

        const totalInputTokens =
          superVlResult.inputTokens + (lightningResult?.inputTokens ?? 0);
        const totalOutputTokens =
          superVlResult.outputTokens + (lightningResult?.outputTokens ?? 0);
        const totalLatencyMs = superVlResult.latencyMs + (lightningResult?.latencyMs ?? 0);
        const totalEstimatedCostUsd = Number(
          (
            superVlResult.estimatedCostUsd + (lightningResult?.estimatedCostUsd ?? 0)
          ).toFixed(6)
        );

        logEvent("compile_complete", {
          mode,
          ablationMode,
          usingByok,
          frameCountSent,
          redactedFields: redactCtx.count,
          totalInputTokens,
          totalOutputTokens,
          totalLatencyMs,
          totalEstimatedCostUsd,
        });

        return jsonResponse({
          ir: parsedIr,
          telemetry: {
            directEndpoint: directBaseUrl,
            ablationMode,
            frameCountSent,
            lightning: lightningResult
              ? {
                  model: lightningResult.model,
                  inputTokens: lightningResult.inputTokens,
                  outputTokens: lightningResult.outputTokens,
                  latencyMs: lightningResult.latencyMs,
                  estimatedCostUsd: lightningResult.estimatedCostUsd,
                }
              : undefined,
            superVl: {
              model: superVlResult.model,
              inputTokens: superVlResult.inputTokens,
              outputTokens: superVlResult.outputTokens,
              latencyMs: superVlResult.latencyMs,
              estimatedCostUsd: superVlResult.estimatedCostUsd,
            },
            totalInputTokens,
            totalOutputTokens,
            totalLatencyMs,
            totalEstimatedCostUsd,
          },
          tavilySources,
          remainingFreeQuota: getRemainingQuota(env, clientIp),
        });
      } catch (err) {
        logEvent("compile_error", { mode, error: String(err).slice(0, 200) });
        return jsonResponse(
          {
            error: "COMPILE_FAILED",
            message: "Upstream compile failed. Check input evidence or Nebius API key.",
          },
          502
        );
      }
    }

    return env.ASSETS.fetch(request);
  },
};
