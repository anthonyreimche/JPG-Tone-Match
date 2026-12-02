// Real-app test 2026-11-30 (DSC01318.ARW): the camera JPG is corrected in camera
// for distortion and vignetting, so its corners show bright sky where the RAW
// render's fisheye corners are near-black. Paired by position, that near-black
// was taught to come out dark grey, and the lift reached the penguin's dark
// back (33 became 56 where the JPG has 29). No camera curve turns near-black
// into sky: those pairs must not set the shadow end.
// Run: node --test "test/*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { fitAtlas } from "../index.js";

const N = 17;
const ATLAS_W = N * N;
const W = 192;
const H = 128;

// The camera's look: a little deeper in the shadows, the same on each channel.
const look = (c) => c.map((v) => Math.min(1, 1.04 * Math.pow(v, 1.08)));

const BACK = [33 / 255, 31 / 255, 28 / 255];

// Sky over ground, with a dark-backed bird in the middle of the frame.
function scene(x, y) {
  const t = y / H;
  if (((x - 96) / 22) ** 2 + ((y - 70) / 30) ** 2 < 1) {
    const shade = 0.012 * Math.sin(x * 0.7) * Math.cos(y * 0.5);
    return BACK.map((v) => v + shade);
  }
  if (t < 0.55) return [0.48 + 0.2 * t, 0.62 + 0.15 * t, 0.86 - 0.05 * t];
  const grain = 0.04 * Math.sin(x * 0.31 + y * 0.17);
  return [0.42 + grain + 0.1 * (t - 0.55), 0.38 + grain, 0.27 + grain * 0.5];
}

// The RAW render's fisheye corners: the frame falls to near-black past about
// three quarters of the way out.
function vignette(x, y) {
  const r = Math.hypot((x - W / 2) / (W / 2), (y - H / 2) / (H / 2)) / Math.SQRT2;
  const k = Math.min(1, Math.max(0, (0.9 - r) / 0.16));
  return k * k;
}

function image(pixel) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const c = pixel(x, y);
      const o = (y * W + x) * 4;
      data[o] = Math.round(c[0] * 255);
      data[o + 1] = Math.round(c[1] * 255);
      data[o + 2] = Math.round(c[2] * 255);
      data[o + 3] = 255;
    }
  }
  return { width: W, height: H, data };
}

const raw = image((x, y) => scene(x, y).map((v) => Math.max(2 / 255, v * vignette(x, y))));
const jpg = image((x, y) => look(scene(x, y)));

function node(atlas, r, g, b) {
  const o = (g * ATLAS_W + b * N + r) * 4;
  return [atlas[o], atlas[o + 1], atlas[o + 2]];
}

function lookup(atlas, rgb) {
  const p = rgb.map((v) => Math.min(Math.max(v, 0), 1) * (N - 1));
  const i0 = p.map(Math.floor);
  const f = p.map((v, k) => v - i0[k]);
  const i1 = i0.map((v) => Math.min(v + 1, N - 1));
  const out = [0, 0, 0];
  for (let kb = 0; kb < 2; kb++) {
    for (let kg = 0; kg < 2; kg++) {
      for (let kr = 0; kr < 2; kr++) {
        const w = (kr ? f[0] : 1 - f[0]) * (kg ? f[1] : 1 - f[1]) * (kb ? f[2] : 1 - f[2]);
        const c = node(atlas, kr ? i1[0] : i0[0], kg ? i1[1] : i0[1], kb ? i1[2] : i0[2]);
        for (let k = 0; k < 3; k++) out[k] += w * c[k];
      }
    }
  }
  return out;
}

const fit = fitAtlas(raw, jpg);
const to255 = (c) => c.map((v) => Math.round(v * 255));

test("the dark subject takes the camera's shadows, not the corners' sky", () => {
  const got = lookup(fit, BACK);
  const want = look(BACK);
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(got[c] - want[c]) <= 6 / 255, `the back came out ${to255(got)}, the camera gives ${to255(want)}`);
  }
});

test("near-black stays near-black", () => {
  for (const v of [6, 10, 16]) {
    const got = lookup(fit, [v / 255, v / 255, v / 255]);
    for (let c = 0; c < 3; c++) {
      assert.ok(got[c] <= (v + 8) / 255, `${v} came out ${to255(got)}`);
    }
  }
});

test("the rest of the frame still takes the camera's look", () => {
  for (const colour of [[0.55, 0.67, 0.84], [0.42, 0.38, 0.27]]) {
    const got = lookup(fit, colour);
    const want = look(colour);
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(got[c] - want[c]) <= 0.03, `${colour} channel ${c} came out ${got[c].toFixed(3)}, the camera gives ${want[c].toFixed(3)}`);
    }
  }
});
