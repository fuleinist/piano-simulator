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
