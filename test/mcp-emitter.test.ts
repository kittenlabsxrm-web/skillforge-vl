import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildMcpServerSource, emitSkillPackage } from "../src/generator/skill-emitter.js";
import { WorkflowIRSchema } from "../src/schema/workflow-ir.js";

test("emitSkillPackage creates skill.ir.json, mcp-server.ts, and clean README.md", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "skillforge-emit-"));
  try {
    const ir = WorkflowIRSchema.parse({
      version: "1.0",
      skillName: "demo-create-issue",
      description: "Creates an issue via API",
      sourcePackId: "pack-1",
      verificationStatus: "ready_for_verification",
      parameters: [
        { name: "title", type: "string", required: true, description: "Issue title" },
      ],
      steps: [
        {
          id: "api-1",
          order: 1,
          title: "POST /api/issues",
          intent: "Create issue",
          bindingStatus: "bound_api",
          sourceStepIndices: [1],
          apiContract: {
            method: "POST",
            urlTemplate: "http://127.0.0.1:9999/api/issues",
            bodySchema: { title: "{{title}}" },
          },
          assertions: [
            {
              id: "rb-1",
              kind: "independent_readback",
              description: "GET issues",
              target: "http://127.0.0.1:9999/api/issues",
              expected: { containsParam: "title" },
            },
          ],
        },
      ],
    });

    const emitted = await emitSkillPackage(ir, tmp);
    const mcp = await readFile(emitted.mcpServerPath, "utf8");
    const readme = await readFile(emitted.readmePath, "utf8");

    assert.ok(mcp.includes('"tools/list"'));
    assert.ok(mcp.includes('"demo_create_issue"'));
    assert.ok(mcp.includes("SKILLFORGE_AUTH_TOKEN"));
    assert.ok(mcp.includes("assertSafeUrl"));
    assert.ok(mcp.includes('redirect: "manual"'));
    assert.ok(mcp.includes("AbortSignal.timeout(30000)"));
    assert.ok(mcp.includes("-32700"));
    assert.equal(mcp.includes("hello@kittenlabs.dev"), false);
    assert.ok(mcp.includes("skillforge.kittenlabs.dev"));
    assert.equal(readme.includes("\u2014"), false);
    assert.ok(readme.includes("1 API-first"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("buildMcpServerSource strips unsafe parameter names and hardens headers", () => {
  const ir = WorkflowIRSchema.parse({
    version: "1.0",
    skillName: "guard-test",
    description: "Prototype guard check",
    sourcePackId: "pack-2",
    verificationStatus: "ready_for_verification",
    parameters: [
      { name: "safe_param", type: "string", required: true, description: "Safe" },
      { name: "__proto__", type: "string", required: false, description: "Unsafe" },
      { name: "constructor", type: "string", required: false, description: "Unsafe" },
      { name: "prototype", type: "string", required: false, description: "Unsafe" },
    ],
    steps: [
      {
        id: "api-1",
        order: 1,
        title: "GET item",
        intent: "Fetch item",
        bindingStatus: "bound_api",
        sourceStepIndices: [1],
        apiContract: {
          method: "GET",
          urlTemplate: "https://api.example.com/items/{{safe_param}}",
          headersTemplate: {
            Authorization: "Bearer baked",
            Host: "evil.example.com",
            "Content-Length": "12",
            Cookie: "sid=abc",
            "X-Keep": "ok",
          },
        },
        assertions: [],
      },
    ],
  });

  const src = buildMcpServerSource(ir);
  assert.ok(src.includes('"safe_param"'));
  assert.equal(src.includes('"__proto__": {'), false);
  assert.equal(src.includes('"constructor": {'), false);
  assert.equal(src.includes('"prototype": {'), false);
  assert.ok(src.includes("STRIPPED_HEADERS"));
  assert.ok(src.includes("PRIMARY_AUTH_ORIGIN"));
  assert.ok(src.includes("ALLOWED_ORIGINS"));
  assert.ok(src.includes("SKILLFORGE_ALLOW_PRIVATE_NET"));
});

async function startTestServer(): Promise<{
  url: string;
  requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

async function runMcpSession(
  scriptPath: string,
  env: Record<string, string>,
  lines: string[]
): Promise<Array<Record<string, unknown>>> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`MCP server exited with ${code}: ${stderr}`));
        return;
      }
      const parsed = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      resolve(parsed);
    });
    for (const line of lines) {
      child.stdin.write(`${line}\n`);
    }
    child.stdin.end();
  });
}

test("emitted MCP server returns -32700, strips forbidden headers, scopes auth origin, and blocks unsafe params/URLs", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "skillforge-mcp-run-"));
  const server = await startTestServer();
  try {
    const ir = WorkflowIRSchema.parse({
      version: "1.0",
      skillName: "runtime-security",
      description: "Verifies runtime MCP guards",
      sourcePackId: "pack-sec",
      verificationStatus: "ready_for_verification",
      parameters: [
        { name: "id", type: "string", required: true, description: "Item ID" },
        { name: "q", type: "string", required: true, description: "Search query" },
      ],
      steps: [
        {
          id: "primary-step",
          order: 1,
          title: "GET primary",
          intent: "Fetch primary API",
          bindingStatus: "bound_api",
          sourceStepIndices: [1],
          apiContract: {
            method: "GET",
            urlTemplate: "https://primary.example.com/api/{{id}}?q={{q}}",
            headersTemplate: {
              Authorization: "Bearer stale-token",
              Host: "spoof.example.com",
              "Content-Length": "999",
              Cookie: "session=stale",
              "X-Custom-Header": "preserved",
            },
          },
          assertions: [],
        },
        {
          id: "secondary-step",
          order: 2,
          title: "GET secondary",
          intent: "Fetch secondary API",
          bindingStatus: "bound_api",
          sourceStepIndices: [2],
          apiContract: {
            method: "GET",
            urlTemplate: "https://secondary.example.com/public/{{id}}",
          },
          assertions: [],
        },
      ],
    });

    const emitted = await emitSkillPackage(ir, tmp);
    const responses = await runMcpSession(
      emitted.mcpServerPath,
      {
        SKILLFORGE_AUTH_TOKEN: "runtime-secret-token",
        SKILLFORGE_BASE_URL: server.url,
      },
      [
        "{not valid json",
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { arguments: { id: "item-42", q: "Pike Place Market" } },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { arguments: { id: "..", q: "test" } },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { arguments: { q: "missing-id" } },
        }),
      ]
    );

    // 1. Parse error
    const errResp = responses.find((r) => r.id === null) as { error?: { code: number } };
    assert.equal(errResp?.error?.code, -32700);

    // 2. Valid call succeeds with query spaces encoded and auth scoped to primary origin only
    const okResp = responses.find((r) => r.id === 1) as { result?: { isError?: boolean } };
    assert.equal(okResp?.result?.isError, undefined);
    assert.equal(server.requests.length, 2);

    const primaryReq = server.requests[0];
    assert.equal(primaryReq.url, "/api/item-42?q=Pike%20Place%20Market");
    assert.equal(primaryReq.headers["authorization"], "Bearer runtime-secret-token");
    assert.equal(primaryReq.headers["cookie"], undefined);
    assert.equal(primaryReq.headers["x-custom-header"], "preserved");
    assert.ok(String(primaryReq.headers["user-agent"]).includes("SkillForge-VL/0.1"));
    assert.equal(String(primaryReq.headers["user-agent"]).includes("hello@kittenlabs.dev"), false);

    const secondaryReq = server.requests[1];
    assert.equal(secondaryReq.headers["authorization"], undefined);

    // 3. Path traversal ".." rejected
    const travResp = responses.find((r) => r.id === 2) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    assert.equal(travResp?.result?.isError, true);
    assert.match(travResp?.result?.content?.[0]?.text ?? "", /Unsafe path parameter/);

    // 4. Missing template param rejected
    const missResp = responses.find((r) => r.id === 3) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    assert.equal(missResp?.result?.isError, true);
    assert.match(missResp?.result?.content?.[0]?.text ?? "", /Missing required template parameter/);
  } finally {
    await server.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test("emitted MCP server blocks cloud metadata IP 169.254.169.254", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "skillforge-mcp-ssrf-"));
  try {
    const ir = WorkflowIRSchema.parse({
      version: "1.0",
      skillName: "ssrf-check",
      description: "Checks metadata blocking",
      sourcePackId: "pack-ssrf",
      verificationStatus: "ready_for_verification",
      parameters: [],
      steps: [
        {
          id: "meta-step",
          order: 1,
          title: "GET metadata",
          intent: "Attempt metadata call",
          bindingStatus: "bound_api",
          sourceStepIndices: [1],
          apiContract: {
            method: "GET",
            urlTemplate: "http://169.254.169.254/latest/meta-data/",
          },
          assertions: [],
        },
      ],
    });
    const emitted = await emitSkillPackage(ir, tmp);
    const responses = await runMcpSession(
      emitted.mcpServerPath,
      {},
      [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { arguments: {} },
        }),
      ]
    );
    const resp = responses[0] as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    assert.equal(resp?.result?.isError, true);
    assert.match(resp?.result?.content?.[0]?.text ?? "", /metadata/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
