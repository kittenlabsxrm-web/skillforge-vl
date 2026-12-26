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

    // Break ALL static selectors AND strip text/ARIA labels, adding a red decoy SVG icon button
    // so DOM-only Tier 1 (Lightning) runs for real and visual Tier 2 (Super VL) resolves it.
    await page.evaluate(() => {
      const btn = document.getElementById("confirm-refund-btn");
      if (!btn || !btn.parentElement) return;
      const wrapper = document.createElement("div");
      wrapper.setAttribute("data-relocated", "true");
      wrapper.style.display = "inline-flex";
      wrapper.style.gap = "8px";

      btn.setAttribute("data-testid", "moved-action-v9");
      btn.removeAttribute("aria-label");
      btn.id = "btn-relocated-v9";
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M5 13l4 4L19 7"/></svg>';
      btn.style.width = "40px";
      btn.style.height = "38px";
      btn.style.padding = "0";
      btn.style.display = "inline-flex";
      btn.style.alignItems = "center";
      btn.style.justifyContent = "center";

      const decoy = document.createElement("button");
      decoy.type = "button";
      decoy.id = "btn-relocated-v8";
      decoy.setAttribute("data-testid", "moved-action-v8");
      decoy.style.cssText =
        "width:40px;height:38px;padding:0;border:none;border-radius:7px;background:#dc2626;color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;";
      decoy.innerHTML =
        '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      decoy.addEventListener("click", () => {
        const toast = document.getElementById("ops-toast");
        if (toast) toast.textContent = "WRONG_DECOY_CLICKED";
      });

      btn.parentElement.insertBefore(wrapper, btn);
      wrapper.appendChild(decoy);
      wrapper.appendChild(btn);
    });

    const brokenStep: CompiledStep = {
      id: "orderdesk-confirm-refund",
      order: 1,
      title: "Click Refund Confirm",
      intent:
        "Click the green checkmark icon button that submits the partial refund inside the drawer (not the red X button).",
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
      skipTier1: false,
    });

    assert.ok(resolved.healingEvent, "Expected a HealingEvent");

    await resolved.locator.click();
    await page.waitForFunction(
      () => (document.getElementById("ops-toast")?.textContent ?? "").includes("Refunded ORD-8802"),
      undefined,
      { timeout: 5000 }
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
      model:
        resolved.healingEvent.tier === 1
          ? "nvidia/Nemotron-3_5-Lightning"
          : "nvidia/Nemotron-3.5-Super-VL",
      mutation:
        'Stripped data-testid/id/text/aria-label on #confirm-refund-btn -> unlabeled green SVG icon ("moved-action-v9" / "#btn-relocated-v9"), added decoy unlabeled red X icon ("moved-action-v8" / "#btn-relocated-v8"), wrapped both in a new <div>.',
      healingEvent: resolved.healingEvent,
      attemptedTiers: resolved.healingEvent.attemptedTiers ?? [0, resolved.healingEvent.tier],
      skippedTiers: resolved.healingEvent.skippedTiers ?? [],
      tier1Telemetry: resolved.healingEvent.tier1Telemetry,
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
