import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

test("Chrome extension manifest is valid MV3 with minimal permissions and valid PNG icons", () => {
  const manifestPath = path.resolve("extension/manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    manifest_version: number;
    permissions: string[];
    host_permissions?: string[];
    icons: Record<string, string>;
    background: { service_worker: string };
  };

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.permissions.includes("<all_urls>"), false);
  assert.ok(manifest.permissions.includes("activeTab"));
  assert.ok(manifest.permissions.includes("scripting"));
  assert.equal(manifest.background.service_worker, "background.js");

  for (const rel of Object.values(manifest.icons)) {
    const buf = readFileSync(path.resolve("extension", rel));
    // Valid PNG magic bytes
    assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  }
});

test("Chrome extension JS files pass syntax check and contain zero em-dashes", () => {
  const files = ["background.js", "content.js", "network-hook.js", "popup.js"];
  for (const file of files) {
    const abs = path.resolve("extension", file);
    execFileSync(process.execPath, ["--check", abs]);
    const text = readFileSync(abs, "utf8");
    assert.equal(text.includes("\u2014"), false, `Unexpected em-dash in ${file}`);
  }
  const html = readFileSync(path.resolve("extension/popup.html"), "utf8");
  assert.equal(html.includes("\u2014"), false);
});
