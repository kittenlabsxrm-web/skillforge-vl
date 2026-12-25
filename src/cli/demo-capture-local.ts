import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { SkillPackRecorder, loadSkillPack } from "../capture/recorder.js";
import {
  DEMO_SECRET_API_KEY,
  DEMO_SECRET_COOKIE_VALUE,
  DEMO_SECRET_JWT,
  DEMO_SECRET_PASSWORD,
  startKittenTrackerServer,
} from "./kittentracker-server.js";

async function main(): Promise<void> {
  const outDir = path.resolve(".skillpacks/demo-kittentracker");
  await rm(outDir, { recursive: true, force: true });

  const { server, baseUrl } = await startKittenTrackerServer();
  const recorder = new SkillPackRecorder({
    startUrl: baseUrl,
    outDir,
    packId: "demo-kittentracker",
    headless: true,
  });

  try {
    const page = await recorder.start();
    await page.fill('[data-testid="login-email"]', "builder@kittenlabs.dev");
    await page.fill('[data-testid="login-password"]', DEMO_SECRET_PASSWORD);
    await page.click('[data-testid="login-submit"]');
    await page.waitForSelector('[data-testid="issue-title"]', { state: "visible" });

    await page.fill('[data-testid="issue-title"]', "Verify observable skillpack capture");
    await page.selectOption('[data-testid="issue-priority"]', "high");
    await page.click('[data-testid="issue-submit"]');
    await page.waitForFunction(
      () => (document.getElementById("status")?.textContent ?? "").includes("Created ISS-2")
    );

    const manifest = await recorder.stopAndSave();
    const loaded = await loadSkillPack(outDir);

    const filesToScan = ["manifest.json", "interactions.jsonl", "network.jsonl"];
    const forbidden = [
      { label: "password", value: DEMO_SECRET_PASSWORD },
      { label: "cookie", value: DEMO_SECRET_COOKIE_VALUE },
      { label: "jwt", value: DEMO_SECRET_JWT },
      { label: "api_key", value: DEMO_SECRET_API_KEY },
    ];
    for (const file of filesToScan) {
      const content = await readFile(path.join(outDir, file), "utf8");
      for (const secret of forbidden) {
        if (content.includes(secret.value)) {
          throw new Error(`SECURITY FAILURE: Raw ${secret.label} leaked into ${file}!`);
        }
      }
    }

    const apiEvents = loaded.network.filter((e) => e.url.includes("/api/"));
    console.log("[demo:capture-local] PASS");
    console.log(
      JSON.stringify(
        {
          outDir,
          browserChannel: manifest.browserChannel,
          interactions: loaded.interactions.length,
          networkEvents: loaded.network.length,
          apiEvents: apiEvents.map((e) => `${e.method} ${new URL(e.url).pathname} -> ${e.status}`),
          frames: manifest.frameCount,
          totalRedactedFields: manifest.totalRedactedFields,
          secretLeakCheck: "0 plaintext secrets found",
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
  console.error("[demo:capture-local] FAILED:", err);
  process.exit(1);
});
