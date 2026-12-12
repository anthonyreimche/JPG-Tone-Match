// The manifest's version has to say what changed since the last release.
// Run: node --test "test/*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync(new URL("../safelight.json", import.meta.url), "utf8"));
const parts = (v) => v.split(".").map(Number);

// 1.3.0 was the last release, on Safelight 3.2.8. This pass follows the
// interface's language, which needs 3.2.11 (api.i18n, translated registered
// text): a new feature and a newer core take a minor bump, to 1.4.0.
test("a release that needs Safelight 3.2.11 for its translations is a minor bump over 1.3.0", () => {
  assert.equal(manifest.minAppVersion, "3.2.11");
  const [major, minor, patch] = parts(manifest.version);
  assert.deepEqual([major, minor, patch], [1, 4, 0]);
});
