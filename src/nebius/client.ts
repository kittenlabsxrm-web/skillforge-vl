import { readFile } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_NEBIUS_BASE_URL = "https://api.tokenfactory.nebius.com/v1";
export const DEFAULT_SUPER_VL_MODEL = "nvidia/Nemotron-3.5-Super-VL";
export const DEFAULT_LIGHTNING_MODEL = "nvidia/Nemotron-3_5-Lightning";

export interface ModelPricingUsdPer1M {
  input: number;
  output: number;
}

export const SUPER_VL_PRICING_USD_PER_1M: ModelPricingUsdPer1M = {
  input: 0.3,
  output: 0.9,
};

export const LIGHTNING_PRICING_USD_PER_1M: ModelPricingUsdPer1M = {
  input: 0.06,
  output: 0.24,
};

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ChatContentPart[];
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  response_format?: { type: "json_object" };
  chat_template_kwargs?: { enable_thinking?: boolean };
}

export interface ChatCompletionTelemetry {
  model: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  totalTokens: number;
  latencyMs: number;
  estimatedCostUsd: number;
}

export interface ChatCompletionResult {
  content: string;
  telemetry: ChatCompletionTelemetry;
  raw: unknown;
}

export interface NebiusClientOptions {
  apiKey: string;
  baseUrl?: string;
  pricing?: ModelPricingUsdPer1M;
}

/**
 * Enforces direct Nebius Token Factory / Nebius AI Cloud connectivity.
 * Rejects third-party routers or proxies to comply with hackathon rules.
 */
export function assertDirectNebiusBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Nebius base URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Nebius base URL must use https: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Nebius base URL must not contain userinfo credentials: ${rawUrl}`);
  }
  if (parsed.search || parsed.hash || rawUrl.includes("?") || rawUrl.includes("#")) {
    throw new Error(`Nebius base URL must not contain query parameters or fragments: ${rawUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "nebius.com" && !host.endsWith(".nebius.com")) {
    throw new Error(
      `Direct Nebius guardrail blocked non-Nebius host "${host}". Use *.nebius.com directly.`
    );
  }
  return rawUrl.replace(/\/+$/, "");
}

export function estimateCostUsd(
  inputTokens: number,
  outputTokens: number,
  pricing: ModelPricingUsdPer1M = SUPER_VL_PRICING_USD_PER_1M
): number {
  const cost = (inputTokens / 1_000_000) * pricing.input + (outputTokens / 1_000_000) * pricing.output;
  return Number(cost.toFixed(6));
}

export async function imageFileToDataUrl(filePath: string): Promise<string> {
  const abs = path.resolve(filePath);
  const ext = path.extname(abs).toLowerCase();
  const mime =
    ext === ".png"
      ? "image/png"
      : ext === ".webp"
        ? "image/webp"
        : ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : "application/octet-stream";
  const buf = await readFile(abs);
  return `data:${mime};base64,${buf.toString("base64")}`;
}

export class NebiusTokenFactoryClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly pricing: ModelPricingUsdPer1M;

  constructor(options: NebiusClientOptions) {
    if (!options.apiKey || options.apiKey.trim().length < 5) {
      throw new Error("NEBIUS_API_KEY is required");
    }
    this.apiKey = options.apiKey.trim();
    this.baseUrl = assertDirectNebiusBaseUrl(options.baseUrl ?? DEFAULT_NEBIUS_BASE_URL);
    this.pricing = options.pricing ?? SUPER_VL_PRICING_USD_PER_1M;
  }

  async listModels(): Promise<string[]> {
    const res = await fetch(`${this.baseUrl}/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Nebius /models failed (${res.status}): ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    return (data.data ?? []).map((m) => m.id ?? "").filter(Boolean);
  }

  async chatCompletion(req: ChatCompletionRequest): Promise<ChatCompletionResult> {
    const started = Date.now();
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(req),
    });
    const latencyMs = Date.now() - started;

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Nebius /chat/completions failed (${res.status}): ${body.slice(0, 400)}`);
    }

    const raw = (await res.json()) as {
      model?: string;
      choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };
    const content = raw.choices?.[0]?.message?.content ?? "";
    const inputTokens = raw.usage?.prompt_tokens ?? 0;
    const outputTokens = raw.usage?.completion_tokens ?? 0;
    const reasoningTokens = raw.usage?.completion_tokens_details?.reasoning_tokens;
    const totalTokens = raw.usage?.total_tokens ?? inputTokens + outputTokens;

    return {
      content,
      raw,
      telemetry: {
        model: raw.model ?? req.model,
        inputTokens,
        outputTokens,
        reasoningTokens,
        totalTokens,
        latencyMs,
        estimatedCostUsd: estimateCostUsd(inputTokens, outputTokens, this.pricing),
      },
    };
  }
}
