import {
  DEFAULT_LIGHTNING_MODEL,
  DEFAULT_SUPER_VL_MODEL,
  imageFileToDataUrl,
  type ChatCompletionTelemetry,
  type ChatContentPart,
  type NebiusTokenFactoryClient,
} from "../nebius/client.js";
import type { LoadedSkillPack, SelectorCandidate } from "../schema/skillpack.js";
import {
  WorkflowIRSchema,
  evaluateVerificationEligibility,
  type CompiledStep,
  type WorkflowIR,
  type WorkflowParameter,
} from "../schema/workflow-ir.js";
import {
  apiSignature,
  normalizeSkillPack,
  selectorKey,
  type NormalizedEvidenceBundle,
} from "./pack-normalizer.js";

export interface EnforceOptions {
  allowedOpenApiSignatures?: Set<string>;
}

function pathsMatchWithTemplates(candidatePath: string, capturedPath: string): boolean {
  let decodedCandidate = candidatePath;
  let decodedCaptured = capturedPath;
  try {
    decodedCandidate = decodeURIComponent(candidatePath);
  } catch {
    // Keep raw
  }
  try {
    decodedCaptured = decodeURIComponent(capturedPath);
  } catch {
    // Keep raw
  }
  if (decodedCandidate === decodedCaptured) return true;
  const candParts = decodedCandidate.split("/").filter(Boolean);
  const capParts = decodedCaptured.split("/").filter(Boolean);
  if (candParts.length !== capParts.length) return false;
  return candParts.every((seg, i) => {
    const isTemplate = /^\{\{[a-zA-Z0-9_]+\}\}$/.test(seg) || /^\{[a-zA-Z0-9_]+\}$/.test(seg);
    return isTemplate || seg === capParts[i];
  });
}

/**
 * Deterministic anti-hallucination guardrail:
 * - bound_ui steps may ONLY keep selectors actually observed in Layer 1 capture
 * - bound_api steps must match a real captured network event (or provided OpenAPI spec),
 *   supporting {{param}} path segments against concrete captured paths
 * - ineligible IRs are forced to "draft_unbound"
 */
export function enforceEvidenceBindings(
  ir: WorkflowIR,
  pack: LoadedSkillPack,
  options: EnforceOptions = {}
): WorkflowIR {
  const bundle = normalizeSkillPack(pack);
  const allowedApis = new Set<string>([
    ...bundle.capturedApiSignatures,
    ...(options.allowedOpenApiSignatures ?? []),
  ]);
  const reconciledParameters: WorkflowParameter[] = [...ir.parameters];
  const seenParamNamesLower = new Set(reconciledParameters.map((p) => p.name.toLowerCase()));

  const isPlainObject = (val: unknown): val is Record<string, unknown> =>
    val !== null && typeof val === "object" && !Array.isArray(val);
  const isRedactedString = (val: unknown): val is string =>
    typeof val === "string" && val.startsWith("[REDACTED:");
  const extractPathname = (urlStr: string): string => {
    try {
      return new URL(urlStr).pathname;
    } catch {
      return urlStr.split("?")[0] ?? "";
    }
  };

  const sanitizedSteps: CompiledStep[] = ir.steps.map((step) => {
    const reasons = [...step.unboundReasons];

    if (step.bindingStatus === "bound_ui") {
      // Keep only selectors actually present in Layer 1 capture.
      let validSelectors = step.selectorFallbacks.filter((s) =>
        bundle.capturedSelectorKeys.has(selectorKey(s))
      );

      // If model omitted/garbled selectors, backfill real selectors from sourceStepIndices.
      if (validSelectors.length === 0) {
        const backfilled: SelectorCandidate[] = [];
        for (const idx of step.sourceStepIndices) {
          const list = bundle.capturedSelectorsByStep.get(idx) ?? [];
          for (const sel of list) {
            if (!backfilled.some((b) => selectorKey(b) === selectorKey(sel))) {
              backfilled.push(sel);
            }
          }
        }
        validSelectors = backfilled;
      }

      if (validSelectors.length === 0) {
        reasons.push("No Layer-1 captured selectors matched this UI step");
        return {
          ...step,
          bindingStatus: "unbound",
          unboundReasons: reasons,
          selectorFallbacks: [],
          healingRules: {
            ...step.healingRules,
            selectorFallbacks: [],
          },
        };
      }

      return {
        ...step,
        selectorFallbacks: validSelectors,
        healingRules: {
          ...step.healingRules,
          selectorFallbacks:
            step.healingRules.selectorFallbacks.length > 0
              ? step.healingRules.selectorFallbacks.filter((s) =>
                  bundle.capturedSelectorKeys.has(selectorKey(s))
                )
              : validSelectors,
        },
      };
    }

    if (step.bindingStatus === "bound_api") {
      if (!step.apiContract) {
        reasons.push("Missing apiContract for bound_api step");
        return {
          ...step,
          bindingStatus: "unbound",
          unboundReasons: reasons,
        };
      }
      const sig = apiSignature(step.apiContract.method, step.apiContract.urlTemplate);
      const methodUpper = step.apiContract.method.toUpperCase();
      const pathname = extractPathname(step.apiContract.urlTemplate);
      const matched =
        allowedApis.has(sig) ||
        [...allowedApis].some((a) => {
          const [m, p] = a.split(" ");
          return m === methodUpper && Boolean(p) && pathsMatchWithTemplates(pathname, p!);
        });

      if (!matched) {
        reasons.push(`API signature "${sig}" was not observed in Layer-1 HAR or OpenAPI spec`);
        return {
          ...step,
          bindingStatus: "unbound",
          unboundReasons: reasons,
        };
      }

      if (methodUpper === "POST" || methodUpper === "PUT" || methodUpper === "PATCH") {
        const matchedEvent =
          bundle.allApiEvents.find(
            (ev) =>
              ev.method.toUpperCase() === methodUpper &&
              apiSignature(ev.method, ev.url) === sig &&
              isPlainObject(ev.requestBodyRedacted)
          ) ??
          bundle.allApiEvents.find(
            (ev) =>
              ev.method.toUpperCase() === methodUpper &&
              pathsMatchWithTemplates(pathname, extractPathname(ev.url)) &&
              isPlainObject(ev.requestBodyRedacted)
          );

        if (matchedEvent && isPlainObject(matchedEvent.requestBodyRedacted)) {
          const bodyObj = matchedEvent.requestBodyRedacted;
          for (const [k, v] of Object.entries(bodyObj)) {
            if (isRedactedString(v)) continue;
            const keyLower = k.toLowerCase();
            if (!seenParamNamesLower.has(keyLower)) {
              seenParamNamesLower.add(keyLower);
              reconciledParameters.push({
                name: k,
                type: inferParamType(v),
                required: true,
                description: `Captured request body field "${k}"`,
                exampleValue: v,
                sourceStepIndex: matchedEvent.relatedStepIndex,
              });
            }
          }

          if (
            !step.apiContract.bodySchema ||
            Object.keys(step.apiContract.bodySchema).length === 0
          ) {
            const reconciledBodySchema = Object.fromEntries(
              Object.entries(bodyObj).map(([k, v]) => [k, isRedactedString(v) ? v : `{{${k}}}`])
            );
            return {
              ...step,
              apiContract: {
                ...step.apiContract,
                bodySchema: reconciledBodySchema,
              },
            };
          }
        }
      }
    }

    return step;
  });

  const candidateIr: WorkflowIR = {
    ...ir,
    parameters: reconciledParameters,
    steps: sanitizedSteps,
  };
  const eligibility = evaluateVerificationEligibility(candidateIr);
  return {
    ...candidateIr,
    verificationStatus: eligibility.eligible ? "ready_for_verification" : "draft_unbound",
  };
}

export interface OfflineCompileOptions {
  skillName?: string;
  description?: string;
  forceUiSteps?: boolean;
}

function inferParamType(value: unknown): WorkflowParameter["type"] {
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (Array.isArray(value)) return "array";
  if (value !== null && typeof value === "object") return "object";
  return "string";
}

function isAuthEndpoint(urlStr: string): boolean {
  return /\/(login|signin|auth|token|logout|refresh)\b/i.test(urlStr);
}

/**
 * Deterministic zero-API-cost compiler for local verification and offline tests.
 * Prefers bound_api steps when mutating REST/JSON calls were captured, unless
 * forceUiSteps is true (used to test Gate 2 Chaos DOM self-healing).
 */
export function compileSkillPackOffline(
  pack: LoadedSkillPack,
  options: OfflineCompileOptions = {}
): WorkflowIR {
  const bundle = normalizeSkillPack(pack);
  const steps: CompiledStep[] = [];
  const parameters: WorkflowParameter[] = [];
  const seenParams = new Set<string>();

  const mutatingApis = bundle.allApiEvents.filter(
    (ev) =>
      ["POST", "PUT", "PATCH", "DELETE"].includes(ev.method.toUpperCase()) &&
      !isAuthEndpoint(ev.url)
  );
  const readApis = bundle.allApiEvents.filter((ev) => ev.method.toUpperCase() === "GET");

  if (!options.forceUiSteps && mutatingApis.length > 0) {
    mutatingApis.forEach((ev, idx) => {
      const bodyObj =
        ev.requestBodyRedacted &&
        typeof ev.requestBodyRedacted === "object" &&
        !Array.isArray(ev.requestBodyRedacted)
          ? (ev.requestBodyRedacted as Record<string, unknown>)
          : undefined;

      if (bodyObj) {
        for (const [k, v] of Object.entries(bodyObj)) {
          if (typeof v === "string" && v.startsWith("[REDACTED:")) continue;
          if (!seenParams.has(k)) {
            seenParams.add(k);
            parameters.push({
              name: k,
              type: inferParamType(v),
              required: true,
              description: `Captured request body field "${k}"`,
              exampleValue: v,
              sourceStepIndex: ev.relatedStepIndex,
            });
          }
        }
      }

      const bodyTemplate = bodyObj
        ? Object.fromEntries(
            Object.entries(bodyObj).map(([k, v]) => [
              k,
              typeof v === "string" && v.startsWith("[REDACTED:") ? v : `{{${k}}}`,
            ])
          )
        : undefined;

      const sourceStepIndices = ev.relatedStepIndex
        ? [ev.relatedStepIndex]
        : [bundle.interactions[bundle.interactions.length - 1]?.stepIndex ?? 1];

      const pathname = (() => {
        try {
          return new URL(ev.url).pathname;
        } catch {
          return ev.url;
        }
      })();

      steps.push({
        id: `api-step-${idx + 1}`,
        order: idx + 1,
        title: `${ev.method} ${pathname}`,
        intent: `Execute captured ${ev.method} call against ${pathname}`,
        bindingStatus: "bound_api",
        unboundReasons: [],
        sourceStepIndices,
        sourceFrameFiles: bundle.selectedFrameRelNames.slice(0, 2),
        selectorFallbacks: [],
        apiContract: {
          method: ev.method.toUpperCase() as "POST" | "PUT" | "PATCH" | "DELETE",
          urlTemplate: ev.url,
          headersTemplate: { "Content-Type": "application/json" },
          bodySchema: bodyTemplate,
          expectedStatus: ev.status ? [ev.status] : [200, 201],
          responseExtractors: {},
        },
        assertions: [
          {
            id: `assert-status-${idx + 1}`,
            kind: "http_status",
            description: `Expect HTTP ${ev.status ?? 200} from ${pathname}`,
            target: "status",
            expected: ev.status ?? 200,
          },
        ],
        healingRules: {
          selectorFallbacks: [],
          apiMigrationHints: [`Re-check OpenAPI spec if ${pathname} returns 404 or 410`],
        },
      });
    });
  } else {
    // Compile UI-bound steps strictly from real Layer-1 captured selectors.
    const uiActions = bundle.interactions.filter(
      (i) => i.elementSummary && i.elementSummary.selectors.length > 0
    );
    uiActions.forEach((inter, idx) => {
      const el = inter.elementSummary!;
      const fieldName = el.attributes["name"] ?? el.attributes["id"];
      if (inter.type === "change" && fieldName && !inter.inputRedacted && !seenParams.has(fieldName)) {
        seenParams.add(fieldName);
        parameters.push({
          name: fieldName,
          type: "string",
          required: true,
          description: `Input value for ${el.accessibleName ?? fieldName}`,
          exampleValue: inter.inputValue,
          sourceStepIndex: inter.stepIndex,
        });
      }

      steps.push({
        id: `ui-step-${idx + 1}`,
        order: idx + 1,
        title: `${inter.type} ${el.accessibleName ?? el.tag}`,
        intent: `Perform ${inter.type} on ${el.role ?? el.tag} "${el.accessibleName ?? el.tag}"`,
        bindingStatus: "bound_ui",
        unboundReasons: [],
        sourceStepIndices: [inter.stepIndex],
        sourceFrameFiles: inter.frameFile ? [inter.frameFile] : [],
        selectorFallbacks: el.selectors,
        assertions: [],
        healingRules: {
          selectorFallbacks: el.selectors,
          apiMigrationHints: [],
        },
      });
    });
  }

  // Attach an independent read-back assertion using the latest captured GET API if present.
  const latestRead = readApis[readApis.length - 1];
  const lastStep = steps[steps.length - 1];
  if (latestRead && lastStep) {
    const readPath = (() => {
      try {
        return new URL(latestRead.url).pathname;
      } catch {
        return latestRead.url;
      }
    })();
    const titleParam = parameters.find((p) => p.name === "title") ?? parameters[0];
    lastStep.assertions.push({
      id: "assert-independent-readback",
      kind: "independent_readback",
      description: `Verify persisted state via GET ${readPath}`,
      target: latestRead.url,
      expected: titleParam
        ? { containsParam: titleParam.name }
        : { status: 200 },
    });
  }

  const rawIr = WorkflowIRSchema.parse({
    version: "1.0",
    skillName: options.skillName ?? pack.manifest.packId,
    description:
      options.description ?? `Compiled observable skill from ${pack.manifest.packId}`,
    sourcePackId: pack.manifest.packId,
    verificationStatus: "draft_unbound",
    parameters,
    steps,
  });

  return enforceEvidenceBindings(rawIr, pack);
}

export interface NebiusCompileOptions {
  skillName?: string;
  openApiDoc?: string;
  ablationMode?: "multimodal" | "text_only";
  useLightningTriage?: boolean;
  superVlModel?: string;
  lightningModel?: string;
  allowedOpenApiSignatures?: Set<string>;
}

export interface NebiusCompileResult {
  ir: WorkflowIR;
  telemetry: {
    superVl: ChatCompletionTelemetry;
    lightning?: ChatCompletionTelemetry;
    ablationMode: "multimodal" | "text_only";
    frameCountSent: number;
  };
}

function buildCompactEvidenceJson(bundle: NormalizedEvidenceBundle): string {
  return JSON.stringify(
    {
      packId: bundle.packId,
      startUrl: bundle.startUrl,
      allCapturedApiRequests: bundle.allApiEvents.map((ev) => {
        let pathname = ev.url;
        try {
          pathname = new URL(ev.url).pathname;
        } catch {
          // Keep raw
        }
        return {
          requestId: ev.requestId,
          method: ev.method,
          url: ev.url,
          pathname,
          status: ev.status,
          requestBodyRedacted: ev.requestBodyRedacted,
          requestBodySchema: ev.requestBodySchema,
          responseBodySchema: ev.responseBodySchema,
        };
      }),
      interactions: bundle.interactions.map((i) => ({
        stepIndex: i.stepIndex,
        type: i.type,
        pageUrl: i.pageUrl,
        inputValue: i.inputValue,
        inputRedacted: i.inputRedacted,
        element: i.elementSummary
          ? {
              tag: i.elementSummary.tag,
              role: i.elementSummary.role,
              accessibleName: i.elementSummary.accessibleName,
              selectors: i.elementSummary.selectors,
            }
          : undefined,
        frameFile: i.frameFile,
        correlatedRequests: i.correlatedRequests,
      })),
    },
    null,
    2
  );
}

/**
 * Live compiler calling Nebius Token Factory directly.
 * Supports Tier-1 Lightning pre-triage + Tier-2 Super VL multimodal alignment
 * and an ablationMode switch ("multimodal" vs "text_only") for Gate 3 evaluation.
 */
export async function compileSkillPackWithNebius(
  pack: LoadedSkillPack,
  client: NebiusTokenFactoryClient,
  options: NebiusCompileOptions = {}
): Promise<NebiusCompileResult> {
  const ablationMode = options.ablationMode ?? "multimodal";
  const bundle = normalizeSkillPack(pack);
  const evidenceJson = buildCompactEvidenceJson(bundle);

  let lightningTelemetry: ChatCompletionTelemetry | undefined;
  let triageHint = "";

  if (options.useLightningTriage) {
    const lightningRes = await client.chatCompletion({
      model: options.lightningModel ?? DEFAULT_LIGHTNING_MODEL,
      messages: [
        {
          role: "system",
          content:
            "You are a fast workflow pre-filter. Identify the core business action(s), input parameters, and independent read-back GET endpoint from the JSON trace. Be concise.",
        },
        { role: "user", content: evidenceJson },
      ],
      max_tokens: 350,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
    });
    lightningTelemetry = lightningRes.telemetry;
    triageHint = lightningRes.content;
  }

  const systemPrompt = [
    "You are SkillForge-VL, an observable multimodal skill compiler.",
    "Compile the user's captured .skillpack trace into strict JSON matching WorkflowIR v1.0.",
    "Rules:",
    "1. Prefer bound_api whenever a captured REST/JSON endpoint implements the action.",
    "2. For bound_ui steps, copy ONLY selectors that appear verbatim in the captured evidence.",
    "3. Never fabricate endpoints, credentials, or selectors. Mark missing bindings as \"unbound\".",
    "4. Include at least one assertion with kind=\"independent_readback\" referencing a GET endpoint.",
    "5. Use the EXACT verbatim field names from captured requestBodyRedacted or query parameters as {{paramName}} placeholders in apiContract.bodySchema / urlTemplate and top-level parameters[] (for example: amount, reason, title, priority, query).",
    "6. Match this EXACT JSON schema (all required field names must match verbatim):",
    JSON.stringify({
      version: "1.0",
      skillName: "string",
      description: "string",
      sourcePackId: "string",
      verificationStatus: "ready_for_verification | draft_unbound",
      parameters: [
        {
          name: "paramName",
          type: "string | number | boolean | object | array",
          required: true,
          description: "string",
          exampleValue: "optional",
        },
      ],
      steps: [
        {
          id: "step-1",
          order: 1,
          title: "Short title",
          intent: "What this step does",
          bindingStatus: "bound_api | bound_ui | unbound",
          sourceStepIndices: [1],
          selectorFallbacks: [
            { kind: "data-testid | role | label | placeholder | id | text | css | xpath", value: "verbatim selector", score: 1.0 },
          ],
          apiContract: {
            method: "POST",
            urlTemplate: "http://exact-captured-url",
            headersTemplate: { "Content-Type": "application/json" },
            bodySchema: { paramName: "{{paramName}}" },
            expectedStatus: [200, 201],
          },
          assertions: [
            {
              id: "assert-1",
              kind: "http_status | json_field_equals | dom_visible | independent_readback",
              description: "Verify persisted state",
              target: "http://exact-get-url",
              expected: { containsParam: "paramName" },
            },
          ],
        },
      ],
    }),
    "Output JSON only with no markdown fences. Omit apiContract on bound_ui steps and keep selectorFallbacks empty [] on bound_api steps.",
  ].join("\n");

  const textParts: string[] = [
    `skillName: ${options.skillName ?? pack.manifest.packId}`,
    `sourcePackId: ${pack.manifest.packId}`,
    triageHint ? `Lightning triage notes:\n${triageHint}` : "",
    options.openApiDoc ? `OpenAPI documentation:\n${options.openApiDoc.slice(0, 12000)}` : "",
    `Observed evidence JSON:\n${evidenceJson}`,
  ].filter(Boolean);

  const userContent: ChatContentPart[] = [{ type: "text", text: textParts.join("\n\n") }];
  let frameCountSent = 0;

  if (ablationMode === "multimodal") {
    for (const absFramePath of bundle.selectedFramePaths) {
      const dataUrl = await imageFileToDataUrl(absFramePath);
      userContent.push({ type: "image_url", image_url: { url: dataUrl } });
      frameCountSent += 1;
    }
  }

  const superVlRes = await client.chatCompletion({
    model: options.superVlModel ?? DEFAULT_SUPER_VL_MODEL,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent },
    ],
    max_tokens: 4096,
    temperature: 0,
    chat_template_kwargs: { enable_thinking: false },
    response_format: { type: "json_object" },
  });

  const cleanedJson = superVlRes.content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  const parsedRaw = JSON.parse(cleanedJson) as {
    parameters?: Array<Record<string, unknown>>;
    steps?: Array<Record<string, unknown>>;
    [k: string]: unknown;
  };
  const sanitizedRaw = {
    ...parsedRaw,
    parameters: Array.isArray(parsedRaw.parameters)
      ? parsedRaw.parameters.map((p) => ({
          ...p,
          sourceStepIndex: p["sourceStepIndex"] === null ? undefined : p["sourceStepIndex"],
        }))
      : [],
    steps: Array.isArray(parsedRaw.steps)
      ? parsedRaw.steps.map((s) => ({
          ...s,
          apiContract: s["apiContract"] === null ? undefined : s["apiContract"],
          selectorFallbacks: s["selectorFallbacks"] === null ? [] : s["selectorFallbacks"],
          assertions: s["assertions"] === null ? [] : s["assertions"],
          unboundReasons: s["unboundReasons"] === null ? [] : s["unboundReasons"],
          healingRules: s["healingRules"] === null ? undefined : s["healingRules"],
        }))
      : [],
  };
  const parsedIr = WorkflowIRSchema.parse({
    ...sanitizedRaw,
    telemetry: {
      compilerModel: superVlRes.telemetry.model,
      inputTokens: superVlRes.telemetry.inputTokens,
      outputTokens: superVlRes.telemetry.outputTokens,
      compileLatencyMs: superVlRes.telemetry.latencyMs,
      estimatedCostUsd: superVlRes.telemetry.estimatedCostUsd,
    },
  });

  const enforced = enforceEvidenceBindings(parsedIr, pack, {
    allowedOpenApiSignatures: options.allowedOpenApiSignatures,
  });

  return {
    ir: enforced,
    telemetry: {
      superVl: superVlRes.telemetry,
      lightning: lightningTelemetry,
      ablationMode,
      frameCountSent,
    },
  };
}
