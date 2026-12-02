// Real-app test 2026-11-30, round 3 (DSC01318.ARW): the match still lifted the
// penguin's dark back about 15 levels above Built-in (34 became 49) where the
// camera JPG is darker still. The camera corrects the fisheye's distortion in
// its JPG, so away from the centre a pixel of the RAW render and the JPG pixel
// at the same place show different things, several pixels apart at the fit's
// size. A small dark subject (a penguin's back, a rock) then pairs with the
// brighter scene around it in the JPG, and the shadows were fitted to that.
// Run: node --test "test/*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { fitAtlas } from "../index.js";

const N = 17;
const ATLAS_W = N * N;
const W = 192;
const H = 128;
const CX = (W - 1) / 2;
const CY = (H - 1) / 2;
const HALF_DIAGONAL = Math.hypot(W / 2, H / 2);

// The camera's look: a little deeper in the shadows, the same on each channel.
const look = (c) => c.map((v) => Math.min(1, 1.04 * Math.pow(v, 1.08)));

let seed = 11;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
// A shore of stones a few pixels across, from near-black to mid-grey: at the
// fit's size, finer than the framing's shift away from the centre.
const CELL = 3;
const STONES = Array.from({ length: Math.ceil(W / CELL) + 2 }, () =>
  Array.from({ length: Math.ceil(H / CELL) + 2 }, () => 0.06 + 0.36 * rand()));

function stone(u, v) {
  const gu = Math.min(Math.max(u / CELL, 0), STONES.length - 2);
  const gv = Math.min(Math.max(v / CELL, 0), STONES[0].length - 2);
  const i = Math.floor(gu), j = Math.floor(gv), fu = gu - i, fv = gv - j;
  return (STONES[i][j] * (1 - fu) + STONES[i + 1][j] * fu) * (1 - fv) + (STONES[i][j + 1] * (1 - fu) + STONES[i + 1][j + 1] * fu) * fv;
}

// The scene as the corrected JPG frames it: sky, grey mountains, a stony shore.
function scene(u, v) {
  const t = v / H;
  if (t < 0.3) return [0.78 + 0.1 * t, 0.8 + 0.1 * t, 0.83 + 0.05 * t];
  if (t < 0.45) {
    const ridge = 0.06 * Math.sin(u * 0.13) + 0.03 * Math.sin(u * 0.41);
    return [0.5 + ridge, 0.52 + ridge, 0.55 + ridge];
  }
  const s = stone(u, v);
  return [s, s * 0.96, s * 0.9];
}

// Where a pixel of the RAW render sees the scene: the fisheye squeezes the
// frame's edges, so it sees further out the further from the centre it is.
function seen(x, y) {
  const dx = (x - CX) / HALF_DIAGONAL, dy = (y - CY) / HALF_DIAGONAL;
  const r2 = dx * dx + dy * dy;
  const f = 0.93 * (1 + 0.3 * r2 + 0.05 * r2 * r2);
  return [CX + dx * f * HALF_DIAGONAL, CY + dy * f * HALF_DIAGONAL];
}

// The fisheye's image circle: the RAW render falls to near-black in the corners.
function vignette(x, y) {
  const r = Math.hypot(x - CX, y - CY) / HALF_DIAGONAL;
  const k = Math.min(1, Math.max(0, (0.92 - r) / 0.12));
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

const raw = image((x, y) => scene(...seen(x, y)).map((v) => Math.max(2 / 255, v * vignette(x, y))));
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

const grey = (v) => [v, v * 0.96, v * 0.9];

test("dark stones take the camera's shadows, not the brighter stones beside them", () => {
  for (const v of [0.1, 0.13, 0.16]) {
    const got = lookup(fit, grey(v));
    const want = look(grey(v));
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(got[c] - want[c]) <= 6 / 255, `${to255(grey(v))} came out ${to255(got)}, the camera gives ${to255(want)}`);
    }
  }
});

test("mid-grey stones keep the camera's tone, not pulled toward the average", () => {
  for (const v of [0.3, 0.38]) {
    const got = lookup(fit, grey(v));
    const want = look(grey(v));
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(got[c] - want[c]) <= 6 / 255, `${to255(grey(v))} came out ${to255(got)}, the camera gives ${to255(want)}`);
    }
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

test("mountains and sky still take the camera's look", () => {
  for (const colour of [[0.5, 0.52, 0.55], [0.8, 0.82, 0.84]]) {
    const got = lookup(fit, colour);
    const want = look(colour);
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(got[c] - want[c]) <= 0.03, `${colour} channel ${c} came out ${got[c].toFixed(3)}, the camera gives ${want[c].toFixed(3)}`);
    }
  }
});
