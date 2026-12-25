import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { emitSkillPackage } from "../src/generator/skill-emitter.js";
import { WorkflowIRSchema } from "../src/schema/workflow-ir.js";

test("emitSkillPackage creates skill.ir.json, mcp-server.ts, and clean README.md", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "skillforge-emit-"));
  try {
    const ir = WorkflowIRSchema.parse({
      version: "1.0",
      skillName: "demo-create-issue",
      description: "Creates an issue via API",
      sourcePackId: "pack-1",
      verificationStatus: "ready_for_verification",
      parameters: [
        { name: "title", type: "string", required: true, description: "Issue title" },
      ],
      steps: [
        {
          id: "api-1",
          order: 1,
          title: "POST /api/issues",
          intent: "Create issue",
          bindingStatus: "bound_api",
          sourceStepIndices: [1],
          apiContract: {
            method: "POST",
            urlTemplate: "http://127.0.0.1:9999/api/issues",
            bodySchema: { title: "{{title}}" },
          },
          assertions: [
            {
              id: "rb-1",
              kind: "independent_readback",
              description: "GET issues",
              target: "http://127.0.0.1:9999/api/issues",
              expected: { containsParam: "title" },
            },
          ],
        },
      ],
    });

    const emitted = await emitSkillPackage(ir, tmp);
    const mcp = await readFile(emitted.mcpServerPath, "utf8");
    const readme = await readFile(emitted.readmePath, "utf8");

    assert.ok(mcp.includes('"tools/list"'));
    assert.ok(mcp.includes('"demo_create_issue"'));
    assert.ok(mcp.includes("SKILLFORGE_AUTH_TOKEN"));
    assert.equal(readme.includes("\u2014"), false);
    assert.ok(readme.includes("1 API-first"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
