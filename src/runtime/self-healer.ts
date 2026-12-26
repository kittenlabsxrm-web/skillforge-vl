import type { Locator, Page } from "playwright-core";
import {
  DEFAULT_LIGHTNING_MODEL,
  DEFAULT_SUPER_VL_MODEL,
  imageFileToDataUrl,
  type NebiusTokenFactoryClient,
} from "../nebius/client.js";
import type { SelectorCandidate } from "../schema/skillpack.js";
import type { CompiledStep } from "../schema/workflow-ir.js";

export interface HealingEvent {
  stepId: string;
  tier: 0 | 1 | 2;
  failedSelectors: string[];
  healedSelector: SelectorCandidate;
  latencyMs: number;
  costUsd: number;
  reason: string;
}

export interface ResolveLocatorOptions {
  timeoutMs?: number;
  nebiusClient?: NebiusTokenFactoryClient;
  lightningModel?: string;
  superVlModel?: string;
  referenceFramePath?: string;
  skipTier1?: boolean;
}

export interface ResolveLocatorResult {
  locator: Locator;
  matchedSelector: SelectorCandidate;
  updatedFallbacks: SelectorCandidate[];
  healingEvent?: HealingEvent;
}

function unquote(val: string): string {
  return val.replace(/^["']|["']$/g, "").replace(/\\"/g, '"');
}

export function selectorCandidateToPlaywright(
  page: Page,
  candidate: SelectorCandidate
): Locator {
  switch (candidate.kind) {
    case "data-testid":
    case "placeholder":
    case "id":
    case "css":
      return page.locator(candidate.value);
    case "role": {
      if (candidate.roleName) {
        return page.getByRole(candidate.roleName as Parameters<Page["getByRole"]>[0], {
          name: candidate.accessibleName,
          exact: false,
        });
      }
      const m = candidate.value.match(/^role=([a-zA-Z0-9_-]+)\[name="(.+)"\]$/);
      if (m) {
        return page.getByRole(m[1] as Parameters<Page["getByRole"]>[0], {
          name: unquote(m[2] ?? ""),
          exact: false,
        });
      }
      return page.locator(candidate.value);
    }
    case "label": {
      const m = candidate.value.match(/^label="(.+)"$/);
      return page.getByLabel(unquote(m ? m[1] ?? "" : candidate.value), { exact: false });
    }
    case "text": {
      const m = candidate.value.match(/^text="(.+)"$/);
      return page.getByText(unquote(m ? m[1] ?? "" : candidate.value), { exact: false });
    }
    case "xpath":
      return page.locator(`xpath=${candidate.value}`);
  }
}

export function promoteSelector(
  fallbacks: SelectorCandidate[],
  winner: SelectorCandidate
): SelectorCandidate[] {
  const rest = fallbacks.filter(
    (s) => !(s.kind === winner.kind && s.value === winner.value)
  );
  return [winner, ...rest];
}

/**
 * Tiered self-healing locator resolver:
 * - Tier 0 ($0, zero LLM): deterministic fallback chain from Layer 1 capture
 * - Tier 1 (Lightning): matches live DOM interactive summary against step intent
 * - Tier 2 (Super VL): compares live screenshot vs reference frame visually
 */
export async function resolveLocatorWithHealing(
  page: Page,
  step: CompiledStep,
  options: ResolveLocatorOptions = {}
): Promise<ResolveLocatorResult> {
  const timeoutMs = options.timeoutMs ?? 1200;
  const fallbacks =
    step.healingRules.selectorFallbacks.length > 0
      ? step.healingRules.selectorFallbacks
      : step.selectorFallbacks;
  const failedSelectors: string[] = [];
  const started = Date.now();

  // Tier 0: deterministic fallback chain
  for (let i = 0; i < fallbacks.length; i += 1) {
    const candidate = fallbacks[i]!;
    const loc = selectorCandidateToPlaywright(page, candidate).first();
    try {
      await loc.waitFor({ state: "visible", timeout: timeoutMs });
      if (i === 0) {
        return {
          locator: loc,
          matchedSelector: candidate,
          updatedFallbacks: fallbacks,
        };
      }
      return {
        locator: loc,
        matchedSelector: candidate,
        updatedFallbacks: promoteSelector(fallbacks, candidate),
        healingEvent: {
          stepId: step.id,
          tier: 0,
          failedSelectors,
          healedSelector: candidate,
          latencyMs: Date.now() - started,
          costUsd: 0,
          reason: `Primary selector failed; deterministic fallback [${candidate.kind}] matched and was promoted.`,
        },
      };
    } catch {
      failedSelectors.push(`${candidate.kind}:${candidate.value}`);
    }
  }

  // Tier 1: Nebius Lightning DOM candidate rescue
  if (options.nebiusClient && !options.skipTier1) {
    const liveCandidates = await page.evaluate(() => {
      const els = Array.from(
        document.querySelectorAll("button, a, input, select, textarea, [role]")
      ).slice(0, 60);
      return els.map((el) => ({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role") || undefined,
        testId: el.getAttribute("data-testid") || undefined,
        id: el.getAttribute("id") || undefined,
        name: el.getAttribute("name") || undefined,
        ariaLabel: el.getAttribute("aria-label") || undefined,
        text: (el.textContent || "").trim().slice(0, 60) || undefined,
      }));
    });

    try {
      const t1 = await options.nebiusClient.chatCompletion({
        model: options.lightningModel ?? DEFAULT_LIGHTNING_MODEL,
        messages: [
          {
            role: "system",
            content:
              'Pick the matching surviving element selector for the step intent. Reply strictly with JSON: {"kind":"data-testid"|"id"|"css"|"text","value":"<selector>"}',
          },
          {
            role: "user",
            content: JSON.stringify({ intent: step.intent, failedSelectors, liveCandidates }),
          },
        ],
        max_tokens: 120,
        temperature: 0,
        chat_template_kwargs: { enable_thinking: false },
        response_format: { type: "json_object" },
      });
      const parsed = JSON.parse(t1.content) as { kind: SelectorCandidate["kind"]; value: string };
      const healed: SelectorCandidate = { kind: parsed.kind, value: parsed.value, score: 0.75 };
      const loc = selectorCandidateToPlaywright(page, healed).first();
      await loc.waitFor({ state: "visible", timeout: timeoutMs });
      return {
        locator: loc,
        matchedSelector: healed,
        updatedFallbacks: promoteSelector(fallbacks, healed),
        healingEvent: {
          stepId: step.id,
          tier: 1,
          failedSelectors,
          healedSelector: healed,
          latencyMs: Date.now() - started,
          costUsd: t1.telemetry.estimatedCostUsd,
          reason: "Static fallbacks failed; Nebius Lightning matched surviving DOM element.",
        },
      };
    } catch {
      // Fall through to Tier 2
    }
  }

  // Tier 2: Nebius Super VL visual re-grounding
  if (options.nebiusClient && options.referenceFramePath) {
    const liveBuf = await page.screenshot({ type: "png" });
    const liveDataUrl = `data:image/png;base64,${liveBuf.toString("base64")}`;
    const refDataUrl = await imageFileToDataUrl(options.referenceFramePath);

    const t2 = await options.nebiusClient.chatCompletion({
      model: options.superVlModel ?? DEFAULT_SUPER_VL_MODEL,
      messages: [
        {
          role: "system",
          content:
            'Compare the reference screenshot (image 1) and the updated UI screenshot (image 2). Return a Playwright selector string for the equivalent element for the intent. Reply strictly with JSON: {"kind":"text"|"css"|"id","value":"<selector>"}',
        },
        {
          role: "user",
          content: [
            { type: "text", text: `Intent: ${step.intent}. Failed selectors: ${failedSelectors.join(", ")}` },
            { type: "image_url", image_url: { url: refDataUrl } },
            { type: "image_url", image_url: { url: liveDataUrl } },
          ],
        },
      ],
      max_tokens: 180,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
      response_format: { type: "json_object" },
    });
    const parsed = JSON.parse(t2.content) as { kind: SelectorCandidate["kind"]; value: string };
    const healed: SelectorCandidate = { kind: parsed.kind, value: parsed.value, score: 0.7 };
    const loc = selectorCandidateToPlaywright(page, healed).first();
    await loc.waitFor({ state: "visible", timeout: timeoutMs });
    return {
      locator: loc,
      matchedSelector: healed,
      updatedFallbacks: promoteSelector(fallbacks, healed),
      healingEvent: {
        stepId: step.id,
        tier: 2,
        failedSelectors,
        healedSelector: healed,
        latencyMs: Date.now() - started,
        costUsd: t2.telemetry.estimatedCostUsd,
        reason: "Tier 0 & Tier 1 failed; Nebius Super VL visually re-grounded the target element.",
      },
    };
  }

  throw new Error(
    `All selectors failed for step "${step.id}": ${failedSelectors.join(", ")}`
  );
}
