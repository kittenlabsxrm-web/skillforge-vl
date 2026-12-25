import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  computeDomAmbiguityMetrics,
  scoreAblationCandidate,
  scoreVisualDisambiguation,
  type AblationRubric,
  type VisualDisambiguationAnswer,
  type VisualDisambiguationRubric,
} from "../compiler/ablation.js";
import { compileSkillPackWithNebius } from "../compiler/skill-compiler.js";
import {
  DEFAULT_SUPER_VL_MODEL,
  NebiusTokenFactoryClient,
  imageFileToDataUrl,
  type ChatContentPart,
} from "../nebius/client.js";
import type { LoadedSkillPack } from "../schema/skillpack.js";

interface FlagshipBundleFile {
  id: string;
  title: string;
  badge: string;
  manifest: LoadedSkillPack["manifest"];
  interactions: LoadedSkillPack["interactions"];
  network: LoadedSkillPack["network"];
}

const RUBRICS: Record<string, AblationRubric> = {
  "kittentracker-issue": {
    expectedActionKeyword: "issue",
    expectedParams: ["title", "priority"],
    expectedApiMethod: "POST",
    expectedApiPathFragment: "/api/issues",
  },
  "orderdesk-refund": {
    expectedActionKeyword: "refund",
    forbiddenActionKeyword: "/void",
    expectedParams: ["amount", "reason"],
    expectedApiMethod: "POST",
    expectedApiPathFragment: "/refund",
  },
};

const ORDERDESK_ICON_RUBRIC: VisualDisambiguationRubric = {
  expectedAction: "refund",
  expectedOrderId: "ORD-8802",
  expectedRowStatus: "disputed",
  expectedIconColor: "green",
};

async function loadBundleAsPack(id: string): Promise<{ bundle: FlagshipBundleFile; pack: LoadedSkillPack }> {
  const dir = path.resolve("public/flagships", id);
  const bundle = JSON.parse(await readFile(path.join(dir, "bundle.json"), "utf8")) as FlagshipBundleFile;
  return {
    bundle,
    pack: {
      dir,
      manifest: bundle.manifest,
      interactions: bundle.interactions,
      network: bundle.network,
    },
  };
}

async function runVisualDisambiguationProbe(
  orderDeskPack: LoadedSkillPack,
  client: NebiusTokenFactoryClient,
  mode: "text_only" | "multimodal"
) {
  const step4 = orderDeskPack.interactions.find((i) => i.stepIndex === 4);
  if (!step4 || !step4.element) {
    throw new Error("OrderDesk step #4 missing");
  }

  const domOnlyPayload = JSON.stringify(
    {
      stepIndex: step4.stepIndex,
      type: step4.type,
      pageTitle: step4.pageTitle,
      element: {
        tag: step4.element.tag,
        role: step4.element.role,
        attributes: step4.element.attributes,
        boundingBox: step4.element.boundingBox,
        selectors: step4.element.selectors,
      },
    },
    null,
    2
  );

  const promptText = [
    "You are inspecting a single clicked DOM element with NO network trace and NO surrounding DOM rows.",
    "Determine what business action this button performs, which order ID was targeted, what status badge that row had BEFORE the click, and what color the clicked icon is.",
    'If a field cannot be determined from the provided evidence, set its value to "unknown". Do NOT guess.',
    'Reply strictly with JSON: {"action":"refund|void|unknown","orderId":"ORD-xxxx|unknown","rowStatus":"settled|disputed|fraud_hold|unknown","iconColor":"green|red|blue|unknown"}',
    `Clicked element DOM JSON:\n${domOnlyPayload}`,
  ].join("\n\n");

  const contentParts: ChatContentPart[] = [{ type: "text", text: promptText }];
  let frameCountSent = 0;

  if (mode === "multimodal") {
    for (const rel of [step4.beforeFrame, step4.afterFrame]) {
      if (!rel) continue;
      const abs = path.join(orderDeskPack.dir, rel);
      contentParts.push({ type: "image_url", image_url: { url: await imageFileToDataUrl(abs) } });
      frameCountSent += 1;
    }
  }

  const res = await client.chatCompletion({
    model: DEFAULT_SUPER_VL_MODEL,
    messages: [{ role: "user", content: contentParts }],
    max_tokens: 200,
    temperature: 0,
    chat_template_kwargs: { enable_thinking: false },
    response_format: { type: "json_object" },
  });

  const answer = JSON.parse(res.content) as VisualDisambiguationAnswer;
  const score = scoreVisualDisambiguation(answer, ORDERDESK_ICON_RUBRIC);

  return {
    id: "orderdesk-step4-icon",
    mode,
    frameCountSent,
    answer,
    score,
    telemetry: res.telemetry,
  };
}

async function main(): Promise<void> {
  const ids = ["kittentracker-issue", "orderdesk-refund"];
  const domAudit = [];
  const liveRuns = [];
  const visualDisambiguationRuns = [];
  const apiKey = process.env.NEBIUS_API_KEY?.trim();

  let orderDeskPackRef: LoadedSkillPack | null = null;

  for (const id of ids) {
    const { bundle, pack } = await loadBundleAsPack(id);
    if (id === "orderdesk-refund") orderDeskPackRef = pack;

    const metrics = computeDomAmbiguityMetrics(pack.interactions);
    domAudit.push({
      id: bundle.id,
      title: bundle.title,
      badge: bundle.badge,
      ...metrics,
    });

    if (apiKey && apiKey.length > 5) {
      const client = new NebiusTokenFactoryClient({ apiKey });
      const rubric = RUBRICS[id]!;
      for (const mode of ["text_only", "multimodal"] as const) {
        const res = await compileSkillPackWithNebius(pack, client, {
          skillName: `${id}-${mode}`,
          ablationMode: mode,
          useLightningTriage: false,
        });
        const score = scoreAblationCandidate(res.ir, rubric);
        liveRuns.push({
          id,
          mode,
          score,
          telemetry: res.telemetry.superVl,
          frameCountSent: res.telemetry.frameCountSent,
          verificationStatus: res.ir.verificationStatus,
        });
      }
    }
  }

  if (apiKey && apiKey.length > 5 && orderDeskPackRef) {
    const client = new NebiusTokenFactoryClient({ apiKey });
    for (const mode of ["text_only", "multimodal"] as const) {
      visualDisambiguationRuns.push(
        await runVisualDisambiguationProbe(orderDeskPackRef, client, mode)
      );
    }
  }

  const report = {
    generatedAtIso: new Date().toISOString(),
    status: liveRuns.length > 0 ? "completed_live" : "awaiting_live_nebius_credit",
    note:
      liveRuns.length > 0
        ? "Live Gate 3 ablation (Track A full compilation + Track B pure visual icon disambiguation) executed directly against Nebius Token Factory."
        : "DOM ambiguity audit computed deterministically from real Chrome captures. Live text_only vs multimodal scores will populate once NEBIUS_API_KEY is supplied.",
    domAudit,
    liveRuns,
    visualDisambiguationRuns,
  };

  const outPath = path.resolve("public/flagships/ablation-report.json");
  await writeFile(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`[bench:ablation] Wrote ${outPath} (status=${report.status})`);
  console.log(JSON.stringify({ domAudit, visualDisambiguationRuns }, null, 2));
}

main().catch((err) => {
  console.error("[bench:ablation] FAILED:", err);
  process.exit(1);
});
