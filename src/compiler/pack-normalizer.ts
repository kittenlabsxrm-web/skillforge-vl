import path from "node:path";
import type {
  CapturedInteraction,
  LoadedSkillPack,
  RedactedNetworkEvent,
  SelectorCandidate,
} from "../schema/skillpack.js";

export interface NormalizedInteraction {
  stepIndex: number;
  type: CapturedInteraction["type"];
  pageUrl: string;
  pageTitle: string;
  elapsedMs: number;
  inputValue?: string;
  inputRedacted: boolean;
  elementSummary?: {
    tag: string;
    role?: string;
    accessibleName?: string;
    textPreview?: string;
    attributes: Record<string, string>;
    inShadowDom: boolean;
    selectors: SelectorCandidate[];
  };
  frameFile?: string;
  correlatedRequests: Array<{
    requestId: string;
    method: string;
    url: string;
    pathname: string;
    status?: number;
    requestBodySchema?: unknown;
    responseBodySchema?: unknown;
    requestBodyRedacted?: unknown;
  }>;
}

export interface NormalizedEvidenceBundle {
  packId: string;
  startUrl: string;
  totalInteractions: number;
  keptInteractions: number;
  interactions: NormalizedInteraction[];
  selectedFramePaths: string[];
  selectedFrameRelNames: string[];
  capturedSelectorsByStep: Map<number, SelectorCandidate[]>;
  capturedSelectorKeys: Set<string>;
  capturedApiSignatures: Set<string>;
  allApiEvents: RedactedNetworkEvent[];
}

export function selectorKey(sel: Pick<SelectorCandidate, "kind" | "value">): string {
  return `${sel.kind}::${sel.value}`;
}

export function apiSignature(method: string, urlStr: string): string {
  const upper = method.toUpperCase();
  try {
    const parsed = new URL(urlStr);
    return `${upper} ${parsed.pathname}`;
  } catch {
    return `${upper} ${urlStr.split("?")[0] ?? urlStr}`;
  }
}

export function isApiResource(ev: RedactedNetworkEvent): boolean {
  const rt = ev.resourceType.toLowerCase();
  if (rt === "fetch" || rt === "xhr") return true;
  const ct = (ev.responseHeaders["content-type"] ?? "").toLowerCase();
  return ct.includes("application/json");
}

function sameElementTarget(a: CapturedInteraction, b: CapturedInteraction): boolean {
  if (!a.element || !b.element) return false;
  const topA = a.element.selectors[0];
  const topB = b.element.selectors[0];
  if (!topA || !topB) return false;
  return topA.kind === topB.kind && topA.value === topB.value;
}

export interface NormalizeOptions {
  maxFrames?: number;
  correlationWindowMs?: number;
}

/**
 * Compresses raw Layer-1 .skillpack captures into a compact, token-efficient
 * evidence bundle while preserving 100% of real captured selector chains and
 * API endpoint signatures for deterministic anti-hallucination checking.
 */
export function normalizeSkillPack(
  pack: LoadedSkillPack,
  options: NormalizeOptions = {}
): NormalizedEvidenceBundle {
  const maxFrames = options.maxFrames ?? 8;
  const correlationWindowMs = options.correlationWindowMs ?? 2500;

  const capturedSelectorsByStep = new Map<number, SelectorCandidate[]>();
  const capturedSelectorKeys = new Set<string>();
  const capturedApiSignatures = new Set<string>();

  for (const inter of pack.interactions) {
    const selectors = inter.element?.selectors ?? [];
    capturedSelectorsByStep.set(inter.stepIndex, selectors);
    for (const s of selectors) {
      capturedSelectorKeys.add(selectorKey(s));
    }
  }

  const allApiEvents = pack.network.filter(isApiResource);
  for (const ev of allApiEvents) {
    capturedApiSignatures.add(apiSignature(ev.method, ev.url));
  }

  // Collapse consecutive duplicate "change" events targeting the exact same element.
  const deduped: CapturedInteraction[] = [];
  for (const inter of pack.interactions) {
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      prev.type === "change" &&
      inter.type === "change" &&
      sameElementTarget(prev, inter)
    ) {
      deduped[deduped.length - 1] = inter;
    } else {
      deduped.push(inter);
    }
  }

  // Pick high-signal frames: initial beforeFrame + afterFrames for click/submit actions.
  const selectedRelSet = new Set<string>();
  const firstWithBefore = deduped.find((d) => d.beforeFrame);
  if (firstWithBefore?.beforeFrame && selectedRelSet.size < maxFrames) {
    selectedRelSet.add(firstWithBefore.beforeFrame);
  }
  for (const inter of deduped) {
    if (selectedRelSet.size >= maxFrames) break;
    if ((inter.type === "click" || inter.type === "submit") && inter.afterFrame) {
      selectedRelSet.add(inter.afterFrame);
    }
  }
  // Fill remaining budget with any available afterFrames if needed.
  if (selectedRelSet.size < maxFrames) {
    for (const inter of deduped) {
      if (selectedRelSet.size >= maxFrames) break;
      if (inter.afterFrame) selectedRelSet.add(inter.afterFrame);
    }
  }

  const interactions: NormalizedInteraction[] = deduped.map((inter, idx) => {
    const nextElapsed = deduped[idx + 1]?.elapsedMs ?? inter.elapsedMs + correlationWindowMs;
    const upperBound = Math.min(nextElapsed, inter.elapsedMs + correlationWindowMs);

    const matchedReqs = allApiEvents.filter((ev) => {
      if (ev.relatedStepIndex === inter.stepIndex) return true;
      return ev.elapsedMs >= inter.elapsedMs && ev.elapsedMs <= upperBound;
    });

    const chosenFrame =
      inter.afterFrame && selectedRelSet.has(inter.afterFrame)
        ? inter.afterFrame
        : inter.beforeFrame && selectedRelSet.has(inter.beforeFrame)
          ? inter.beforeFrame
          : undefined;

    return {
      stepIndex: inter.stepIndex,
      type: inter.type,
      pageUrl: inter.pageUrl,
      pageTitle: inter.pageTitle,
      elapsedMs: inter.elapsedMs,
      inputValue: inter.inputValue,
      inputRedacted: inter.inputRedacted,
      elementSummary: inter.element
        ? {
            tag: inter.element.tag,
            role: inter.element.role,
            accessibleName: inter.element.accessibleName,
            textPreview: inter.element.textPreview,
            attributes: inter.element.attributes,
            inShadowDom: inter.element.inShadowDom,
            selectors: inter.element.selectors,
          }
        : undefined,
      frameFile: chosenFrame,
      correlatedRequests: matchedReqs.map((ev) => {
        let pathname = ev.url;
        try {
          pathname = new URL(ev.url).pathname;
        } catch {
          // Keep raw
        }
        return {
          requestId: ev.requestId,
          method: ev.method,
          url: ev.url,
          pathname,
          status: ev.status,
          requestBodySchema: ev.requestBodySchema,
          responseBodySchema: ev.responseBodySchema,
          requestBodyRedacted: ev.requestBodyRedacted,
        };
      }),
    };
  });

  const selectedFrameRelNames = [...selectedRelSet];
  const selectedFramePaths = selectedFrameRelNames.map((rel) => path.join(pack.dir, rel));

  return {
    packId: pack.manifest.packId,
    startUrl: pack.manifest.startUrl,
    totalInteractions: pack.interactions.length,
    keptInteractions: interactions.length,
    interactions,
    selectedFramePaths,
    selectedFrameRelNames,
    capturedSelectorsByStep,
    capturedSelectorKeys,
    capturedApiSignatures,
    allApiEvents,
  };
}
