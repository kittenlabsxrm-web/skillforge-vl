import assert from "node:assert/strict";
import test from "node:test";
import worker, { type Env } from "../worker/index.js";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ASSETS: {
      async fetch() {
        return new Response("static asset ok", { status: 200 });
      },
    },
    NEBIUS_BASE_URL: "https://api.tokenfactory.nebius.com/v1",
    NEBIUS_SUPER_VL_MODEL: "nvidia/Nemotron-3.5-Super-VL",
    NEBIUS_LIGHTNING_MODEL: "nvidia/Nemotron-3_5-Lightning",
    DAILY_FREE_COMPILE_LIMIT: "12",
    ...overrides,
  };
}

test("GET /api/health returns direct Nebius host and quota info", async () => {
  const res = await worker.fetch(new Request("https://skillforge.kittenlabs.dev/api/health"), makeEnv());
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    ok: boolean;
    directEndpoint: string;
    liveKeyConfigured: boolean;
    dailyFreeLimit: number;
  };
  assert.equal(body.ok, true);
  assert.equal(body.directEndpoint, "https://api.tokenfactory.nebius.com/v1");
  assert.equal(body.liveKeyConfigured, false);
  assert.equal(body.dailyFreeLimit, 12);
});

test("POST /api/compile returns 400 NEBIUS_KEY_REQUIRED when no key is available", async () => {
  const res = await worker.fetch(
    new Request("https://skillforge.kittenlabs.dev/api/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "mp4_draft", frames: [] }),
    }),
    makeEnv()
  );
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, "NEBIUS_KEY_REQUIRED");
});

test("POST /api/compile calls direct Nebius, enforces mp4_draft honesty, and respects ablationMode", async () => {
  const capturedCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    capturedCalls.push({ url, body });

    const fakeIr = {
      version: "1.0",
      skillName: "video-test",
      description: "Test draft",
      sourcePackId: "browser-video-draft",
      verificationStatus: "verified",
      parameters: [{ name: "title", type: "string", required: true, description: "Title" }],
      steps: [
        {
          id: "s1",
          order: 1,
          title: "Click submit",
          intent: "Submit form",
          bindingStatus: "bound_ui",
          sourceStepIndices: [1],
          selectorFallbacks: [{ kind: "css", value: ".hallucinated", score: 0.9 }],
          assertions: [],
        },
      ],
    };

    return new Response(
      JSON.stringify({
        model: "nvidia/Nemotron-3.5-Super-VL",
        choices: [{ message: { content: JSON.stringify(fakeIr) } }],
        usage: { prompt_tokens: 1000, completion_tokens: 200 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    // Multimodal mode sends image_url parts and forces mp4_draft honesty.
    const r1 = await worker.fetch(
      new Request("https://skillforge.kittenlabs.dev/api/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "mp4_draft",
          skillName: "video-test",
          ablationMode: "multimodal",
          frames: ["data:image/png;base64,AAAA"],
          byokNebiusKey: "nebius-byok-test-key",
        }),
      }),
      makeEnv()
    );
    assert.equal(r1.status, 200);
    const d1 = (await r1.json()) as {
      ir: { verificationStatus: string; steps: Array<{ bindingStatus: string; selectorFallbacks: unknown[] }> };
      telemetry: { frameCountSent: number; totalEstimatedCostUsd: number };
    };
    assert.equal(capturedCalls[0]?.url, "https://api.tokenfactory.nebius.com/v1/chat/completions");
    assert.equal(d1.ir.verificationStatus, "draft_unbound");
    assert.equal(d1.ir.steps[0]?.bindingStatus, "unbound");
    assert.equal(d1.ir.steps[0]?.selectorFallbacks.length, 0);
    assert.equal(d1.telemetry.frameCountSent, 1);
    assert.ok(d1.telemetry.totalEstimatedCostUsd > 0);

    // Text-only ablation mode sends 0 image_url parts.
    const r2 = await worker.fetch(
      new Request("https://skillforge.kittenlabs.dev/api/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "mp4_draft",
          skillName: "video-test",
          ablationMode: "text_only",
          frames: ["data:image/png;base64,AAAA"],
          byokNebiusKey: "nebius-byok-test-key",
        }),
      }),
      makeEnv()
    );
    assert.equal(r2.status, 200);
    const d2 = (await r2.json()) as { telemetry: { frameCountSent: number } };
    assert.equal(d2.telemetry.frameCountSent, 0);
    const userMsg = (capturedCalls[1]?.body["messages"] as Array<{ content: Array<{ type: string }> }>)[1]!;
    assert.equal(userMsg.content.some((p) => p.type === "image_url"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("POST /api/download-mcp returns standalone MCP TypeScript server", async () => {
  const ir = {
    version: "1.0",
    skillName: "worker-dl-skill",
    description: "Download test",
    sourcePackId: "pack-1",
    verificationStatus: "ready_for_verification",
    parameters: [{ name: "title", type: "string", required: true, description: "Title" }],
    steps: [
      {
        id: "s1",
        order: 1,
        title: "Create item",
        intent: "POST /api/items",
        bindingStatus: "bound_api",
        sourceStepIndices: [1],
        apiContract: { method: "POST", urlTemplate: "https://example.com/api/items" },
        assertions: [],
      },
    ],
  };

  const res = await worker.fetch(
    new Request("https://skillforge.kittenlabs.dev/api/download-mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ir }),
    }),
    makeEnv()
  );
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes("worker_dl_skill"));
  assert.ok(text.includes('"tools/call"'));
});
