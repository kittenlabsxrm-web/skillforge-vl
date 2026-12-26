import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page, type Request } from "playwright-core";
import {
  CapturedInteractionSchema,
  RedactedNetworkEventSchema,
  SkillPackManifestSchema,
  type CapturedInteraction,
  type DomElementSnapshot,
  type InteractionType,
  type LoadedSkillPack,
  type RedactedNetworkEvent,
  type SkillPackManifest,
} from "../schema/skillpack.js";
import { redactInputValue, redactNetworkEvent } from "./redactor.js";
import { BROWSER_CAPTURE_SCRIPT, rankSelectors } from "./selector-extractor.js";

const IGNORED_RESOURCE_TYPES = new Set(["image", "font", "stylesheet", "media", "manifest", "other"]);

interface BrowserEventPayload {
  type: InteractionType;
  pageUrl: string;
  pageTitle: string;
  inputValue?: string;
  element?: DomElementSnapshot;
}

export interface RecorderOptions {
  startUrl: string;
  outDir: string;
  packId?: string;
  headless?: boolean;
  viewport?: { width: number; height: number };
  preferredChannels?: Array<"chrome" | "msedge">;
  userAgent?: string;
}

export class SkillPackRecorder {
  private readonly opts: Required<Omit<RecorderOptions, "packId" | "userAgent">> & {
    packId: string;
    userAgent?: string;
  };
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private browserChannel = "chrome";
  private startedAtMs = 0;
  private stepCounter = 0;
  private reqCounter = 0;
  private frameCounter = 0;
  private readonly interactions: CapturedInteraction[] = [];
  private readonly networkEvents: RedactedNetworkEvent[] = [];
  private readonly requestStartMap = new WeakMap<Request, { id: string; startMs: number; stepIndex?: number }>();
  private readonly pendingTasks: Array<Promise<void>> = [];

  constructor(options: RecorderOptions) {
    const defaultId = `pack-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    this.opts = {
      startUrl: options.startUrl,
      outDir: path.resolve(options.outDir),
      packId: options.packId ?? defaultId,
      headless: options.headless ?? false,
      viewport: options.viewport ?? { width: 1280, height: 720 },
      preferredChannels: options.preferredChannels ?? ["chrome", "msedge"],
      userAgent: options.userAgent,
    };
  }

  get currentPage(): Page {
    if (!this.page) {
      throw new Error("Recorder has not been started yet");
    }
    return this.page;
  }

  async start(): Promise<Page> {
    await mkdir(path.join(this.opts.outDir, "frames"), { recursive: true });
    let lastError: unknown;
    for (const channel of this.opts.preferredChannels) {
      try {
        this.browser = await chromium.launch({
          channel,
          headless: this.opts.headless,
        });
        this.browserChannel = channel;
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!this.browser) {
      throw new Error(`Failed to launch system Chrome or Edge: ${String(lastError)}`);
    }

    this.startedAtMs = Date.now();
    this.context = await this.browser.newContext({
      viewport: this.opts.viewport,
      userAgent: this.opts.userAgent,
    });
    await this.context.addInitScript(BROWSER_CAPTURE_SCRIPT);

    this.page = await this.context.newPage();
    await this.page.exposeFunction("__skillforgeReport", (payload: BrowserEventPayload) => {
      const task = this.recordInteraction(payload).then(
        () => undefined,
        () => undefined
      );
      this.pendingTasks.push(task);
    });

    this.attachNetworkListeners(this.page);
    await this.page.goto(this.opts.startUrl, { waitUntil: "domcontentloaded" });
    return this.page;
  }

  private attachNetworkListeners(page: Page): void {
    page.on("request", (req) => {
      const resourceType = req.resourceType();
      if (IGNORED_RESOURCE_TYPES.has(resourceType)) return;
      this.reqCounter += 1;
      this.requestStartMap.set(req, {
        id: `req-${String(this.reqCounter).padStart(4, "0")}`,
        startMs: Date.now(),
        stepIndex: this.stepCounter > 0 ? this.stepCounter : undefined,
      });
    });

    page.on("response", (res) => {
      const req = res.request();
      const meta = this.requestStartMap.get(req);
      if (!meta) return;

      const task = (async () => {
        const resHeaders = await res.allHeaders().catch(() => res.headers());
        const reqHeaders = await req.allHeaders().catch(() => req.headers());
        const contentType = (resHeaders["content-type"] ?? "").toLowerCase();
        let responseBodyText: string | undefined;
        if (
          contentType.includes("json") ||
          contentType.includes("text/plain") ||
          contentType.includes("urlencoded")
        ) {
          responseBodyText = await res.text().catch(() => undefined);
        }

        const redacted = redactNetworkEvent({
          requestId: meta.id,
          timestampIso: new Date().toISOString(),
          elapsedMs: Date.now() - this.startedAtMs,
          resourceType: req.resourceType(),
          method: req.method(),
          url: req.url(),
          status: res.status(),
          durationMs: Date.now() - meta.startMs,
          requestHeaders: reqHeaders,
          responseHeaders: resHeaders,
          requestBodyText: req.postData() ?? undefined,
          responseBodyText,
          relatedStepIndex: meta.stepIndex,
        });
        this.networkEvents.push(redacted);
      })();
      this.pendingTasks.push(task);
    });
  }

  async captureManualStep(
    type: InteractionType,
    noteElement?: DomElementSnapshot,
    rawInput?: string
  ): Promise<CapturedInteraction> {
    return this.recordInteraction({
      type,
      pageUrl: this.currentPage.url(),
      pageTitle: await this.currentPage.title().catch(() => ""),
      inputValue: rawInput,
      element: noteElement,
    });
  }

  private async recordInteraction(payload: BrowserEventPayload): Promise<CapturedInteraction> {
    this.stepCounter += 1;
    const idx = this.stepCounter;
    const eventTimestampIso = new Date().toISOString();
    const eventElapsedMs = Date.now() - this.startedAtMs;
    const padded = String(idx).padStart(3, "0");
    const page = this.currentPage;

    const beforeRel = `frames/step-${padded}-before.png`;
    const afterRel = `frames/step-${padded}-after.png`;
    let beforeFrame: string | undefined;
    let afterFrame: string | undefined;

    try {
      await page.screenshot({ path: path.join(this.opts.outDir, beforeRel), timeout: 3000 });
      beforeFrame = beforeRel;
      this.frameCounter += 1;
    } catch {
      // Ignore screenshot failures during rapid navigation
    }

    let inputValue: string | undefined;
    let inputRedacted = false;
    if (payload.inputValue !== undefined) {
      const result = redactInputValue(
        payload.inputValue,
        payload.element?.attributes["type"],
        payload.element?.attributes["name"] ?? payload.element?.attributes["id"]
      );
      inputValue = result.value;
      inputRedacted = result.redacted;
    }

    const element: DomElementSnapshot | undefined = payload.element
      ? {
          ...payload.element,
          selectors: rankSelectors(payload.element.selectors),
        }
      : undefined;

    // Brief settle so after-frame reflects UI feedback / DOM transition
    await page.waitForTimeout(120).catch(() => {});
    try {
      await page.screenshot({ path: path.join(this.opts.outDir, afterRel), timeout: 3000 });
      afterFrame = afterRel;
      this.frameCounter += 1;
    } catch {
      // Ignore screenshot failures during teardown
    }

    const entry: CapturedInteraction = {
      stepIndex: idx,
      timestampIso: eventTimestampIso,
      elapsedMs: eventElapsedMs,
      type: payload.type,
      pageUrl: payload.pageUrl,
      pageTitle: payload.pageTitle,
      inputValue,
      inputRedacted,
      beforeFrame,
      afterFrame,
      element,
    };

    this.interactions.push(entry);
    return entry;
  }

  async stopAndSave(): Promise<SkillPackManifest> {
    if (this.page) {
      await this.page.waitForTimeout(250).catch(() => {});
    }
    await Promise.allSettled(this.pendingTasks);

    const interactionsSorted = [...this.interactions].sort((a, b) => a.stepIndex - b.stepIndex);
    const totalRedactedFields =
      this.networkEvents.reduce((sum, e) => sum + e.redactedFieldCount, 0) +
      interactionsSorted.filter((i) => i.inputRedacted).length;

    const manifest: SkillPackManifest = SkillPackManifestSchema.parse({
      version: "1.0",
      packId: this.opts.packId,
      createdAtIso: new Date().toISOString(),
      startUrl: this.opts.startUrl,
      viewport: this.opts.viewport,
      browserChannel: this.browserChannel,
      interactionCount: interactionsSorted.length,
      networkEventCount: this.networkEvents.length,
      frameCount: this.frameCounter,
      totalRedactedFields,
      files: {
        interactions: "interactions.jsonl",
        network: "network.jsonl",
        framesDir: "frames",
      },
    });

    await writeFile(
      path.join(this.opts.outDir, "manifest.json"),
      JSON.stringify(manifest, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(this.opts.outDir, "interactions.jsonl"),
      interactionsSorted.map((row) => JSON.stringify(row)).join("\n") +
        (interactionsSorted.length ? "\n" : ""),
      "utf8"
    );
    await writeFile(
      path.join(this.opts.outDir, "network.jsonl"),
      this.networkEvents.map((row) => JSON.stringify(row)).join("\n") +
        (this.networkEvents.length ? "\n" : ""),
      "utf8"
    );

    await this.close();
    return manifest;
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {});
    await this.browser?.close().catch(() => {});
    this.context = null;
    this.browser = null;
    this.page = null;
  }
}

export async function loadSkillPack(dir: string): Promise<LoadedSkillPack> {
  const resolved = path.resolve(dir);
  const manifestRaw = JSON.parse(await readFile(path.join(resolved, "manifest.json"), "utf8"));
  const manifest = SkillPackManifestSchema.parse(manifestRaw);

  const interactionsText = await readFile(
    path.join(resolved, manifest.files.interactions),
    "utf8"
  );
  const interactions = interactionsText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => CapturedInteractionSchema.parse(JSON.parse(line)));

  const networkText = await readFile(path.join(resolved, manifest.files.network), "utf8");
  const network = networkText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => RedactedNetworkEventSchema.parse(JSON.parse(line)));

  return { dir: resolved, manifest, interactions, network };
}
