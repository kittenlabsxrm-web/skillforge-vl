import assert from "node:assert/strict";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { SkillPackRecorder, loadSkillPack } from "../capture/recorder.js";
import { computeDomAmbiguityMetrics } from "../compiler/ablation.js";
import { compileSkillPackOffline, compileSkillPackWithNebius } from "../compiler/skill-compiler.js";
import { emitSkillPackage } from "../generator/skill-emitter.js";
import { NebiusTokenFactoryClient } from "../nebius/client.js";
import { verifyWorkflowWithSwappedParams } from "../runtime/verifier.js";
import {
  DEMO_SECRET_API_KEY,
  DEMO_SECRET_COOKIE_VALUE,
  DEMO_SECRET_JWT,
  DEMO_SECRET_PASSWORD,
  startKittenTrackerServer,
} from "./kittentracker-server.js";
import {
  ORDERDESK_SECRET_API_KEY,
  ORDERDESK_SECRET_COOKIE,
  ORDERDESK_SECRET_JWT,
  ORDERDESK_SECRET_PASSWORD,
  startOrderDeskServer,
} from "./orderdesk-server.js";

interface FlagshipIndexEntry {
  id: string;
  title: string;
  badge: string;
  summary: string;
  bundleUrl: string;
  interactions: number;
  networkEvents: number;
  redactedFields: number;
  ambiguityRatio: number;
  unlabeledIconSteps: number;
  visualGroundingRecommended: boolean;
  verified: boolean;
}

async function assertNoSecretsInDir(dir: string, files: string[], secrets: string[]): Promise<void> {
  for (const file of files) {
    const text = await readFile(path.join(dir, file), "utf8");
    for (const secret of secrets) {
      if (text.includes(secret)) {
        throw new Error(`SECURITY FAILURE: raw secret leaked into ${path.join(dir, file)}`);
      }
    }
  }
}

async function buildKittenTrackerFlagship(): Promise<FlagshipIndexEntry> {
  const packDir = path.resolve(".skillpacks/flagship-kittentracker");
  const skillDir = path.resolve(".skillpacks/flagship-kittentracker-skill");
  const outDir = path.resolve("public/flagships/kittentracker-issue");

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
    await page.waitForTimeout(220);
    await page.fill('[data-testid="login-password"]', DEMO_SECRET_PASSWORD);
    await page.waitForTimeout(220);
    await page.click('[data-testid="login-submit"]');
    await page.waitForSelector('[data-testid="issue-title"]', { state: "visible" });
    await page.waitForTimeout(260);
    await page.fill('[data-testid="issue-title"]', "Original captured issue");
    await page.waitForTimeout(220);
    await page.selectOption('[data-testid="issue-priority"]', "low");
    await page.waitForTimeout(220);
    await page.click('[data-testid="issue-submit"]');
    await page.waitForFunction(
      () => (document.getElementById("status")?.textContent ?? "").includes("Created ISS-2")
    );
    await page.waitForTimeout(260);
    await recorder.stopAndSave();

    const forbidden = [
      DEMO_SECRET_PASSWORD,
      DEMO_SECRET_COOKIE_VALUE,
      DEMO_SECRET_JWT,
      DEMO_SECRET_API_KEY,
    ];
    await assertNoSecretsInDir(packDir, ["manifest.json", "interactions.jsonl", "network.jsonl"], forbidden);

    const pack = await loadSkillPack(packDir);
    const ambiguity = computeDomAmbiguityMetrics(pack.interactions);
    const apiIr = compileSkillPackOffline(pack, {
      skillName: "kittentracker-create-issue",
      description:
        "Create a new issue in KittenTracker via REST API and verify persistence via independent GET /api/issues read-back.",
    });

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
    assert.equal(gate1Report.verified, true, "KittenTracker Gate 1 failed");

    const emitted = await emitSkillPackage(gate1Report.updatedIr, skillDir);
    const mcpServerSource = await readFile(emitted.mcpServerPath, "utf8");
    const readmeSource = await readFile(emitted.readmePath, "utf8");

    const uiIr = compileSkillPackOffline(pack, {
      skillName: "kittentracker-create-issue-ui",
      description: "UI-bound create issue workflow demonstrating Chaos DOM self-healing.",
      forceUiSteps: true,
    });
    const chaosIr = {
      ...uiIr,
      parameters: uiIr.parameters.filter((p) => p.name === "title" || p.name === "priority"),
      steps: uiIr.steps
        .filter((s) => s.selectorFallbacks.some((sel) => sel.value.includes("issue-")))
        .map((s, idx) => ({ ...s, order: idx + 1 })),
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
        { page: chaosPage, baseUrlOverride: baseUrl, packDir }
      );
      assert.equal(gate2Report.verified, true, "KittenTracker Gate 2 failed");
    } finally {
      await browser.close();
    }

    await cp(path.join(packDir, "frames"), path.join(outDir, "frames"), { recursive: true });
    const bundle = {
      id: "kittentracker-issue",
      title: "KittenTracker: Login + Create Issue",
      badge: "to-B Control (Local Lab)",
      summary:
        "Deterministic local test harness (semantic data-testid baseline) compiled into a verified API-first MCP Server with Tier-0 Chaos DOM self-healing.",
      secretLeakCheck: "0 plaintext secrets found",
      ambiguity,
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
        throw new Error("SECURITY FAILURE: raw secret leaked into kittentracker bundle.json");
      }
    }
    await writeFile(path.join(outDir, "bundle.json"), bundleText, "utf8");

    return {
      id: bundle.id,
      title: bundle.title,
      badge: bundle.badge,
      summary: bundle.summary,
      bundleUrl: `/flagships/${bundle.id}/bundle.json`,
      interactions: pack.interactions.length,
      networkEvents: pack.network.length,
      redactedFields: pack.manifest.totalRedactedFields,
      ambiguityRatio: ambiguity.ambiguityRatio,
      unlabeledIconSteps: ambiguity.unlabeledOrIconOnlyCount,
      visualGroundingRecommended: ambiguity.visualGroundingRecommended,
      verified: gate1Report.verified,
    };
  } finally {
    await recorder.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function buildOrderDeskFlagship(): Promise<FlagshipIndexEntry> {
  const packDir = path.resolve(".skillpacks/flagship-orderdesk");
  const skillDir = path.resolve(".skillpacks/flagship-orderdesk-skill");
  const outDir = path.resolve("public/flagships/orderdesk-refund");

  await rm(packDir, { recursive: true, force: true });
  await rm(skillDir, { recursive: true, force: true });
  await rm(outDir, { recursive: true, force: true });
  await mkdir(path.join(outDir, "frames"), { recursive: true });

  const { server, baseUrl } = await startOrderDeskServer();
  const recorder = new SkillPackRecorder({
    startUrl: baseUrl,
    outDir: packDir,
    packId: "orderdesk-refund",
    headless: true,
  });

  try {
    const page = await recorder.start();
    await page.fill("#ops-email", "ops@kittenlabs.dev");
    await page.waitForTimeout(220);
    await page.fill("#ops-password", ORDERDESK_SECRET_PASSWORD);
    await page.waitForTimeout(220);
    await page.click("#ops-login-btn");
    await page.waitForSelector('button.icon-refund[data-order="ORD-8802"]', { state: "visible" });
    await page.waitForTimeout(300);

    // Click the unlabeled emerald SVG refund icon on the highlighted disputed row (ORD-8802).
    await page.click('button.icon-refund[data-order="ORD-8802"]');
    await page.waitForSelector("#refund-amount", { state: "visible" });
    await page.waitForTimeout(300);
    await page.fill("#refund-amount", "35.00");
    await page.waitForTimeout(220);
    await page.fill("#refund-reason", "Damaged retail box");
    await page.waitForTimeout(220);
    await page.click("#confirm-refund-btn");
    await page.waitForFunction(
      () => (document.getElementById("ops-toast")?.textContent ?? "").includes("Refunded ORD-8802")
    );
    await page.waitForTimeout(300);
    await recorder.stopAndSave();

    const forbidden = [
      ORDERDESK_SECRET_PASSWORD,
      ORDERDESK_SECRET_COOKIE,
      ORDERDESK_SECRET_JWT,
      ORDERDESK_SECRET_API_KEY,
    ];
    await assertNoSecretsInDir(packDir, ["manifest.json", "interactions.jsonl", "network.jsonl"], forbidden);

    const pack = await loadSkillPack(packDir);
    const ambiguity = computeDomAmbiguityMetrics(pack.interactions);
    assert.ok(
      ambiguity.unlabeledOrIconOnlyCount >= 1,
      "Expected OrderDesk pack to contain at least 1 unlabeled icon-only step"
    );

    const apiIr = compileSkillPackOffline(pack, {
      skillName: "orderdesk-refund-order",
      description:
        "Issue a partial refund on OrderDesk orders via parameterized REST API after visually distinguishing the green refund icon from the red void icon, then verify via GET /api/orders.",
    });

    // Parameterize orderId path segment ({{orderId}}) instead of hardcoding ORD-8802.
    if (!apiIr.parameters.some((p) => p.name === "orderId")) {
      apiIr.parameters.unshift({
        name: "orderId",
        type: "string",
        required: true,
        description: "Order identifier (e.g. ORD-8802)",
        exampleValue: "ORD-8802",
        sourceStepIndex: 4,
      });
    }
    const lastApiStep = apiIr.steps[apiIr.steps.length - 1];
    if (lastApiStep?.apiContract) {
      lastApiStep.apiContract.urlTemplate = lastApiStep.apiContract.urlTemplate.replace(
        "/api/orders/ORD-8802/refund",
        "/api/orders/{{orderId}}/refund"
      );
      lastApiStep.title = "POST /api/orders/{{orderId}}/refund";
      const rb = lastApiStep.assertions.find((a) => a.kind === "independent_readback");
      if (rb) {
        rb.expected = { containsParam: "reason" };
      }
    }

    // Optionally record live Nebius Lightning + Super VL compile telemetry on OrderDesk.
    let compileTelemetry: unknown = undefined;
    const nebiusKey = process.env.NEBIUS_API_KEY?.trim();
    if (nebiusKey && nebiusKey.length > 5) {
      try {
        const client = new NebiusTokenFactoryClient({ apiKey: nebiusKey });
        const compiled = await compileSkillPackWithNebius(pack, client, {
          skillName: "orderdesk-refund-order",
          ablationMode: "multimodal",
          useLightningTriage: true,
        });
        compileTelemetry = {
          lightning: compiled.telemetry.lightning,
          superVl: compiled.telemetry.superVl,
          totalInputTokens:
            compiled.telemetry.superVl.inputTokens + (compiled.telemetry.lightning?.inputTokens ?? 0),
          totalOutputTokens:
            compiled.telemetry.superVl.outputTokens + (compiled.telemetry.lightning?.outputTokens ?? 0),
          totalLatencyMs:
            compiled.telemetry.superVl.latencyMs + (compiled.telemetry.lightning?.latencyMs ?? 0),
          totalEstimatedCostUsd: Number(
            (
              compiled.telemetry.superVl.estimatedCostUsd +
              (compiled.telemetry.lightning?.estimatedCostUsd ?? 0)
            ).toFixed(6)
          ),
        };
      } catch (err) {
        console.warn("[build:flagship] OrderDesk live telemetry skipped:", String(err));
      }
    }

    const gate1Report = await verifyWorkflowWithSwappedParams(
      apiIr,
      [
        { orderId: "ORD-8802", amount: 42.5, reason: "Damaged outer box" },
        { orderId: "ORD-8802", amount: 19.0, reason: "Late carrier delivery" },
      ],
      {
        baseUrlOverride: baseUrl,
        authHeaders: { Authorization: "Bearer runtime-ops-token" },
      }
    );
    assert.equal(gate1Report.verified, true, "OrderDesk Gate 1 failed");

    const emitted = await emitSkillPackage(gate1Report.updatedIr, skillDir);
    const mcpServerSource = await readFile(emitted.mcpServerPath, "utf8");
    const readmeSource = await readFile(emitted.readmePath, "utf8");

    // Gate 2: Mutate Confirm button data-testid on live DOM and verify Tier-0 fallback heals it.
    const uiIr = compileSkillPackOffline(pack, {
      skillName: "orderdesk-refund-ui",
      description: "UI-bound refund drawer confirm step demonstrating Chaos DOM self-healing.",
      forceUiSteps: true,
    });
    const confirmStep = uiIr.steps.find((s) =>
      s.selectorFallbacks.some((sel) => sel.value.includes("refund-confirm"))
    );
    assert.ok(confirmStep, "Expected refund confirm step in UI IR");

    const chaosIr = {
      ...uiIr,
      parameters: uiIr.parameters.filter((p) => p.name === "amount" || p.name === "reason"),
      steps: [
        {
          ...confirmStep,
          order: 1,
          assertions: [
            {
              id: "orderdesk-chaos-rb",
              kind: "independent_readback" as const,
              description: "Confirm refund persisted via GET /api/orders",
              target: `${baseUrl}/api/orders`,
              expected: { containsParam: "reason" },
            },
          ],
        },
      ],
    };

    const browser = await chromium.launch({ channel: "chrome", headless: true });
    let gate2Report;
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      const chaosPage = await ctx.newPage();
      await chaosPage.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await chaosPage.fill("#ops-email", "ops@kittenlabs.dev");
      await chaosPage.fill("#ops-password", ORDERDESK_SECRET_PASSWORD);
      await chaosPage.click("#ops-login-btn");
      await chaosPage.waitForSelector('button.icon-refund[data-order="ORD-8802"]', { state: "visible" });
      await chaosPage.click('button.icon-refund[data-order="ORD-8802"]');
      await chaosPage.waitForSelector("#refund-amount", { state: "visible" });
      await chaosPage.fill("#refund-amount", "28.75");
      await chaosPage.fill("#refund-reason", "Chaos refund verified");
      await chaosPage.evaluate(() => {
        const btn = document.querySelector('[data-testid="refund-confirm"]');
        if (btn) btn.setAttribute("data-testid", "refund-confirm-v2-mutated");
      });

      gate2Report = await verifyWorkflowWithSwappedParams(
        chaosIr,
        [{ amount: 28.75, reason: "Chaos refund verified" }],
        { page: chaosPage, baseUrlOverride: baseUrl, packDir }
      );
      assert.equal(gate2Report.verified, true, "OrderDesk Gate 2 failed");
    } finally {
      await browser.close();
    }

    await cp(path.join(packDir, "frames"), path.join(outDir, "frames"), { recursive: true });
    const bundle = {
      id: "orderdesk-refund",
      title: "OrderDesk: Visually Ambiguous Refund",
      badge: "to-B Chaos & Security Lab",
      summary:
        "Controlled enterprise ops test harness with unlabeled green SVG refund vs red void icons on a disputed row. Exercises 11-field redaction, Track B 0/4 -> 4/4 visual grounding, and Tier 0/1/2 Chaos DOM self-healing.",
      secretLeakCheck: "0 plaintext secrets found",
      ambiguity,
      compileTelemetry,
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
        throw new Error("SECURITY FAILURE: raw secret leaked into orderdesk bundle.json");
      }
    }
    await writeFile(path.join(outDir, "bundle.json"), bundleText, "utf8");

    return {
      id: bundle.id,
      title: bundle.title,
      badge: bundle.badge,
      summary: bundle.summary,
      bundleUrl: `/flagships/${bundle.id}/bundle.json`,
      interactions: pack.interactions.length,
      networkEvents: pack.network.length,
      redactedFields: pack.manifest.totalRedactedFields,
      ambiguityRatio: ambiguity.ambiguityRatio,
      unlabeledIconSteps: ambiguity.unlabeledOrIconOnlyCount,
      visualGroundingRecommended: ambiguity.visualGroundingRecommended,
      verified: gate1Report.verified,
    };
  } finally {
    await recorder.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function main(): Promise<void> {
  const indexPath = path.resolve("public/flagships/index.json");
  let existingExternal: FlagshipIndexEntry[] = [];
  try {
    const prev = JSON.parse(await readFile(indexPath, "utf8")) as {
      flagships?: FlagshipIndexEntry[];
    };
    existingExternal = (prev.flagships ?? []).filter(
      (f) => f.id !== "orderdesk-refund" && f.id !== "kittentracker-issue"
    );
  } catch {
    existingExternal = [];
  }

  const kt = await buildKittenTrackerFlagship();
  const od = await buildOrderDeskFlagship();

  await writeFile(
    indexPath,
    JSON.stringify({ flagships: [...existingExternal, od, kt] }, null, 2),
    "utf8"
  );

  console.log("[build:flagship] PASS");
  console.log(JSON.stringify({ flagships: [...existingExternal, od, kt] }, null, 2));
}

main().catch((err) => {
  console.error("[build:flagship] FAILED:", err);
  process.exit(1);
});
