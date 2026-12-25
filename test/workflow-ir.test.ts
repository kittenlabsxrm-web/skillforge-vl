import assert from "node:assert/strict";
import test from "node:test";
import {
  WorkflowIRSchema,
  evaluateVerificationEligibility,
} from "../src/schema/workflow-ir.js";

test("blocks verification when any step is unbound or lacks independent readback", () => {
  const unboundIr = WorkflowIRSchema.parse({
    version: "1.0",
    skillName: "create-issue",
    description: "Draft from raw MP4",
    sourcePackId: "mp4-draft-1",
    verificationStatus: "draft_unbound",
    steps: [
      {
        id: "step-1",
        order: 1,
        title: "Click submit",
        intent: "Submit new issue",
        bindingStatus: "unbound",
        unboundReasons: ["Missing DOM selector and HAR trace"],
        sourceStepIndices: [1],
      },
    ],
  });

  const res1 = evaluateVerificationEligibility(unboundIr);
  assert.equal(res1.eligible, false);
  assert.deepEqual(res1.unboundStepIds, ["step-1"]);
  assert.equal(res1.hasIndependentReadback, false);

  const noReadbackIr = WorkflowIRSchema.parse({
    version: "1.0",
    skillName: "create-issue",
    description: "API bound without readback",
    sourcePackId: "pack-1",
    verificationStatus: "ready_for_verification",
    steps: [
      {
        id: "step-1",
        order: 1,
        title: "Create issue via API",
        intent: "POST /api/issues",
        bindingStatus: "bound_api",
        sourceStepIndices: [1],
        apiContract: {
          method: "POST",
          urlTemplate: "https://example.com/api/issues",
        },
        assertions: [
          {
            id: "a1",
            kind: "http_status",
            description: "Status is 201",
            target: "status",
            expected: 201,
          },
        ],
      },
    ],
  });

  const res2 = evaluateVerificationEligibility(noReadbackIr);
  assert.equal(res2.eligible, false);
  assert.equal(res2.hasIndependentReadback, false);
});

test("approves verification when all steps are bound and independent readback exists", () => {
  const validIr = WorkflowIRSchema.parse({
    version: "1.0",
    skillName: "create-issue",
    description: "Verified API skill",
    sourcePackId: "pack-2",
    verificationStatus: "ready_for_verification",
    steps: [
      {
        id: "step-1",
        order: 1,
        title: "Create issue via API",
        intent: "POST /api/issues",
        bindingStatus: "bound_api",
        sourceStepIndices: [1],
        apiContract: {
          method: "POST",
          urlTemplate: "https://example.com/api/issues",
        },
        assertions: [
          {
            id: "a1",
            kind: "independent_readback",
            description: "GET /api/issues returns created title",
            target: "GET /api/issues",
            expected: { titlePresent: true },
          },
        ],
      },
    ],
  });

  const res = evaluateVerificationEligibility(validIr);
  assert.equal(res.eligible, true);
  assert.deepEqual(res.reasons, []);
});
