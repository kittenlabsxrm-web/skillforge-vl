import assert from "node:assert/strict";
import test from "node:test";
import { promoteSelector } from "../src/runtime/self-healer.js";
import type { SelectorCandidate } from "../src/schema/skillpack.js";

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
