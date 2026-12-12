// The per-photo fit through a fake host: stores, catalogue and capture are stubs,
// and the browser's bitmap and canvas calls are stubbed on globalThis so the fit
// path runs in node. Run: node --test "test/*.test.mjs"
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { activate, deactivate } from "../index.js";

const PIPE_ID = "com.anthonyreimche.jpg-tone-match.transform";

globalThis.createImageBitmap = async (src) => ({ width: src.width || 192, height: src.height || 128, close() {} });
globalThis.OffscreenCanvas = class {
  constructor(w, h) { this.width = w; this.height = h; }
  getContext() {
    return {
      translate() {}, rotate() {}, drawImage() {},
      getImageData: (_x, _y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(128) }),
    };
  }
};

function store(initial) {
  let state = initial;
  const subs = new Set();
  return {
    getState: () => state,
    setState(patch) { state = { ...state, ...patch }; subs.forEach((f) => f()); },
    subscribe(f) { subs.add(f); return () => subs.delete(f); },
  };
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const NOT_JPEG = new Uint8Array([1, 2, 3, 4]);
const fileOf = (bytes) => ({ getFile: async () => ({ arrayBuffer: async () => bytes.slice().buffer }) });

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

// Core's api.catalog.embeddedPreview, faked: the photo's own bytes when they are
// a JPEG, unless the test names the preview core finds in the file.
function embeddedPreviewOf(cat, previews) {
  return mock.fn(async (photoId) => {
    if (Object.hasOwn(previews, photoId)) return previews[photoId];
    const photo = cat.getState().photos.find((p) => p.id === photoId);
    if (!photo?.fileHandle) return null;
    const bytes = new Uint8Array(await (await photo.fileHandle.getFile()).arrayBuffer());
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? new Blob([bytes], { type: "image/jpeg" }) : null;
  });
}

function setup({
  photos,
  capture = () => Promise.resolve({ width: 192, height: 128, close() {} }),
  stored = {},
  previews = {},
  params = { displayTransform: PIPE_ID },
  settings = {},
  defaultTransform = "default",
  beforeActivate,
}) {
  const dev = store({ photoId: "A", params, sourceSize: DRAWN });
  const cat = store({ photos });
  const pipe = store({ activeId: "default" });
  const putPhotoData = mock.fn();
  const setStageTexture = mock.fn();
  const dropStageTextureVariants = mock.fn();
  const providers = new Map();
  const registerProcessingStage = mock.fn();
  const unregisterProcessingStage = mock.fn();
  const captureFrame = mock.fn(capture);
  const embeddedPreview = embeddedPreviewOf(cat, previews);
  const notices = [];
  const notify = mock.fn((n) => {
    const entry = { ...(typeof n === "string" ? { message: n } : n), open: true };
    notices.push(entry);
    return { update: (next) => Object.assign(entry, next), close: () => { entry.open = false; } };
  });
  const registerSlot = mock.fn();
  const registerSettings = mock.fn();
  // What a frame of `photoId` draws the match with, as Safelight asks for it.
  const provide = (photoId) =>
    providers.get("com.anthonyreimche.jpg-tone-match.match.uMatchLut")(photoId, new AbortController().signal, {});
  if (beforeActivate) beforeActivate({ dev, provide });
  activate({
    react: { createElement: () => null, useReducer: (_r, init) => [init, () => {}], useEffect: () => {} },
    stores: { useDevelopStore: dev, useCatalogStore: cat, usePipelineStore: pipe },
    pipelines: { effectiveId: (dt) => dt ?? defaultTransform },
    settings: {
      get: (k, d) => (Object.hasOwn(settings, k) ? settings[k] : k === "ignoreCache" ? true : d),
      onChange: () => () => {},
    },
    ui: { notify },
    // English, as Safelight answers a key no locale file has.
    i18n: { t: (key) => key },
    catalog: { embeddedPreview },
    registerPipeline() {},
    registerSettings,
    registerProcessingStage,
    unregisterProcessingStage,
    registerSlot,
    unregisterSlot() {},
    setStageTexture,
    setStageTextureProvider: (stageId, key, fn) => providers.set(`${stageId}.${key}`, fn),
    dropStageTextureVariants,
    develop: {
      getPhotoData: async (key, photoId) => stored[`${photoId ?? dev.getState().photoId}:${key}`] ?? null,
      putPhotoData,
      captureFrame,
    },
  });
  // The text of the notices still up.
  const notice = () => notices.filter((n) => n.open).map((n) => n.message).join("");
  return {
    dev,
    putPhotoData,
    setStageTexture,
    dropStageTextureVariants,
    registerProcessingStage,
    unregisterProcessingStage,
    captureFrame,
    embeddedPreview,
    notify,
    notices,
    registerSlot,
    registerSettings,
    notice,
    provide,
  };
}

// Develop's sourceSize: nothing while a photo opens, then the size of the first
// frame drawn of its own source.
const DRAWN = { width: 192, height: 128, fullWidth: 192, fullHeight: 128, native: false };
const UNDRAWN = { width: 0, height: 0, fullWidth: 0, fullHeight: 0, native: false };

// A photo opened in Develop, in the order Develop does it: the source goes back
// to nothing, the photo's edit loads, then the first frame of its source is drawn.
function openInDevelop(dev, photoId, params) {
  dev.setState({ sourceSize: UNDRAWN });
  dev.setState(params ? { photoId, params } : { photoId });
  dev.setState({ sourceSize: { ...DRAWN } });
}

const ATLAS_BYTES = 17 * 17 * 17 * 4 * 4;
const savedFit = (value) => new Uint8Array(new Float32Array(ATLAS_BYTES / 4).fill(value).buffer);

// SafeLight #278: the stage came and went with the open photo's transform, and
// while it was in, every thumbnail and export drawn took the open photo's LUT.
// It now stays registered and the host draws it only for photos that render
// with this transform (the stage's `transform`).
test("the stage stays registered as photos with other transforms open", async (t) => {
  t.after(deactivate);
  const { dev, registerProcessingStage, unregisterProcessingStage } = setup({
    photos: [{ id: "A", fileHandle: fileOf(JPEG) }, { id: "B", fileHandle: fileOf(JPEG) }],
  });
  await settle();
  dev.setState({ photoId: "B", params: { displayTransform: null } });
  dev.setState({ photoId: "A", params: { displayTransform: PIPE_ID } });
  await settle();
  assert.equal(registerProcessingStage.mock.callCount(), 1);
  assert.equal(unregisterProcessingStage.mock.callCount(), 0);
});

// The match is each photo's own: a thumbnail or an export of one photo draws
// its own fit while another is open, and never the open photo's.
test("a photo's frames draw its own match while another photo is open", async (t) => {
  t.after(deactivate);
  const { dev, provide } = setup({
    photos: [{ id: "A", fileHandle: fileOf(JPEG) }, { id: "B", fileHandle: fileOf(JPEG) }, { id: "C" }],
    stored: { "C:lut": savedFit(0.25) },
  });
  await settle();
  dev.setState({ photoId: "B" });
  await settle();
  const a = await provide("A");
  const c = await provide("C");
  assert.ok(a, "A's fit, made while it was open, is drawn for A");
  assert.equal(c.data[0], 0.25, "C draws the fit saved with it");
  assert.notDeepEqual(a.data, c.data);
});

test("a photo with no fit draws without a match, not another photo's", async (t) => {
  t.after(deactivate);
  const { provide } = setup({ photos: [{ id: "A", fileHandle: fileOf(JPEG) }, { id: "B" }] });
  await settle();
  assert.equal(await provide("B"), null);
});

// SafeLight #278 (in-app): a thumbnail drawn while its photo was being fitted
// (picking the transform commits, and the grid preview is drawn at once) drew
// without a match and kept that look. A frame of a photo being fitted waits for
// the fit; the fit's own capture draws the RAW alone.
test("a frame of a photo being fitted waits for the fit, and draws it", async (t) => {
  t.after(deactivate);
  const shot = deferred();
  const { provide, captureFrame } = setup({
    photos: [{ id: "A", fileHandle: fileOf(JPEG) }],
    capture: () => shot.promise,
  });
  await settle();
  let drawn;
  const frame = provide("A").then((tex) => (drawn = tex));
  await settle();
  assert.equal(drawn, undefined, "the frame waits while the fit runs");
  shot.resolve({ width: 192, height: 128, close() {} });
  await frame;
  assert.ok(drawn, "and draws the new fit");
  const bag = captureFrame.mock.calls[0].arguments[1]?.paramBag ?? {};
  const named = bag["com.anthonyreimche.jpg-tone-match.match.uMatchLut"];
  assert.ok(typeof named === "string" && named !== "A", "the fit's capture names no photo's match");
});

test("a frame of a photo whose fit fails draws without a match", async (t) => {
  t.after(deactivate);
  mock.method(console, "warn", () => {});
  t.after(() => console.warn.mock.restore());
  const { provide } = setup({
    photos: [{ id: "A", fileHandle: fileOf(JPEG) }],
    capture: () => Promise.reject(new Error("no frame")),
    stored: { "A:lut": savedFit(0.5) },
  });
  await settle();
  const tex = await provide("A");
  assert.equal(tex?.data[0] ?? null, 0.5, "the saved fit, not a half-made one");
});

test("a fit that finishes after switching to an unmatched photo leaves that photo alone", async (t) => {
  t.after(deactivate);
  const shot = deferred();
  const { dev, putPhotoData, setStageTexture, captureFrame } = setup({
    photos: [{ id: "A", fileHandle: fileOf(JPEG) }, { id: "B", fileHandle: fileOf(JPEG) }],
    capture: () => shot.promise,
  });
  await settle();
  assert.equal(captureFrame.mock.callCount(), 1, "the fit on A reached its capture");

  dev.setState({ photoId: "B", params: { displayTransform: null } });
  const uploadsAtSwitch = setStageTexture.mock.callCount();
  shot.resolve({ width: 192, height: 128, close() {} });
  await settle();

  assert.equal(putPhotoData.mock.callCount(), 0, "A's LUT was saved as B's");
  assert.equal(setStageTexture.mock.callCount(), uploadsAtSwitch, "A's LUT was uploaded after the switch");
});

test("a fit that finishes after switching to another matched photo saves nothing for it", async (t) => {
  t.after(deactivate);
  const shot = deferred();
  const { dev, putPhotoData } = setup({
    photos: [{ id: "A", fileHandle: fileOf(JPEG) }, { id: "B" }],
    capture: () => shot.promise,
  });
  await settle();
  dev.setState({ photoId: "B" });
  shot.resolve({ width: 192, height: 128, close() {} });
  await settle();
  assert.equal(putPhotoData.mock.callCount(), 0);
});

test("a finished fit is saved for its own photo", async (t) => {
  t.after(deactivate);
  const { putPhotoData, notice } = setup({ photos: [{ id: "A", fileHandle: fileOf(JPEG) }] });
  await settle();
  assert.equal(putPhotoData.mock.callCount(), 1);
  assert.equal(putPhotoData.mock.calls[0].arguments[0], "lut");
  assert.equal(notice(), "");
});

// A camera JPG that can't be had covers a file with none (a PNG) and one whose
// JPG can't be read (CR3): the notice says neither more than it knows.
// Real-app test 2026-11-30: the notice sits over Develop's status bar (the
// display transform picker among it), and as a warning it stayed there until
// dismissed, so switching the match off for that photo meant dismissing it first.
test("a photo without a camera JPG it can read says so, in a notice that goes by itself", async (t) => {
  t.after(deactivate);
  const { notice, notify } = setup({ photos: [{ id: "A", fileHandle: fileOf(NOT_JPEG) }] });
  await settle();
  assert.match(notice(), /No camera JPG could be read/);
  assert.equal(notify.mock.calls[0].arguments[0].tone, "info");
});

test("with Keep the notice up, it stays until dismissed", async (t) => {
  t.after(deactivate);
  const { notify } = setup({
    photos: [{ id: "A", fileHandle: fileOf(NOT_JPEG) }],
    settings: { noticeStays: true },
  });
  await settle();
  assert.equal(notify.mock.calls[0].arguments[0].tone, "warning");
});

// Real-app test 2026-11-30: it came back every time the photo was reopened.
test("a photo is told it has nothing to match once a session, not on every open", async (t) => {
  t.after(deactivate);
  const { dev, notify } = setup({ photos: [{ id: "A", fileHandle: fileOf(NOT_JPEG) }, { id: "B", fileHandle: fileOf(JPEG) }] });
  await settle();
  dev.setState({ photoId: "B" });
  await settle();
  dev.setState({ photoId: "A" });
  await settle();
  assert.equal(notify.mock.callCount(), 1);
});

// Real-app test 2026-11-30: with JPG Tone Match the Preferences default, every
// PNG opened raised it.
test("a photo that only follows the Preferences default isn't told", async (t) => {
  t.after(deactivate);
  const { notify } = setup({
    photos: [{ id: "A", fileHandle: fileOf(NOT_JPEG) }],
    params: { displayTransform: null },
    defaultTransform: PIPE_ID,
  });
  await settle();
  assert.equal(notify.mock.callCount(), 0);
});

test("the notice can cover photos that follow the default, or none", async (t) => {
  t.after(deactivate);
  const photos = [{ id: "A", fileHandle: fileOf(NOT_JPEG) }];
  const all = setup({ photos, params: { displayTransform: null }, defaultTransform: PIPE_ID, settings: { noticeFor: "all" } });
  await settle();
  assert.match(all.notice(), /No camera JPG could be read/);
  deactivate();
  const none = setup({ photos, settings: { noticeFor: "off" } });
  await settle();
  assert.equal(none.notify.mock.callCount(), 0);
});

test("how the notice behaves is a preference, defaulting to brief and to photos that pick it", (t) => {
  t.after(deactivate);
  const { registerSettings } = setup({ photos: [] });
  const fields = registerSettings.mock.calls[0].arguments[0].fields;
  const scope = fields.find((f) => f.key === "noticeFor");
  assert.equal(scope.type, "select");
  assert.equal(scope.default, "picked");
  assert.deepEqual(scope.options.map((o) => o.value), ["picked", "all", "off"]);
  const stays = fields.find((f) => f.key === "noticeStays");
  assert.equal(stays.type, "boolean");
  assert.equal(stays.default, false);
});

// Real-app test 2026-11-30: the notice was a pill drawn over the photo, with no
// × and the extension's own type, which didn't follow Larger text.
test("notices are core's notice bar, not a pill over the photo", async (t) => {
  t.after(deactivate);
  const { notify, registerSlot } = setup({ photos: [{ id: "A" }] });
  await settle();
  assert.equal(notify.mock.callCount(), 1);
  const overlays = registerSlot.mock.calls.filter((c) => c.arguments[0].slot === "develop-canvas-overlay");
  assert.equal(overlays.length, 0);
});

// Real-app test 2026-11-30: each open of a photo without a JPG logged a warning
// on top of the notice.
test("a photo without a camera JPG logs nothing", async (t) => {
  t.after(deactivate);
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());
  setup({ photos: [{ id: "A", fileHandle: fileOf(NOT_JPEG) }] });
  await settle();
  assert.equal(warn.mock.callCount(), 0);
});

// Real-app test 2026-11-30 (DSC01318.ARW): a stray FF D8 FF near the start of the
// file, with no frame header, ran over the real 1616x1080 preview in the
// extension's own copy of the scan, so the photo was said to have no JPG. Core's
// embedded preview (api.catalog.embeddedPreview) checks for the frame header.
test("the camera JPG is the one core finds in the file", async (t) => {
  t.after(deactivate);
  const stray = [0xff, 0xd8, 0xff, 0xfe, 0x00, 0x02, 1, 2, 3];
  const preview = [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 8, 0x04, 0x38, 0x06, 0x50, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9];
  const arw = new Uint8Array([...stray, ...preview, 7, 7, 0xff, 0xd9]);
  const camera = new Blob([new Uint8Array(preview)], { type: "image/jpeg" });
  const decoded = [];
  const real = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async (src, opts) => { decoded.push(src); return real(src, opts); };
  t.after(() => { globalThis.createImageBitmap = real; });
  const { putPhotoData, embeddedPreview, notice } = setup({
    photos: [{ id: "A", fileHandle: fileOf(arw) }],
    previews: { A: camera },
  });
  await settle();
  assert.equal(embeddedPreview.mock.calls[0]?.arguments[0], "A");
  assert.ok(decoded.includes(camera), "the fit decodes core's preview");
  assert.equal(putPhotoData.mock.callCount(), 1);
  assert.equal(notice(), "");
});

// Real-app test 2026-11-30 (NEF): on the first pick, the photo's grid thumbnail
// kept the unmatched look. Safelight asks for the photo's match as the pick
// lands, inside the same store change and ahead of the extension's own
// listener; that ask found no fit yet and answered "none", and the thumbnail
// drawn on the commit took that answer.
test("the match asked for as the transform is picked waits for the fit", async (t) => {
  t.after(deactivate);
  let asked;
  const { dev } = setup({
    photos: [{ id: "A", fileHandle: fileOf(JPEG) }],
    params: { displayTransform: null },
    beforeActivate: ({ dev: store, provide }) => {
      store.subscribe(() => {
        if (!asked && store.getState().params.displayTransform === PIPE_ID) asked = provide("A");
      });
    },
  });
  dev.setState({ params: { displayTransform: PIPE_ID } });
  const tex = await asked;
  assert.ok(tex, "the first ask draws the new fit, not none");
});

test("the intensity setting is described, not explained how to use", (t) => {
  t.after(deactivate);
  const { registerSettings } = setup({ photos: [] });
  const field = registerSettings.mock.calls[0].arguments[0].fields.find((f) => f.key === "intensity");
  assert.equal(field.label, "Match intensity");
  assert.doesNotMatch(field.hint, /Preferences|menu|Turn it on/);
});

test("a photo whose original can't be read says so", async (t) => {
  t.after(deactivate);
  const { notice } = setup({ photos: [{ id: "A" }] });
  await settle();
  assert.match(notice(), /original file/);
});

test("a fit that fails says so, and the notice leaves with the photo", async (t) => {
  t.after(deactivate);
  mock.method(console, "warn", () => {});
  t.after(() => console.warn.mock.restore());
  const { dev, notice } = setup({
    photos: [{ id: "A", fileHandle: fileOf(JPEG) }, { id: "B" }],
    capture: () => Promise.reject(new Error("no frame")),
  });
  await settle();
  assert.match(notice(), /couldn't be matched/);
  dev.setState({ photoId: "B", params: { displayTransform: null } });
  assert.equal(notice(), "");
});

// Real-app test 2026-11-30, round 3 (current core, 130 extensions): the first
// pick of the ARW raised "JPG Tone Match took too long to make what this photo
// needs." The fit's capture waited behind long program builds, and the frame
// asking for the match waited on the fit past core's 30 s limit. Such a frame
// draws without the match before that, and asks again once the fit lands.
test("a frame doesn't wait on a slow fit past Safelight's limit, and draws the match once it lands", async (t) => {
  t.after(deactivate);
  const shot = deferred();
  const { provide, dropStageTextureVariants } = setup({
    photos: [{ id: "A", fileHandle: fileOf(JPEG) }],
    capture: () => shot.promise,
  });
  await settle();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let drawn;
  const frame = provide("A").then((tex) => (drawn = tex));
  await settle();
  t.mock.timers.tick(29_000);
  await settle();
  assert.equal(drawn, null, "the frame draws without the match before core gives up on it");
  await frame;
  t.mock.timers.reset();
  shot.resolve({ width: 192, height: 128, close() {} });
  await settle();
  const asked = dropStageTextureVariants.mock.calls.filter((c) => c.arguments[2] === "A");
  assert.ok(asked.length > 0, "frames of the photo ask again once the fit lands");
  assert.ok(await provide("A"), "and draw it");
});

// Real-app test 2026-11-30, round 3 (read from the code): a photo that already
// followed a Preferences default of JPG Tone Match, then picked it for itself,
// was told it had nothing to match only once it was reopened.
test("picking it for a photo that already follows it as the default tells that photo at once", async (t) => {
  t.after(deactivate);
  const { dev, notify, notice } = setup({
    photos: [{ id: "A", fileHandle: fileOf(NOT_JPEG) }],
    params: { displayTransform: null },
    defaultTransform: PIPE_ID,
  });
  await settle();
  assert.equal(notify.mock.callCount(), 0);
  dev.setState({ params: { displayTransform: PIPE_ID } });
  await settle();
  assert.match(notice(), /No camera JPG could be read/);
});

test("picking it for a photo that follows it as the default keeps the fit running", async (t) => {
  t.after(deactivate);
  const shot = deferred();
  const { dev, putPhotoData } = setup({
    photos: [{ id: "A", fileHandle: fileOf(JPEG) }],
    params: { displayTransform: null },
    defaultTransform: PIPE_ID,
    capture: () => shot.promise,
  });
  await settle();
  dev.setState({ params: { displayTransform: PIPE_ID } });
  shot.resolve({ width: 192, height: 128, close() {} });
  await settle();
  assert.equal(putPhotoData.mock.callCount(), 1);
});

// Real-app test 2026-11-30, round 4 (current core): with JPG Tone Match the
// Preferences default, colour-chart.png was opened in Develop, then Library,
// then _DSC3615.NEF for the first time. The NEF's fit drew the chart as its
// "before": captureFrame draws whatever source Develop holds, and while the
// NEF loaded that was still the chart's. The bad fit was saved and reused.
// The capture now waits for a frame of the photo's own source.
test("a newly opened photo's fit waits for a frame of its own source", async (t) => {
  t.after(deactivate);
  let bound = "A";
  const { dev, captureFrame, putPhotoData } = setup({
    photos: [{ id: "A", fileHandle: fileOf(NOT_JPEG) }, { id: "B", fileHandle: fileOf(JPEG) }],
    params: { displayTransform: null },
    defaultTransform: PIPE_ID,
    capture: () => Promise.resolve({ width: 192, height: 128, source: bound, close() {} }),
  });
  await settle();
  dev.setState({ sourceSize: UNDRAWN });
  dev.setState({ photoId: "B" });
  await settle();
  assert.equal(captureFrame.mock.callCount(), 0, "B's fit drew A's source while B loaded");
  assert.equal(putPhotoData.mock.callCount(), 0);
  bound = "B";
  dev.setState({ sourceSize: { ...DRAWN } });
  await settle();
  assert.equal(captureFrame.mock.callCount(), 1);
  assert.equal(await captureFrame.mock.calls[0].result.then((c) => c.source), "B");
  assert.equal(putPhotoData.mock.callCount(), 1, "B's fit is made once its source is drawn");
});

// Develop's size of the source only says which photo it is once it has gone
// back to nothing: a photo whose edit loads before Develop starts its source
// sees the last photo's size until then.
test("the last photo's source size doesn't pass for the new photo's", async (t) => {
  t.after(deactivate);
  const { dev, captureFrame } = setup({
    photos: [{ id: "A", fileHandle: fileOf(NOT_JPEG) }, { id: "B", fileHandle: fileOf(JPEG) }],
    params: { displayTransform: null },
    defaultTransform: PIPE_ID,
  });
  await settle();
  dev.setState({ photoId: "B" });
  await settle();
  assert.equal(captureFrame.mock.callCount(), 0, "A's frame size was taken for B's");
  dev.setState({ sourceSize: UNDRAWN });
  dev.setState({ sourceSize: { ...DRAWN } });
  await settle();
  assert.equal(captureFrame.mock.callCount(), 1);
});

test("a fit waiting for its photo's source gives up when another photo opens", async (t) => {
  t.after(deactivate);
  const { dev, captureFrame, putPhotoData } = setup({
    photos: [{ id: "A", fileHandle: fileOf(NOT_JPEG) }, { id: "B", fileHandle: fileOf(JPEG) }, { id: "C" }],
    params: { displayTransform: null },
    defaultTransform: PIPE_ID,
  });
  await settle();
  dev.setState({ sourceSize: UNDRAWN });
  dev.setState({ photoId: "B" });
  await settle();
  openInDevelop(dev, "C", { displayTransform: "default" });
  await settle();
  assert.equal(captureFrame.mock.callCount(), 0);
  assert.equal(putPhotoData.mock.callCount(), 0);
});

test("the match picked for the photo Develop already shows is fitted at once", async (t) => {
  t.after(deactivate);
  const { dev, captureFrame } = setup({
    photos: [{ id: "A", fileHandle: fileOf(JPEG) }],
    params: { displayTransform: null },
  });
  await settle();
  dev.setState({ params: { displayTransform: PIPE_ID } });
  await settle();
  assert.equal(captureFrame.mock.callCount(), 1);
});
