import { z } from "zod";
import { SelectorCandidateSchema } from "./skillpack.js";

export const BindingStatusSchema = z.enum(["bound_api", "bound_ui", "unbound"]);

export type BindingStatus = z.infer<typeof BindingStatusSchema>;

export const WorkflowParameterSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["string", "number", "boolean", "object", "array"]),
  required: z.boolean().default(true),
  description: z.string(),
  exampleValue: z.unknown().optional(),
  sourceStepIndex: z.number().int().positive().optional(),
});

export type WorkflowParameter = z.infer<typeof WorkflowParameterSchema>;

export const ApiContractSchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  urlTemplate: z.string().min(1),
  headersTemplate: z.record(z.string(), z.string()).default({}),
  bodySchema: z.unknown().optional(),
  expectedStatus: z.array(z.number().int()).min(1).default([200, 201]),
  responseExtractors: z.record(z.string(), z.string()).default({}),
  openApiOperationId: z.string().optional(),
});

export type ApiContract = z.infer<typeof ApiContractSchema>;

export const AssertionKindSchema = z.enum([
  "http_status",
  "json_field_equals",
  "dom_visible",
  "independent_readback",
]);

export type AssertionKind = z.infer<typeof AssertionKindSchema>;

export const StepAssertionSchema = z.object({
  id: z.string().min(1),
  kind: AssertionKindSchema,
  description: z.string().min(1),
  target: z.string().min(1),
  expected: z.unknown().optional(),
});

export type StepAssertion = z.infer<typeof StepAssertionSchema>;

export const HealingRulesSchema = z.object({
  selectorFallbacks: z.array(SelectorCandidateSchema).default([]),
  apiMigrationHints: z.array(z.string()).default([]),
  visualFingerprint: z.string().optional(),
});

export type HealingRules = z.infer<typeof HealingRulesSchema>;

export const CompiledStepSchema = z.object({
  id: z.string().min(1),
  order: z.number().int().positive(),
  title: z.string().min(1),
  intent: z.string().min(1),
  bindingStatus: BindingStatusSchema,
  unboundReasons: z.array(z.string()).default([]),
  sourceStepIndices: z.array(z.number().int().positive()).min(1),
  sourceFrameFiles: z.array(z.string()).default([]),
  selectorFallbacks: z.array(SelectorCandidateSchema).default([]),
  apiContract: ApiContractSchema.optional(),
  assertions: z.array(StepAssertionSchema).default([]),
  healingRules: HealingRulesSchema.default({}),
});

export type CompiledStep = z.infer<typeof CompiledStepSchema>;

export const WorkflowIRSchema = z.object({
  version: z.literal("1.0"),
  skillName: z.string().min(1),
  description: z.string().min(1),
  sourcePackId: z.string().min(1),
  verificationStatus: z.enum(["draft_unbound", "ready_for_verification", "verified"]),
  parameters: z.array(WorkflowParameterSchema).default([]),
  steps: z.array(CompiledStepSchema).min(1),
  telemetry: z
    .object({
      compilerModel: z.string(),
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      compileLatencyMs: z.number().nonnegative(),
      estimatedCostUsd: z.number().nonnegative(),
    })
    .optional(),
});

export type WorkflowIR = z.infer<typeof WorkflowIRSchema>;

export interface VerificationEligibilityResult {
  eligible: boolean;
  reasons: string[];
  unboundStepIds: string[];
  hasIndependentReadback: boolean;
}

/**
 * Deterministic gate: blocks stamping a compiled skill as "verified" unless
 * every step has real evidence bindings and at least one independent read-back assertion.
 */
export function evaluateVerificationEligibility(
  ir: WorkflowIR
): VerificationEligibilityResult {
  const reasons: string[] = [];
  const unboundStepIds: string[] = [];

  for (const step of ir.steps) {
    if (step.bindingStatus === "unbound") {
      unboundStepIds.push(step.id);
      reasons.push(`Step "${step.id}" is unbound`);
      continue;
    }

    if (step.bindingStatus === "bound_api" && !step.apiContract) {
      unboundStepIds.push(step.id);
      reasons.push(`Step "${step.id}" claims bound_api without apiContract`);
    }

    if (step.bindingStatus === "bound_ui" && step.selectorFallbacks.length === 0) {
      unboundStepIds.push(step.id);
      reasons.push(`Step "${step.id}" claims bound_ui without real selectorFallbacks`);
    }
  }

  const hasIndependentReadback = ir.steps.some((step) =>
    step.assertions.some((a) => a.kind === "independent_readback")
  );

  if (!hasIndependentReadback) {
    reasons.push("Missing at least one independent_readback assertion");
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    unboundStepIds,
    hasIndependentReadback,
  };
}
