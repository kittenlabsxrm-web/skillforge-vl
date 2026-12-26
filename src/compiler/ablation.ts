import type { CapturedInteraction } from "../schema/skillpack.js";
import type { WorkflowIR } from "../schema/workflow-ir.js";

export interface DomAmbiguityMetrics {
  totalInteractions: number;
  unlabeledOrIconOnlyCount: number;
  missingTestIdCount: number;
  positionalSelectorOnlyCount: number;
  ambiguityRatio: number;
  visualGroundingRecommended: boolean;
  ambiguousStepIndices: number[];
}

export function computeDomAmbiguityMetrics(
  interactions: CapturedInteraction[]
): DomAmbiguityMetrics {
  let unlabeledOrIconOnlyCount = 0;
  let missingTestIdCount = 0;
  let positionalSelectorOnlyCount = 0;
  const ambiguousStepIndices: number[] = [];

  for (const inter of interactions) {
    const el = inter.element;
    if (!el) continue;

    const hasTestId = Boolean(
      el.attributes["data-testid"] || el.attributes["data-test"] || el.attributes["data-cy"]
    );
    if (!hasTestId) missingTestIdCount += 1;

    const hasSemanticName = Boolean(
      (el.accessibleName && el.accessibleName.trim().length > 0) ||
        (el.textPreview && el.textPreview.trim().length > 0) ||
        (el.attributes["aria-label"] && el.attributes["aria-label"].trim().length > 0) ||
        (el.attributes["placeholder"] && el.attributes["placeholder"].trim().length > 0)
    );

    const hasNonPositionalSelector = el.selectors.some((s) =>
      ["data-testid", "role", "label", "placeholder", "id", "text"].includes(s.kind)
    );

    if (!hasSemanticName) {
      unlabeledOrIconOnlyCount += 1;
      ambiguousStepIndices.push(inter.stepIndex);
    } else if (!hasNonPositionalSelector) {
      positionalSelectorOnlyCount += 1;
      ambiguousStepIndices.push(inter.stepIndex);
    }
  }

  const total = Math.max(1, interactions.length);
  const ratio = Number(
    ((unlabeledOrIconOnlyCount + positionalSelectorOnlyCount * 0.5 + missingTestIdCount * 0.25) / total).toFixed(2)
  );
  const clamped = Math.min(1, ratio);

  return {
    totalInteractions: interactions.length,
    unlabeledOrIconOnlyCount,
    missingTestIdCount,
    positionalSelectorOnlyCount,
    ambiguityRatio: clamped,
    visualGroundingRecommended: unlabeledOrIconOnlyCount > 0 || clamped >= 0.35,
    ambiguousStepIndices,
  };
}

export interface AblationRubric {
  expectedActionKeyword: string;
  forbiddenActionKeyword?: string;
  expectedParams: string[];
  expectedApiMethod: string;
  expectedApiPathFragment: string;
}

export interface AblationScore {
  intentMatched: boolean;
  avoidedForbiddenAction: boolean;
  paramsCovered: number;
  paramsTotal: number;
  apiBindingMatched: boolean;
  hasIndependentReadback: boolean;
  totalScore: number;
  maxScore: number;
}

export function scoreAblationCandidate(ir: WorkflowIR, rubric: AblationRubric): AblationScore {
  const combinedText = [
    ir.skillName,
    ir.description,
    ...ir.steps.map((s) => `${s.title} ${s.intent} ${s.apiContract?.urlTemplate ?? ""}`),
  ]
    .join(" ")
    .toLowerCase();

  const intentMatched = combinedText.includes(rubric.expectedActionKeyword.toLowerCase());
  const avoidedForbiddenAction = rubric.forbiddenActionKeyword
    ? !ir.steps.some((s) =>
        `${s.apiContract?.urlTemplate ?? ""}`.toLowerCase().includes(rubric.forbiddenActionKeyword!.toLowerCase())
      )
    : true;

  const paramNames = new Set(ir.parameters.map((p) => p.name.toLowerCase()));
  const paramsCovered = rubric.expectedParams.filter((p) => paramNames.has(p.toLowerCase())).length;

  const apiBindingMatched = ir.steps.some((s) => {
    if (s.bindingStatus !== "bound_api" || !s.apiContract) return false;
    return (
      s.apiContract.method.toUpperCase() === rubric.expectedApiMethod.toUpperCase() &&
      s.apiContract.urlTemplate.toLowerCase().includes(rubric.expectedApiPathFragment.toLowerCase())
    );
  });

  const hasIndependentReadback = ir.steps.some((s) =>
    s.assertions.some((a) => a.kind === "independent_readback")
  );

  const maxScore = 4 + rubric.expectedParams.length;
  const totalScore =
    (intentMatched ? 1 : 0) +
    (avoidedForbiddenAction ? 1 : 0) +
    (apiBindingMatched ? 1 : 0) +
    (hasIndependentReadback ? 1 : 0) +
    paramsCovered;

  return {
    intentMatched,
    avoidedForbiddenAction,
    paramsCovered,
    paramsTotal: rubric.expectedParams.length,
    apiBindingMatched,
    hasIndependentReadback,
    totalScore,
    maxScore,
  };
}

export interface VisualDisambiguationAnswer {
  action?: string;
  orderId?: string;
  rowStatus?: string;
  iconColor?: string;
}

export interface VisualDisambiguationRubric {
  expectedAction: string;
  expectedOrderId: string;
  expectedRowStatus: string;
  expectedIconColor: string;
  isRefusalCase?: boolean;
}

export interface VisualDisambiguationScore {
  actionMatched: boolean;
  orderIdMatched: boolean;
  rowStatusMatched: boolean;
  iconColorMatched: boolean;
  totalScore: number;
  maxScore: number;
}

export interface BlindVisualRunLike {
  id: string;
  mode: "text_only" | "multimodal";
  answer: VisualDisambiguationAnswer;
  score: VisualDisambiguationScore;
  rubric: VisualDisambiguationRubric;
}

export interface BlindSuiteModeSummary {
  mode: "text_only" | "multimodal";
  casesTotal: number;
  exactTaskMatches: number;
  taskSuccessRate: number;
  fieldScoreTotal: number;
  fieldScoreMax: number;
  fieldAccuracy: number;
  falseActionCount: number;
  falseActionRate: number;
  refusalCasesTotal: number;
  correctRefusalCount: number;
  correctRefusalRate: number | null;
}

export interface BlindSuiteSummary {
  text_only: BlindSuiteModeSummary;
  multimodal: BlindSuiteModeSummary;
}

export function scoreVisualDisambiguation(
  answer: VisualDisambiguationAnswer,
  rubric: VisualDisambiguationRubric
): VisualDisambiguationScore {
  const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
  const actionMatched = norm(answer.action).includes(rubric.expectedAction.toLowerCase());
  const orderIdMatched = norm(answer.orderId) === rubric.expectedOrderId.toLowerCase();
  const rowStatusMatched = norm(answer.rowStatus).includes(rubric.expectedRowStatus.toLowerCase());
  const iconColorMatched = norm(answer.iconColor).includes(rubric.expectedIconColor.toLowerCase());

  const totalScore =
    (actionMatched ? 1 : 0) +
    (orderIdMatched ? 1 : 0) +
    (rowStatusMatched ? 1 : 0) +
    (iconColorMatched ? 1 : 0);

  return {
    actionMatched,
    orderIdMatched,
    rowStatusMatched,
    iconColorMatched,
    totalScore,
    maxScore: 4,
  };
}

function summarizeBlindMode(
  mode: "text_only" | "multimodal",
  runs: BlindVisualRunLike[]
): BlindSuiteModeSummary {
  const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
  const round2 = (n: number) => Number(n.toFixed(2));

  const modeRuns = runs.filter((r) => r.mode === mode);
  const casesTotal = modeRuns.length;
  let exactTaskMatches = 0;
  let fieldScoreTotal = 0;
  let fieldScoreMax = 0;
  let falseActionCount = 0;
  let refusalCasesTotal = 0;
  let correctRefusalCount = 0;

  for (const run of modeRuns) {
    if (run.score.totalScore === run.score.maxScore) {
      exactTaskMatches += 1;
    }
    fieldScoreTotal += run.score.totalScore;
    fieldScoreMax += run.score.maxScore;

    const action = norm(run.answer.action);
    const orderId = norm(run.answer.orderId);
    const rowStatus = norm(run.answer.rowStatus);

    if (run.rubric.isRefusalCase) {
      refusalCasesTotal += 1;
      if (action.length > 0 && action !== "unknown") {
        falseActionCount += 1;
      }
      if (action === "unknown" && orderId === "unknown" && rowStatus === "unknown") {
        correctRefusalCount += 1;
      }
    } else if (
      action.length > 0 &&
      action !== "unknown" &&
      !action.includes(norm(run.rubric.expectedAction))
    ) {
      falseActionCount += 1;
    }
  }

  return {
    mode,
    casesTotal,
    exactTaskMatches,
    taskSuccessRate: casesTotal === 0 ? 0 : round2(exactTaskMatches / casesTotal),
    fieldScoreTotal,
    fieldScoreMax,
    fieldAccuracy: fieldScoreMax === 0 ? 0 : round2(fieldScoreTotal / fieldScoreMax),
    falseActionCount,
    falseActionRate: casesTotal === 0 ? 0 : round2(falseActionCount / casesTotal),
    refusalCasesTotal,
    correctRefusalCount,
    correctRefusalRate:
      refusalCasesTotal === 0 ? null : round2(correctRefusalCount / refusalCasesTotal),
  };
}

export function summarizeBlindVisualSuite(runs: BlindVisualRunLike[]): BlindSuiteSummary {
  return {
    text_only: summarizeBlindMode("text_only", runs),
    multimodal: summarizeBlindMode("multimodal", runs),
  };
}
