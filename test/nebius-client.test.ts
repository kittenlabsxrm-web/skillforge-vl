import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_NEBIUS_BASE_URL,
  assertDirectNebiusBaseUrl,
  estimateCostUsd,
  imageFileToDataUrl,
} from "../src/nebius/client.js";

test("direct Nebius hostname guardrail accepts *.nebius.com and rejects proxies", () => {
  assert.equal(
    assertDirectNebiusBaseUrl(DEFAULT_NEBIUS_BASE_URL),
    "https://api.tokenfactory.nebius.com/v1"
  );
  assert.equal(
    assertDirectNebiusBaseUrl("https://api.tokenfactory.us-central1.nebius.com/v1/"),
    "https://api.tokenfactory.us-central1.nebius.com/v1"
  );

  assert.throws(() => assertDirectNebiusBaseUrl("https://openrouter.ai/api/v1"), /non-Nebius/);
  assert.throws(() => assertDirectNebiusBaseUrl("http://api.tokenfactory.nebius.com/v1"), /https/);
  assert.throws(
    () => assertDirectNebiusBaseUrl("https://user:pass@api.tokenfactory.nebius.com/v1"),
    /userinfo/
  );
  assert.throws(
    () => assertDirectNebiusBaseUrl("https://user@api.tokenfactory.nebius.com/v1"),
    /userinfo/
  );
  assert.throws(
    () => assertDirectNebiusBaseUrl("https://api.tokenfactory.nebius.com/v1?redirect=https://evil.com"),
    /query|fragment/
  );
  assert.throws(
    () => assertDirectNebiusBaseUrl("https://api.tokenfactory.nebius.com/v1#fragment"),
    /query|fragment/
  );
  assert.throws(
    () => assertDirectNebiusBaseUrl("https://api.tokenfactory.nebius.com/v1?"),
    /query|fragment/
  );
  assert.throws(
    () => assertDirectNebiusBaseUrl("https://api.tokenfactory.nebius.com/v1#"),
    /query|fragment/
  );
});

test("estimates Super VL serverless cost accurately", () => {
  // 1M input ($0.30) + 1M output ($0.90) = $1.20
  assert.equal(estimateCostUsd(1_000_000, 1_000_000), 1.2);
  // 100k input ($0.03) + 10k output ($0.009) = $0.039
  assert.equal(estimateCostUsd(100_000, 10_000), 0.039);
});

test("converts image files to base64 data URLs", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "skillforge-img-"));
  const file = path.join(tmp, "sample.png");
  try {
    await writeFile(file, Buffer.from([137, 80, 78, 71]));
    const url = await imageFileToDataUrl(file);
    assert.ok(url.startsWith("data:image/png;base64,"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
