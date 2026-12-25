import assert from "node:assert/strict";
import test from "node:test";
import {
  computeDomAmbiguityMetrics,
  scoreAblationCandidate,
  scoreVisualDisambiguation,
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
