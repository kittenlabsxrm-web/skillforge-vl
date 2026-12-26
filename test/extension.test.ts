import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

test("Chrome extension manifest is valid MV3 with minimal permissions and valid PNG icons", () => {
  const manifestPath = path.resolve("extension/manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    manifest_version: number;
    description: string;
    permissions: string[];
    host_permissions?: string[];
    icons: Record<string, string>;
    background: { service_worker: string };
  };

  assert.equal(manifest.manifest_version, 3);
  assert.ok(
    manifest.description.length > 0 && manifest.description.length <= 132,
    `Manifest description must be 1-132 chars for Chrome Web Store (got ${manifest.description.length})`
  );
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

test("Chrome extension files pass syntax check and contain zero em-dashes", () => {
  const jsFiles = ["background.js", "content.js", "network-hook.js", "popup.js"];
  for (const file of jsFiles) {
    const abs = path.resolve("extension", file);
    execFileSync(process.execPath, ["--check", abs]);
    const text = readFileSync(abs, "utf8");
    assert.equal(text.includes("\u2014"), false, `Unexpected em-dash in ${file}`);
  }
  for (const file of ["popup.html", "popup.css", "manifest.json"]) {
    const text = readFileSync(path.resolve("extension", file), "utf8");
    assert.equal(text.includes("\u2014"), false, `Unexpected em-dash in ${file}`);
  }
});

test("Chrome extension hooks XHR, stops network capture cleanly, and links to sandbox workbench", () => {
  const netHook = readFileSync(path.resolve("extension/network-hook.js"), "utf8");
  assert.ok(netHook.includes("XMLHttpRequest.prototype.open"));
  assert.ok(netHook.includes("XMLHttpRequest.prototype.send"));
  assert.ok(netHook.includes("SKILLFORGE_VL_NET_STOP"));
  assert.ok(netHook.includes("SKILLFORGE_VL_NET_START"));

  const content = readFileSync(path.resolve("extension/content.js"), "utf8");
  assert.ok(content.includes("STOP_CONTENT"));
  assert.ok(content.includes("SKILLFORGE_VL_NET_STOP"));
  assert.ok(content.includes("SKILLFORGE_VL_NET_START"));

  const html = readFileSync(path.resolve("extension/popup.html"), "utf8");
  assert.ok(html.includes("https://skillforge.kittenlabs.dev/?tab=sandbox"));
});
