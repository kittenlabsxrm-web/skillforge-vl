import { buildMcpServerSource } from "../src/generator/skill-emitter.js";
import {
  DEFAULT_LIGHTNING_MODEL,
  DEFAULT_NEBIUS_BASE_URL,
  DEFAULT_SUPER_VL_MODEL,
  assertDirectNebiusBaseUrl,
  estimateCostUsd,
  type ChatContentPart,
} from "../src/nebius/client.js";
import {
  WorkflowIRSchema,
  type WorkflowIR,
} from "../src/schema/workflow-ir.js";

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
}

const quotaState: QuotaState = {
  day: "",
  used: 0,
};

function currentUtcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

function getDailyLimit(env: Env): number {
  const parsed = Number(env.DAILY_FREE_COMPILE_LIMIT ?? "12");
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 12;
}

function getRemainingQuota(env: Env): number {
  const today = currentUtcDay();
  if (quotaState.day !== today) {
    quotaState.day = today;
    quotaState.used = 0;
  }
  return Math.max(0, getDailyLimit(env) - quotaState.used);
}

function consumeFreeQuota(env: Env): boolean {
  const remaining = getRemainingQuota(env);
  if (remaining <= 0) return false;
  quotaState.used += 1;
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
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: 3,
      search_depth: "basic",
    }),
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
    estimatedCostUsd: estimateCostUsd(inputTokens, outputTokens),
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
      try {
        const body = (await request.json()) as { ir?: unknown };
        const ir = WorkflowIRSchema.parse(body.ir);
        const source = buildMcpServerSource(ir);
        return new Response(source, {
          status: 200,
          headers: {
            "Content-Type": "text/typescript; charset=utf-8",
            "Content-Disposition": `attachment; filename="${ir.skillName.replace(/[^a-zA-Z0-9_-]/g, "_")}-mcp-server.ts"`,
          },
        });
      } catch (err) {
        return jsonResponse({ error: "INVALID_IR", message: String(err) }, 400);
      }
    }

    if (request.method === "POST" && url.pathname === "/api/compile") {
      const contentLen = Number(request.headers.get("content-length") ?? "0");
      if (contentLen > 6_000_000) {
        return jsonResponse(
          { error: "PAYLOAD_TOO_LARGE", message: "Maximum upload size is 6 MB." },
          413
        );
      }

      let body: CompileRequestBody;
      try {
        body = (await request.json()) as CompileRequestBody;
      } catch {
        return jsonResponse({ error: "INVALID_JSON", message: "Request body must be valid JSON." }, 400);
      }

      const byok = (body.byokNebiusKey ?? "").trim();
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

      if (!usingByok && !consumeFreeQuota(env)) {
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
      const skillName = (body.skillName ?? "compiled-workflow").slice(0, 64);
      const frames = Array.isArray(body.frames) ? body.frames.slice(0, 6) : [];
      const useLightningTriage = Boolean(body.useLightningTriage);

      try {
        let tavilySources: TavilyResultItem[] = [];
        if (body.openApiQuery && env.TAVILY_API_KEY && env.TAVILY_API_KEY.trim().length > 5) {
          tavilySources = await fetchTavilySources(body.openApiQuery.slice(0, 200), env.TAVILY_API_KEY);
        }

        const evidenceSummary = JSON.stringify(
          {
            mode,
            skillName,
            interactions: Array.isArray(body.interactions) ? body.interactions.slice(0, 30) : [],
            network: Array.isArray(body.network) ? body.network.slice(0, 30) : [],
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
            if (typeof frameDataUrl === "string" && frameDataUrl.startsWith("data:image/")) {
              userParts.push({ type: "image_url", image_url: { url: frameDataUrl } });
              frameCountSent += 1;
            }
          }
        }

        const superVlResult = await callNebiusChat({
          baseUrl: directBaseUrl,
          apiKey: activeKey,
          model: superVlModel,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userParts },
          ],
          maxTokens: 2200,
          jsonMode: true,
        });

        const rawCompiled = JSON.parse(superVlResult.content) as {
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
          remainingFreeQuota: getRemainingQuota(env),
        });
      } catch (err) {
        logEvent("compile_error", { mode, error: String(err).slice(0, 200) });
        return jsonResponse({ error: "COMPILE_FAILED", message: String(err) }, 502);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
