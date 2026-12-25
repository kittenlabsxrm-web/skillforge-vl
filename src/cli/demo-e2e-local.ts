import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { SkillPackRecorder, loadSkillPack } from "../capture/recorder.js";
import { compileSkillPackOffline } from "../compiler/skill-compiler.js";
import { emitSkillPackage } from "../generator/skill-emitter.js";
import { verifyWorkflowWithSwappedParams } from "../runtime/verifier.js";
import {
  DEMO_SECRET_PASSWORD,
  startKittenTrackerServer,
} from "./kittentracker-server.js";

function verifyMcpStdio(mcpServerPath: string): Promise<{ toolName: string; required: string[] }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", mcpServerPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let initialized = false;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP stdio timed out. stderr=${stderrBuf}`));
    }, 10000);

    child.stderr.on("data", (chunk) => {
      stderrBuf += String(chunk);
    });

    child.stdout.on("data", (chunk) => {
      stdoutBuf += String(chunk);
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const msg = JSON.parse(trimmed) as {
          id?: number;
          result?: {
            serverInfo?: { name: string };
            tools?: Array<{ name: string; inputSchema?: { required?: string[] } }>;
          };
        };
        if (msg.id === 1 && !initialized) {
          initialized = true;
          child.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"
          );
          child.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n"
          );
        } else if (msg.id === 2) {
          clearTimeout(timer);
          child.stdin.end();
          const tool = msg.result?.tools?.[0];
          if (!tool) {
            reject(new Error("MCP tools/list returned no tools"));
            return;
          }
          resolve({
            toolName: tool.name,
            required: tool.inputSchema?.required ?? [],
          });
        }
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "skillforge-e2e-check", version: "0.1.0" },
        },
      }) + "\n"
    );
  });
}

async function main(): Promise<void> {
  const packDir = path.resolve(".skillpacks/demo-kittentracker-e2e");
  const skillDir = path.resolve(".skillpacks/demo-kittentracker-skill");
  await rm(packDir, { recursive: true, force: true });
  await rm(skillDir, { recursive: true, force: true });

  const { server, baseUrl } = await startKittenTrackerServer();
  const recorder = new SkillPackRecorder({
    startUrl: baseUrl,
    outDir: packDir,
    packId: "demo-kittentracker-e2e",
    headless: true,
  });

  try {
    // Step 1: Capture real .skillpack in headless Chrome.
    const page = await recorder.start();
    await page.fill('[data-testid="login-email"]', "builder@kittenlabs.dev");
    await page.fill('[data-testid="login-password"]', DEMO_SECRET_PASSWORD);
    await page.click('[data-testid="login-submit"]');
    await page.waitForSelector('[data-testid="issue-title"]', { state: "visible" });
    await page.fill('[data-testid="issue-title"]', "Original captured issue");
    await page.selectOption('[data-testid="issue-priority"]', "low");
    await page.click('[data-testid="issue-submit"]');
    await page.waitForFunction(
      () => (document.getElementById("status")?.textContent ?? "").includes("Created ISS-2")
    );
    await recorder.stopAndSave();

    const pack = await loadSkillPack(packDir);

    // Step 2: Compile API-first IR and emit standalone MCP Server package.
    const apiIr = compileSkillPackOffline(pack, {
      skillName: "kittentracker-create-issue",
      description: "Create a new issue in KittenTracker and confirm via GET read-back.",
    });
    const emitted = await emitSkillPackage(apiIr, skillDir);

    // Step 3: Gate 1 - Execute with 2 brand-new swapped parameter sets + independent read-back.
    const gate1 = await verifyWorkflowWithSwappedParams(
      apiIr,
      [
        { title: "Audit billing webhook timeout", priority: "high" },
        { title: "Migrate legacy search index", priority: "low" },
      ],
      {
        baseUrlOverride: baseUrl,
        authHeaders: { Authorization: "Bearer runtime-demo-token" },
      }
    );
    assert.equal(gate1.verified, true, `Gate 1 failed: ${JSON.stringify(gate1.eligibilityReasons)}`);
    assert.equal(gate1.runs.every((r) => r.passed), true);

    // Step 4: Gate 2 - Chaos DOM mutation self-healing on a UI-bound workflow.
    const uiIr = compileSkillPackOffline(pack, {
      skillName: "kittentracker-create-issue-ui",
      description: "UI-bound create issue workflow for Chaos DOM self-healing verification.",
      forceUiSteps: true,
    });
    // Keep only the issue-creation steps (after login) for targeted Chaos DOM check.
    const chaosSteps = uiIr.steps.filter((s) =>
      s.selectorFallbacks.some((sel) => sel.value.includes("issue-"))
    );
    const chaosIr = {
      ...uiIr,
      parameters: uiIr.parameters.filter((p) => p.name === "title" || p.name === "priority"),
      steps: chaosSteps.map((s, idx) => ({ ...s, order: idx + 1 })),
    };

    const browser = await chromium.launch({ channel: "chrome", headless: true });
    let gate2Verified = false;
    let healedSummary = "";
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      const chaosPage = await ctx.newPage();
      await chaosPage.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await chaosPage.fill('[data-testid="login-email"]', "builder@kittenlabs.dev");
      await chaosPage.fill('[data-testid="login-password"]', DEMO_SECRET_PASSWORD);
      await chaosPage.click('[data-testid="login-submit"]');
      await chaosPage.waitForSelector('[data-testid="issue-submit"]', { state: "visible" });

      // Mutate primary data-testid on the live DOM before running the skill!
      await chaosPage.evaluate(() => {
        const btn = document.querySelector('[data-testid="issue-submit"]');
        if (btn) btn.setAttribute("data-testid", "issue-submit-mutated-v2");
      });

      const gate2 = await verifyWorkflowWithSwappedParams(
        chaosIr,
        [{ title: "Verify chaos self-healing", priority: "high" }],
        {
          page: chaosPage,
          baseUrlOverride: baseUrl,
          packDir,
        }
      );

      gate2Verified = gate2.verified;
      const heal = gate2.healingEvents[0];
      assert.equal(gate2.verified, true, `Gate 2 failed: ${JSON.stringify(gate2)}`);
      assert.ok(heal, "Expected a Tier 0 HealingEvent after mutating data-testid");
      assert.equal(heal.tier, 0);
      assert.equal(heal.costUsd, 0);
      healedSummary = `tier=${heal.tier} cost=$${heal.costUsd} ${heal.failedSelectors.join(",")} -> ${heal.healedSelector.kind}:${heal.healedSelector.value}`;
    } finally {
      await browser.close();
    }

    // Step 5: MCP stdio JSON-RPC compliance check.
    const mcpCheck = await verifyMcpStdio(emitted.mcpServerPath);
    assert.equal(mcpCheck.toolName, "kittentracker_create_issue");
    assert.ok(mcpCheck.required.includes("title"));

    console.log("[demo:e2e-local] PASS");
    console.log(
      JSON.stringify(
        {
          gate1SwappedParams: {
            verified: gate1.verified,
            runs: gate1.runs.length,
            totalRuntimeMs: gate1.totalRuntimeMs,
            totalRuntimeCostUsd: gate1.totalRuntimeCostUsd,
          },
          gate2ChaosSelfHeal: {
            verified: gate2Verified,
            healing: healedSummary,
          },
          mcpStdioCheck: mcpCheck,
          emittedDir: emitted.outDir,
        },
        null,
        2
      )
    );
  } finally {
    await recorder.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error("[demo:e2e-local] FAILED:", err);
  process.exit(1);
});
