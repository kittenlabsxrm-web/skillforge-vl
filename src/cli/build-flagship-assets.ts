import assert from "node:assert/strict";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { SkillPackRecorder, loadSkillPack } from "../capture/recorder.js";
import { compileSkillPackOffline } from "../compiler/skill-compiler.js";
import { emitSkillPackage } from "../generator/skill-emitter.js";
import { verifyWorkflowWithSwappedParams } from "../runtime/verifier.js";
import {
  DEMO_SECRET_API_KEY,
  DEMO_SECRET_COOKIE_VALUE,
  DEMO_SECRET_JWT,
  DEMO_SECRET_PASSWORD,
  startKittenTrackerServer,
} from "./kittentracker-server.js";

async function main(): Promise<void> {
  const packDir = path.resolve(".skillpacks/flagship-kittentracker");
  const skillDir = path.resolve(".skillpacks/flagship-kittentracker-skill");
  const outDir = path.resolve("public/flagships/kittentracker-issue");
  const indexPath = path.resolve("public/flagships/index.json");

  await rm(packDir, { recursive: true, force: true });
  await rm(skillDir, { recursive: true, force: true });
  await rm(outDir, { recursive: true, force: true });
  await mkdir(path.join(outDir, "frames"), { recursive: true });

  const { server, baseUrl } = await startKittenTrackerServer();
  const recorder = new SkillPackRecorder({
    startUrl: baseUrl,
    outDir: packDir,
    packId: "kittentracker-issue",
    headless: true,
  });

  try {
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

    // Ensure zero raw secrets leaked into the captured pack before copying into public assets.
    const rawCheckFiles = ["manifest.json", "interactions.jsonl", "network.jsonl"];
    const forbidden = [
      DEMO_SECRET_PASSWORD,
      DEMO_SECRET_COOKIE_VALUE,
      DEMO_SECRET_JWT,
      DEMO_SECRET_API_KEY,
    ];
    for (const file of rawCheckFiles) {
      const text = await readFile(path.join(packDir, file), "utf8");
      for (const secret of forbidden) {
        if (text.includes(secret)) {
          throw new Error(`SECURITY FAILURE: raw secret detected in ${file}`);
        }
      }
    }

    const pack = await loadSkillPack(packDir);
    const apiIr = compileSkillPackOffline(pack, {
      skillName: "kittentracker-create-issue",
      description:
        "Create a new issue in KittenTracker via REST API and verify persistence via independent GET /api/issues read-back.",
    });

    const emitted = await emitSkillPackage(apiIr, skillDir);
    const mcpServerSource = await readFile(emitted.mcpServerPath, "utf8");
    const readmeSource = await readFile(emitted.readmePath, "utf8");

    // Gate 1: Swapped-parameter verification with independent read-back.
    const gate1Report = await verifyWorkflowWithSwappedParams(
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
    assert.equal(gate1Report.verified, true, "Gate 1 verification failed");

    // Gate 2: Chaos DOM mutation self-healing on a UI-bound workflow.
    const uiIr = compileSkillPackOffline(pack, {
      skillName: "kittentracker-create-issue-ui",
      description: "UI-bound create issue workflow demonstrating Chaos DOM self-healing.",
      forceUiSteps: true,
    });
    const chaosSteps = uiIr.steps.filter((s) =>
      s.selectorFallbacks.some((sel) => sel.value.includes("issue-"))
    );
    const chaosIr = {
      ...uiIr,
      parameters: uiIr.parameters.filter((p) => p.name === "title" || p.name === "priority"),
      steps: chaosSteps.map((s, idx) => ({ ...s, order: idx + 1 })),
    };

    const browser = await chromium.launch({ channel: "chrome", headless: true });
    let gate2Report;
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      const chaosPage = await ctx.newPage();
      await chaosPage.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await chaosPage.fill('[data-testid="login-email"]', "builder@kittenlabs.dev");
      await chaosPage.fill('[data-testid="login-password"]', DEMO_SECRET_PASSWORD);
      await chaosPage.click('[data-testid="login-submit"]');
      await chaosPage.waitForSelector('[data-testid="issue-submit"]', { state: "visible" });
      await chaosPage.evaluate(() => {
        const btn = document.querySelector('[data-testid="issue-submit"]');
        if (btn) btn.setAttribute("data-testid", "issue-submit-mutated-v2");
      });

      gate2Report = await verifyWorkflowWithSwappedParams(
        chaosIr,
        [{ title: "Verify chaos self-healing", priority: "high" }],
        {
          page: chaosPage,
          baseUrlOverride: baseUrl,
          packDir,
        }
      );
      assert.equal(gate2Report.verified, true, "Gate 2 chaos self-heal failed");
    } finally {
      await browser.close();
    }

    // Copy real PNG keyframes to public/flagships/kittentracker-issue/frames.
    await cp(path.join(packDir, "frames"), path.join(outDir, "frames"), { recursive: true });

    const bundle = {
      id: "kittentracker-issue",
      title: "KittenTracker: Login + Create Issue",
      summary:
        "Real headless-Chrome observable capture compiled into a verified API-first MCP Server with Tier-0 Chaos DOM self-healing.",
      secretLeakCheck: "0 plaintext secrets found",
      manifest: pack.manifest,
      interactions: pack.interactions,
      network: pack.network,
      apiIr: gate1Report.updatedIr,
      chaosIr: gate2Report.updatedIr,
      gate1Report,
      gate2Report,
      mcpServerSource,
      readmeSource,
    };

    const bundleText = JSON.stringify(bundle, null, 2);
    for (const secret of forbidden) {
      if (bundleText.includes(secret)) {
        throw new Error("SECURITY FAILURE: raw secret detected in public flagship bundle.json");
      }
    }

    await writeFile(path.join(outDir, "bundle.json"), bundleText, "utf8");
    await writeFile(
      indexPath,
      JSON.stringify(
        {
          flagships: [
            {
              id: bundle.id,
              title: bundle.title,
              summary: bundle.summary,
              bundleUrl: `/flagships/${bundle.id}/bundle.json`,
              interactions: pack.interactions.length,
              networkEvents: pack.network.length,
              redactedFields: pack.manifest.totalRedactedFields,
              verified: gate1Report.verified,
            },
          ],
        },
        null,
        2
      ),
      "utf8"
    );

    console.log("[build:flagship] PASS");
    console.log(
      JSON.stringify(
        {
          outDir,
          frames: pack.manifest.frameCount,
          redactedFields: pack.manifest.totalRedactedFields,
          gate1Verified: gate1Report.verified,
          gate1RuntimeMs: gate1Report.totalRuntimeMs,
          gate2Verified: gate2Report.verified,
          gate2HealingCount: gate2Report.healingEvents.length,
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
  console.error("[build:flagship] FAILED:", err);
  process.exit(1);
});
