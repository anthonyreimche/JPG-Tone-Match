// The manifest's version has to say what changed since the last release.
// Run: node --test "test/*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync(new URL("../safelight.json", import.meta.url), "utf8"));
const parts = (v) => v.split(".").map(Number);

// 1.2.0 was the last release, on Safelight 3.2.7. This pass needs 3.2.8
// (api.catalog.embeddedPreview, api.ui.notify) and adds the Nothing-to-match
// notice settings: new features and a newer core take a minor bump, so the
// unreleased 1.2.1 ships as 1.3.0.
test("a release that needs Safelight 3.2.8 and adds settings is a minor bump over 1.2.0", () => {
  assert.equal(manifest.minAppVersion, "3.2.8");
  const [major, minor, patch] = parts(manifest.version);
  assert.deepEqual([major, minor, patch], [1, 3, 0]);
});
