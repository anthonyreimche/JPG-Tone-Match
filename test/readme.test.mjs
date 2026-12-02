// What the README promises has to match what the extension does.
// Run: node --test "test/*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const section = (heading) => {
  const start = readme.indexOf(`## ${heading}`);
  assert.ok(start >= 0, `README has a "${heading}" section`);
  const end = readme.indexOf("\n## ", start + 3);
  return readme.slice(start, end < 0 ? undefined : end);
};

// Real-app test 2026-11-30: at Match intensity 0 Develop drew the RAW as it is,
// but the grid thumbnails kept the full match until each photo's next edit.
test("Known limitations say thumbnails keep the intensity they were drawn at", () => {
  assert.match(section("Known limitations"), /thumbnail[^.]*Match intensity|Match intensity[^.]*thumbnail/i);
});

// Real-app test 2026-11-30, round 3 (DSC01318.ARW): the README said fisheye
// corners "can still lift the blacks a little" while the shadows came out
// further from the camera JPG than Built-in. The fit now lines the JPG up with
// the render first; the README says so, and what it can't line up.
test("How it works says the JPG is lined up with the render before the fit", () => {
  assert.match(section("How it works"), /lines? (the JPG )?up/i);
});

test("Known limitations name lens-corrected JPGs, Sony ARW among them, and what isn't lined up", () => {
  const limits = section("Known limitations");
  assert.match(limits, /Sony ARW/);
  assert.match(limits, /isn't radial|not radial/i);
  assert.doesNotMatch(limits, /lift the blacks a little/);
});

// Real-app test 2026-11-30, round 3: a frame waits on a slow fit only so long.
test("Using it says how long a frame waits for the match", () => {
  assert.match(section("Using it"), /20 seconds/);
});

test("the notice is described as it behaves", () => {
  const using = section("Using it");
  assert.doesNotMatch(using, /warning/i);
  assert.match(using, /once a\s+session/i);
});
