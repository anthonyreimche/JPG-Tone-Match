// The fit against a camera JPG framed a little differently from the RAW render
// (in-camera lens correction): pixels paired by position meet across every hard
// edge, a bright cloud in the RAW against blue sky in the JPG and back. The fit
// must still give the camera's curve and never turn a brighter input darker.
// Run: node --test "test/*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { fitAtlas } from "../index.js";

const N = 17;
const ATLAS_W = N * N;
const W = 192;
const H = 128;

// A camera-like look: a brightening curve, the same on each channel.
const look = (c) => c.map((v) => 1 - Math.pow(1 - v, 1.4));

let seed = 3;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const CLOUDS = Array.from({ length: 28 }, () => [rand() * W, rand() * H, 5 + rand() * 9, 4 + rand() * 6]);

// Blue sky with hard-edged white clouds shaded towards their centres.
function scene(x, y) {
  const t = y / H;
  let c = [0.3 + 0.15 * t, 0.45 + 0.12 * t, 0.78 + 0.06 * t];
  for (const [cx, cy, rx, ry] of CLOUDS) {
    const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
    if (d < 1) {
      const v = 0.8 + 0.12 * (1 - d);
      c = [v, v, v];
    }
  }
  return c;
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

// The JPG's framing: barrel distortion corrected in camera moves each point
// outward with the square of its distance from the centre, about 4 px at the
// corners of a 192 px frame.
function corrected(x, y) {
  const cx = W / 2, cy = H / 2;
  const r2 = ((x - cx) ** 2 + (y - cy) ** 2) / (cx * cx + cy * cy);
  const k = 1 - 0.035 * r2;
  return [cx + (x - cx) * k, cy + (y - cy) * k];
}

const before = image(scene);
const after = image((x, y) => look(scene(...corrected(x, y))));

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

const fit = fitAtlas(before, after);

test("a brighter input never comes out darker, on any channel", () => {
  for (let b = 0; b < N; b++) {
    for (let g = 0; g < N; g++) {
      for (let r = 0; r < N; r++) {
        const here = node(fit, r, g, b);
        const along = [r < N - 1 && node(fit, r + 1, g, b)[0], g < N - 1 && node(fit, r, g + 1, b)[1], b < N - 1 && node(fit, r, g, b + 1)[2]];
        for (let c = 0; c < 3; c++) {
          if (along[c] === false) continue;
          assert.ok(along[c] >= here[c] - 1e-6, `channel ${c} falls from ${here[c].toFixed(4)} to ${along[c].toFixed(4)} past node ${[r, g, b]}`);
        }
      }
    }
  }
});

test("white clouds stay neutral, with no blue cast from the sky beside them", () => {
  for (const v of [0.82, 0.84, 0.86, 0.9]) {
    const got = lookup(fit, [v, v, v]);
    const spread = Math.max(...got) - Math.min(...got);
    assert.ok(spread <= 0.01, `grey ${v} came out ${got.map((c) => c.toFixed(3))}`);
  }
});

test("clouds and sky take the camera's curve despite the framing", () => {
  for (const colour of [[0.86, 0.86, 0.86], [0.9, 0.9, 0.9], [0.82, 0.82, 0.82], [0.84, 0.84, 0.84], [0.36, 0.5, 0.8], [0.42, 0.55, 0.82]]) {
    const got = lookup(fit, colour);
    const want = look(colour);
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(got[c] - want[c]) <= 0.03, `${colour} channel ${c} came out ${got[c].toFixed(3)}, the camera gives ${want[c].toFixed(3)}`);
    }
  }
});

test("an aligned pair fits the curve too", () => {
  const aligned = fitAtlas(before, image((x, y) => look(scene(x, y))));
  for (const colour of [[0.86, 0.86, 0.86], [0.36, 0.5, 0.8]]) {
    const got = lookup(aligned, colour);
    const want = look(colour);
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(got[c] - want[c]) <= 0.03, `${colour} channel ${c}: ${got[c]} vs ${want[c]}`);
  }
});
