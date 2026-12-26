import path from "node:path";
import type { Page } from "playwright-core";
import type { NebiusTokenFactoryClient } from "../nebius/client.js";
import {
  evaluateVerificationEligibility,
  type CompiledStep,
  type StepAssertion,
  type WorkflowIR,
} from "../schema/workflow-ir.js";
import { resolveLocatorWithHealing, type HealingEvent } from "./self-healer.js";

export interface RuntimeContext {
  authHeaders?: Record<string, string>;
  baseUrlOverride?: string;
  page?: Page;
  nebiusClient?: NebiusTokenFactoryClient;
  packDir?: string;
}

export interface AssertionResult {
  assertionId: string;
  kind: StepAssertion["kind"];
  passed: boolean;
  detail: string;
}

export interface StepRunResult {
  stepId: string;
  bindingStatus: CompiledStep["bindingStatus"];
  ok: boolean;
  latencyMs: number;
  httpStatus?: number;
  detail: string;
  assertions: AssertionResult[];
  healingEvent?: HealingEvent;
}

export interface WorkflowRunReport {
  params: Record<string, unknown>;
  passed: boolean;
  runtimeMs: number;
  steps: StepRunResult[];
  healingEvents: HealingEvent[];
}

export interface VerificationReport {
  verified: boolean;
  eligibilityReasons: string[];
  updatedIr: WorkflowIR;
  runs: WorkflowRunReport[];
  healingEvents: HealingEvent[];
  totalRuntimeMs: number;
  totalRuntimeCostUsd: number;
}

function interpolateTemplate(
  value: unknown,
  params: Record<string, unknown>,
  encodeForUrl = false
): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key: string) => {
      const raw = params[key] !== undefined ? String(params[key]) : "";
      return encodeForUrl ? encodeURIComponent(raw) : raw;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateTemplate(item, params, encodeForUrl));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateTemplate(v, params, encodeForUrl);
    }
    return out;
  }
  return value;
}

function resolveUrl(rawUrl: string, baseUrlOverride?: string): string {
  if (!baseUrlOverride) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    return `${baseUrlOverride.replace(/\/+$/, "")}${parsed.pathname}${parsed.search}`;
  } catch {
    return rawUrl;
  }
}

async function evaluateAssertion(
  assertion: StepAssertion,
  params: Record<string, unknown>,
  httpStatus: number | undefined,
  ctx: RuntimeContext
): Promise<AssertionResult> {
  if (assertion.kind === "http_status") {
    const expected = Number(assertion.expected ?? 200);
    const passed = httpStatus === expected;
    return {
      assertionId: assertion.id,
      kind: assertion.kind,
      passed,
      detail: passed ? `HTTP ${httpStatus}` : `Expected HTTP ${expected}, got ${httpStatus}`,
    };
  }

  if (assertion.kind === "independent_readback") {
    const readUrl = resolveUrl(
      String(interpolateTemplate(assertion.target, params, true)),
      ctx.baseUrlOverride
    );
    const res = await fetch(readUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "SkillForge-VL/0.1 (https://kittenlabs.dev; hello@kittenlabs.dev)",
        ...(ctx.authHeaders ?? {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      return {
        assertionId: assertion.id,
        kind: assertion.kind,
        passed: false,
        detail: `Read-back GET ${readUrl} returned HTTP ${res.status}`,
      };
    }

    const expectedObj = assertion.expected as
      | { containsParam?: string; containsText?: string; minItems?: number }
      | undefined;
    if (expectedObj?.containsParam) {
      const needle = String(params[expectedObj.containsParam] ?? "");
      const passed = needle.length > 0 && text.toLowerCase().includes(needle.toLowerCase());
      return {
        assertionId: assertion.id,
        kind: assertion.kind,
        passed,
        detail: passed
          ? `Read-back confirmed persisted value "${needle}"`
          : `Read-back missing expected value "${needle}"`,
      };
    }
    if (expectedObj?.containsText) {
      const passed = text.toLowerCase().includes(expectedObj.containsText.toLowerCase());
      return {
        assertionId: assertion.id,
        kind: assertion.kind,
        passed,
        detail: passed
          ? `Read-back confirmed "${expectedObj.containsText}"`
          : `Read-back missing "${expectedObj.containsText}"`,
      };
    }
    if (typeof expectedObj?.minItems === "number") {
      try {
        const parsed = JSON.parse(text);
        const len = Array.isArray(parsed) ? parsed.length : 0;
        const passed = len >= expectedObj.minItems;
        return {
          assertionId: assertion.id,
          kind: assertion.kind,
          passed,
          detail: passed
            ? `Read-back returned ${len} live JSON results`
            : `Expected >= ${expectedObj.minItems} results, got ${len}`,
        };
      } catch {
        return {
          assertionId: assertion.id,
          kind: assertion.kind,
          passed: false,
          detail: "Read-back response was not valid JSON",
        };
      }
    }

    return {
      assertionId: assertion.id,
      kind: assertion.kind,
      passed: true,
      detail: `Read-back GET ${readUrl} returned HTTP ${res.status}`,
    };
  }

  return {
    assertionId: assertion.id,
    kind: assertion.kind,
    passed: true,
    detail: "Skipped unsupported assertion kind",
  };
}

export async function executeWorkflowRun(
  ir: WorkflowIR,
  params: Record<string, unknown>,
  ctx: RuntimeContext
): Promise<{ report: WorkflowRunReport; updatedIr: WorkflowIR }> {
  const startedRun = Date.now();
  const stepResults: StepRunResult[] = [];
  const healingEvents: HealingEvent[] = [];
  const updatedSteps: CompiledStep[] = [];
  let allPassed = true;

  for (const step of ir.steps) {
    const stepStart = Date.now();
    let updatedStep = step;
    let httpStatus: number | undefined;
    let detail = "";
    let ok = true;
    let healingEvent: HealingEvent | undefined;

    if (step.bindingStatus === "bound_api" && step.apiContract) {
      const url = resolveUrl(
        String(interpolateTemplate(step.apiContract.urlTemplate, params, true)),
        ctx.baseUrlOverride
      );
      const bodyObj =
        step.apiContract.bodySchema !== undefined
          ? interpolateTemplate(step.apiContract.bodySchema, params, false)
          : undefined;

      const res = await fetch(url, {
        method: step.apiContract.method,
        headers: {
          "User-Agent": "SkillForge-VL/0.1 (https://kittenlabs.dev; hello@kittenlabs.dev)",
          ...step.apiContract.headersTemplate,
          ...(ctx.authHeaders ?? {}),
        },
        body:
          bodyObj !== undefined && step.apiContract.method !== "GET"
            ? JSON.stringify(bodyObj)
            : undefined,
      });
      httpStatus = res.status;
      ok = step.apiContract.expectedStatus.includes(res.status);
      detail = `${step.apiContract.method} ${new URL(url).pathname} -> HTTP ${res.status}`;
    } else if (step.bindingStatus === "bound_ui") {
      if (!ctx.page) {
        ok = false;
        detail = "No Playwright page provided for bound_ui step";
      } else {
        const refFrame =
          ctx.packDir && step.sourceFrameFiles[0]
            ? path.join(ctx.packDir, step.sourceFrameFiles[0])
            : undefined;
        const resolved = await resolveLocatorWithHealing(ctx.page, step, {
          nebiusClient: ctx.nebiusClient,
          referenceFramePath: refFrame,
        });
        healingEvent = resolved.healingEvent;
        if (healingEvent) {
          healingEvents.push(healingEvent);
          updatedStep = {
            ...step,
            selectorFallbacks: resolved.updatedFallbacks,
            healingRules: {
              ...step.healingRules,
              selectorFallbacks: resolved.updatedFallbacks,
            },
          };
        }

        const primaryIntent = step.intent.toLowerCase();
        const tag = await resolved.locator.evaluate((el) => el.tagName.toLowerCase());
        const matchedParam = ir.parameters.find((p) => {
          const nm = p.name.toLowerCase();
          return (
            primaryIntent.includes(nm) ||
            step.title.toLowerCase().includes(nm) ||
            resolved.matchedSelector.value.toLowerCase().includes(nm)
          );
        });

        if (tag === "select" && matchedParam && params[matchedParam.name] !== undefined) {
          await resolved.locator.selectOption(String(params[matchedParam.name]));
          detail = `Selected "${String(params[matchedParam.name])}" on ${resolved.matchedSelector.kind}:${resolved.matchedSelector.value}`;
        } else if (
          (tag === "input" || tag === "textarea") &&
          matchedParam &&
          params[matchedParam.name] !== undefined
        ) {
          await resolved.locator.fill(String(params[matchedParam.name]));
          detail = `Filled "${String(params[matchedParam.name])}" on ${resolved.matchedSelector.kind}:${resolved.matchedSelector.value}`;
        } else {
          await resolved.locator.click();
          detail = `Clicked ${resolved.matchedSelector.kind}:${resolved.matchedSelector.value}`;
        }
      }
    } else {
      ok = false;
      detail = `Step "${step.id}" is unbound`;
    }

    const assertionResults: AssertionResult[] = [];
    for (const assertion of step.assertions) {
      const aRes = await evaluateAssertion(assertion, params, httpStatus, ctx);
      assertionResults.push(aRes);
      if (!aRes.passed) ok = false;
    }

    if (!ok) allPassed = false;
    updatedSteps.push(updatedStep);
    stepResults.push({
      stepId: step.id,
      bindingStatus: step.bindingStatus,
      ok,
      latencyMs: Date.now() - stepStart,
      httpStatus,
      detail,
      assertions: assertionResults,
      healingEvent,
    });
  }

  return {
    report: {
      params,
      passed: allPassed,
      runtimeMs: Date.now() - startedRun,
      steps: stepResults,
      healingEvents,
    },
    updatedIr: {
      ...ir,
      steps: updatedSteps,
    },
  };
}

export async function verifyWorkflowWithSwappedParams(
  ir: WorkflowIR,
  paramSets: Array<Record<string, unknown>>,
  ctx: RuntimeContext
): Promise<VerificationReport> {
  const eligibility = evaluateVerificationEligibility(ir);
  let workingIr = ir;
  const runs: WorkflowRunReport[] = [];
  const allHealing: HealingEvent[] = [];

  for (const params of paramSets) {
    const res = await executeWorkflowRun(workingIr, params, ctx);
    workingIr = res.updatedIr;
    runs.push(res.report);
    allHealing.push(...res.report.healingEvents);
  }

  const allRunsPassed = runs.length > 0 && runs.every((r) => r.passed);
  const verified = eligibility.eligible && allRunsPassed;
  const totalRuntimeMs = runs.reduce((sum, r) => sum + r.runtimeMs, 0);
  const totalRuntimeCostUsd = allHealing.reduce((sum, h) => sum + h.costUsd, 0);

  return {
    verified,
    eligibilityReasons: eligibility.reasons,
    updatedIr: {
      ...workingIr,
      verificationStatus: verified ? "verified" : workingIr.verificationStatus,
    },
    runs,
    healingEvents: allHealing,
    totalRuntimeMs,
    totalRuntimeCostUsd: Number(totalRuntimeCostUsd.toFixed(6)),
  };
}
