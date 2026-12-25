import {
  DEFAULT_LIGHTNING_MODEL,
  DEFAULT_NEBIUS_BASE_URL,
  DEFAULT_SUPER_VL_MODEL,
  NebiusTokenFactoryClient,
} from "../nebius/client.js";

// Tiny 1x1 blue PNG data URL for verifying OpenAI-compatible image_url support.
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==";

async function main(): Promise<void> {
  const apiKey = process.env.NEBIUS_API_KEY;
  if (!apiKey || apiKey.trim().length < 5) {
    console.log("[smoke:nebius] NEBIUS_API_KEY is not set yet. Skipping live API calls.");
    console.log("  Once your $25 Nebius Token Factory credit arrives, run:");
    console.log('  $env:NEBIUS_API_KEY = "<your-key>"; npm run smoke:nebius');
    return;
  }

  const baseUrl = process.env.NEBIUS_BASE_URL ?? DEFAULT_NEBIUS_BASE_URL;
  const client = new NebiusTokenFactoryClient({ apiKey, baseUrl });

  console.log(`[smoke:nebius] Connecting directly to ${baseUrl}`);
  const models = await client.listModels();
  const nemotronModels = models.filter((m) => m.toLowerCase().includes("nemotron"));
  console.log(`[smoke:nebius] Found ${models.length} total models (${nemotronModels.length} Nemotron):`);
  for (const m of nemotronModels.slice(0, 20)) {
    console.log(`  - ${m}`);
  }

  const superVlModel = process.env.NEBIUS_SUPER_VL_MODEL ?? DEFAULT_SUPER_VL_MODEL;
  const lightningModel = process.env.NEBIUS_LIGHTNING_MODEL ?? DEFAULT_LIGHTNING_MODEL;

  console.log(`\n[smoke:nebius] Probe 1 (Lightning text): ${lightningModel}`);
  try {
    const r1 = await client.chatCompletion({
      model: lightningModel,
      messages: [{ role: "user", content: 'Reply strictly with JSON: {"ok": true, "tier": "lightning"}' }],
      max_tokens: 120,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
      response_format: { type: "json_object" },
    });
    console.log("  content:", r1.content.trim());
    console.log("  telemetry:", r1.telemetry);
  } catch (err) {
    console.warn("  Lightning probe failed:", String(err));
  }

  console.log(`\n[smoke:nebius] Probe 2 (Super VL image_url JSON): ${superVlModel}`);
  const r2 = await client.chatCompletion({
    model: superVlModel,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: 'Inspect this image and reply strictly with JSON: {"ok": true, "dominantColor": "<color>"}',
          },
          { type: "image_url", image_url: { url: TINY_PNG_DATA_URL } },
        ],
      },
    ],
    max_tokens: 120,
    temperature: 0,
    chat_template_kwargs: { enable_thinking: false },
    response_format: { type: "json_object" },
  });
  console.log("  content:", r2.content.trim());
  console.log("  telemetry:", r2.telemetry);
}

main().catch((err) => {
  console.error("[smoke:nebius] Failed:", err);
  process.exit(1);
});
