import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { SkillPackRecorder } from "../capture/recorder.js";

function parseArgs(argv: string[]): { url: string; out: string; packId?: string } {
  let url = "";
  let out = `.skillpacks/capture-${Date.now()}`;
  let packId: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--url" && argv[i + 1]) {
      url = argv[i + 1];
      i += 1;
    } else if (arg === "--out" && argv[i + 1]) {
      out = argv[i + 1];
      i += 1;
    } else if (arg === "--id" && argv[i + 1]) {
      packId = argv[i + 1];
      i += 1;
    }
  }

  if (!url) {
    console.error("Usage: npm run capture -- --url <https://...> [--out .skillpacks/my-flow] [--id my-flow]");
    process.exit(1);
  }
  return { url, out, packId };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const recorder = new SkillPackRecorder({
    startUrl: args.url,
    outDir: args.out,
    packId: args.packId,
    headless: false,
  });

  console.log(`[capture] Opening ${args.url}`);
  await recorder.start();
  console.log("[capture] Recording interactions, DOM selector chains, frames, and redacted network traces.");

  const rl = readline.createInterface({ input, output });
  try {
    await rl.question("[capture] Press Enter when your workflow is finished to save the .skillpack... ");
  } finally {
    rl.close();
  }

  const manifest = await recorder.stopAndSave();
  console.log(`[capture] Saved .skillpack to ${args.out}`);
  console.log(JSON.stringify(manifest, null, 2));
}

main().catch((err) => {
  console.error("[capture] Error:", err);
  process.exit(1);
});
