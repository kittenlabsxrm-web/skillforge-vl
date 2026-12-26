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
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
});

test("POST /api/download-mcp clamps filename slug to 64 chars and sanitizes error responses", async () => {
  const longName = "a".repeat(120);
  const ir = {
    version: "1.0",
    skillName: longName,
    description: "Long name test",
    sourcePackId: "pack-1",
    verificationStatus: "ready_for_verification",
    parameters: [],
    steps: [
      {
        id: "s1",
        order: 1,
        title: "Step",
        intent: "POST /api/items",
        bindingStatus: "bound_api",
        sourceStepIndices: [1],
        apiContract: { method: "POST", urlTemplate: "https://example.com/api/items" },
        assertions: [],
      },
    ],
  };

  const okRes = await worker.fetch(
    new Request("https://skillforge.kittenlabs.dev/api/download-mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ir }),
    }),
    makeEnv()
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("X-Content-Type-Options"), "nosniff");
  const disp = okRes.headers.get("Content-Disposition") ?? "";
  assert.equal(disp, `attachment; filename="${"a".repeat(64)}-mcp-server.ts"`);

  const badRes = await worker.fetch(
    new Request("https://skillforge.kittenlabs.dev/api/download-mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ir: { invalid: true } }),
    }),
    makeEnv()
  );
  assert.equal(badRes.status, 400);
  const badBody = (await badRes.json()) as { error: string; message: string };
  assert.equal(badBody.error, "INVALID_IR");
  assert.equal(badBody.message.includes("ZodError"), false);
});

test("POST /api/compile and /api/download-mcp reject non-JSON Content-Type with 415", async () => {
  const r1 = await worker.fetch(
    new Request("https://skillforge.kittenlabs.dev/api/compile", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ mode: "mp4_draft" }),
    }),
    makeEnv()
  );
  assert.equal(r1.status, 415);
  const b1 = (await r1.json()) as { error: string };
  assert.equal(b1.error, "UNSUPPORTED_MEDIA_TYPE");

  const r2 = await worker.fetch(
    new Request("https://skillforge.kittenlabs.dev/api/download-mcp", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "ir={}",
    }),
    makeEnv()
  );
  assert.equal(r2.status, 415);
  const b2 = (await r2.json()) as { error: string };
  assert.equal(b2.error, "UNSUPPORTED_MEDIA_TYPE");
});

test("POST /api/compile returns 400 INVALID_MODE for unsupported mode", async () => {
  const res = await worker.fetch(
    new Request("https://skillforge.kittenlabs.dev/api/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "arbitrary_mode", byokNebiusKey: "nebius-byok-test-key" }),
    }),
    makeEnv()
  );
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, "INVALID_MODE");
});

test("POST /api/compile enforces evidence bindings on skillpack mode and never returns verified", async () => {
  const originalFetch = globalThis.fetch;
  let mockContent = "";

  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({
        model: "nvidia/Nemotron-3.5-Super-VL",
        choices: [{ message: { content: mockContent } }],
        usage: { prompt_tokens: 500, completion_tokens: 150 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    // Hallucinated API & UI selector must be stripped and downgraded to draft_unbound.
    mockContent = JSON.stringify({
      version: "1.0",
      skillName: "hallucinated-skill",
      description: "Hallucinated bindings",
      sourcePackId: "uploaded-skillpack",
      verificationStatus: "verified",
      parameters: [],
      steps: [
        {
          id: "s-api",
          order: 1,
          title: "Fake API",
          intent: "POST fake endpoint",
          bindingStatus: "bound_api",
          sourceStepIndices: [1],
          apiContract: {
            method: "POST",
            urlTemplate: "https://evil.example.com/api/fake",
          },
          assertions: [
            {
              id: "a1",
              kind: "independent_readback",
              description: "Readback",
              target: "https://example.com/api/items",
            },
          ],
        },
        {
          id: "s-ui",
          order: 2,
          title: "Fake UI",
          intent: "Click fake button",
          bindingStatus: "bound_ui",
          sourceStepIndices: [1],
          selectorFallbacks: [{ kind: "css", value: ".not-captured", score: 0.9 }],
          assertions: [],
        },
      ],
    });

    const badRes = await worker.fetch(
      new Request("https://skillforge.kittenlabs.dev/api/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "skillpack",
          skillName: "hallucinated-skill",
          interactions: [
            {
              stepIndex: 1,
              type: "click",
              pageUrl: "https://example.com/app",
              element: {
                tag: "button",
                selectors: [],
              },
            },
          ],
          network: [
            {
              requestId: "r1",
              resourceType: "fetch",
              method: "POST",
              url: "https://example.com/api/items",
              status: 201,
            },
          ],
          byokNebiusKey: "nebius-byok-test-key",
        }),
      }),
      makeEnv()
    );
    assert.equal(badRes.status, 200);
    const badData = (await badRes.json()) as {
      ir: {
        verificationStatus: string;
        steps: Array<{
          bindingStatus: string;
          apiContract?: unknown;
          selectorFallbacks: unknown[];
          unboundReasons: string[];
        }>;
      };
    };
    assert.equal(badData.ir.verificationStatus, "draft_unbound");
    assert.equal(badData.ir.steps[0]?.bindingStatus, "unbound");
    assert.equal(badData.ir.steps[0]?.apiContract, undefined);
    assert.ok((badData.ir.steps[0]?.unboundReasons.length ?? 0) > 0);
    assert.equal(badData.ir.steps[1]?.bindingStatus, "unbound");
    assert.equal(badData.ir.steps[1]?.selectorFallbacks.length, 0);

    // Valid captured API with independent_readback stays ready_for_verification (never verified).
    mockContent = JSON.stringify({
      version: "1.0",
      skillName: "valid-skill",
      description: "Valid captured binding",
      sourcePackId: "uploaded-skillpack",
      verificationStatus: "verified",
      parameters: [{ name: "title", type: "string", required: true, description: "Title" }],
      steps: [
        {
          id: "s1",
          order: 1,
          title: "Create item",
          intent: "POST captured endpoint",
          bindingStatus: "bound_api",
          sourceStepIndices: [1],
          apiContract: {
            method: "POST",
            urlTemplate: "https://example.com/api/items",
          },
          assertions: [
            {
              id: "a1",
              kind: "independent_readback",
              description: "Verify via GET",
              target: "https://example.com/api/items",
            },
          ],
        },
      ],
    });

    const okRes = await worker.fetch(
      new Request("https://skillforge.kittenlabs.dev/api/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "skillpack",
          skillName: "valid-skill",
          interactions: [{ stepIndex: 1, type: "click", pageUrl: "https://example.com/app" }],
          network: [
            {
              requestId: "r1",
              resourceType: "fetch",
              method: "POST",
              url: "https://example.com/api/items",
              status: 201,
            },
          ],
          byokNebiusKey: "nebius-byok-test-key",
        }),
      }),
      makeEnv()
    );
    assert.equal(okRes.status, 200);
    const okData = (await okRes.json()) as {
      ir: { verificationStatus: string; steps: Array<{ bindingStatus: string }> };
    };
    assert.equal(okData.ir.verificationStatus, "ready_for_verification");
    assert.notEqual(okData.ir.verificationStatus, "verified");
    assert.equal(okData.ir.steps[0]?.bindingStatus, "bound_api");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("POST /api/compile rejects SVG frames, parses markdown-fenced JSON, redacts secrets, and prices Lightning separately", async () => {
  const originalFetch = globalThis.fetch;
  const captured: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    captured.push({ url, headers, body });

    if (url.includes("api.tavily.com")) {
      return new Response(
        JSON.stringify({
          results: [{ title: "API Docs", url: "https://example.com/docs", content: "POST /api/items" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (body["model"] === "nvidia/Nemotron-3_5-Lightning") {
      return new Response(
        JSON.stringify({
          model: "nvidia/Nemotron-3_5-Lightning",
          choices: [{ message: { content: "Triage: create item via POST /api/items" } }],
          usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    const fencedIr = [
      "```json",
      JSON.stringify({
        version: "1.0",
        skillName: "fenced-skill",
        description: "Markdown fenced response",
        sourcePackId: "browser-video-draft",
        verificationStatus: "draft_unbound",
        parameters: [],
        steps: [
          {
            id: "s1",
            order: 1,
            title: "Draft step",
            intent: "Do thing",
            bindingStatus: "unbound",
            unboundReasons: ["video only"],
            sourceStepIndices: [1],
            assertions: [],
          },
        ],
      }),
      "```",
    ].join("\n");

    return new Response(
      JSON.stringify({
        model: "nvidia/Nemotron-3.5-Super-VL",
        choices: [{ message: { content: fencedIr } }],
        usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const res = await worker.fetch(
      new Request("https://skillforge.kittenlabs.dev/api/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "mp4_draft",
          skillName: "fenced-skill",
          ablationMode: "multimodal",
          useLightningTriage: true,
          openApiQuery: "Bearer supersecretvalue123456 items api",
          interactions: [
            { stepIndex: 1, type: "change", inputValue: "sk-1234567890abcdef1234" },
          ],
          network: [
            {
              requestId: "r1",
              method: "POST",
              url: "https://example.com/api/items",
              requestHeaders: { authorization: "Bearer anothersecret987654" },
              requestBodyRedacted: { password: "plaintext-password-value", title: "ok" },
            },
          ],
          frames: [
            "data:image/svg+xml;base64,PHN2Zy8+",
            "data:image/png;base64,not-valid-base64!",
          ],
          byokNebiusKey: "nebius-byok-test-key",
        }),
      }),
      makeEnv({ TAVILY_API_KEY: "tvly-test-key-123456" })
    );

    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      ir: { skillName: string; verificationStatus: string };
      telemetry: {
        frameCountSent: number;
        lightning: { estimatedCostUsd: number };
        superVl: { estimatedCostUsd: number };
        totalEstimatedCostUsd: number;
      };
    };

    assert.equal(data.ir.skillName, "fenced-skill");
    assert.equal(data.telemetry.frameCountSent, 0);

    // Lightning: $0.06 input + $0.24 output = $0.30; Super VL: $0.30 input + $0.90 output = $1.20.
    assert.equal(data.telemetry.lightning.estimatedCostUsd, 0.3);
    assert.equal(data.telemetry.superVl.estimatedCostUsd, 1.2);
    assert.equal(data.telemetry.totalEstimatedCostUsd, 1.5);

    // Tavily uses Authorization Bearer header and omits api_key in JSON body.
    const tavilyCall = captured.find((c) => c.url.includes("api.tavily.com"));
    assert.ok(tavilyCall);
    assert.equal(tavilyCall.headers.get("Authorization"), "Bearer tvly-test-key-123456");
    assert.equal("api_key" in tavilyCall.body, false);
    assert.equal(String(tavilyCall.body["query"]).includes("supersecretvalue123456"), false);

    // Nebius payload must not contain any plaintext secrets.
    const serializedNebiusCalls = JSON.stringify(
      captured.filter((c) => c.url.includes("nebius.com")).map((c) => c.body)
    );
    assert.equal(serializedNebiusCalls.includes("sk-1234567890abcdef1234"), false);
    assert.equal(serializedNebiusCalls.includes("anothersecret987654"), false);
    assert.equal(serializedNebiusCalls.includes("plaintext-password-value"), false);
    assert.equal(serializedNebiusCalls.includes("supersecretvalue123456"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("POST /api/compile and /api/download-mcp enforce streaming byte limits without Content-Length", async () => {
  const makeChunkedRequest = (url: string, totalBytes: number): Request => {
    const chunkSize = 100_000;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= totalBytes) {
          controller.close();
          return;
        }
        const size = Math.min(chunkSize, totalBytes - sent);
        controller.enqueue(new Uint8Array(size).fill(97)); // 'a'
        sent += size;
      },
    });
    const init = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit;
    return new Request(url, init);
  };

  const r1 = await worker.fetch(
    makeChunkedRequest("https://skillforge.kittenlabs.dev/api/compile", 6_100_000),
    makeEnv()
  );
  assert.equal(r1.status, 413);
  const b1 = (await r1.json()) as { error: string };
  assert.equal(b1.error, "PAYLOAD_TOO_LARGE");

  const r2 = await worker.fetch(
    makeChunkedRequest("https://skillforge.kittenlabs.dev/api/download-mcp", 600_000),
    makeEnv()
  );
  assert.equal(r2.status, 413);
  const b2 = (await r2.json()) as { error: string };
  assert.equal(b2.error, "PAYLOAD_TOO_LARGE");
});

test("POST /api/compile sanitizes 502 upstream errors", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response("sensitive internal upstream stack trace detail", { status: 500 });
  }) as typeof fetch;

  try {
    const res = await worker.fetch(
      new Request("https://skillforge.kittenlabs.dev/api/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "mp4_draft",
          byokNebiusKey: "nebius-byok-test-key",
        }),
      }),
      makeEnv()
    );
    assert.equal(res.status, 502);
    const body = (await res.json()) as { error: string; message: string };
    assert.equal(body.error, "COMPILE_FAILED");
    assert.equal(body.message, "Upstream compile failed. Check input evidence or Nebius API key.");
    assert.equal(body.message.includes("sensitive internal upstream"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("POST /api/compile enforces per-IP daily quota cap of min(6, dailyLimit)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const fakeIr = {
      version: "1.0",
      skillName: "quota-test",
      description: "Quota test",
      sourcePackId: "browser-video-draft",
      verificationStatus: "draft_unbound",
      parameters: [],
      steps: [
        {
          id: "s1",
          order: 1,
          title: "Step",
          intent: "Draft",
          bindingStatus: "unbound",
          unboundReasons: ["video only"],
          sourceStepIndices: [1],
          assertions: [],
        },
      ],
    };
    return new Response(
      JSON.stringify({
        model: "nvidia/Nemotron-3.5-Super-VL",
        choices: [{ message: { content: JSON.stringify(fakeIr) } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const env = makeEnv({ NEBIUS_API_KEY: "server-key-123456", DAILY_FREE_COMPILE_LIMIT: "12" });
    for (let i = 0; i < 6; i += 1) {
      const res = await worker.fetch(
        new Request("https://skillforge.kittenlabs.dev/api/compile", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.10",
          },
          body: JSON.stringify({ mode: "mp4_draft", skillName: "quota-test" }),
        }),
        env
      );
      assert.equal(res.status, 200);
    }

    // 7th request from same IP hits per-IP cap even though global limit is 12.
    const blocked = await worker.fetch(
      new Request("https://skillforge.kittenlabs.dev/api/compile", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.10",
        },
        body: JSON.stringify({ mode: "mp4_draft", skillName: "quota-test" }),
      }),
      env
    );
    assert.equal(blocked.status, 429);

    // Different IP still has quota available.
    const otherIp = await worker.fetch(
      new Request("https://skillforge.kittenlabs.dev/api/compile", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.20",
        },
        body: JSON.stringify({ mode: "mp4_draft", skillName: "quota-test" }),
      }),
      env
    );
    assert.equal(otherIp.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
