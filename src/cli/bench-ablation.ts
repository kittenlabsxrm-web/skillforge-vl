import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  computeDomAmbiguityMetrics,
  scoreAblationCandidate,
  type AblationRubric,
} from "../compiler/ablation.js";
import { compileSkillPackWithNebius } from "../compiler/skill-compiler.js";
import { NebiusTokenFactoryClient } from "../nebius/client.js";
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

async function main(): Promise<void> {
  const ids = ["kittentracker-issue", "orderdesk-refund"];
  const domAudit = [];
  const liveRuns = [];
  const apiKey = process.env.NEBIUS_API_KEY?.trim();

  for (const id of ids) {
    const { bundle, pack } = await loadBundleAsPack(id);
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

  const report = {
    generatedAtIso: new Date().toISOString(),
    status: liveRuns.length > 0 ? "completed_live" : "awaiting_live_nebius_credit",
    note:
      liveRuns.length > 0
        ? "Live Gate 3 ablation executed directly against Nebius Token Factory."
        : "DOM ambiguity audit computed deterministically from real Chrome captures. Live text_only vs multimodal scores will populate once NEBIUS_API_KEY is supplied.",
    domAudit,
    liveRuns,
  };

  const outPath = path.resolve("public/flagships/ablation-report.json");
  await writeFile(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`[bench:ablation] Wrote ${outPath} (status=${report.status})`);
  console.log(JSON.stringify(domAudit, null, 2));
}

main().catch((err) => {
  console.error("[bench:ablation] FAILED:", err);
  process.exit(1);
});
