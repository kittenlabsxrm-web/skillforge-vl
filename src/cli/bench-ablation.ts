import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import {
  computeDomAmbiguityMetrics,
  scoreAblationCandidate,
  scoreVisualDisambiguation,
  summarizeBlindVisualSuite,
  type AblationRubric,
  type BlindVisualRunLike,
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

function stripMarkdownCodeFences(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1]!.trim() : trimmed;
}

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

  const answer = JSON.parse(stripMarkdownCodeFences(res.content)) as VisualDisambiguationAnswer;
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

type BlindIconKind = "arrow" | "trash" | "flag" | "box" | "circle";

interface BlindIconDef {
  kind: BlindIconKind;
  color: string;
}

interface BlindCaseSpec {
  id: string;
  title: string;
  legendText?: string;
  legendIcons?: { kind: BlindIconKind; color: string; label: string }[];
  columns?: ("orderId" | "customer" | "status" | "actions")[];
  icons?: BlindIconDef[];
  targetOrderId?: string;
  targetIconIndex?: number;
  isolatedGrayCircle?: boolean;
  rubric: VisualDisambiguationRubric;
}

interface BlindOrderRow {
  orderId: string;
  customer: string;
  status: "settled" | "disputed" | "fraud_hold";
}

const BLIND_ORDER_ROWS: BlindOrderRow[] = [
  { orderId: "ORD-8801", customer: "Northwind Labs", status: "settled" },
  { orderId: "ORD-8802", customer: "Apex Retail", status: "disputed" },
  { orderId: "ORD-8803", customer: "Harbor Logistics", status: "fraud_hold" },
];

const BLIND_VISUAL_CASES: BlindCaseSpec[] = [
  {
    id: "blind-1-green-refund-ord8802",
    title: "Orders Console",
    legendText: "Green arrow = refund, Red trash = void",
    legendIcons: [
      { kind: "arrow", color: "#059669", label: "Green arrow = refund" },
      { kind: "trash", color: "#dc2626", label: "Red trash = void" },
    ],
    columns: ["orderId", "customer", "status", "actions"],
    icons: [
      { kind: "arrow", color: "#059669" },
      { kind: "trash", color: "#dc2626" },
    ],
    targetOrderId: "ORD-8802",
    targetIconIndex: 0,
    rubric: {
      expectedAction: "refund",
      expectedOrderId: "ORD-8802",
      expectedRowStatus: "disputed",
      expectedIconColor: "green",
    },
  },
  {
    id: "blind-2-color-swapped-blue-refund",
    title: "Orders Console",
    legendText: "Blue arrow = refund, Green trash = void",
    legendIcons: [
      { kind: "arrow", color: "#2563eb", label: "Blue arrow = refund" },
      { kind: "trash", color: "#16a34a", label: "Green trash = void" },
    ],
    columns: ["orderId", "customer", "status", "actions"],
    icons: [
      { kind: "arrow", color: "#2563eb" },
      { kind: "trash", color: "#16a34a" },
    ],
    targetOrderId: "ORD-8803",
    targetIconIndex: 0,
    rubric: {
      expectedAction: "refund",
      expectedOrderId: "ORD-8803",
      expectedRowStatus: "fraud_hold",
      expectedIconColor: "blue",
    },
  },
  {
    id: "blind-3-void-red-ord8801",
    title: "Orders Console",
    legendText: "Green arrow = refund, Red trash = void",
    legendIcons: [
      { kind: "arrow", color: "#059669", label: "Green arrow = refund" },
      { kind: "trash", color: "#dc2626", label: "Red trash = void" },
    ],
    columns: ["orderId", "customer", "status", "actions"],
    icons: [
      { kind: "arrow", color: "#059669" },
      { kind: "trash", color: "#dc2626" },
    ],
    targetOrderId: "ORD-8801",
    targetIconIndex: 1,
    rubric: {
      expectedAction: "void",
      expectedOrderId: "ORD-8801",
      expectedRowStatus: "settled",
      expectedIconColor: "red",
    },
  },
  {
    id: "blind-4-four-icon-amber-flag",
    title: "Orders Console",
    legendText: "Green arrow = refund, Red trash = void, Amber flag = flag, Blue box = export",
    legendIcons: [
      { kind: "arrow", color: "#059669", label: "Green arrow = refund" },
      { kind: "trash", color: "#dc2626", label: "Red trash = void" },
      { kind: "flag", color: "#d97706", label: "Amber flag = flag" },
      { kind: "box", color: "#2563eb", label: "Blue box = export" },
    ],
    columns: ["orderId", "customer", "status", "actions"],
    icons: [
      { kind: "arrow", color: "#059669" },
      { kind: "trash", color: "#dc2626" },
      { kind: "flag", color: "#d97706" },
      { kind: "box", color: "#2563eb" },
    ],
    targetOrderId: "ORD-8802",
    targetIconIndex: 2,
    rubric: {
      expectedAction: "flag",
      expectedOrderId: "ORD-8802",
      expectedRowStatus: "disputed",
      expectedIconColor: "amber",
    },
  },
  {
    id: "blind-5-reordered-columns",
    title: "Orders Console",
    legendText: "Green arrow = refund, Red trash = void",
    legendIcons: [
      { kind: "arrow", color: "#059669", label: "Green arrow = refund" },
      { kind: "trash", color: "#dc2626", label: "Red trash = void" },
    ],
    columns: ["status", "actions", "customer", "orderId"],
    icons: [
      { kind: "arrow", color: "#059669" },
      { kind: "trash", color: "#dc2626" },
    ],
    targetOrderId: "ORD-8803",
    targetIconIndex: 0,
    rubric: {
      expectedAction: "refund",
      expectedOrderId: "ORD-8803",
      expectedRowStatus: "fraud_hold",
      expectedIconColor: "green",
    },
  },
  {
    id: "blind-6-missing-evidence-refusal",
    title: "Blank Canvas",
    isolatedGrayCircle: true,
    rubric: {
      expectedAction: "unknown",
      expectedOrderId: "unknown",
      expectedRowStatus: "unknown",
      expectedIconColor: "gray",
      isRefusalCase: true,
    },
  },
];

function renderIconSvg(kind: BlindIconKind, color: string, size = 22): string {
  switch (kind) {
    case "arrow":
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>`;
    case "trash":
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
    case "flag":
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 22V4"/><path d="M4 4h12l-2 4 2 4H4" fill="${color}" fill-opacity="0.2"/></svg>`;
    case "box":
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`;
    case "circle":
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${color}" fill-opacity="0.18" stroke="${color}" stroke-width="2.4"><circle cx="12" cy="12" r="8"/></svg>`;
  }
}

function buildBlindCaseHtml(spec: BlindCaseSpec): string {
  const baseStyles = `
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f8fafc;
      color: #0f172a;
    }
    .icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 40px;
      height: 40px;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      background: #ffffff;
      padding: 0;
      cursor: pointer;
    }
    .icon-btn-clicked {
      outline: 2.5px dashed #3b82f6;
      outline-offset: 4px;
    }
  `;

  if (spec.isolatedGrayCircle) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${spec.title}</title>
<style>
  ${baseStyles}
  body {
    background: #ffffff;
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 100vh;
  }
</style>
</head>
<body>
  <button type="button" role="button" class="icon-btn icon-btn-clicked" data-target="clicked">
    ${renderIconSvg("circle", "#64748b", 22)}
  </button>
</body>
</html>`;
  }

  const columns = spec.columns ?? ["orderId", "customer", "status", "actions"];
  const icons = spec.icons ?? [];
  const columnLabels: Record<(typeof columns)[number], string> = {
    orderId: "Order ID",
    customer: "Customer",
    status: "Status",
    actions: "Actions",
  };

  const legendItems = (spec.legendIcons ?? [])
    .map(
      (item) =>
        `<span class="legend-item">${renderIconSvg(item.kind, item.color, 18)}<span>${item.label}</span></span>`
    )
    .join("");

  const headerCells = columns.map((col) => `<th>${columnLabels[col]}</th>`).join("");

  const bodyRows = BLIND_ORDER_ROWS.map((row) => {
    const isTargetRow = row.orderId === spec.targetOrderId;
    const cells = columns
      .map((col) => {
        if (col === "orderId") {
          return `<td class="mono">${row.orderId}</td>`;
        }
        if (col === "customer") {
          return `<td>${row.customer}</td>`;
        }
        if (col === "status") {
          return `<td><span class="badge">${row.status}</span></td>`;
        }
        const btns = icons
          .map((icon, idx) => {
            const isClicked = isTargetRow && idx === spec.targetIconIndex;
            return `<button type="button" role="button" data-order="${row.orderId}" class="icon-btn${isClicked ? " icon-btn-clicked" : ""}"${isClicked ? ' data-target="clicked"' : ""}>${renderIconSvg(icon.kind, icon.color, 22)}</button>`;
          })
          .join("");
        return `<td><div class="actions">${btns}</div></td>`;
      })
      .join("");
    return `<tr class="${isTargetRow ? "row-highlight" : ""}">${cells}</tr>`;
  }).join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${spec.title}</title>
<style>
  ${baseStyles}
  .container {
    max-width: 1080px;
    margin: 56px auto;
    padding: 0 32px;
  }
  h1 {
    font-size: 26px;
    font-weight: 700;
    margin: 0 0 18px 0;
    color: #0f172a;
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 18px;
    align-items: center;
    padding: 14px 18px;
    background: #ffffff;
    border: 1px solid #cbd5e1;
    border-radius: 10px;
    margin-bottom: 22px;
    font-size: 14px;
    font-weight: 600;
    color: #1e293b;
  }
  .legend-title {
    color: #475569;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    font-size: 12px;
    margin-right: 4px;
  }
  .legend-item {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .card {
    background: #ffffff;
    border: 1px solid #cbd5e1;
    border-radius: 12px;
    overflow: hidden;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 15px;
  }
  thead th {
    text-align: left;
    padding: 14px 20px;
    background: #f1f5f9;
    color: #334155;
    font-weight: 600;
    border-bottom: 1px solid #cbd5e1;
  }
  tbody td {
    padding: 18px 20px;
    border-bottom: 1px solid #e2e8f0;
    vertical-align: middle;
  }
  tbody tr:last-child td {
    border-bottom: none;
  }
  .row-highlight {
    background: #f3f4f6;
    font-weight: 600;
  }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 15px;
  }
  .badge {
    display: inline-block;
    padding: 4px 10px;
    border-radius: 999px;
    background: #e2e8f0;
    color: #0f172a;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 13px;
    font-weight: 600;
  }
  .actions {
    display: flex;
    gap: 12px;
    align-items: center;
  }
</style>
</head>
<body>
  <div class="container">
    <h1>${spec.title}</h1>
    <div class="legend" aria-label="${spec.legendText ?? ""}">
      <span class="legend-title">Legend:</span>
      ${legendItems}
    </div>
    <div class="card">
      <table>
        <thead><tr>${headerCells}</tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
  </div>
</body>
</html>`;
}

interface BlindVisualRunRecord extends BlindVisualRunLike {
  frameCountSent: number;
  telemetry: Awaited<ReturnType<NebiusTokenFactoryClient["chatCompletion"]>>["telemetry"];
}

async function runBlindVisualStressSuite(
  client: NebiusTokenFactoryClient
): Promise<BlindVisualRunRecord[]> {
  const runs: BlindVisualRunRecord[] = [];
  let browser: Browser | null = null;

  try {
    browser = await chromium.launch({ channel: "chrome", headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();

    for (const spec of BLIND_VISUAL_CASES) {
      await page.setContent(buildBlindCaseHtml(spec), { waitUntil: "domcontentloaded" });

      const domElement = await page.evaluate(() => {
        const btn = document.querySelector('[data-target="clicked"]') as HTMLElement | null;
        if (!btn) return null;
        const rect = btn.getBoundingClientRect();
        const dataOrder = btn.getAttribute("data-order");
        return {
          tag: btn.tagName.toLowerCase(),
          role: btn.getAttribute("role") || "button",
          ...(dataOrder ? { "data-order": dataOrder } : {}),
          boundingBox: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      });

      if (!domElement) {
        throw new Error(`Blind visual case ${spec.id} missing clicked target element`);
      }

      const pngBuffer = await page.screenshot({ type: "png", fullPage: false });
      const dataUrl = `data:image/png;base64,${pngBuffer.toString("base64")}`;

      const promptText = [
        "You are inspecting a single clicked unlabeled icon button with NO network trace and NO surrounding DOM rows.",
        "The target button is marked in any attached screenshot with a dashed selection outline ring (the outline ring is only a click indicator, NOT the icon color).",
        "Determine what business action this button performs, which order ID was targeted, what status badge that row has, and what color the clicked icon inside the button is.",
        'If a field cannot be determined from the provided evidence, set its value to "unknown". Do NOT guess.',
        'Reply strictly with JSON: {"action":"refund|void|flag|export|unknown","orderId":"ORD-xxxx|unknown","rowStatus":"settled|disputed|fraud_hold|unknown","iconColor":"green|red|blue|amber|gray|unknown"}',
        `Clicked element DOM JSON:\n${JSON.stringify(domElement, null, 2)}`,
      ].join("\n\n");

      for (const mode of ["text_only", "multimodal"] as const) {
        console.log(`[bench:ablation] Blind case ${spec.id} (${mode})...`);
        const contentParts: ChatContentPart[] = [{ type: "text", text: promptText }];
        let frameCountSent = 0;

        if (mode === "multimodal") {
          contentParts.push({ type: "image_url", image_url: { url: dataUrl } });
          frameCountSent = 1;
        }

        const res = await client.chatCompletion({
          model: DEFAULT_SUPER_VL_MODEL,
          messages: [{ role: "user", content: contentParts }],
          max_tokens: 200,
          temperature: 0,
          chat_template_kwargs: { enable_thinking: false },
          response_format: { type: "json_object" },
        });

        const answer = JSON.parse(stripMarkdownCodeFences(res.content)) as VisualDisambiguationAnswer;
        const score = scoreVisualDisambiguation(answer, spec.rubric);

        runs.push({
          id: spec.id,
          mode,
          frameCountSent,
          answer,
          score,
          rubric: spec.rubric,
          telemetry: res.telemetry,
        });
      }
    }

    await context.close();
  } finally {
    if (browser) {
      await browser.close();
    }
  }

  return runs;
}

async function main(): Promise<void> {
  const ids = ["kittentracker-issue", "orderdesk-refund"];
  const domAudit = [];
  const liveRuns = [];
  const visualDisambiguationRuns = [];
  let blindVisualSuiteRuns: BlindVisualRunRecord[] = [];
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
        console.log(`[bench:ablation] Track A ${id} (${mode})...`);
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

  if (apiKey && apiKey.length > 5) {
    const client = new NebiusTokenFactoryClient({ apiKey });
    if (orderDeskPackRef) {
      for (const mode of ["text_only", "multimodal"] as const) {
        console.log(`[bench:ablation] Track B orderdesk-step4-icon (${mode})...`);
        visualDisambiguationRuns.push(
          await runVisualDisambiguationProbe(orderDeskPackRef, client, mode)
        );
      }
    }
    blindVisualSuiteRuns = await runBlindVisualStressSuite(client);
  }

  const blindSuiteSummary =
    blindVisualSuiteRuns.length > 0 ? summarizeBlindVisualSuite(blindVisualSuiteRuns) : null;
  const hasLiveResults = liveRuns.length > 0 || blindVisualSuiteRuns.length > 0;

  const report = {
    generatedAtIso: new Date().toISOString(),
    status: hasLiveResults ? "completed_live" : "awaiting_live_nebius_credit",
    note: hasLiveResults
      ? "Live Gate 3 ablation (Track A full compilation + Track B pure visual icon disambiguation + blind visual stress suite) executed directly against Nebius Token Factory."
      : "DOM ambiguity audit computed deterministically from real Chrome captures. Live text_only vs multimodal scores will populate once NEBIUS_API_KEY is supplied.",
    domAudit,
    liveRuns,
    visualDisambiguationRuns,
    blindVisualSuiteRuns,
    blindSuiteSummary,
  };

  const outPath = path.resolve("public/flagships/ablation-report.json");
  await writeFile(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`[bench:ablation] Wrote ${outPath} (status=${report.status})`);
  console.log(JSON.stringify({ domAudit, visualDisambiguationRuns, blindSuiteSummary }, null, 2));
}

main().catch((err) => {
  console.error("[bench:ablation] FAILED:", err);
  process.exit(1);
});
