import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { NebiusTokenFactoryClient } from "../nebius/client.js";
import { resolveLocatorWithHealing } from "../runtime/self-healer.js";
import type { CompiledStep } from "../schema/workflow-ir.js";
import { ORDERDESK_SECRET_PASSWORD, startOrderDeskServer } from "./orderdesk-server.js";

async function main(): Promise<void> {
  const apiKey = process.env.NEBIUS_API_KEY?.trim();
  if (!apiKey || apiKey.length < 5) {
    throw new Error("NEBIUS_API_KEY is required to run Tier-2 Super VL visual self-healing proof.");
  }

  const client = new NebiusTokenFactoryClient({ apiKey });
  const refFramePath = path.resolve("public/flagships/orderdesk-refund/frames/step-007-before.png");
  const { server, baseUrl, getOrders } = await startOrderDeskServer();
  const browser = await chromium.launch({ channel: "chrome", headless: true });

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.fill("#ops-email", "ops@kittenlabs.dev");
    await page.fill("#ops-password", ORDERDESK_SECRET_PASSWORD);
    await page.click("#ops-login-btn");
    await page.waitForSelector('button.icon-refund[data-order="ORD-8802"]', { state: "visible" });
    await page.click('button.icon-refund[data-order="ORD-8802"]');
    await page.waitForSelector("#refund-amount", { state: "visible" });
    await page.fill("#refund-amount", "51.25");
    await page.fill("#refund-reason", "Tier-2 visual self-heal verified");

    // Break ALL static selectors simultaneously: data-testid, id, role name, text, and DOM structure.
    await page.evaluate(() => {
      const btn = document.getElementById("confirm-refund-btn");
      if (!btn || !btn.parentElement) return;
      const wrapper = document.createElement("div");
      wrapper.setAttribute("data-relocated", "true");
      btn.setAttribute("data-testid", "moved-action-v9");
      btn.id = "btn-relocated-v9";
      btn.textContent = "Process Refund Now";
      btn.parentElement.insertBefore(wrapper, btn);
      wrapper.appendChild(btn);
    });

    const brokenStep: CompiledStep = {
      id: "orderdesk-confirm-refund",
      order: 1,
      title: "Click Refund Confirm",
      intent: "Click the green primary button that submits the partial refund inside the drawer.",
      bindingStatus: "bound_ui",
      unboundReasons: [],
      sourceStepIndices: [7],
      sourceFrameFiles: ["frames/step-007-before.png"],
      selectorFallbacks: [
        { kind: "data-testid", value: '[data-testid="refund-confirm"]', score: 1.0 },
        {
          kind: "role",
          value: 'role=button[name="Confirm"]',
          score: 0.92,
          roleName: "button",
          accessibleName: "Confirm",
        },
        { kind: "id", value: "#confirm-refund-btn", score: 0.78 },
        { kind: "text", value: 'text="Confirm"', score: 0.7 },
      ],
      assertions: [],
      healingRules: {
        selectorFallbacks: [
          { kind: "data-testid", value: '[data-testid="refund-confirm"]', score: 1.0 },
          {
            kind: "role",
            value: 'role=button[name="Confirm"]',
            score: 0.92,
            roleName: "button",
            accessibleName: "Confirm",
          },
          { kind: "id", value: "#confirm-refund-btn", score: 0.78 },
          { kind: "text", value: 'text="Confirm"', score: 0.7 },
        ],
        apiMigrationHints: [],
      },
    };

    const resolved = await resolveLocatorWithHealing(page, brokenStep, {
      timeoutMs: 800,
      nebiusClient: client,
      referenceFramePath: refFramePath,
      skipTier1: true,
    });

    assert.ok(resolved.healingEvent, "Expected a HealingEvent");
    assert.equal(resolved.healingEvent.tier, 2, `Expected tier 2, got ${resolved.healingEvent.tier}`);

    await resolved.locator.click();
    await page.waitForFunction(
      () => (document.getElementById("ops-toast")?.textContent ?? "").includes("Refunded ORD-8802")
    );

    // Independent read-back verification against order state.
    const res = await fetch(`${baseUrl}/api/orders`);
    const data = (await res.json()) as { orders: ReturnType<typeof getOrders> };
    const updated = data.orders.find((o) => o.id === "ORD-8802");
    assert.equal(updated?.status, "refunded");
    assert.equal(updated?.refundAmount, 51.25);
    assert.equal(updated?.refundReason, "Tier-2 visual self-heal verified");

    const report = {
      generatedAtIso: new Date().toISOString(),
      status: "passed_live",
      model: "nvidia/Nemotron-3.5-Super-VL",
      mutation:
        'Mutated data-testid -> "moved-action-v9", id -> "btn-relocated-v9", text -> "Process Refund Now", and wrapped button in a new <div>.',
      healingEvent: resolved.healingEvent,
      readbackVerified: true,
      persistedOrder: {
        id: updated.id,
        status: updated.status,
        refundAmount: updated.refundAmount,
        refundReason: updated.refundReason,
      },
    };

    const outPath = path.resolve("public/flagships/tier2-heal-report.json");
    await writeFile(outPath, JSON.stringify(report, null, 2), "utf8");
    console.log("[demo:heal-tier2] PASS");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error("[demo:heal-tier2] FAILED:", err);
  process.exit(1);
});
