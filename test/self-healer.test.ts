import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import type {
  ChatCompletionRequest,
  ChatCompletionResult,
  NebiusTokenFactoryClient,
} from "../src/nebius/client.js";
import {
  promoteSelector,
  resolveLocatorWithHealing,
} from "../src/runtime/self-healer.js";
import type { SelectorCandidate } from "../src/schema/skillpack.js";
import type { CompiledStep } from "../src/schema/workflow-ir.js";

function makeStep(fallbacks: SelectorCandidate[]): CompiledStep {
  return {
    id: "step-heal-1",
    order: 1,
    title: "Click save",
    intent: "Click the save button",
    bindingStatus: "bound_ui",
    unboundReasons: [],
    sourceStepIndices: [1],
    sourceFrameFiles: [],
    selectorFallbacks: fallbacks,
    assertions: [],
    healingRules: {
      selectorFallbacks: fallbacks,
      apiMigrationHints: [],
    },
  };
}

function makeFakePage(visibleValues: Set<string>): Page {
  const makeLoc = (key: string) => ({
    first() {
      return {
        async waitFor() {
          if (!visibleValues.has(key)) {
            throw new Error(`Selector not visible: ${key}`);
          }
        },
      };
    },
  });

  return {
    locator(selector: string) {
      return makeLoc(selector);
    },
    getByRole(role: string, opts?: { name?: string }) {
      return makeLoc(`role=${role}[name="${opts?.name ?? ""}"]`);
    },
    getByLabel(label: string) {
      return makeLoc(`label="${label}"`);
    },
    getByText(text: string) {
      return makeLoc(`text="${text}"`);
    },
    async evaluate() {
      return [{ tag: "button", id: "save-new", text: "Save" }];
    },
    async screenshot() {
      return Buffer.from("fake-png-bytes");
    },
  } as unknown as Page;
}

function makeFakeNebiusClient(
  handler: (req: ChatCompletionRequest) => Promise<ChatCompletionResult>
): NebiusTokenFactoryClient {
  return { chatCompletion: handler } as unknown as NebiusTokenFactoryClient;
}

test("promoteSelector moves healed winner to index 0 without duplicates", () => {
  const original: SelectorCandidate[] = [
    { kind: "data-testid", value: '[data-testid="old-id"]', score: 1.0 },
    { kind: "role", value: 'role=button[name="Save"]', score: 0.92 },
    { kind: "css", value: "button.primary", score: 0.55 },
  ];
  const winner = original[1]!;
  const promoted = promoteSelector(original, winner);

  assert.equal(promoted.length, 3);
  assert.deepEqual(promoted[0], winner);
  assert.equal(promoted[1]?.kind, "data-testid");
});

test("resolveLocatorWithHealing reports attemptedTiers [0] on Tier 0 fallback success", async () => {
  const step = makeStep([
    { kind: "data-testid", value: '[data-testid="broken"]', score: 1.0 },
    { kind: "css", value: "#save-fallback", score: 0.8 },
  ]);
  const res = await resolveLocatorWithHealing(
    makeFakePage(new Set(["#save-fallback"])),
    step,
    { timeoutMs: 10 }
  );

  assert.equal(res.healingEvent?.tier, 0);
  assert.deepEqual(res.healingEvent?.attemptedTiers, [0]);
  assert.equal(res.healingEvent?.skippedTiers, undefined);
});

test("resolveLocatorWithHealing parses markdown-fenced Tier 1 JSON and reports attemptedTiers [0, 1]", async () => {
  const step = makeStep([
    { kind: "data-testid", value: '[data-testid="broken"]', score: 1.0 },
  ]);
  const client = makeFakeNebiusClient(async (req) => ({
    content: '```json\n{"kind":"id","value":"#save-new"}\n```',
    raw: {},
    telemetry: {
      model: req.model,
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      latencyMs: 55,
      estimatedCostUsd: 0.0001,
    },
  }));

  const res = await resolveLocatorWithHealing(
    makeFakePage(new Set(["#save-new"])),
    step,
    { timeoutMs: 10, nebiusClient: client }
  );

  assert.equal(res.healingEvent?.tier, 1);
  assert.deepEqual(res.healingEvent?.attemptedTiers, [0, 1]);
  assert.equal(res.healingEvent?.healedSelector.value, "#save-new");
  assert.equal(res.healingEvent?.tier1Telemetry?.costUsd, 0.0001);
});

test("resolveLocatorWithHealing honestly reports skipped Tier 1 when skipTier1 is true", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sf-heal-test-"));
  const refFrame = path.join(tmpDir, "ref.png");
  await writeFile(refFrame, Buffer.from("ref-png-bytes"));

  try {
    const calls: string[] = [];
    const client = makeFakeNebiusClient(async (req) => {
      calls.push(req.model);
      return {
        content: '```json\n{"kind":"text","value":"Save"}\n```',
        raw: {},
        telemetry: {
          model: req.model,
          inputTokens: 200,
          outputTokens: 30,
          totalTokens: 230,
          latencyMs: 120,
          estimatedCostUsd: 0.002,
        },
      };
    });

    const step = makeStep([
      { kind: "data-testid", value: '[data-testid="broken"]', score: 1.0 },
    ]);
    const res = await resolveLocatorWithHealing(
      makeFakePage(new Set(['text="Save"'])),
      step,
      {
        timeoutMs: 10,
        nebiusClient: client,
        referenceFramePath: refFrame,
        skipTier1: true,
      }
    );

    assert.equal(calls.length, 1);
    assert.equal(res.healingEvent?.tier, 2);
    assert.deepEqual(res.healingEvent?.attemptedTiers, [0, 2]);
    assert.deepEqual(res.healingEvent?.skippedTiers, [1]);
    assert.equal(res.healingEvent?.tier1Telemetry, undefined);
    assert.equal(
      res.healingEvent?.reason,
      "Tier 0 failed (Tier 1 skipped); Nebius Super VL visually re-grounded the target element."
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("resolveLocatorWithHealing honestly reports attemptedTiers [0, 1, 2] and tier1Telemetry when Tier 1 fails", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sf-heal-test-"));
  const refFrame = path.join(tmpDir, "ref.png");
  await writeFile(refFrame, Buffer.from("ref-png-bytes"));

  try {
    let callIdx = 0;
    const client = makeFakeNebiusClient(async (req) => {
      callIdx += 1;
      if (callIdx === 1) {
        return {
          content: '{"kind":"id","value":"#nonexistent"}',
          raw: {},
          telemetry: {
            model: req.model,
            inputTokens: 100,
            outputTokens: 15,
            totalTokens: 115,
            latencyMs: 42,
            estimatedCostUsd: 0.0002,
          },
        };
      }
      return {
        content: '```json\n{"kind":"text","value":"Save"}\n```',
        raw: {},
        telemetry: {
          model: req.model,
          inputTokens: 220,
          outputTokens: 30,
          totalTokens: 250,
          latencyMs: 130,
          estimatedCostUsd: 0.0025,
        },
      };
    });

    const step = makeStep([
      { kind: "data-testid", value: '[data-testid="broken"]', score: 1.0 },
    ]);
    const res = await resolveLocatorWithHealing(
      makeFakePage(new Set(['text="Save"'])),
      step,
      {
        timeoutMs: 10,
        nebiusClient: client,
        referenceFramePath: refFrame,
      }
    );

    assert.equal(callIdx, 2);
    assert.equal(res.healingEvent?.tier, 2);
    assert.deepEqual(res.healingEvent?.attemptedTiers, [0, 1, 2]);
    assert.equal(res.healingEvent?.skippedTiers, undefined);
    assert.equal(res.healingEvent?.tier1Telemetry?.costUsd, 0.0002);
    assert.equal(res.healingEvent?.tier1Telemetry?.latencyMs, 42);
    assert.ok(res.healingEvent?.tier1Telemetry?.error);
    assert.equal(
      res.healingEvent?.reason,
      "Tier 0 and Tier 1 (Nebius Lightning) failed; Nebius Super VL visually re-grounded the target element."
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
