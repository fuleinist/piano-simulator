// Pure policy, 2D JONSWAP/Donelan-Banner spectral FFT wave-map synthesis, and
// procedural micro-texture helpers for the 3D midday ocean backdrop (inspired
// by noniv/web-ocean's physically grounded shading, hardware mip-mapped LEAN
// slope variance, Jacobian whitecaps, and bubble-lace foam).
// Zero Three.js or DOM imports so every formula, 2D IFFT map baker, monotonic
// motion integrator, and persistent foam advection step is Node-testable and
// zero-allocation on the per-frame hot path.

const PI = Math.PI;
const TAU = PI * 2;
const GRAV = 9.81;
const SURF_TENSION = 7.4e-5; // surface tension / water density (m^3/s^2)

/** Midday volumetric cumulus defaults for Cloud Lab sky & water reflection. */
export const OCEAN_CLOUD_DEFAULTS = Object.freeze({
  cloud: 'cumulus',
  lighting: 'alpine',
  density: 0.72,
  erosion: 1.48,
  wind: 0.58,
  scattering: 1.05,
  rays: 0.45,
  exposure: 0.0,
  haze: 0.68,
  elevation: 38.0,
  bearing: -20.0,
});

const OCEAN_CLOUD_TIERS = Object.freeze([
  Object.freeze({ width: 512, height: 256, quality: 0.82, accumulate: true, history: 0.44, filtering: 0.36 }),
  Object.freeze({ width: 384, height: 192, quality: 0.68, accumulate: true, history: 0.40, filtering: 0.40 }),
  Object.freeze({ width: 256, height: 128, quality: 0.54, accumulate: false, history: 0.0, filtering: 0.46 }),
]);

/**
 * Physically motivated midday open-ocean optical & shading parameters modeled
 * on web-ocean's shading equations while preserving piano readability across
 * all five camera presets.
 */
export const OCEAN_RENDER_PARAMS = Object.freeze({
  /** Deep midday sapphire-cobalt upwelling water body (linear RGB, 40% darker). */
  waterBody: Object.freeze([0.0036, 0.0228, 0.0528]),
  /** Sunlit translucent turquoise-emerald wave-crest SSS (linear RGB, 40% darker). */
  sssColor: Object.freeze([0.0108, 0.144, 0.153]),
  sssStrength: 2.35,
  /** Maximum encoded 2D wave slope magnitude in `buildOceanSpectralMaps`. */
  slopeMax: 0.85,
  /** Base unresolved capillary slope variance & far-field Cox-Munk ramp. */
  unresolvedVariance: 0.0018,
  farSheenVariance: 0.0052,
  /** Jacobian determinant threshold & gain where wave crests fold into foam. */
  foamJacobianThreshold: 0.64,
  foamJacobianGain: 2.25,
  foamIntensity: 0.96,
  /** Dims every ocean light term (sky radiance, sun disc, water, haze) and the stage key light. */
  lightScale: 0.70,
  /** Multiplier on the sun glitter and Fresnel sky reflection (0.5 = half brightness). */
  reflectionScale: 0.50,
  /** Vertical drop of the water surface in scene units (31 = 100% of PLATE_Y, -31). */
  waterDrop: 31.0,
  /** Exponential midday marine aerial haze extinction per scene unit (linear RGB). */
  fogExtinction: Object.freeze([0.0016, 0.0021, 0.0029]),
  /** Wind direction unit vector in world XZ (x, z) for gusts & foam streaks. */
  windDir: Object.freeze([0.18, 0.984]),
});

/**
 * Deep-water gravity + capillary dispersion relation:
 * omega(k) = sqrt(g * k + (sigma / rho) * k^3).
 */
export function oceanDispersionOmega(k) {
  const kk = Number.isFinite(k) && k > 0 ? k : 0;
  return Math.sqrt(GRAV * kk + SURF_TENSION * kk * kk * kk);
}

/**
 * Full 2D horizontal-displacement surface Jacobian determinant:
 * J = (1 + jxx) * (1 + jzz) - jxz^2.
 * Flat water gives J = 1; steep choppy crests fold toward J <= 0.64.
 */
export function oceanJacobian(jxx, jzz, jxz) {
  const ax = Number.isFinite(jxx) ? jxx : 0;
  const az = Number.isFinite(jzz) ? jzz : 0;
  const axz = Number.isFinite(jxz) ? jxz : 0;
  return (1 + ax) * (1 + az) - axz * axz;
}

/**
 * Schlick Fresnel reflectance for an air-water interface (n = 1.333, F0 = 0.02).
 */
export function oceanFresnelSchlick(ndotv) {
  const c = clampFinite(ndotv, 0, 1, 0);
  const x = 1 - c;
  const x2 = x * x;
  return 0.02 + 0.98 * x2 * x2 * x;
}

/**
 * Smith masking/shadowing Lambda(a) for a Gaussian slope distribution,
 * matching web-ocean's rational approximation for a < 1.6.
 */
export function oceanSmithLambda(cotTheta, directionalVariance) {
  const cot = Math.max(clampFinite(cotTheta, 0, 1e6, 0), 1e-3);
  const sig2 = Math.max(clampFinite(directionalVariance, 0, 100, 1e-7), 1e-7);
  const a = cot / Math.sqrt(2 * sig2);
  if (a >= 1.6) return 0;
  return (1 - 1.259 * a + 0.396 * a * a) / (3.535 * a + 2.181 * a * a);
}

/**
 * 10-band JONSWAP + narrow-swell directional spectral wave cascades in plate XY
 * (world XZ = (x, -y)). Uses deep-water gravity-capillary dispersion and
 * Donelan-Banner directional spreading across long-crested swell, wind-sea,
 * and choppy short waves.
 */
export const OCEAN_SPECTRUM = Object.freeze([
  Object.freeze({ dir: [0.16, -0.987], freq: 0.18, speed: 0.94, amp: 1.48, steep: 0.38, orbital: 0.44, weight: 0.24, fadeNear: 120, fadeFar: 360 }),
  Object.freeze({ dir: [-0.28, -0.960], freq: 0.30, speed: 1.20, amp: 1.02, steep: 0.35, orbital: 0.38, weight: 0.18, fadeNear: 100, fadeFar: 310 }),
  Object.freeze({ dir: [0.46, -0.888], freq: 0.47, speed: 1.50, amp: 0.68, steep: 0.32, orbital: 0.33, weight: 0.14, fadeNear: 82, fadeFar: 250 }),
  Object.freeze({ dir: [-0.59, -0.807], freq: 0.71, speed: 1.85, amp: 0.44, steep: 0.29, orbital: 0.28, weight: 0.11, fadeNear: 64, fadeFar: 200 }),
  Object.freeze({ dir: [0.70, -0.714], freq: 1.03, speed: 2.23, amp: 0.28, steep: 0.26, orbital: 0.23, weight: 0.09, fadeNear: 50, fadeFar: 160 }),
  Object.freeze({ dir: [-0.78, -0.626], freq: 1.45, speed: 2.65, amp: 0.185, steep: 0.23, orbital: 0.19, weight: 0.07, fadeNear: 38, fadeFar: 126 }),
  Object.freeze({ dir: [0.87, -0.493], freq: 1.97, speed: 3.09, amp: 0.125, steep: 0.20, orbital: 0.15, weight: 0.06, fadeNear: 28, fadeFar: 98 }),
  Object.freeze({ dir: [-0.24, -0.971], freq: 2.62, speed: 3.57, amp: 0.084, steep: 0.17, orbital: 0.12, weight: 0.05, fadeNear: 22, fadeFar: 76 }),
  Object.freeze({ dir: [0.34, -0.940], freq: 3.40, speed: 4.07, amp: 0.058, steep: 0.15, orbital: 0.09, weight: 0.035, fadeNear: 16, fadeFar: 58 }),
  Object.freeze({ dir: [-0.51, -0.860], freq: 4.30, speed: 4.58, amp: 0.040, steep: 0.13, orbital: 0.07, weight: 0.025, fadeNear: 12, fadeFar: 44 }),
]);

function clampFinite(value, min, max, fallback = min) {
  if (!Number.isFinite(value)) return fallback;
  return value < min ? min : (value > max ? max : value);
}

function smoothstepJS(edge0, edge1, x) {
  const t = clampFinite((x - edge0) / (edge1 - edge0), 0, 1, 0);
  return t * t * (3 - 2 * t);
}

function pcgHash(v) {
  const s = (Math.imul(v >>> 0, 747796405) + 2891336453) >>> 0;
  const shift = ((s >>> 28) + 4) >>> 0;
  const w = Math.imul(((s >>> shift) ^ s) >>> 0, 277803737) >>> 0;
  return ((w >>> 22) ^ w) >>> 0;
}

function hashGradX(ix, iy) {
  const h = pcgHash((Math.imul(ix | 0, 1664525) + pcgHash(((iy | 0) + 1013904223) >>> 0)) >>> 0);
  return Math.cos((h / 4294967296) * TAU);
}

function hashGradY(ix, iy) {
  const h = pcgHash((Math.imul(ix | 0, 1664525) + pcgHash(((iy | 0) + 1013904223) >>> 0)) >>> 0);
  return Math.sin((h / 4294967296) * TAU);
}

function periodicNoise(px, py, period) {
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const x0 = ((ix % period) + period) % period;
  const x1 = (x0 + 1) % period;
  const y0 = ((iy % period) + period) % period;
  const y1 = (y0 + 1) % period;

  const a = hashGradX(x0, y0) * fx + hashGradY(x0, y0) * fy;
  const b = hashGradX(x1, y0) * (fx - 1) + hashGradY(x1, y0) * fy;
  const c = hashGradX(x0, y1) * fx + hashGradY(x0, y1) * (fy - 1);
  const d = hashGradX(x1, y1) * (fx - 1) + hashGradY(x1, y1) * (fy - 1);
  const top = a + (b - a) * ux;
  const bot = c + (d - c) * ux;
  return top + (bot - top) * uy;
}

function periodicFbm(px, py, period, octaves) {
  let sum = 0;
  let amp = 0.5;
  let qx = px;
  let qy = py;
  let per = period;
  for (let o = 0; o < octaves; o++) {
    sum += amp * periodicNoise(qx, qy, per);
    qx *= 2;
    qy *= 2;
    per *= 2;
    amp *= 0.5;
  }
  return sum;
}

function hash2Pair(ix, iy, salt) {
  const h1 = pcgHash((Math.imul(ix | 0, 73856093) ^ pcgHash((Math.imul(iy | 0, 19349663) + salt) >>> 0)) >>> 0);
  const h2 = pcgHash((h1 + 0x9e3779b9) >>> 0);
  return [(h1 >>> 8) / 16777216, (h2 >>> 8) / 16777216];
}

/**
 * In-place 1D radix-2 inverse FFT (`sign = +1`, unnormalized) over `n` complex
 * elements starting at `offset` with `stride`. `n` must be a power of 2.
 */
function ifft1d(re, im, n, offset, stride) {
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const pi = offset + i * stride;
      const pj = offset + j * stride;
      const tr = re[pi]; re[pi] = re[pj]; re[pj] = tr;
      const ti = im[pi]; im[pi] = im[pj]; im[pj] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = TAU / len;
    const wCos = Math.cos(ang);
    const wSin = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wr = 1.0;
      let wi = 0.0;
      for (let j = 0; j < half; j++) {
        const uIdx = offset + (i + j) * stride;
        const vIdx = offset + (i + j + half) * stride;
        const ur = re[uIdx];
        const ui = im[uIdx];
        const vr = re[vIdx] * wr - im[vIdx] * wi;
        const vi = re[vIdx] * wi + im[vIdx] * wr;
        re[uIdx] = ur + vr;
        im[uIdx] = ui + vi;
        re[vIdx] = ur - vr;
        im[vIdx] = ui - vi;
        const nwr = wr * wCos - wi * wSin;
        wi = wr * wSin + wi * wCos;
        wr = nwr;
      }
    }
  }
}

function ifft2d(re, im, n) {
  for (let y = 0; y < n; y++) ifft1d(re, im, n, y * n, 1);
  for (let x = 0; x < n; x++) ifft1d(re, im, n, x, n);
}

/**
 * Synthesize a deterministic, tileable 2D JONSWAP + Donelan-Banner spectral
 * ocean patch via radix-2 2D IFFT and pack TWO hardware-mipmap-ready RGBA8
 * maps for per-pixel multi-scale wave slopes and exact LEAN second moments:
 *
 *   derivData (RGBA8):
 *     R = (sx / slopeMax) * 0.5 + 0.5
 *     G = (sz / slopeMax) * 0.5 + 0.5
 *     B = normalized wave height [0, 1]
 *     A = breaking-crest convergence / curvature [0, 1]
 *
 *   momentData (RGBA8):
 *     R = (sx / slopeMax)^2         (E[sx^2] under hardware mipmaps)
 *     G = (sz / slopeMax)^2         (E[sz^2] under hardware mipmaps)
 *     B = (sx * sz / slopeMax^2) * 0.5 + 0.5  (E[sx * sz] under mipmaps)
 *     A = min(1, hypot(sx, sz) / slopeMax)    (local slope magnitude)
 */
export function buildOceanSpectralMaps(size = 128) {
  // Snap to nearest power of two in [16, 256].
  let n = 16;
  const target = clampFinite(size, 16, 256, 128);
  while (n * 2 <= target) n *= 2;

  const cells = n * n;
  const hRe = new Float32Array(cells);
  const hIm = new Float32Array(cells);
  const sxRe = new Float32Array(cells);
  const sxIm = new Float32Array(cells);
  const szRe = new Float32Array(cells);
  const szIm = new Float32Array(cells);
  const cvRe = new Float32Array(cells);
  const cvIm = new Float32Array(cells);

  const patchL = 32.0; // physical domain size in meters
  const dk = TAU / patchL;
  const windX = OCEAN_RENDER_PARAMS.windDir[0];
  const windZ = OCEAN_RENDER_PARAMS.windDir[1];
  const kp = 0.24; // JONSWAP peak wavenumber

  for (let iy = 0; iy < n; iy++) {
    const mz = iy <= n / 2 ? iy : iy - n;
    const kz = mz * dk;
    for (let ix = 0; ix < n; ix++) {
      const mx = ix <= n / 2 ? ix : ix - n;
      const kx = mx * dk;
      const k2 = kx * kx + kz * kz;
      if (k2 < 1e-8) continue;

      const k = Math.sqrt(k2);
      const omega = oceanDispersionOmega(k);
      const op = oceanDispersionOmega(kp);
      const ratio = omega / op;

      // JONSWAP-inspired spectral energy density with high-frequency capillary tail.
      const pm = Math.exp(-1.25 / Math.pow(Math.max(ratio, 0.15), 4.0)) / Math.pow(k, 3.25);
      const sigma = omega <= op ? 0.07 : 0.09;
      const gammaExp = Math.exp(-0.5 * Math.pow((ratio - 1.0) / sigma, 2.0));
      const jonswap = pm * Math.pow(3.3, gammaExp);

      // Directional spreading aligned with wind + cross-sea component so ripples
      // form authentic 3D pyramidal/diamond wavelets rather than 1D stripes.
      const cosT = (kx * windX + kz * windZ) / k;
      const align = Math.max(0.0, cosT);
      const spread = 0.24 + 0.76 * (align * align * (0.55 + 0.45 * align));
      const damp = Math.exp(-k2 * 0.0008);
      const amp = Math.sqrt(Math.max(0, jonswap * spread * damp)) * dk;

      // Box-Muller deterministic complex Gaussian random draw.
      const [u1Raw, u2] = hash2Pair(ix + 11, iy + 29, 419);
      const u1 = Math.max(1e-6, u1Raw);
      const r = Math.sqrt(-2.0 * Math.log(u1)) * amp;
      const theta = u2 * TAU;
      const hr = r * Math.cos(theta);
      const hi = r * Math.sin(theta);

      const idx = iy * n + ix;
      hRe[idx] = hr;
      hIm[idx] = hi;

      // Spatial derivatives in Fourier space: d/dx -> i * kx, d/dz -> i * kz.
      sxRe[idx] = -hi * kx;
      sxIm[idx] = hr * kx;
      szRe[idx] = -hi * kz;
      szIm[idx] = hr * kz;

      // Horizontal convergence (negative Jacobian divergence ~ k * h) highlights
      // sharp pinching crests where breaking foam originates.
      const cWeight = Math.min(k, 4.5);
      cvRe[idx] = hr * cWeight;
      cvIm[idx] = hi * cWeight;
    }
  }

  ifft2d(hRe, hIm, n);
  ifft2d(sxRe, sxIm, n);
  ifft2d(szRe, szIm, n);
  ifft2d(cvRe, cvIm, n);

  // Normalize RMS slopes cleanly so peak slopes span [-slopeMax, +slopeMax].
  let sumS2 = 0;
  let sumH2 = 0;
  let sumC2 = 0;
  for (let i = 0; i < cells; i++) {
    sumS2 += sxRe[i] * sxRe[i] + szRe[i] * szRe[i];
    sumH2 += hRe[i] * hRe[i];
    sumC2 += cvRe[i] * cvRe[i];
  }
  const rmsSlope = Math.sqrt(sumS2 / (2 * cells)) || 1;
  const rmsH = Math.sqrt(sumH2 / cells) || 1;
  const rmsC = Math.sqrt(sumC2 / cells) || 1;

  const slopeMax = OCEAN_RENDER_PARAMS.slopeMax;
  const targetRmsSlope = slopeMax * 0.34;
  const slopeScale = targetRmsSlope / rmsSlope;
  const invSlopeMax = 1 / slopeMax;

  const derivData = new Uint8Array(cells * 4);
  const momentData = new Uint8Array(cells * 4);

  for (let i = 0; i < cells; i++) {
    const sx = clampFinite(sxRe[i] * slopeScale, -slopeMax, slopeMax, 0);
    const sz = clampFinite(szRe[i] * slopeScale, -slopeMax, slopeMax, 0);
    const sxN = sx * invSlopeMax; // [-1, 1]
    const szN = sz * invSlopeMax; // [-1, 1]

    const hNorm = clampFinite(hRe[i] / (rmsH * 4.2) + 0.5, 0, 1, 0.5);
    const cNorm = clampFinite(cvRe[i] / (rmsC * 3.8) + 0.45, 0, 1, 0.45);
    const magNorm = clampFinite(Math.hypot(sxN, szN), 0, 1, 0);

    const p4 = i * 4;
    derivData[p4] = Math.round((sxN * 0.5 + 0.5) * 255);
    derivData[p4 + 1] = Math.round((szN * 0.5 + 0.5) * 255);
    derivData[p4 + 2] = Math.round(hNorm * 255);
    derivData[p4 + 3] = Math.round(cNorm * 255);

    momentData[p4] = Math.round(clampFinite(sxN * sxN, 0, 1, 0) * 255);
    momentData[p4 + 1] = Math.round(clampFinite(szN * szN, 0, 1, 0) * 255);
    momentData[p4 + 2] = Math.round(clampFinite(sxN * szN * 0.5 + 0.5, 0, 1, 0.5) * 255);
    momentData[p4 + 3] = Math.round(magNorm * 255);
  }

  return { derivData, momentData, slopeMax, size: n };
}

/**
 * Tileable "swiss-cheese" Worley bubble mask: 1 in foam webbing, 0 inside
 * dark circular bubbles (ported cleanly from web-ocean's FOAM_TEX shader).
 */
function periodicBubbles(u, v, period, salt, rmin, rmax) {
  const halfPer = Math.max(1, (period / 2) | 0);
  const wx = periodicFbm(u * halfPer, v * halfPer, halfPer, 2);
  const wy = periodicFbm(u * halfPer + 17.0, v * halfPer + 17.0, halfPer, 2);
  const px = u * period + wx * 0.85;
  const py = v * period + wy * 0.85;
  const ipx = Math.floor(px);
  const ipy = Math.floor(py);
  const fpx = px - ipx;
  const fpy = py - ipy;

  let minD = 9.0;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = (((ipx + i) % period) + period) % period;
      const cy = (((ipy + j) % period) + period) % period;
      const [hx, hy] = hash2Pair(cx, cy, salt);
      const [hr] = hash2Pair(cx, cy, salt + 7);
      const rx = i + hx * 0.9 + 0.05 - fpx;
      const ry = j + hy * 0.9 + 0.05 - fpy;
      const rad = rmin + (rmax - rmin) * hr;
      const d = Math.hypot(rx, ry) / rad;
      if (d < minD) minD = d;
    }
  }
  return smoothstepJS(0.8, 1.25, minD);
}

/**
 * Generate a deterministic tileable RGBA micro-texture (`size x size`) once at
 * startup (zero per-frame allocations):
 *   R = large warped foam sheets ("swiss-cheese" lace)
 *   G = fine cellular Worley bubble webbing
 *   B = smooth wind-gust ("cat's paws") & soft cloud/foam density
 *   A = anisotropic wind-aligned foam streak & fibrous veil noise
 */
export function buildOceanMicroTexture(size = 128) {
  const n = Math.max(16, size | 0);
  const data = new Uint8Array(n * n * 4);
  const invN = 1 / n;

  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * invN;
    for (let x = 0; x < n; x++) {
      const u = (x + 0.5) * invN;

      const w1x = periodicFbm(u * 4, v * 4, 4, 2);
      const w1y = periodicFbm(u * 4 + 3.7, v * 4 + 9.1, 4, 2);
      const m1 = smoothstepJS(-0.14, 0.07, periodicFbm(u * 8 + w1x * 1.3, v * 8 + w1y * 1.3, 8, 4));

      const w2x = periodicFbm(u * 10 + 1.3, v * 10 + 1.3, 10, 2);
      const w2y = periodicFbm(u * 10 + 7.9, v * 10 + 7.9, 10, 2);
      const m2 = smoothstepJS(-0.16, 0.05, periodicFbm(u * 20 + w2x * 0.85, v * 20 + w2y * 0.85, 20, 3));

      const b3 = periodicBubbles(u, v, 18, 37, 0.08, 0.44);
      const b4 = periodicBubbles(u, v, 36, 53, 0.06, 0.40);

      const dens = clampFinite(periodicFbm(u * 4, v * 4, 4, 4) * 0.5 + 0.5, 0, 1, 0.5);
      const fineD = clampFinite(periodicFbm(u * 12, v * 12, 12, 3) * 0.5 + 0.5, 0, 1, 0.5);

      const big = m1 * (0.55 + 0.45 * m2) * (0.75 + 0.25 * b3);
      const fine = 0.45 + 0.55 * b3 * (0.70 + 0.30 * b4);
      const streak = clampFinite(periodicFbm(u * 4, v * 16, 4, 4) * 0.5 + 0.5, 0, 1, 0.5);

      const r = clampFinite(big * 0.62 + dens * 0.38, 0, 1, 0);
      const g = clampFinite(fine * 0.80 + fineD * 0.20, 0, 1, 0);

      const p4 = (y * n + x) * 4;
      data[p4] = Math.round(r * 255);
      data[p4 + 1] = Math.round(g * 255);
      data[p4 + 2] = Math.round(dens * 255);
      data[p4 + 3] = Math.round(streak * 255);
    }
  }
  return data;
}

/** Return the Cloud Lab volumetric midday sky config for quality tier `0 | 1 | 2`. */
export function oceanCloudTierConfig(tier = 0) {
  const idx = Math.max(0, Math.min(OCEAN_CLOUD_TIERS.length - 1, tier | 0));
  return OCEAN_CLOUD_TIERS[idx];
}

/**
 * Smooth sea-state breathing envelope in `[0.72, 1.32]` so open-ocean swell
 * energy rises and subsides naturally over 20–40 second cycles.
 */
export function oceanSeaStateEnvelope(clockSec) {
  const t = Number.isFinite(clockSec) ? clockSec : 0;
  const primary = 0.5 + 0.5 * Math.sin(t * 0.21 + 0.3);
  const secondary = 0.5 + 0.5 * Math.sin(t * 0.37 - 1.2);
  const blend = primary * 0.62 + secondary * 0.38;
  return 0.72 + 0.60 * (blend * blend * (3 - 2 * blend));
}

/**
 * Monotonic C¹ integrator for ocean swell phase, capillary chop phase,
 * persistent foam advection, and sea-state amplitude. Mutates `state` in place
 * with zero heap allocations.
 */
export function stepOceanMotion(state, dt, input = null) {
  const step = clampFinite(dt, 0, 0.25, 0);
  const energy = clampFinite(input && input.energy, 0, 1, 0);
  const windScale = clampFinite(input && input.windScale, 0.2, 2.5, 1.0);

  state.clock = (Number.isFinite(state.clock) ? state.clock : 0) + step;
  const seaState = clampFinite(oceanSeaStateEnvelope(state.clock) * (0.92 + 0.32 * energy) * windScale, 0.5, 1.8, 1.0);

  const swellRate = 1.70 + 0.50 * seaState;
  const chopRate = 1.80 + 0.80 * seaState;
  const foamRate = 0.70 + 0.50 * seaState;

  state.swellPhase = (Number.isFinite(state.swellPhase) ? state.swellPhase : 0) + step * swellRate;
  state.chopPhase = (Number.isFinite(state.chopPhase) ? state.chopPhase : 0) + step * chopRate;
  state.foamPhase = (Number.isFinite(state.foamPhase) ? state.foamPhase : 0) + step * foamRate;
  state.seaState = seaState;
  return state;
}

/**
 * Zero-allocation persistent foam advection step on a periodic 2D grid
 * (`size x size`). Injects breaking-crest whitecaps where spectral swell
 * energy crosses threshold, advects existing foam downwind, and decays
 * persistent cover (R) slowly while decaying crest freshness (G) rapidly so
 * freshly broken crests read opaque & bright while aging trails break into
 * wind-aligned streaks.
 */
export function stepOceanFoamField(
  foamA,
  foamB,
  rgbaOut,
  size,
  dt,
  swellPhase,
  seaState = 1.0,
  freshA = null,
  freshB = null,
) {
  const n = size | 0;
  if (n <= 0 || !foamA || !foamB || !rgbaOut) return;
  const step = clampFinite(dt, 0, 0.1, 1 / 60);
  const decay = Math.exp(-step * 0.56);
  const freshDecay = Math.exp(-step * 1.60);
  const advectY = step * (1.8 + 0.90 * seaState);
  const advectX = step * 0.36 * seaState;
  const ph = Number.isFinite(swellPhase) ? swellPhase : 0;
  const invN = 1 / n;
  const trackFresh = Boolean(freshA && freshB);

  for (let y = 0; y < n; y++) {
    // Semi-Lagrangian backward trace in periodic tile coordinates.
    let sy = y - advectY * n * 0.08;
    sy = ((sy % n) + n) % n;
    const y0 = Math.floor(sy);
    const y1 = (y0 + 1) % n;
    const fy = sy - y0;
    const vNorm = y * invN * TAU;

    for (let x = 0; x < n; x++) {
      let sx = x - advectX * n * 0.08;
      sx = ((sx % n) + n) % n;
      const x0 = Math.floor(sx);
      const x1 = (x0 + 1) % n;
      const fx = sx - x0;

      const idx00 = y0 * n + x0;
      const idx10 = y0 * n + x1;
      const idx01 = y1 * n + x0;
      const idx11 = y1 * n + x1;

      const top = foamA[idx00] + (foamA[idx10] - foamA[idx00]) * fx;
      const bot = foamA[idx01] + (foamA[idx11] - foamA[idx01]) * fx;
      let val = (top + (bot - top) * fy) * decay;

      let fresh = 0;
      if (trackFresh) {
        const fTop = freshA[idx00] + (freshA[idx10] - freshA[idx00]) * fx;
        const fBot = freshA[idx01] + (freshA[idx11] - freshA[idx01]) * fx;
        fresh = (fTop + (fBot - fTop) * fy) * freshDecay;
      }

      // Inject lacy breaking-crest foam packets from interfering spectral swell bands.
      const uNorm = x * invN * TAU;
      const crestA = Math.sin(uNorm * 2.0 - vNorm * 3.0 - ph * 1.15);
      const crestB = Math.cos(uNorm * 3.0 + vNorm * 2.0 - ph * 1.62 + 0.9);
      const crestC = Math.sin(uNorm * 5.0 - vNorm * 4.0 - ph * 2.18);
      const breakSignal = (crestA * 0.48 + crestB * 0.34 + crestC * 0.18) * seaState;
      let inject = 0;
      if (breakSignal > 0.54) {
        inject = Math.min(1.0, (breakSignal - 0.54) * 2.3);
        val = Math.min(1.0, Math.max(val, inject * 0.65) + inject * step * 2.2);
      }
      fresh = Math.min(1.0, Math.max(fresh, inject));

      const outIdx = y * n + x;
      foamB[outIdx] = val;
      if (trackFresh) freshB[outIdx] = fresh;

      const rByte = Math.max(0, Math.min(255, Math.round(val * 255)));
      const gByte = Math.max(0, Math.min(255, Math.round(fresh * 255)));
      const p4 = outIdx * 4;
      rgbaOut[p4] = rByte;
      rgbaOut[p4 + 1] = gByte;
      rgbaOut[p4 + 2] = rByte;
      rgbaOut[p4 + 3] = 255;
    }
  }
}
