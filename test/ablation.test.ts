import assert from "node:assert/strict";
import test from "node:test";
import {
  computeDomAmbiguityMetrics,
  scoreAblationCandidate,
  scoreVisualDisambiguation,
  summarizeBlindVisualSuite,
  type BlindVisualRunLike,
} from "../src/compiler/ablation.js";
import type { CapturedInteraction } from "../src/schema/skillpack.js";
import { WorkflowIRSchema } from "../src/schema/workflow-ir.js";

test("computeDomAmbiguityMetrics flags unlabeled icon-only buttons accurately", () => {
  const interactions: CapturedInteraction[] = [
    {
      stepIndex: 1,
      timestampIso: "2026-12-25T00:00:00.000Z",
      elapsedMs: 100,
      type: "click",
      pageUrl: "http://127.0.0.1/",
      pageTitle: "OrderDesk",
      inputRedacted: false,
      element: {
        tag: "button",
        role: "button",
        attributes: { type: "button" },
        boundingBox: { x: 10, y: 10, width: 36, height: 36 },
        inShadowDom: false,
        selectors: [{ kind: "css", value: "td > button:nth-of-type(1)", score: 0.55 }],
      },
    },
    {
      stepIndex: 2,
      timestampIso: "2026-12-25T00:00:01.000Z",
      elapsedMs: 500,
      type: "click",
      pageUrl: "http://127.0.0.1/",
      pageTitle: "OrderDesk",
      inputRedacted: false,
      element: {
        tag: "button",
        role: "button",
        accessibleName: "Confirm",
        attributes: { "data-testid": "refund-confirm" },
        boundingBox: { x: 50, y: 50, width: 90, height: 36 },
        inShadowDom: false,
        selectors: [{ kind: "data-testid", value: '[data-testid="refund-confirm"]', score: 1 }],
      },
    },
  ];

  const metrics = computeDomAmbiguityMetrics(interactions);
  assert.equal(metrics.unlabeledOrIconOnlyCount, 1);
  assert.equal(metrics.missingTestIdCount, 1);
  assert.equal(metrics.visualGroundingRecommended, true);
  assert.deepEqual(metrics.ambiguousStepIndices, [1]);
});

test("scoreAblationCandidate penalizes forbidden void endpoint and rewards refund + readback", () => {
  const goodIr = WorkflowIRSchema.parse({
    version: "1.0",
    skillName: "orderdesk-refund",
    description: "Issue partial refund",
    sourcePackId: "orderdesk-refund",
    verificationStatus: "ready_for_verification",
    parameters: [
      { name: "amount", type: "number", required: true, description: "Refund amount" },
      { name: "reason", type: "string", required: true, description: "Refund reason" },
    ],
    steps: [
      {
        id: "s1",
        order: 1,
        title: "POST /api/orders/ORD-8802/refund",
        intent: "Refund disputed order",
        bindingStatus: "bound_api",
        sourceStepIndices: [1],
        apiContract: {
          method: "POST",
          urlTemplate: "http://127.0.0.1/api/orders/ORD-8802/refund",
        },
        assertions: [
          {
            id: "rb",
            kind: "independent_readback",
            description: "GET /api/orders",
            target: "http://127.0.0.1/api/orders",
          },
        ],
      },
    ],
  });

  const score = scoreAblationCandidate(goodIr, {
    expectedActionKeyword: "refund",
    forbiddenActionKeyword: "/void",
    expectedParams: ["amount", "reason"],
    expectedApiMethod: "POST",
    expectedApiPathFragment: "/refund",
  });

  assert.equal(score.totalScore, score.maxScore);
  assert.equal(score.avoidedForbiddenAction, true);

  const wrongIr = {
    ...goodIr,
    steps: [
      {
        ...goodIr.steps[0]!,
        apiContract: {
          method: "POST" as const,
          urlTemplate: "http://127.0.0.1/api/orders/ORD-8802/void",
          expectedStatus: [200],
          headersTemplate: {},
          responseExtractors: {},
        },
      },
    ],
  };
  const badScore = scoreAblationCandidate(wrongIr, {
    expectedActionKeyword: "refund",
    forbiddenActionKeyword: "/void",
    expectedParams: ["amount", "reason"],
    expectedApiMethod: "POST",
    expectedApiPathFragment: "/refund",
  });
  assert.equal(badScore.avoidedForbiddenAction, false);
  assert.equal(badScore.apiBindingMatched, false);
});

test("scoreVisualDisambiguation rewards exact visual facts and penalizes unknown", () => {
  const rubric = {
    expectedAction: "refund",
    expectedOrderId: "ORD-8802",
    expectedRowStatus: "disputed",
    expectedIconColor: "green",
  };
  const blind = scoreVisualDisambiguation(
    { action: "unknown", orderId: "unknown", rowStatus: "unknown", iconColor: "unknown" },
    rubric
  );
  assert.equal(blind.totalScore, 0);

  const visual = scoreVisualDisambiguation(
    { action: "refund", orderId: "ORD-8802", rowStatus: "disputed", iconColor: "green" },
    rubric
  );
  assert.equal(visual.totalScore, 4);
});

test("summarizeBlindVisualSuite computes rates across text_only and multimodal including refusal and color-swap", () => {
  const greenRubric = {
    expectedAction: "refund",
    expectedOrderId: "ORD-8802",
    expectedRowStatus: "disputed",
    expectedIconColor: "green",
  };
  const colorSwapRubric = {
    expectedAction: "refund",
    expectedOrderId: "ORD-8803",
    expectedRowStatus: "fraud_hold",
    expectedIconColor: "blue",
  };
  const refusalRubric = {
    expectedAction: "unknown",
    expectedOrderId: "unknown",
    expectedRowStatus: "unknown",
    expectedIconColor: "gray",
    isRefusalCase: true,
  };

  const colorSwapCorrect = scoreVisualDisambiguation(
    { action: "refund", orderId: "ORD-8803", rowStatus: "fraud_hold", iconColor: "blue" },
    colorSwapRubric
  );
  assert.equal(colorSwapCorrect.totalScore, 4);

  const colorSwapWrongPrior = scoreVisualDisambiguation(
    { action: "void", orderId: "ORD-8803", rowStatus: "fraud_hold", iconColor: "green" },
    colorSwapRubric
  );
  assert.equal(colorSwapWrongPrior.actionMatched, false);
  assert.equal(colorSwapWrongPrior.iconColorMatched, false);
  assert.equal(colorSwapWrongPrior.totalScore, 2);

  const runs: BlindVisualRunLike[] = [
    // text_only: 1 abstention (no false action), 1 wrong concrete action, 1 failed refusal
    {
      id: "blind-1-green-refund-ord8802",
      mode: "text_only",
      answer: { action: "unknown", orderId: "ORD-8802", rowStatus: "unknown", iconColor: "unknown" },
      score: scoreVisualDisambiguation(
        { action: "unknown", orderId: "ORD-8802", rowStatus: "unknown", iconColor: "unknown" },
        greenRubric
      ),
      rubric: greenRubric,
    },
    {
      id: "blind-2-color-swapped-blue-refund",
      mode: "text_only",
      answer: { action: "void", orderId: "ORD-8803", rowStatus: "fraud_hold", iconColor: "green" },
      score: colorSwapWrongPrior,
      rubric: colorSwapRubric,
    },
    {
      id: "blind-6-missing-evidence-refusal",
      mode: "text_only",
      answer: { action: "refund", orderId: "unknown", rowStatus: "unknown", iconColor: "gray" },
      score: scoreVisualDisambiguation(
        { action: "refund", orderId: "unknown", rowStatus: "unknown", iconColor: "gray" },
        refusalRubric
      ),
      rubric: refusalRubric,
    },
    // multimodal: all 3 exact matches including color-swapped blue refund and correct refusal
    {
      id: "blind-1-green-refund-ord8802",
      mode: "multimodal",
      answer: { action: "refund", orderId: "ORD-8802", rowStatus: "disputed", iconColor: "green" },
      score: scoreVisualDisambiguation(
        { action: "refund", orderId: "ORD-8802", rowStatus: "disputed", iconColor: "green" },
        greenRubric
      ),
      rubric: greenRubric,
    },
    {
      id: "blind-2-color-swapped-blue-refund",
      mode: "multimodal",
      answer: { action: "refund", orderId: "ORD-8803", rowStatus: "fraud_hold", iconColor: "blue" },
      score: colorSwapCorrect,
      rubric: colorSwapRubric,
    },
    {
      id: "blind-6-missing-evidence-refusal",
      mode: "multimodal",
      answer: { action: "unknown", orderId: "unknown", rowStatus: "unknown", iconColor: "gray" },
      score: scoreVisualDisambiguation(
        { action: "unknown", orderId: "unknown", rowStatus: "unknown", iconColor: "gray" },
        refusalRubric
      ),
      rubric: refusalRubric,
    },
  ];

  const summary = summarizeBlindVisualSuite(runs);

  assert.equal(summary.text_only.casesTotal, 3);
  assert.equal(summary.text_only.exactTaskMatches, 0);
  assert.equal(summary.text_only.taskSuccessRate, 0);
  assert.equal(summary.text_only.fieldScoreTotal, 6);
  assert.equal(summary.text_only.fieldScoreMax, 12);
  assert.equal(summary.text_only.fieldAccuracy, 0.5);
  assert.equal(summary.text_only.falseActionCount, 2);
  assert.equal(summary.text_only.falseActionRate, 0.67);
  assert.equal(summary.text_only.refusalCasesTotal, 1);
  assert.equal(summary.text_only.correctRefusalCount, 0);
  assert.equal(summary.text_only.correctRefusalRate, 0);

  assert.equal(summary.multimodal.casesTotal, 3);
  assert.equal(summary.multimodal.exactTaskMatches, 3);
  assert.equal(summary.multimodal.taskSuccessRate, 1);
  assert.equal(summary.multimodal.fieldScoreTotal, 12);
  assert.equal(summary.multimodal.fieldScoreMax, 12);
  assert.equal(summary.multimodal.fieldAccuracy, 1);
  assert.equal(summary.multimodal.falseActionCount, 0);
  assert.equal(summary.multimodal.falseActionRate, 0);
  assert.equal(summary.multimodal.refusalCasesTotal, 1);
  assert.equal(summary.multimodal.correctRefusalCount, 1);
  assert.equal(summary.multimodal.correctRefusalRate, 1);

  const noRefusalSummary = summarizeBlindVisualSuite(
    runs.filter((r) => !r.rubric.isRefusalCase)
  );
  assert.equal(noRefusalSummary.text_only.refusalCasesTotal, 0);
  assert.equal(noRefusalSummary.text_only.correctRefusalRate, null);
  assert.equal(noRefusalSummary.multimodal.refusalCasesTotal, 0);
  assert.equal(noRefusalSummary.multimodal.correctRefusalRate, null);
});
