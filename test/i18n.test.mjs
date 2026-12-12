// JPG Tone Match in the interface's language (Safelight 3.2.11, #326). What it
// registers (the Display transform's name and description, Preferences ▸ JPG
// Tone Match) Safelight translates under the English text; its notices go
// through api.i18n as they are shown. Every locale file translates every key
// the extension shows. Run: node --test "test/*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { activate, deactivate } from "../index.js";

const manifest = JSON.parse(readFileSync(new URL("../safelight.json", import.meta.url), "utf8"));
const source = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const LOCALES = new URL("../locales/", import.meta.url);
const locale = (code) => JSON.parse(readFileSync(new URL(`${code}.json`, LOCALES), "utf8"));
const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

const PIPE_ID = "com.anthonyreimche.jpg-tone-match.transform";

/** A store with the one state the extension reads, and subscribers it never calls. */
const store = (state) => ({ getState: () => state, subscribe: () => () => {} });

/** Just what activate() reaches: registrations are recorded, the open photo
 *  picks the match and has no original file, so the match has nothing to do
 *  but say so. */
function stubApi(messages = {}) {
  const rig = { pipelines: [], settingsSections: [], notices: [], asked: new Set() };
  rig.api = {
    registerPipeline: (c) => rig.pipelines.push(c),
    registerSettings: (c) => rig.settingsSections.push(c),
    registerProcessingStage: () => {},
    unregisterProcessingStage: () => {},
    setStageTextureProvider: () => {},
    dropStageTextureVariants: () => {},
    settings: { get: (_key, fallback) => fallback, onChange: () => () => {} },
    i18n: {
      t: (key) => {
        rig.asked.add(key);
        return messages[key] ?? key;
      },
    },
    ui: { notify: (n) => (rig.notices.push(n), { close: () => {} }) },
    pipelines: { effectiveId: (pick) => pick },
    develop: { getPhotoData: async () => null },
    catalog: { embeddedPreview: async () => null },
    stores: {
      useDevelopStore: store({ photoId: "p1", params: { displayTransform: PIPE_ID }, sourceSize: { width: 0 } }),
      useCatalogStore: store({ photos: [{ id: "p1" }] }),
      usePipelineStore: store({ activeId: null }),
    },
  };
  return rig;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Every key the extension shows: its name, what it registers, and its notices. */
function shownKeys(rig) {
  const keys = new Set([manifest.name]);
  for (const p of rig.pipelines) {
    keys.add(p.name);
    if (p.description) keys.add(p.description);
  }
  for (const s of rig.settingsSections) {
    if (s.title) keys.add(s.title);
    for (const f of s.fields) {
      keys.add(f.label);
      if (f.hint) keys.add(f.hint);
      if (f.type === "select") for (const o of f.options) keys.add(o.label);
    }
  }
  for (const m of source.matchAll(/^const NOTICE_\w+ = "((?:[^"\\]|\\.)*)";$/gm)) keys.add(JSON.parse(`"${m[1]}"`));
  return keys;
}

test("declares the languages it ships, and needs the Safelight that reads them", () => {
  const files = readdirSync(LOCALES).map((f) => f.replace(/\.json$/, "")).sort();
  assert.deepEqual([...manifest.languages.available].sort(), files);
  assert.equal(manifest.minAppVersion, "3.2.11");
});

test("translates every key it shows, in every language, with the same placeholders", async () => {
  const rig = stubApi();
  activate(rig.api);
  await settle();
  deactivate();
  const keys = [...shownKeys(rig)].sort();
  assert.equal(source.match(/^const NOTICE_/gm)?.length, 3, "the notices are all found");
  for (const k of rig.asked) assert.ok(keys.includes(k), `asked for ${k}`);
  for (const code of manifest.languages.available) {
    const table = locale(code);
    assert.deepEqual(keys.filter((k) => !(k in table)), [], `${code} is missing`);
    assert.deepEqual(Object.keys(table).filter((k) => !keys.includes(k)), [], `${code} has unused`);
    for (const k of keys) assert.deepEqual(placeholders(table[k]), placeholders(k), `${code} ${k}`);
  }
});

test("says there is nothing to match in the language in use", async () => {
  const fr = locale("fr");
  const rig = stubApi(fr);
  activate(rig.api);
  await settle();
  deactivate();
  const message = "This photo's original file can't be read, so there is nothing to match.";
  assert.deepEqual(rig.notices.map((n) => n.message), [fr[message]]);
  assert.notEqual(fr[message], message);
});
