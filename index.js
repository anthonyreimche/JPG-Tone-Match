// JPG Tone Match — a Safelight extension by Anthony Reimche.
//
// The libraw RAW decode is colorimetrically close to the camera but lacks the
// manufacturer's "look" (the camera-specific tone curve + hue-dependent
// rendering) that the embedded JPG preview applies. This
// extension auto-derives that look per photo: it compares the photo's own
// embedded camera JPG to the live RAW render and fits a 3D colour LUT that maps
// one to the other.
//
// It is exposed as a **Display transform**, picked per photo from Develop's
// bottom-bar dropdown — or set as the fallback under Preferences ▸ Rendering ▸
// Default display transform, followed by photos without their own pick — not a
// develop panel. Selecting it for a photo enables the match for that photo; the
// only setting is the match intensity. Implementation note: a display-transform
// pipeline can't carry a per-photo texture, so the actual lookup runs in a GPU
// processing stage that belongs to the transform (its `transform`): Safelight
// draws it only for photos that render with this transform, in the live view,
// thumbnails and exports alike. Its LUT is a per-photo texture: each frame
// draws its own photo's fit, made on demand from the fit saved with the photo,
// and a photo not fitted yet draws without a match, never another photo's.

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const EXT_ID = "com.anthonyreimche.jpg-tone-match";
const PIPE_ID = EXT_ID + ".transform"; // the selectable Display transform
const STAGE_ID = EXT_ID + ".match"; // the GPU LUT stage (gated on selection)
const LUT_DATA_KEY = "lut"; // per-photo sidecar blob key (namespaced by the host)

const N = 17; // 3D LUT edge resolution (17^3 nodes)
const ATLAS_W = N * N; // tiled-along-blue atlas: 289 x 17
const ATLAS_H = N;
const ATLAS_FLOATS = ATLAS_W * ATLAS_H * 4;
const ATLAS_BYTES = ATLAS_FLOATS * 4; // Float32

// The variant the fit's capture names: no photo's, so it draws without a match.
const FIT_VARIANT = "fitting";
const FIT_MAX_EDGE = 192; // downsample both images to this max edge before fitting
const FIT_LAMBDA = 2.0; // identity-prior strength (nodes with < ~2 samples lean identity)
const FIT_CLIP_LO = 0.012; // reject near-clipped input pixels (ambiguous mapping)
const FIT_CLIP_HI = 0.988;
const FIT_RESIDUAL_FLOOR = 0.02; // the smallest residual taken for a mismatched pair
const FIT_RESIDUAL_SPREAD = 3; // a residual this many medians out halves a sample's weight
const FIT_GATE_FLOOR = 0.1; // pairs this close to the frame's tone curve, in luma, keep full weight
const FIT_GATE_SPREAD = 6; // ...or this many robust deviations, when the curve fits loosely
const FIT_GATE_ITERATIONS = 8;
// Lining the JPG up with the render: per level, the step in scale, in the
// radial term and in shift (pixels), each level finer than the last.
const ALIGN_LEVELS = [[0.04, 0.08, 2], [0.02, 0.04, 1], [0.01, 0.02, 0.5], [0.005, 0.01, 0.25]];
const ALIGN_MAX_MOVES = 12; // steps taken per level at most
const ALIGN_SCALE = [0.7, 1.4];
const ALIGN_RADIAL = [-0.3, 0.8]; // below -1/3 the warp folds back on itself before the corners
const ALIGN_SHIFT = 0.125; // of the frame's width or height
const ALIGN_MIN_OVERLAP = 0.5; // a warp must keep this much of the render inside the JPG
const ALIGN_STEP = 2; // the search judges every other pixel along each axis

// How long a frame waits on a fit still running: under the 30 s Safelight
// gives a stage texture before it warns.
const PROVIDE_WAIT_MS = 20_000;

// ---------------------------------------------------------------------------
// GPU stage: a display-referred 3D-LUT lookup. `c` at the effects phase is
// sRGB display-encoded — the space the camera JPG lives in — so the LUT maps
// sRGB -> sRGB directly. The stage declares the display's own space, so the
// host adds no clip of its own. The LUT only covers [0,1]: a value beyond it
// takes the edge's output plus its own excess, so over- and under-range colour
// keeps its range, continuous and still increasing across 0 and 1. Photos on
// process version 1 keep the lookup they were edited with, clipped at both
// ends, for values an earlier stage leaves outside [0, 1].
// Manual trilinear interpolation (nearest fetches) avoids tiled-atlas
// seams. The textureSize guard makes the stage a true pass-through whenever no
// LUT is bound (a photo with no fit yet, or one being fitted).
// ---------------------------------------------------------------------------

export const STAGE = {
  id: STAGE_ID,
  name: "JPG Tone Match",
  transform: PIPE_ID,
  phase: "effects",
  priority: 40, // before vignette (50) / grain (60): the camera look sits under creative effects
  space: { encoding: "perceptual" },
  glsl: "c = jtmSample(uMatchLut, c);",
  helpers: [
    "vec3 jtmFetch(sampler2D lut, float ri, float gi, float bi) {",
    "  float n = 17.0;",
    "  float x = (bi * n + ri + 0.5) / (n * n);",
    "  float y = (gi + 0.5) / n;",
    "  return texture(lut, vec2(x, y)).rgb;",
    "}",
    "vec3 jtmSample(sampler2D lut, vec3 rgb) {",
    "  if (textureSize(lut, 0).x < 4) return rgb;", // no LUT bound -> pass through
    "  float n = 17.0;",
    "  vec3 s = clamp(rgb, 0.0, 1.0);",
    "  vec3 p = s * (n - 1.0);",
    "  vec3 i0 = floor(p);",
    "  vec3 f = p - i0;",
    "  vec3 i1 = min(i0 + 1.0, n - 1.0);",
    "  vec3 c000 = jtmFetch(lut, i0.x, i0.y, i0.z);",
    "  vec3 c100 = jtmFetch(lut, i1.x, i0.y, i0.z);",
    "  vec3 c010 = jtmFetch(lut, i0.x, i1.y, i0.z);",
    "  vec3 c110 = jtmFetch(lut, i1.x, i1.y, i0.z);",
    "  vec3 c001 = jtmFetch(lut, i0.x, i0.y, i1.z);",
    "  vec3 c101 = jtmFetch(lut, i1.x, i0.y, i1.z);",
    "  vec3 c011 = jtmFetch(lut, i0.x, i1.y, i1.z);",
    "  vec3 c111 = jtmFetch(lut, i1.x, i1.y, i1.z);",
    "  vec3 c00 = mix(c000, c100, f.x);",
    "  vec3 c10 = mix(c010, c110, f.x);",
    "  vec3 c01 = mix(c001, c101, f.x);",
    "  vec3 c11 = mix(c011, c111, f.x);",
    "  vec3 c0 = mix(c00, c10, f.y);",
    "  vec3 c1 = mix(c01, c11, f.y);",
    "#if SL_PROCESS_VERSION >= 2",
    "  return mix(c0, c1, f.z) + (rgb - s);",
    "#else",
    "  return mix(c0, c1, f.z);",
    "#endif",
    "}",
  ].join("\n"),
  uniforms: [],
  textures: [
    { key: "uMatchLut", kind: "lut", width: ATLAS_W, height: ATLAS_H, format: "rgba16f", perPhoto: true },
  ],
};

// ---------------------------------------------------------------------------
// 3D LUT construction
// ---------------------------------------------------------------------------

function nodeIndex(r, g, b) {
  return (b * N + g) * N + r;
}

// Identity LUT atlas (output == input): the stage is a no-op. Used as the
// "before"-capture texture, the intensity=0 endpoint, and the no-JPG fallback.
function identityAtlas() {
  const data = new Float32Array(ATLAS_FLOATS);
  const n1 = N - 1;
  for (let b = 0; b < N; b++) {
    for (let g = 0; g < N; g++) {
      for (let r = 0; r < N; r++) {
        const x = b * N + r;
        const o = (g * ATLAS_W + x) * 4;
        data[o] = r / n1;
        data[o + 1] = g / n1;
        data[o + 2] = b / n1;
        data[o + 3] = 1;
      }
    }
  }
  return data;
}

// Light smoothing: blend each node 25% toward its 6-neighbour average. Tames
// single-image fit speckle without erasing genuine hue twists.
function smoothNodes(lut) {
  const out = new Float32Array(lut.length);
  for (let b = 0; b < N; b++) {
    for (let g = 0; g < N; g++) {
      for (let r = 0; r < N; r++) {
        const i = nodeIndex(r, g, b);
        const nb = [
          r > 0 ? nodeIndex(r - 1, g, b) : -1,
          r < N - 1 ? nodeIndex(r + 1, g, b) : -1,
          g > 0 ? nodeIndex(r, g - 1, b) : -1,
          g < N - 1 ? nodeIndex(r, g + 1, b) : -1,
          b > 0 ? nodeIndex(r, g, b - 1) : -1,
          b < N - 1 ? nodeIndex(r, g, b + 1) : -1,
        ];
        for (let c = 0; c < 3; c++) {
          let acc = lut[i * 3 + c] * 2;
          let wn = 2;
          for (let k = 0; k < 6; k++) {
            if (nb[k] < 0) continue;
            acc += lut[nb[k] * 3 + c];
            wn++;
          }
          const avg = acc / wn;
          out[i * 3 + c] = lut[i * 3 + c] * 0.75 + avg * 0.25;
        }
      }
    }
  }
  return out;
}

// The pixels a fit learns from: each one's RAW colour (`input`) and the JPG's
// colour at the same position (`target`). Near-clipped RAW colours map
// ambiguously and are left out, as are pixels the JPG doesn't reach
// (transparent once it is lined up with the render).
function fitSamples(before, after) {
  const px = Math.min(before.width * before.height, after.width * after.height);
  const input = new Float32Array(px * 3);
  const target = new Float32Array(px * 3);
  const bd = before.data;
  const ad = after.data;
  let n = 0;
  for (let i = 0; i < px; i++) {
    const o = i * 4;
    const br = bd[o] / 255, bg = bd[o + 1] / 255, bb = bd[o + 2] / 255;
    if (br <= FIT_CLIP_LO || bg <= FIT_CLIP_LO || bb <= FIT_CLIP_LO ||
        br >= FIT_CLIP_HI || bg >= FIT_CLIP_HI || bb >= FIT_CLIP_HI) continue;
    if (ad[o + 3] === 0) continue;
    input[n * 3] = br;
    input[n * 3 + 1] = bg;
    input[n * 3 + 2] = bb;
    target[n * 3] = ad[o] / 255;
    target[n * 3 + 1] = ad[o + 1] / 255;
    target[n * 3 + 2] = ad[o + 2] / 255;
    n++;
  }
  return { n, input, target };
}

// Each sample trilinearly splatted into the grid at its input colour, under an
// identity prior that leaves the nodes few samples reach close to identity, so
// colours absent from the image pass through untouched. Every sample weighs 1
// without `weight`.
function solveNodes(samples, weight) {
  const nodes = N * N * N;
  const sum = new Float32Array(nodes * 3);
  const wsum = new Float32Array(nodes);
  const n1 = N - 1;
  const { input, target } = samples;
  for (let i = 0; i < samples.n; i++) {
    const ws = weight ? weight[i] : 1;
    if (ws <= 0) continue;
    const fr = input[i * 3] * n1, fg = input[i * 3 + 1] * n1, fb = input[i * 3 + 2] * n1;
    const r0 = Math.floor(fr), g0 = Math.floor(fg), b0 = Math.floor(fb);
    const dr = fr - r0, dg = fg - g0, db = fb - b0;
    for (let kb = 0; kb < 2; kb++) {
      const bi = Math.min(b0 + kb, n1);
      const wb = kb ? db : 1 - db;
      for (let kg = 0; kg < 2; kg++) {
        const gi = Math.min(g0 + kg, n1);
        const wg = kg ? dg : 1 - dg;
        for (let kr = 0; kr < 2; kr++) {
          const ri = Math.min(r0 + kr, n1);
          const w = (kr ? dr : 1 - dr) * wg * wb * ws;
          if (w <= 0) continue;
          const idx = nodeIndex(ri, gi, bi);
          sum[idx * 3] += target[i * 3] * w;
          sum[idx * 3 + 1] += target[i * 3 + 1] * w;
          sum[idx * 3 + 2] += target[i * 3 + 2] * w;
          wsum[idx] += w;
        }
      }
    }
  }
  const lut = new Float32Array(nodes * 3);
  for (let b = 0; b < N; b++) {
    for (let g = 0; g < N; g++) {
      for (let r = 0; r < N; r++) {
        const idx = nodeIndex(r, g, b);
        const denom = wsum[idx] + FIT_LAMBDA;
        lut[idx * 3] = (sum[idx * 3] + FIT_LAMBDA * (r / n1)) / denom;
        lut[idx * 3 + 1] = (sum[idx * 3 + 1] + FIT_LAMBDA * (g / n1)) / denom;
        lut[idx * 3 + 2] = (sum[idx * 3 + 2] + FIT_LAMBDA * (b / n1)) / denom;
      }
    }
  }
  return lut;
}

function lookupNodes(lut, r, g, b, out) {
  const n1 = N - 1;
  const fr = r * n1, fg = g * n1, fb = b * n1;
  const r0 = Math.min(Math.floor(fr), n1 - 1), g0 = Math.min(Math.floor(fg), n1 - 1), b0 = Math.min(Math.floor(fb), n1 - 1);
  const dr = fr - r0, dg = fg - g0, db = fb - b0;
  out[0] = out[1] = out[2] = 0;
  for (let kb = 0; kb < 2; kb++) {
    for (let kg = 0; kg < 2; kg++) {
      for (let kr = 0; kr < 2; kr++) {
        const w = (kr ? dr : 1 - dr) * (kg ? dg : 1 - dg) * (kb ? db : 1 - db);
        const idx = nodeIndex(r0 + kr, g0 + kg, b0 + kb) * 3;
        out[0] += lut[idx] * w;
        out[1] += lut[idx + 1] * w;
        out[2] += lut[idx + 2] * w;
      }
    }
  }
}

// A camera JPG is often framed a little differently from the RAW render
// (in-camera lens correction moves its corners a few pixels), so pixels beside
// a hard edge pair one side of it with the other. Samples the first fit can't
// explain weigh less in the second: a Cauchy weight on
// the residual, scaled by the residuals' median so a strong look isn't taken
// for misalignment.
function robustWeights(samples, lut) {
  const res = new Float32Array(samples.n);
  const p = new Float32Array(3);
  for (let i = 0; i < samples.n; i++) {
    lookupNodes(lut, samples.input[i * 3], samples.input[i * 3 + 1], samples.input[i * 3 + 2], p);
    res[i] = Math.max(
      Math.abs(p[0] - samples.target[i * 3]),
      Math.abs(p[1] - samples.target[i * 3 + 1]),
      Math.abs(p[2] - samples.target[i * 3 + 2]),
    );
  }
  const median = samples.n > 0 ? res.slice().sort()[samples.n >> 1] : 0;
  const scale = Math.max(FIT_RESIDUAL_FLOOR, FIT_RESIDUAL_SPREAD * median);
  const weight = new Float32Array(samples.n);
  for (let i = 0; i < samples.n; i++) {
    const q = res[i] / scale;
    weight[i] = 1 / (1 + q * q);
  }
  return weight;
}

function lumaOf(rgb, i) {
  return 0.2126 * rgb[i * 3] + 0.7152 * rgb[i * 3 + 1] + 0.0722 * rgb[i * 3 + 2];
}

// Least squares for the cubic through (x, y) under weights w; null when the
// samples can't fix four coefficients.
function fitCubic(x, y, w) {
  const m = new Float64Array(20); // 4 x 5 augmented normal equations
  for (let i = 0; i < x.length; i++) {
    if (w[i] <= 0) continue;
    const f = [1, x[i], x[i] * x[i], x[i] * x[i] * x[i]];
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) m[r * 5 + c] += w[i] * f[r] * f[c];
      m[r * 5 + 4] += w[i] * f[r] * y[i];
    }
  }
  for (let col = 0; col < 4; col++) {
    let pivot = col;
    for (let r = col + 1; r < 4; r++) if (Math.abs(m[r * 5 + col]) > Math.abs(m[pivot * 5 + col])) pivot = r;
    if (Math.abs(m[pivot * 5 + col]) < 1e-9) return null;
    for (let c = 0; c < 5; c++) {
      const t = m[col * 5 + c];
      m[col * 5 + c] = m[pivot * 5 + c];
      m[pivot * 5 + c] = t;
    }
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const k = m[r * 5 + col] / m[col * 5 + col];
      for (let c = col; c < 5; c++) m[r * 5 + c] -= k * m[col * 5 + c];
    }
  }
  return [0, 1, 2, 3].map((r) => m[r * 5 + 4] / m[r * 5 + r]);
}

// A camera's look takes each brightness through one tone curve across the
// frame. A pair far off that curve is the framing, not the look: a camera that
// corrects distortion and vignetting in its JPG shows bright sky in corners the
// RAW render leaves near-black, and no curve turns near-black into sky. Those
// pairs are many among the darkest pixels, enough to outvote the photo's own
// shadows in a node, so they are set aside before the LUT is solved, by their
// distance from a cubic fitted to the whole frame's brightness, where they are
// few. The curve starts from identity (the RAW render is close to the JPG) and
// pairs within the gate keep full weight, so hue-dependent looks still count.
function toneGateWeights(samples) {
  const n = samples.n;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = lumaOf(samples.input, i);
    y[i] = lumaOf(samples.target, i);
  }
  const weight = new Float32Array(n).fill(1);
  if (n === 0) return weight;
  let curve = [0, 1, 0, 0];
  const res = new Float64Array(n);
  for (let iter = 0; iter < FIT_GATE_ITERATIONS; iter++) {
    for (let i = 0; i < n; i++) {
      const v = x[i];
      res[i] = Math.abs(y[i] - (curve[0] + v * (curve[1] + v * (curve[2] + v * curve[3]))));
    }
    const sigma = 1.4826 * res.slice().sort()[n >> 1];
    const gate = Math.max(FIT_GATE_FLOOR, FIT_GATE_SPREAD * sigma);
    for (let i = 0; i < n; i++) {
      const q = (res[i] - gate) / gate;
      weight[i] = q <= 0 ? 1 : q >= 1 ? 0 : (1 - q) * (1 - q) * (1 + 2 * q);
    }
    const next = fitCubic(x, y, weight);
    if (!next) break;
    curve = next;
  }
  return weight;
}

// Each output channel never falls as its own input rises: a fall is a fit
// artefact, and draws as hard posterized contours. Each line of nodes along a
// channel's own axis is made non-decreasing by pooling adjacent violators (the
// least-squares fix).
function monotoneNodes(lut) {
  const vals = new Float64Array(N);
  const lens = new Int32Array(N);
  const line = new Int32Array(N);
  for (let c = 0; c < 3; c++) {
    for (let u = 0; u < N; u++) {
      for (let v = 0; v < N; v++) {
        for (let t = 0; t < N; t++) {
          line[t] = c === 0 ? nodeIndex(t, u, v) : c === 1 ? nodeIndex(u, t, v) : nodeIndex(u, v, t);
        }
        let blocks = 0;
        for (let t = 0; t < N; t++) {
          vals[blocks] = lut[line[t] * 3 + c];
          lens[blocks] = 1;
          blocks++;
          while (blocks > 1 && vals[blocks - 2] > vals[blocks - 1]) {
            const l = lens[blocks - 2] + lens[blocks - 1];
            vals[blocks - 2] = (vals[blocks - 2] * lens[blocks - 2] + vals[blocks - 1] * lens[blocks - 1]) / l;
            lens[blocks - 2] = l;
            blocks--;
          }
        }
        let t = 0;
        for (let k = 0; k < blocks; k++) {
          for (let j = 0; j < lens[k]; j++, t++) lut[line[t] * 3 + c] = vals[k];
        }
      }
    }
  }
  return lut;
}

function lumaPlane(img) {
  const n = img.width * img.height;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    out[i] = (0.2126 * img.data[o] + 0.7152 * img.data[o + 1] + 0.0722 * img.data[o + 2]) / 255;
  }
  return out;
}

// Every `step`th pixel along each axis (`at`, its index in the frame), with
// its offset from the frame's centre, in half-diagonals, and that offset's
// square: what a radial warp scales.
function radialGrid(w, h, step) {
  const cols = Math.ceil(w / step), rows = Math.ceil(h / step);
  const n = cols * rows;
  const at = new Int32Array(n);
  const dx = new Float32Array(n);
  const dy = new Float32Array(n);
  const r2 = new Float32Array(n);
  const cx = (w - 1) / 2, cy = (h - 1) / 2, rn = Math.hypot(w / 2, h / 2);
  let i = 0;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step, i++) {
      at[i] = y * w + x;
      dx[i] = (x - cx) / rn;
      dy[i] = (y - cy) / rn;
      r2[i] = dx[i] * dx[i] + dy[i] * dy[i];
    }
  }
  return { w, h, n, cx, cy, rn, at, dx, dy, r2 };
}

// Where grid point `i` of the RAW render falls in the JPG under `warp`: scaled
// by s (1 + k r^2) about the centre, then shifted. Null when it falls outside.
function warpedPoint(grid, warp, i, out) {
  const f = warp.s * (1 + warp.k * grid.r2[i]) * grid.rn;
  const u = grid.cx + grid.dx[i] * f + warp.tx;
  const v = grid.cy + grid.dy[i] * f + warp.ty;
  if (!(u >= 0 && v >= 0 && u <= grid.w - 1 && v <= grid.h - 1)) return null;
  out[0] = u;
  out[1] = v;
  return out;
}

function bilinear(plane, stride, w, h, u, v, channel) {
  const u0 = Math.min(Math.floor(u), w - 2), v0 = Math.min(Math.floor(v), h - 2);
  const fu = u - u0, fv = v - v0;
  const o = v0 * w + u0;
  const at = (k) => plane[k * stride + channel];
  return (at(o) * (1 - fu) + at(o + 1) * fu) * (1 - fv) + (at(o + w) * (1 - fu) + at(o + w + 1) * fu) * fv;
}

// How well the JPG warped by `warp` lines up with the render: the correlation
// of their brightness, which a tone curve leaves high, over the pixels that
// land inside the JPG. A warp that leaves most of the frame outside it doesn't
// count.
function alignment(grid, render, jpg, warp) {
  const p = [0, 0];
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
  for (let i = 0; i < grid.n; i++) {
    if (!warpedPoint(grid, warp, i, p)) continue;
    const a = render[grid.at[i]];
    const b = bilinear(jpg, 1, grid.w, grid.h, p[0], p[1], 0);
    sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
  }
  if (n < grid.n * ALIGN_MIN_OVERLAP) return -Infinity;
  const cov = sab / n - (sa / n) * (sb / n);
  const va = saa / n - (sa / n) ** 2;
  const vb = sbb / n - (sb / n) ** 2;
  return cov / Math.sqrt(va * vb + 1e-12);
}

const withinReach = (warp, w, h) =>
  warp.s >= ALIGN_SCALE[0] && warp.s <= ALIGN_SCALE[1] &&
  warp.k >= ALIGN_RADIAL[0] && warp.k <= ALIGN_RADIAL[1] &&
  Math.abs(warp.tx) <= w * ALIGN_SHIFT && Math.abs(warp.ty) <= h * ALIGN_SHIFT;

// A camera that corrects its lens in the JPG (a fisheye's barrel, a zoom's
// pincushion) frames it differently from the RAW render: away from the centre
// the same place in each shows different things, several pixels apart at the
// fit's size. Paired as they are, a small dark subject meets the brighter
// scene around it in the JPG, and the shadows are fitted to that. The JPG is
// warped onto the render first, by the scale, radial term and shift that line
// them up best, searched coarse to fine from no warp. Pixels the JPG doesn't
// reach come back transparent.
function alignToRender(before, after) {
  const w = before.width, h = before.height;
  if (after.width !== w || after.height !== h || w < 2 || h < 2) return after;
  const grid = radialGrid(w, h, ALIGN_STEP);
  const render = lumaPlane(before);
  const jpg = lumaPlane(after);
  const none = { s: 1, k: 0, tx: 0, ty: 0 };
  let best = none;
  let bestScore = alignment(grid, render, jpg, best);
  for (const [ds, dk, dt] of ALIGN_LEVELS) {
    for (let move = 0; move < ALIGN_MAX_MOVES; move++) {
      const from = best;
      for (let a = -1; a <= 1; a++) {
        for (let b = -1; b <= 1; b++) {
          for (let c = -1; c <= 1; c++) {
            for (let d = -1; d <= 1; d++) {
              const warp = { s: from.s + a * ds, k: from.k + b * dk, tx: from.tx + c * dt, ty: from.ty + d * dt };
              if (!withinReach(warp, w, h)) continue;
              const score = alignment(grid, render, jpg, warp);
              if (score > bestScore) {
                bestScore = score;
                best = warp;
              }
            }
          }
        }
      }
      if (best === from) break;
    }
  }
  if (best === none) return after;
  const whole = radialGrid(w, h, 1);
  const data = new Uint8ClampedArray(w * h * 4);
  const p = [0, 0];
  for (let i = 0; i < whole.n; i++) {
    if (!warpedPoint(whole, best, i, p)) continue;
    const o = whole.at[i] * 4;
    for (let c = 0; c < 3; c++) data[o + c] = bilinear(after.data, 4, w, h, p[0], p[1], c);
    data[o + 3] = 255;
  }
  return { width: w, height: h, data };
}

// Fit a 3D LUT mapping `before` (the RAW render, sRGB) -> `after` (the JPG,
// sRGB), both the same size. Returns the full-strength (intensity-independent)
// atlas: intensity is applied later by blending toward identity, so the saved
// fit is reusable at any intensity.
export function fitAtlas(before, after) {
  const samples = fitSamples(before, alignToRender(before, after));
  const gate = toneGateWeights(samples);
  const local = robustWeights(samples, solveNodes(samples, gate));
  for (let i = 0; i < samples.n; i++) local[i] *= gate[i];
  const lut = monotoneNodes(smoothNodes(solveNodes(samples, local)));

  const data = new Float32Array(ATLAS_FLOATS);
  for (let b = 0; b < N; b++) {
    for (let g = 0; g < N; g++) {
      for (let r = 0; r < N; r++) {
        const idx = nodeIndex(r, g, b);
        const o = (g * ATLAS_W + b * N + r) * 4;
        data[o] = lut[idx * 3];
        data[o + 1] = lut[idx * 3 + 1];
        data[o + 2] = lut[idx * 3 + 2];
        data[o + 3] = 1;
      }
    }
  }
  return data;
}

// Blend a fitted atlas toward identity by (1 - t) to apply match intensity.
function atlasAtIntensity(fitted, identity, t) {
  if (t >= 0.999) return fitted;
  const out = new Float32Array(ATLAS_FLOATS);
  for (let i = 0; i < ATLAS_FLOATS; i += 4) {
    out[i] = identity[i] + (fitted[i] - identity[i]) * t;
    out[i + 1] = identity[i + 1] + (fitted[i + 1] - identity[i + 1]) * t;
    out[i + 2] = identity[i + 2] + (fitted[i + 2] - identity[i + 2]) * t;
    out[i + 3] = 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Orientation (vendored from core src/catalog/orient.ts)
// Embedded previews are usually sensor-native and carry no orientation tag, so
// the master EXIF orientation is the source of truth — aspect-gated to leave
// already-uprighted previews alone.
// ---------------------------------------------------------------------------

function normalizeRotation(deg) {
  if (!Number.isFinite(deg)) return 0;
  return (((Math.round(deg / 90) * 90) % 360) + 360) % 360;
}

function orientationToRotation(orientation) {
  switch (orientation) {
    case 3: return 180;
    case 6: return 90;
    case 8: return 270;
    default: return 0;
  }
}

function previewUprightRotation(previewW, previewH, rotation, orientation) {
  const exifRot = orientationToRotation(orientation);
  const manual = normalizeRotation(rotation - exifRot);
  const quarter = exifRot === 90 || exifRot === 270;
  const alreadyUpright = quarter && previewH > previewW;
  return normalizeRotation((alreadyUpright ? 0 : exifRot) + manual);
}

// ---------------------------------------------------------------------------
// Image helpers
// ---------------------------------------------------------------------------

async function uprightBitmap(src, deg) {
  const d = normalizeRotation(deg);
  if (d === 0) return src;
  const swap = d === 90 || d === 270;
  const w = swap ? src.height : src.width;
  const h = swap ? src.width : src.height;
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.translate(w / 2, h / 2);
  ctx.rotate((d * Math.PI) / 180);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return createImageBitmap(canvas);
}

function toImageData(src, w, h) {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

function atlasFromBytes(u8) {
  const copy = u8.slice(); // fresh 4-byte-aligned buffer
  return new Float32Array(copy.buffer);
}

// ---------------------------------------------------------------------------
// Extension entry
// ---------------------------------------------------------------------------

let cleanup = null;

const NOTICE_NO_FILE = "This photo's original file can't be read, so there is nothing to match.";
const NOTICE_NO_JPG = "No camera JPG could be read from this photo, so there is nothing to match.";
const NOTICE_FAILED = "This photo couldn't be matched.";

export function activate(api) {
  const dev = api.stores.useDevelopStore;
  const cat = api.stores.useCatalogStore;
  const pipe = api.stores.usePipelineStore;

  const IDENTITY = identityAtlas();
  let texVersion = 1;
  let generation = 0; // bumped per (re)fit to cancel stale async work
  const fits = new Map(); // photoId -> intensity-independent fit, made or read this session
  const fitting = new Set(); // photos being fitted
  // Each open photo's fit while it is read or made: frames of it (a grid
  // preview drawn as the transform is picked, an export) wait for it.
  const pending = new Map(); // photoId -> Promise<void>

  // The display-transform option (the user-facing switch). No GLSL: the actual
  // lookup is the gated processing stage, which a pipeline can't host (it can't
  // carry a per-photo texture).
  api.registerPipeline({
    id: PIPE_ID,
    name: "JPG Tone Match",
    description: "Match the decoded RAW to the camera's embedded JPG preview (per-photo auto LUT).",
  });

  api.registerSettings({
    title: "JPG Tone Match",
    order: 100,
    fields: [
      {
        key: "intensity", label: "Match intensity", type: "number",
        default: 100, min: 0, max: 100, step: 1,
        hint: "How much of the camera JPG's look is applied, in percent: 0 leaves the RAW render as it is, 100 applies the full match.",
      },
      {
        key: "ignoreCache", label: "Always recompute", type: "boolean", default: false,
        hint: "Re-fit the LUT from the embedded JPG every time a photo opens, instead of reusing the saved fit.",
      },
      {
        key: "noticeFor", label: "Nothing-to-match notice", type: "select", default: "picked",
        hint: "Which photos say so, once a session, when they have no camera JPG to match.",
        options: [
          { value: "picked", label: "Photos that pick it" },
          { value: "all", label: "Photos that pick it or follow the default" },
          { value: "off", label: "None" },
        ],
      },
      {
        key: "noticeStays", label: "Keep the notice up", type: "boolean", default: false,
        hint: "Keep the nothing-to-match notice up until you dismiss it, instead of letting it go by itself.",
      },
    ],
  });

  // The transform the open photo renders with: its own pick, else the
  // Preferences default. Cores before per-photo transforms only have the
  // global choice.
  const effectiveId = () =>
    api.pipelines.effectiveId
      ? api.pipelines.effectiveId(dev.getState().params.displayTransform ?? null)
      : pipe.getState().activeId;
  const isActive = () => effectiveId() === PIPE_ID;
  const intensity = () => {
    const v = Number(api.settings.get("intensity", 100));
    return Math.max(0, Math.min(1, (Number.isFinite(v) ? v : 100) / 100));
  };
  const ignoreCache = () => api.settings.get("ignoreCache", false) === true;

  // A photo's match, as a frame of it asks for it (the variant is its id).
  // Safelight asks as the transform is picked, inside the store change and
  // ahead of this extension's own listener, before the fit has begun: the
  // first wait lets that listener run, and a fit begun meanwhile is waited for.
  // Safelight stops waiting for a texture after 30 s and warns, so a frame
  // waits on a slow fit (its capture queued behind program builds) only so
  // long, draws without the match, and is asked again once the fit lands.
  async function provide(photoId) {
    let late = false;
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        late = true;
        resolve();
      }, PROVIDE_WAIT_MS);
    });
    let fit;
    try {
      for (;;) {
        const waiting = pending.get(photoId);
        await Promise.race([waiting, deadline]);
        if (late) return null;
        if (pending.has(photoId) && pending.get(photoId) !== waiting) continue;
        fit = fits.get(photoId);
        if (fit) break;
        const saved = await api.develop.getPhotoData(LUT_DATA_KEY, photoId);
        if (pending.has(photoId)) continue;
        if (!saved || saved.byteLength !== ATLAS_BYTES) return null;
        fit = atlasFromBytes(saved);
        fits.set(photoId, fit);
        break;
      }
    } finally {
      clearTimeout(timer);
    }
    return {
      data: atlasAtIntensity(fit, IDENTITY, intensity()),
      width: ATLAS_W,
      height: ATLAS_H,
      format: "rgba16f",
      version: texVersion++,
    };
  }

  /** The photo's match changed: frames of it ask for it again. */
  function refresh(photoId) {
    api.dropStageTextureVariants(STAGE_ID, "uMatchLut", photoId);
  }

  api.registerProcessingStage(STAGE);
  api.setStageTextureProvider(STAGE_ID, "uMatchLut", provide);

  // captureFrame draws whatever source Develop holds, and while a photo opens
  // that is still the last photo's. Develop's sourceSize goes back to nothing
  // as a photo opens and is set again by the first frame of its own source, so
  // only a size set while a photo is open says Develop holds that photo.
  let sourceSize = dev.getState().sourceSize;
  let drawnPhoto = sourceSize.width > 0 ? dev.getState().photoId : null;
  const sourceWaits = new Set();
  function followSource() {
    const st = dev.getState();
    if (st.sourceSize === sourceSize) return;
    sourceSize = st.sourceSize;
    drawnPhoto = sourceSize.width > 0 ? st.photoId : null;
  }
  function wakeSourceWaits() {
    for (const check of [...sourceWaits]) check();
  }
  /** Settles once Develop has drawn a frame of the photo's own source, or the fit went stale. */
  function sourceDrawn(photoId, stale) {
    return new Promise((resolve) => {
      const check = () => {
        if (drawnPhoto !== photoId && !stale()) return;
        sourceWaits.delete(check);
        resolve();
      };
      sourceWaits.add(check);
      check();
    });
  }

  // Why the selected match shows nothing, up while the photo it's about stays
  // open with the match picked. `message` is the English, translated as shown.
  let notice = null;
  function setNotice(message, tone = "warning") {
    if (notice) notice.close();
    notice = message ? api.ui.notify({ message: api.i18n.t(message), tone }) : null;
  }

  // A photo with nothing to match is told so once a session. A photo that
  // only follows the Preferences default didn't ask for the match, so by
  // default it isn't told at all.
  const told = new Set();
  const nothingToMatch = new Map(); // photoId -> why, for a later pick of the match
  function tellNothingToMatch(photoId, message) {
    nothingToMatch.set(photoId, message);
    const scope = api.settings.get("noticeFor", "picked");
    if (scope === "off" || told.has(photoId)) return;
    if (scope !== "all" && dev.getState().params.displayTransform !== PIPE_ID) return;
    told.add(photoId);
    setNotice(message, api.settings.get("noticeStays", false) === true ? "warning" : "info");
  }

  async function ensureLut(photoId) {
    const token = ++generation;
    wakeSourceWaits();
    if (notice) setNotice(null);
    if (!isActive() || !photoId) return;
    // A newer request, or another photo opening, makes this fit stale: its LUT
    // must never be saved or shown for whatever photo is open now.
    const stale = () => token !== generation || dev.getState().photoId !== photoId;

    // A fit made or read this session is what the photo's frames draw.
    if (fits.has(photoId) && !ignoreCache()) return;

    let settled;
    const ready = new Promise((resolve) => (settled = resolve));
    pending.set(photoId, ready);
    try {
      if (!ignoreCache()) {
        const cached = await api.develop.getPhotoData(LUT_DATA_KEY, photoId);
        if (stale()) return;
        if (cached && cached.byteLength === ATLAS_BYTES) {
          fits.set(photoId, atlasFromBytes(cached));
          refresh(photoId);
          return;
        }
      }

      fits.delete(photoId);
      fitting.add(photoId);

      const photo = cat.getState().photos.find((p) => p.id === photoId);
      if (!photo || !photo.fileHandle) { tellNothingToMatch(photoId, NOTICE_NO_FILE); return; }
      const blob = await api.catalog.embeddedPreview(photoId);
      if (stale()) return;
      if (!blob) { tellNothingToMatch(photoId, NOTICE_NO_JPG); return; }

      const jpeg = await createImageBitmap(blob, { imageOrientation: "none" });
      if (stale()) { jpeg.close(); return; }

      // "before" = the live RAW render, in display-encoded sRGB — the same space
      // as the JPG — drawn with a match of no photo (FIT_VARIANT), so the fit
      // never sees an older one and never waits on itself, and only once Develop
      // holds this photo's source.
      await sourceDrawn(photoId, stale);
      if (stale()) { jpeg.close(); return; }
      const capture = await api.develop.captureFrame(dev.getState().params, {
        paramBag: { [`${STAGE_ID}.uMatchLut`]: FIT_VARIANT },
      });
      if (stale()) { jpeg.close(); if (capture.close) capture.close(); return; }

      const scale = FIT_MAX_EDGE / Math.max(capture.width, capture.height);
      const W = Math.max(1, Math.round(capture.width * scale));
      const H = Math.max(1, Math.round(capture.height * scale));

      const before = toImageData(capture, W, H);
      const deg = previewUprightRotation(
        jpeg.width, jpeg.height, photo.rotation || 0, photo.exif && photo.exif.orientation,
      );
      const upright = await uprightBitmap(jpeg, deg);
      const after = toImageData(upright, W, H);
      if (upright !== jpeg) upright.close();
      jpeg.close();
      if (capture.close) capture.close();
      if (stale()) return;

      const fit = fitAtlas(before, after);
      fits.set(photoId, fit);
      api.develop.putPhotoData(LUT_DATA_KEY, new Uint8Array(fit.buffer.slice(0)));
    } catch (err) {
      console.warn("[JPG Tone Match] fit failed:", err);
      if (!stale()) setNotice(NOTICE_FAILED);
    } finally {
      if (fitting.delete(photoId)) refresh(photoId);
      if (pending.get(photoId) === ready) pending.delete(photoId);
      settled();
    }
  }

  // Reconcile to the current selection: when on, make sure the current photo
  // has its fit.
  function sync() {
    if (isActive()) void ensureLut(dev.getState().photoId);
  }

  sync();

  // The stage follows the open photo: switching photos, changing this photo's
  // pick, or changing the default can each turn the match on or off.
  const pickOf = () => dev.getState().params.displayTransform ?? null;
  let lastPhoto = dev.getState().photoId;
  let lastEffective = effectiveId();
  let lastPick = pickOf();
  const reconcile = () => {
    const photoId = dev.getState().photoId;
    const eff = effectiveId();
    const pick = pickOf();
    const picked = pick !== lastPick;
    lastPick = pick;
    if (eff === lastEffective && photoId === lastPhoto) {
      // Picking the match a photo already follows as the default draws nothing
      // new, but the photo has now asked for it.
      if (picked && pick === PIPE_ID && nothingToMatch.has(photoId)) {
        tellNothingToMatch(photoId, nothingToMatch.get(photoId));
      }
      return;
    }
    // Any other change cancels a fit in flight, whether or not the match stays
    // on: it was fitting the photo and transform that were open when it began.
    generation++;
    if (notice) setNotice(null);
    lastEffective = eff;
    lastPhoto = photoId;
    sync();
  };
  const unsubDev = dev.subscribe(() => {
    followSource();
    reconcile();
    wakeSourceWaits();
  });
  const unsubPipe = pipe.subscribe(() => {
    reconcile();
    wakeSourceWaits();
  });

  const unsubSettings = api.settings.onChange((key, value) => {
    // Every photo's match is drawn at the intensity: all are made again.
    if (key === "intensity") api.dropStageTextureVariants(STAGE_ID, "uMatchLut");
    else if (key === "ignoreCache" && value && isActive()) void ensureLut(dev.getState().photoId);
  });

  cleanup = () => {
    unsubDev();
    unsubPipe();
    generation++;
    wakeSourceWaits();
    if (unsubSettings) unsubSettings();
    api.setStageTextureProvider(STAGE_ID, "uMatchLut", null);
    api.unregisterProcessingStage(STAGE_ID);
    setNotice(null);
  };
}

export function deactivate() {
  if (cleanup) {
    cleanup();
    cleanup = null;
  }
}
