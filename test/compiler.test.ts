import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSkillPack } from "../src/compiler/pack-normalizer.js";
import {
  compileSkillPackOffline,
  enforceEvidenceBindings,
} from "../src/compiler/skill-compiler.js";
import type { LoadedSkillPack } from "../src/schema/skillpack.js";
import { WorkflowIRSchema } from "../src/schema/workflow-ir.js";

function makeSamplePack(): LoadedSkillPack {
  return {
    dir: "C:/tmp/fake-pack",
    manifest: {
      version: "1.0",
      packId: "sample-pack",
      createdAtIso: "2026-12-22T00:00:00.000Z",
      startUrl: "http://127.0.0.1:9999/",
      viewport: { width: 1280, height: 720 },
      browserChannel: "chrome",
      interactionCount: 3,
      networkEventCount: 2,
      frameCount: 3,
      totalRedactedFields: 1,
      files: {
        interactions: "interactions.jsonl",
        network: "network.jsonl",
        framesDir: "frames",
      },
    },
    interactions: [
      {
        stepIndex: 1,
        timestampIso: "2026-12-22T00:00:01.000Z",
        elapsedMs: 100,
        type: "change",
        pageUrl: "http://127.0.0.1:9999/",
        pageTitle: "Demo",
        inputValue: "draft",
        inputRedacted: false,
        beforeFrame: "frames/step-001-before.png",
        afterFrame: "frames/step-001-after.png",
        element: {
          tag: "input",
          role: "textbox",
          accessibleName: "Title",
          attributes: { name: "title", "data-testid": "issue-title" },
          boundingBox: { x: 0, y: 0, width: 100, height: 30 },
          inShadowDom: false,
          selectors: [
            { kind: "data-testid", value: '[data-testid="issue-title"]', score: 1.0 },
            { kind: "id", value: "#title-input", score: 0.78 },
          ],
        },
      },
      {
        stepIndex: 2,
        timestampIso: "2026-12-22T00:00:01.500Z",
        elapsedMs: 300,
        type: "change",
        pageUrl: "http://127.0.0.1:9999/",
        pageTitle: "Demo",
        inputValue: "final title",
        inputRedacted: false,
        afterFrame: "frames/step-002-after.png",
        element: {
          tag: "input",
          role: "textbox",
          accessibleName: "Title",
          attributes: { name: "title", "data-testid": "issue-title" },
          boundingBox: { x: 0, y: 0, width: 100, height: 30 },
          inShadowDom: false,
          selectors: [
            { kind: "data-testid", value: '[data-testid="issue-title"]', score: 1.0 },
            { kind: "id", value: "#title-input", score: 0.78 },
          ],
        },
      },
      {
        stepIndex: 3,
        timestampIso: "2026-12-22T00:00:02.000Z",
        elapsedMs: 600,
        type: "click",
        pageUrl: "http://127.0.0.1:9999/",
        pageTitle: "Demo",
        inputRedacted: false,
        afterFrame: "frames/step-003-after.png",
        element: {
          tag: "button",
          role: "button",
          accessibleName: "Create Issue",
          attributes: { "data-testid": "issue-submit" },
          boundingBox: { x: 10, y: 40, width: 120, height: 36 },
          inShadowDom: false,
          selectors: [
            { kind: "data-testid", value: '[data-testid="issue-submit"]', score: 1.0 },
            {
              kind: "role",
              value: 'role=button[name="Create Issue"]',
              score: 0.92,
              roleName: "button",
              accessibleName: "Create Issue",
            },
          ],
        },
      },
    ],
    network: [
      {
        requestId: "req-1",
        timestampIso: "2026-12-22T00:00:02.100Z",
        elapsedMs: 650,
        resourceType: "fetch",
        method: "POST",
        url: "http://127.0.0.1:9999/api/issues",
        status: 201,
        durationMs: 12,
        requestHeaders: { "content-type": "application/json" },
        responseHeaders: { "content-type": "application/json" },
        requestBodyRedacted: { title: "final title", priority: "high" },
        requestBodySchema: { title: "string", priority: "string" },
        responseBodyRedacted: { id: "ISS-2", title: "final title" },
        redactedFieldCount: 0,
        relatedStepIndex: 3,
      },
      {
        requestId: "req-2",
        timestampIso: "2026-12-22T00:00:02.200Z",
        elapsedMs: 700,
        resourceType: "fetch",
        method: "GET",
        url: "http://127.0.0.1:9999/api/issues",
        status: 200,
        durationMs: 8,
        requestHeaders: {},
        responseHeaders: { "content-type": "application/json" },
        responseBodyRedacted: { items: [{ id: "ISS-2", title: "final title" }] },
        redactedFieldCount: 0,
        relatedStepIndex: 3,
      },
    ],
  };
}

test("normalizeSkillPack deduplicates consecutive change events and enforces frame budget", () => {
  const pack = makeSamplePack();
  const bundle = normalizeSkillPack(pack, { maxFrames: 2 });
  assert.equal(bundle.totalInteractions, 3);
  assert.equal(bundle.keptInteractions, 2);
  assert.equal(bundle.interactions[0]?.inputValue, "final title");
  assert.equal(bundle.selectedFramePaths.length, 2);
  assert.ok(bundle.capturedApiSignatures.has("POST /api/issues"));
});

test("enforceEvidenceBindings blocks hallucinated API endpoints and backfills real UI selectors", () => {
  const pack = makeSamplePack();
  const hallucinatedIr = WorkflowIRSchema.parse({
    version: "1.0",
    skillName: "hallucinated",
    description: "LLM guessed wrong endpoint and selector",
    sourcePackId: "sample-pack",
    verificationStatus: "ready_for_verification",
    steps: [
      {
        id: "s1",
        order: 1,
        title: "Ghost API",
        intent: "Call non-existent endpoint",
        bindingStatus: "bound_api",
        sourceStepIndices: [3],
        apiContract: {
          method: "DELETE",
          urlTemplate: "http://127.0.0.1:9999/api/nuclear",
        },
        assertions: [],
      },
      {
        id: "s2",
        order: 2,
        title: "Submit button",
        intent: "Click submit",
        bindingStatus: "bound_ui",
        sourceStepIndices: [3],
        selectorFallbacks: [{ kind: "css", value: ".invented-magic-btn", score: 0.9 }],
        assertions: [],
      },
    ],
  });

  const enforced = enforceEvidenceBindings(hallucinatedIr, pack);
  assert.equal(enforced.steps[0]?.bindingStatus, "unbound");
  assert.equal(enforced.steps[1]?.bindingStatus, "bound_ui");
  assert.equal(enforced.steps[1]?.selectorFallbacks[0]?.value, '[data-testid="issue-submit"]');
  assert.equal(enforced.verificationStatus, "draft_unbound");
});

test("compileSkillPackOffline produces API-first ready_for_verification IR with read-back", () => {
  const pack = makeSamplePack();
  const ir = compileSkillPackOffline(pack, { skillName: "create-issue" });
  assert.equal(ir.verificationStatus, "ready_for_verification");
  assert.equal(ir.steps[0]?.bindingStatus, "bound_api");
  assert.ok(ir.parameters.some((p) => p.name === "title"));
  assert.ok(ir.steps[0]?.assertions.some((a) => a.kind === "independent_readback"));
});

test("enforceEvidenceBindings accepts {{param}} path templates matching captured concrete APIs", () => {
  const pack = makeSamplePack();
  pack.network.push({
    requestId: "req-refund",
    timestampIso: "2026-12-22T00:00:03.000Z",
    elapsedMs: 900,
    resourceType: "fetch",
    method: "POST",
    url: "http://127.0.0.1:9999/api/orders/ORD-8802/refund",
    status: 200,
    durationMs: 10,
    requestHeaders: {},
    responseHeaders: { "content-type": "application/json" },
    redactedFieldCount: 0,
  });

  const templatedIr = WorkflowIRSchema.parse({
    version: "1.0",
    skillName: "refund-templated",
    description: "Refund order with templated path",
    sourcePackId: "sample-pack",
    verificationStatus: "ready_for_verification",
    steps: [
      {
        id: "s1",
        order: 1,
        title: "Refund order",
        intent: "POST refund endpoint",
        bindingStatus: "bound_api",
        sourceStepIndices: [3],
        apiContract: {
          method: "POST",
          urlTemplate: "http://127.0.0.1:9999/api/orders/{{orderId}}/refund",
        },
        assertions: [
          {
            id: "rb",
            kind: "independent_readback",
            description: "GET issues",
            target: "http://127.0.0.1:9999/api/issues",
          },
        ],
      },
    ],
  });

  const enforced = enforceEvidenceBindings(templatedIr, pack);
  assert.equal(enforced.steps[0]?.bindingStatus, "bound_api");
  assert.equal(enforced.verificationStatus, "ready_for_verification");
});

test("enforceEvidenceBindings reconciles missing HAR requestBodyRedacted keys while excluding redacted fields from parameters", () => {
  const pack = makeSamplePack();
  pack.network.push({
    requestId: "req-refund-body",
    timestampIso: "2026-12-22T00:00:03.000Z",
    elapsedMs: 900,
    resourceType: "fetch",
    method: "POST",
    url: "http://127.0.0.1:9999/api/orders/ORD-8802/refund",
    status: 200,
    durationMs: 10,
    requestHeaders: { "content-type": "application/json" },
    responseHeaders: { "content-type": "application/json" },
    requestBodyRedacted: {
      amount: 42.5,
      reason: "damaged item",
      cardToken: "[REDACTED:SECRET]",
    },
    requestBodySchema: {
      amount: "number",
      reason: "string",
      cardToken: "string",
    },
    redactedFieldCount: 1,
    relatedStepIndex: 3,
  });

  // Simulate VLM omitting parameters and bodySchema completely (plus a case-insensitive duplicate).
  const vlmIr = WorkflowIRSchema.parse({
    version: "1.0",
    skillName: "refund-reconcile",
    description: "VLM dropped amount and reason from parameters and bodySchema",
    sourcePackId: "sample-pack",
    verificationStatus: "ready_for_verification",
    parameters: [
      {
        name: "AMOUNT",
        type: "number",
        required: true,
        description: "Existing uppercase amount param",
        exampleValue: 10,
      },
    ],
    steps: [
      {
        id: "s1",
        order: 1,
        title: "Refund order",
        intent: "POST refund endpoint",
        bindingStatus: "bound_api",
        sourceStepIndices: [3],
        apiContract: {
          method: "POST",
          urlTemplate: "http://127.0.0.1:9999/api/orders/{{orderId}}/refund",
          bodySchema: {},
        },
        assertions: [
          {
            id: "rb",
            kind: "independent_readback",
            description: "GET issues",
            target: "http://127.0.0.1:9999/api/issues",
          },
        ],
      },
    ],
  });

  const enforced = enforceEvidenceBindings(vlmIr, pack);
  assert.equal(enforced.steps[0]?.bindingStatus, "bound_api");
  assert.equal(enforced.verificationStatus, "ready_for_verification");

  // Case-insensitive duplicate AMOUNT must not be duplicated by "amount".
  const amountParams = enforced.parameters.filter((p) => p.name.toLowerCase() === "amount");
  assert.equal(amountParams.length, 1);

  // Missing non-redacted key "reason" must be added with inferred type, description, and exampleValue.
  const reasonParam = enforced.parameters.find((p) => p.name === "reason");
  assert.ok(reasonParam);
  assert.equal(reasonParam.type, "string");
  assert.equal(reasonParam.required, true);
  assert.equal(reasonParam.description, 'Captured request body field "reason"');
  assert.equal(reasonParam.exampleValue, "damaged item");

  // Redacted field must stay out of parameters.
  assert.equal(
    enforced.parameters.some((p) => p.name === "cardToken"),
    false
  );

  // Empty bodySchema must be populated with {{k}} for non-redacted keys and verbatim placeholder for redacted.
  assert.deepEqual(enforced.steps[0]?.apiContract?.bodySchema, {
    amount: "{{amount}}",
    reason: "{{reason}}",
    cardToken: "[REDACTED:SECRET]",
  });

  // Also verify reconciliation when parameters starts completely empty (adds both amount and reason).
  const emptyParamsIr = WorkflowIRSchema.parse({
    version: "1.0",
    skillName: "refund-empty-params",
    description: "VLM dropped all parameters and omitted bodySchema",
    sourcePackId: "sample-pack",
    verificationStatus: "ready_for_verification",
    parameters: [],
    steps: [
      {
        id: "s1",
        order: 1,
        title: "Refund order",
        intent: "POST refund endpoint",
        bindingStatus: "bound_api",
        sourceStepIndices: [3],
        apiContract: {
          method: "POST",
          urlTemplate: "http://127.0.0.1:9999/api/orders/{{orderId}}/refund",
        },
        assertions: [
          {
            id: "rb",
            kind: "independent_readback",
            description: "GET issues",
            target: "http://127.0.0.1:9999/api/issues",
          },
        ],
      },
    ],
  });

  const enforcedEmpty = enforceEvidenceBindings(emptyParamsIr, pack);
  const recAmount = enforcedEmpty.parameters.find((p) => p.name === "amount");
  const recReason = enforcedEmpty.parameters.find((p) => p.name === "reason");
  assert.ok(recAmount);
  assert.equal(recAmount.type, "number");
  assert.equal(recAmount.required, true);
  assert.equal(recAmount.description, 'Captured request body field "amount"');
  assert.equal(recAmount.exampleValue, 42.5);
  assert.ok(recReason);
  assert.equal(recReason.type, "string");
  assert.equal(enforcedEmpty.parameters.some((p) => p.name === "cardToken"), false);
  assert.deepEqual(enforcedEmpty.steps[0]?.apiContract?.bodySchema, {
    amount: "{{amount}}",
    reason: "{{reason}}",
    cardToken: "[REDACTED:SECRET]",
  });
});
