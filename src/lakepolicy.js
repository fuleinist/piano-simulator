// Pure policy helpers for the Salar de Uyuni golden-hour mirror salt lake backdrop.
// Zero Three.js or DOM dependencies so every formula is unit-testable in Node
// and safe to call every frame with zero heap allocations.

/** Linear RGB palette & solar alignment from uyuni-webgpu-world/WorldSpec.md. */
export const UYUNI_PALETTE = Object.freeze({
  sunDir: Object.freeze([0.19, 0.115, -0.975]),
  sunCol: Object.freeze([2.6, 1.36, 0.62]),
  skyZen: Object.freeze([0.036, 0.135, 0.34]),
  skyHor: Object.freeze([0.84, 0.41, 0.23]),
  fogCol: Object.freeze([0.54, 0.33, 0.29]),
  salt: Object.freeze([0.86, 0.81, 0.71]),
});

/**
 * Volumetric cloud density, raymarch, and scattering parameters ported from
 * uyuni-webgpu-world `source/src/shaders.js` (`vapour`, `atmosphere`, `dome`).
 * `baseOffset` translates the periodic `vapour` cloud deck horizontally by
 * `(+0.06, 0, +0.04)` from upstream `(0.30, 0.10, 0.57)` so the zenith ray
 * reflected in piano-simulator's top-down view intersects continuous broken
 * clouds rather than a clear-sky pocket directly over the origin.
 */
export const UYUNI_CLOUD = Object.freeze({
  vapourSize: 64,
  vapourPeriods: Object.freeze([6, 12, 24, 48, 96]),
  baseScale: 0.099,
  baseOffset: Object.freeze([0.36, 0.10, 0.61]),
  detailScale: 0.39,
  detailWarp: 0.048,
  distFadeNear: 4.0,
  distFadeFar: 14.0,
  distFadeStrength: 0.74,
  slabCenterY: 1.64,
  slabStartY: 0.92,
  densityThreshold: 0.732,
  densityGain: 9.0,
  extinction: 8.0,
  referenceSteps: 128,
  stepScaleBase: 0.012,
  minRayYStep: 0.066,
  minRayYStart: 0.05,
  transCutoff: 0.012,
  sunStepOffsets: Object.freeze([0.145, 0.47, 1.03]),
  sunStepWeights: Object.freeze([1.8, 0.94, 0.6]),
  shadowBase: Object.freeze([0.095, 0.077, 0.123]),
  topBase: Object.freeze([0.48, 0.355, 0.32]),
  heightFadeLow: 1.05,
  heightFadeHigh: 2.48,
  sunScatter: Object.freeze([1.35, 0.638, 0.284]),
  scatterAmbient: 0.61,
  rimGain: 1.8,
  rimPower: 8.0,
  coverMinH: 0.04,
  coverMaxH: 0.31,
  driftVel: Object.freeze([0.00086, 0.0, 0.00028]),
  analyticOffset: Object.freeze([4.35, 2.81]),
});

/**
 * Sky gradient, horizon haze, dawn glow, solar glare, and sun disc constants
 * ported from uyuni-webgpu-world `source/src/shaders.js` (`dome`).
 */
export const UYUNI_SKY = Object.freeze({
  midSky: Object.freeze([0.22, 0.348, 0.61]),
  horNeutral: Object.freeze([0.59, 0.402, 0.40]),
  dawnGlow: Object.freeze([0.88, 0.247, 0.036]),
  glareCol: Object.freeze([1.0, 0.52, 0.16]),
  discCol: Object.freeze([1.0, 0.62, 0.28]),
  zenithDecay: 3.8,
  hazeDecay: 7.8,
  dawnDecay: 2.3,
  glareCoreBias: 0.012,
  glareCoreGain: 0.016,
  glareHaloDecay: 8.0,
  glareHaloGain: 0.24,
  discInnerR: 0.013,
  discOuterR: 0.018,
  discMultSky: 4.2,
  discMultReflection: 6.5,
});

/**
 * Stage-unit scaling for the Uyuni radial mountain annulus (`r = 260..660 u`,
 * Tunupa volcano rising ~75 u above `PLATE_Y` to the right of the low sun).
 * Matches uyuni-webgpu-world's 1800..4500 m ring compressed cleanly into
 * piano-simulator's stage coordinate system (`renderFar = 1600`).
 */
export const UYUNI_MOUNTAIN_RANGE = Object.freeze({
  innerRadius: 650,
  outerRadius: 1650,
  scaleToUyuniMeters: 1800 / 650,
  heightScale: 0.725,
  baseOffset: -4.2,
  tunupaX: 1440,
  tunupaZ: -2920,
});

/** Per-tier geometry, panorama bake, detail/wave texture, and planar mirror settings. */
const UYUNI_TIERS = Object.freeze([
  Object.freeze({
    surfaceSegments: 48,
    mountainCols: 384,
    mountainRows: 24,
    panoramaWidth: 2048,
    panoramaHeight: 512,
    cloudSteps: 96,
    detailSize: 512,
    waveSize: 512,
    mirrorDivisor: 2,
  }),
  Object.freeze({
    surfaceSegments: 32,
    mountainCols: 256,
    mountainRows: 16,
    panoramaWidth: 1024,
    panoramaHeight: 256,
    cloudSteps: 64,
    detailSize: 512,
    waveSize: 256,
    mirrorDivisor: 3,
  }),
  Object.freeze({
    surfaceSegments: 16,
    mountainCols: 160,
    mountainRows: 12,
    panoramaWidth: 512,
    panoramaHeight: 128,
    cloudSteps: 48,
    detailSize: 256,
    waveSize: 256,
    mirrorDivisor: 4,
  }),
]);

/** Clamp a numeric value to `[min, max]`, returning `fallback` on non-finite input. */
function clampFinite(value, min, max, fallback = min) {
  if (!Number.isFinite(value)) return fallback;
  return value < min ? min : (value > max ? max : value);
}

/** Return the Uyuni lake configuration for quality tier `0 | 1 | 2`. */
export function lakeTierConfig(tier = 0) {
  const idx = Math.max(0, Math.min(UYUNI_TIERS.length - 1, tier | 0));
  return UYUNI_TIERS[idx];
}

// ---------------------------------------------------------------------------
// Deterministic Uyuni PRNG, 3D value noise & 6-octave FBM (seed 71)
// ---------------------------------------------------------------------------

function hash3(ix, iy, iz) {
  let a = (Math.imul(ix | 0, 73856093) ^ Math.imul(iy | 0, 19349663) ^ Math.imul(iz | 0, 83492791)) | 0;
  a = Math.imul(a ^ (a >>> 16), 2146121005);
  a = Math.imul(a ^ (a >>> 15), 2221713035);
  return ((a ^ (a >>> 16)) >>> 0) / 4294967296;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/** Smooth 3D value noise matching uyuni-webgpu-world/source/src/math.js. */
export function uyuniNoise3(x, y, z) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  let fx = x - ix;
  let fy = y - iy;
  let fz = z - iz;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  fz = fz * fz * (3 - 2 * fz);
  const plane = (k) => lerp(
    lerp(hash3(ix, iy, k), hash3(ix + 1, iy, k), fx),
    lerp(hash3(ix, iy + 1, k), hash3(ix + 1, iy + 1, k), fx),
    fy,
  );
  return lerp(plane(iz), plane(iz + 1), fz);
}

/** 6-octave Uyuni FBM matching uyuni-webgpu-world/source/src/math.js. */
export function uyuniFbm3(x, y, z) {
  let total = 0;
  let px = x;
  let py = y;
  let pz = z;
  for (let i = 0; i < 6; i++) {
    total += uyuniNoise3(px, py, pz) * (0.5 / (1 << i));
    px *= 2.08;
    py *= 2.08;
    pz *= 2.08;
  }
  return total;
}

/** Seeded LCG offset for Uyuni ridge generation (seed 71). */
export function uyuniRidgeSeedOffset(seed = 71) {
  const next = ((Math.imul(1664525, seed | 0) + 1013904223) >>> 0) / 4294967296;
  return next * 100;
}

/**
 * Evaluate the Uyuni panoramic horizon ridge & Tunupa volcano elevation (in
 * stage units above `PLATE_Y`) at radial fraction `t ∈ [0, 1]` and azimuth
 * `azimuth ∈ [0, 2π)` (where `0` points along world `-Z`, `+π/2` along `+X`).
 */
export function uyuniMountainElevation(t, azimuth, seedOffset = uyuniRidgeSeedOffset(71)) {
  const ft = clampFinite(t, 0, 1, 0);
  const ang = Number.isFinite(azimuth) ? azimuth : 0;
  const rMeters = 1800 + 2700 * ft;
  const x = Math.sin(ang) * rMeters;
  const z = -Math.cos(ang) * rMeters;

  const dx = x - UYUNI_MOUNTAIN_RANGE.tunupaX;
  const dz = z - UYUNI_MOUNTAIN_RANGE.tunupaZ;
  const d = Math.hypot(dx, dz);
  const phi = Math.atan2(dz, dx);

  const f = uyuniFbm3(x * 0.003, seedOffset, z * 0.003);
  const g = uyuniFbm3(x * 0.011, 23, z * 0.011);

  const sinBand = Math.sin(Math.PI * ft);
  const ridgeM = sinBand * sinBand * (24 + 250 * f * f + 85 * g * g + 50 * Math.sin(6 * ang)) + 30 * f - 34;
  const cone = 1 - d / 1010 + 0.23 * (f - 0.5) + 0.1 * (g - 0.5)
    + 0.036 * Math.sin(27 * phi + g * 6) + 0.025 * Math.sin(61 * phi + f * 6);
  const tunupaM = 520 * cone - 134 * Math.exp(-(d * d) / 14500) - 30;
  const yMeters = Math.max(ridgeM, tunupaM);

  return yMeters * UYUNI_MOUNTAIN_RANGE.heightScale + UYUNI_MOUNTAIN_RANGE.baseOffset;
}

// ---------------------------------------------------------------------------
// Exact right-handed planar mirror camera basis across y = planeY
// ---------------------------------------------------------------------------

/**
 * Compute a right-handed Y-mirrored camera pose across horizontal plane
 * `y = planeY` from the main camera's world position and orthonormal basis
 * `(right, forward)`. Guarantees `ndcX' = ndcX` and `ndcY' = -ndcY` across
 * all 5 presets (including straight-down `top` view) with zero triangle
 * winding inversion. Mutates `out` in place (zero allocations).
 */
export function computeMirrorCameraBasis(camPos, camRight, camForward, planeY, out) {
  const py = Number.isFinite(planeY) ? planeY : 0;
  out.pos[0] = camPos[0];
  out.pos[1] = 2 * py - camPos[1];
  out.pos[2] = camPos[2];

  // Keep camera right axis horizontal (reflecting roll only if present) and
  // flip forward.y across the mirror plane.
  const rx = camRight[0];
  const ry = -camRight[1];
  const rz = camRight[2];
  const rLen = Math.hypot(rx, ry, rz) || 1;
  const nrx = rx / rLen;
  const nry = ry / rLen;
  const nrz = rz / rLen;

  const fx = camForward[0];
  const fy = -camForward[1];
  const fz = camForward[2];
  const fLen = Math.hypot(fx, fy, fz) || 1;
  const nfx = fx / fLen;
  const nfy = fy / fLen;
  const nfz = fz / fLen;

  // Right-handed up = right × forward (so forward × up = right).
  const ux = nry * nfz - nrz * nfy;
  const uy = nrz * nfx - nrx * nfz;
  const uz = nrx * nfy - nry * nfx;
  const uLen = Math.hypot(ux, uy, uz) || 1;

  out.right[0] = nrx;
  out.right[1] = nry;
  out.right[2] = nrz;
  out.forward[0] = nfx;
  out.forward[1] = nfy;
  out.forward[2] = nfz;
  out.up[0] = ux / uLen;
  out.up[1] = uy / uLen;
  out.up[2] = uz / uLen;
  return out;
}

// ---------------------------------------------------------------------------
// Monotonic C¹ water flow, ripple, breeze & drift phase integration
// ---------------------------------------------------------------------------

/**
 * Evaluate the smooth cat's-paw wind breeze envelope in `[0.18, 1.0]` at
 * elapsed clock `clockSec`. Produces gentle calm mirror spells alternating
 * with passing breeze streaks across the salar.
 */
export function lakeBreezeEnvelope(clockSec) {
  const t = Number.isFinite(clockSec) ? clockSec : 0;
  const slow = 0.5 + 0.5 * Math.sin(t * 0.29 + 0.4);
  const cross = 0.5 + 0.5 * Math.sin(t * 0.47 - 1.1);
  const gust = slow * 0.65 + cross * 0.35;
  const shaped = gust * gust * (3 - 2 * gust);
  return 0.18 + 0.82 * shaped;
}

/**
 * Monotonic C¹ phase integrator for the mirror lake's coherent water flow,
 * animated 10-wave slope ripples, cat's-paw breeze patches, and slow cloud
 * drift. Mutates `state` in place with zero allocations.
 *
 * @param {{ clock: number, flowPhase: number, ripplePhase: number, breezePhase: number, mistPhase: number, breezeStrength: number }} state
 * @param {number} dt
 * @param {{ flowSpeed?: number, rippleSpeed?: number, windScale?: number }} [input]
 */
export function stepLakeMotion(state, dt, input = null) {
  const step = clampFinite(dt, 0, 0.25, 0);
  const flowSpeed = clampFinite(input && input.flowSpeed, 0.05, 2.0, 0.38);
  const rippleSpeed = clampFinite(input && input.rippleSpeed, 0.05, 2.5, 0.62);
  const windScale = clampFinite(input && input.windScale, 0.0, 2.5, 1.0);

  state.clock = (Number.isFinite(state.clock) ? state.clock : 0) + step;
  const breeze = lakeBreezeEnvelope(state.clock) * windScale;
  const clampedBreeze = clampFinite(breeze, 0.0, 1.4, 0.18);

  const flowRate = flowSpeed * (0.85 + 0.30 * clampedBreeze);
  const rippleRate = rippleSpeed * (0.75 + 0.55 * clampedBreeze);
  const breezeRate = 0.22 + 0.38 * clampedBreeze;
  const mistRate = 0.035 + 0.025 * clampedBreeze;

  state.flowPhase = (Number.isFinite(state.flowPhase) ? state.flowPhase : 0) + step * flowRate;
  state.ripplePhase = (Number.isFinite(state.ripplePhase) ? state.ripplePhase : 0) + step * rippleRate;
  state.breezePhase = (Number.isFinite(state.breezePhase) ? state.breezePhase : 0) + step * breezeRate;
  state.mistPhase = (Number.isFinite(state.mistPhase) ? state.mistPhase : 0) + step * mistRate;
  state.breezeStrength = clampedBreeze;
  return state;
}

// ---------------------------------------------------------------------------
// Upstream Uyuni 3D vapour volume & volumetric cloud density/coverage (CPU)
// Ported from uyuni-webgpu-world/source/src/shaders.js (lines 1-14, 88-156)
// ---------------------------------------------------------------------------

function smoothstepCPU(edge0, edge1, x) {
  const t = clampFinite((x - edge0) / (edge1 - edge0), 0, 1, 0);
  return t * t * (3 - 2 * t);
}

/** Periodic 3D smooth value noise wrapping at period `s` (`vn` in shaders.js). */
export function uyuniPeriodicNoise3CPU(x, y, z, period) {
  const s = Math.max(1, period | 0);
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  let fx = x - ix;
  let fy = y - iy;
  let fz = z - iz;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  fz = fz * fz * (3 - 2 * fz);

  const ax = ix - s * Math.floor(ix / s);
  const ay = iy - s * Math.floor(iy / s);
  const az = iz - s * Math.floor(iz / s);
  const bx = (ix + 1) - s * Math.floor((ix + 1) / s);
  const by = (iy + 1) - s * Math.floor((iy + 1) / s);
  const bz = (iz + 1) - s * Math.floor((iz + 1) / s);

  const z0 = lerp(
    lerp(hash3(ax, ay, az), hash3(bx, ay, az), fx),
    lerp(hash3(ax, by, az), hash3(bx, by, az), fx),
    fy,
  );
  const z1 = lerp(
    lerp(hash3(ax, ay, bz), hash3(bx, ay, bz), fx),
    lerp(hash3(ax, by, bz), hash3(bx, by, bz), fx),
    fy,
  );
  return lerp(z0, z1, fz);
}

/**
 * Evaluate the 5-octave periodic `vapour` tuple `[r, g, b]` at normalized
 * 3D coordinates `(x, y, z)` (`vapour` compute shader, shaders.js lines 89-99).
 */
export function uyuniVapourSampleCPU(x, y, z) {
  const [p0, p1, p2, p3, p4] = UYUNI_CLOUD.vapourPeriods;
  const a = uyuniPeriodicNoise3CPU(x * p0, y * p0, z * p0, p0);
  const b = uyuniPeriodicNoise3CPU(x * p1, y * p1, z * p1, p1);
  const c = uyuniPeriodicNoise3CPU(x * p2, y * p2, z * p2, p2);
  const d = uyuniPeriodicNoise3CPU(x * p3, y * p3, z * p3, p3);
  const e = uyuniPeriodicNoise3CPU(x * p4, y * p4, z * p4, p4);
  return [
    a * 0.49 + b * 0.28 + c * 0.15 + d * 0.08,
    c * 0.55 + d * 0.29 + e * 0.16,
    e,
  ];
}

/**
 * Build the periodic RGBA8 3D `gas` vapour texture data (`size³ × 4` bytes)
 * matching uyuni-webgpu-world's `vapour` compute shader (`shaders.js` lines 89-99).
 * Shared across WebGPU and WebGL 2 via `Data3DTexture` so both backends sample
 * the exact same 5-octave periodic cloud field with hardware trilinear filtering.
 */
export function buildUyuniVapourData(size = UYUNI_CLOUD.vapourSize) {
  const N = Math.max(8, size | 0);
  const out = new Uint8Array(N * N * N * 4);
  const basePeriods = [6, 12, 24, 48];
  const tables = basePeriods.map((s) => {
    const a = new Int32Array(N);
    const b = new Int32Array(N);
    const h = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const p = (i / N) * s;
      const fl = Math.floor(p);
      const fr = p - fl;
      a[i] = fl % s;
      b[i] = (fl + 1) % s;
      h[i] = fr * fr * (3 - 2 * fr);
    }
    return { s, a, b, h };
  });
  const grids = basePeriods.map((s) => {
    const g = new Float32Array(s * s * s);
    let idx = 0;
    for (let z = 0; z < s; z++) {
      for (let y = 0; y < s; y++) {
        for (let x = 0; x < s; x++) {
          g[idx++] = hash3(x, y, z);
        }
      }
    }
    return g;
  });

  const sE = UYUNI_CLOUD.vapourPeriods[4];
  const eA = new Int32Array(N);
  const eB = new Int32Array(N);
  const eH = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const p = (i / N) * sE;
    const fl = Math.floor(p);
    const fr = p - fl;
    eA[i] = fl % sE;
    eB[i] = (fl + 1) % sE;
    eH[i] = fr * fr * (3 - 2 * fr);
  }

  const sampleGrid = (pi, ix, iy, iz) => {
    const { s, a, b, h } = tables[pi];
    const g = grids[pi];
    const ax = a[ix];
    const bx = b[ix];
    const hx = h[ix];
    const ay = a[iy] * s;
    const by = b[iy] * s;
    const hy = h[iy];
    const az = a[iz] * s * s;
    const bz = b[iz] * s * s;
    const hz = h[iz];
    const n000 = g[az + ay + ax];
    const n100 = g[az + ay + bx];
    const n010 = g[az + by + ax];
    const n110 = g[az + by + bx];
    const n001 = g[bz + ay + ax];
    const n101 = g[bz + ay + bx];
    const n011 = g[bz + by + ax];
    const n111 = g[bz + by + bx];
    const z0 = lerp(lerp(n000, n100, hx), lerp(n010, n110, hx), hy);
    const z1 = lerp(lerp(n001, n101, hx), lerp(n011, n111, hx), hy);
    return lerp(z0, z1, hz);
  };

  let ptr = 0;
  for (let z = 0; z < N; z++) {
    const ez0 = eA[z];
    const ez1 = eB[z];
    const ehz = eH[z];
    for (let y = 0; y < N; y++) {
      const ey0 = eA[y];
      const ey1 = eB[y];
      const ehy = eH[y];
      for (let x = 0; x < N; x++) {
        const a = sampleGrid(0, x, y, z);
        const b = sampleGrid(1, x, y, z);
        const c = sampleGrid(2, x, y, z);
        const d = sampleGrid(3, x, y, z);
        const ex0 = eA[x];
        const ex1 = eB[x];
        const ehx = eH[x];
        const z0 = lerp(
          lerp(hash3(ex0, ey0, ez0), hash3(ex1, ey0, ez0), ehx),
          lerp(hash3(ex0, ey1, ez0), hash3(ex1, ey1, ez0), ehx),
          ehy,
        );
        const z1 = lerp(
          lerp(hash3(ex0, ey0, ez1), hash3(ex1, ey0, ez1), ehx),
          lerp(hash3(ex0, ey1, ez1), hash3(ex1, ey1, ez1), ehx),
          ehy,
        );
        const e = lerp(z0, z1, ehz);
        out[ptr++] = Math.round((a * 0.49 + b * 0.28 + c * 0.15 + d * 0.08) * 255);
        out[ptr++] = Math.round((c * 0.55 + d * 0.29 + e * 0.16) * 255);
        out[ptr++] = Math.round(e * 255);
        out[ptr++] = 255;
      }
    }
  }
  return out;
}

/**
 * Periodic trilinear lookup into a `buildUyuniVapourData(size)` volume,
 * matching GPU `textureSampleLevel(gas, RepeatWrapping, LinearFilter)`.
 */
export function sampleUyuniVapourData(data, size, u, v, w) {
  const N = size | 0;
  const x = ((((u % 1) + 1) % 1) * N) - 0.5;
  const y = ((((v % 1) + 1) % 1) * N) - 0.5;
  const z = ((((w % 1) + 1) % 1) * N) - 0.5;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const x0 = ((ix % N) + N) % N;
  const x1 = (x0 + 1) % N;
  const y0 = ((iy % N) + N) % N;
  const y1 = (y0 + 1) % N;
  const z0 = ((iz % N) + N) % N;
  const z1 = (z0 + 1) % N;

  const out = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const at = (cx, cy, cz) => data[(((cz * N + cy) * N + cx) << 2) + ch] / 255;
    const c00 = lerp(at(x0, y0, z0), at(x1, y0, z0), fx);
    const c10 = lerp(at(x0, y1, z0), at(x1, y1, z0), fx);
    const c01 = lerp(at(x0, y0, z1), at(x1, y0, z1), fx);
    const c11 = lerp(at(x0, y1, z1), at(x1, y1, z1), fx);
    out[ch] = lerp(lerp(c00, c10, fy), lerp(c01, c11, fy), fz);
  }
  return out;
}

/**
 * Evaluate upstream Uyuni 3D cloud density (`cloud(p)` in `shaders.js` lines 103-109).
 * Uses `vapourVolume` (`{ data, size }`) when provided, or exact analytic
 * `uyuniVapourSampleCPU` otherwise.
 */
export function uyuniCloudDensityCPU(px, py, pz, vapourVolume = null) {
  const [ox, oy, oz] = UYUNI_CLOUD.baseOffset;
  const s1 = UYUNI_CLOUD.baseScale;
  const s2 = UYUNI_CLOUD.detailScale;
  const warp = UYUNI_CLOUD.detailWarp;

  const a = vapourVolume
    ? sampleUyuniVapourData(vapourVolume.data, vapourVolume.size, px * s1 + ox, py * s1 + oy, pz * s1 + oz)
    : uyuniVapourSampleCPU(px * s1 + ox, py * s1 + oy, pz * s1 + oz);
  const f = vapourVolume
    ? sampleUyuniVapourData(
      vapourVolume.data, vapourVolume.size,
      px * s2 + a[1] * warp, py * s2 + a[1] * warp, pz * s2 + a[1] * warp,
    )
    : uyuniVapourSampleCPU(px * s2 + a[1] * warp, py * s2 + a[1] * warp, pz * s2 + a[1] * warp);

  const fade = UYUNI_CLOUD.distFadeStrength
    * smoothstepCPU(UYUNI_CLOUD.distFadeNear, UYUNI_CLOUD.distFadeFar, Math.hypot(px, py, pz));
  const bR = lerp(f[0], 0.5, fade);
  const bG = lerp(f[1], 0.5, fade);
  const h = Math.abs(py - UYUNI_CLOUD.slabCenterY);
  const raw = a[0] + 0.27 * bR + 0.12 * bG + 0.026 * a[2]
    - UYUNI_CLOUD.densityThreshold - 0.16 * h * h - 0.24 * smoothstepCPU(0.38, 0.76, h);
  return clampFinite(raw * UYUNI_CLOUD.densityGain, 0, 1, 0);
}

/**
 * Evaluate upstream Uyuni raymarched cloud coverage (`clouds` + `dome` cover
 * envelope in `shaders.js` lines 110-152) for a sky direction with vertical
 * component `dirY ∈ [0, 1]` and azimuth `azimuth` (radians, `0` = world `-Z`).
 * Returns `{ alpha, cover, effectiveCover }`.
 */
export function uyuniCloudCoverageCPU(dirY, azimuth = 0, steps = 96, vapourVolume = null) {
  const vy = clampFinite(dirY, 0, 1, 0);
  const phi = Number.isFinite(azimuth) ? azimuth : 0;
  const stepCount = Math.max(1, steps | 0);
  const cosAlt = Math.sqrt(Math.max(0, 1 - vy * vy));
  const vx = Math.sin(phi) * cosAlt;
  const vz = -Math.cos(phi) * cosAlt;

  const ds = (UYUNI_CLOUD.stepScaleBase * (UYUNI_CLOUD.referenceSteps / stepCount))
    / Math.max(vy, UYUNI_CLOUD.minRayYStep);
  const tStart = UYUNI_CLOUD.slabStartY / Math.max(vy, UYUNI_CLOUD.minRayYStart);
  let px = vx * tStart;
  let py = vy * tStart;
  let pz = vz * tStart;
  let tr = 1.0;

  for (let j = 0; j < stepCount; j++) {
    const d = uyuniCloudDensityCPU(px, py, pz, vapourVolume);
    if (d > 0.001) {
      const stepAlpha = 1 - Math.exp(-d * ds * UYUNI_CLOUD.extinction);
      tr *= 1 - stepAlpha;
      if (tr < UYUNI_CLOUD.transCutoff) break;
    }
    px += vx * ds;
    py += vy * ds;
    pz += vz * ds;
  }

  const alpha = 1 - tr;
  const cover = smoothstepCPU(UYUNI_CLOUD.coverMinH, UYUNI_CLOUD.coverMaxH, vy);
  return { alpha, cover, effectiveCover: alpha * cover };
}
