// Pure policy helpers for the golden-hour mirror salt lake backdrop.
// Zero Three.js or DOM dependencies so every formula is unit-testable in Node
// and safe to call every frame with zero heap allocations.

/** Golden-hour volumetric cloud defaults tuned for the Salar de Uyuni mirror lake. */
export const LAKE_CLOUD_DEFAULTS = Object.freeze({
  form: 'cirrus',
  preset: 'gold',
  coverage: 0.44,
  density: 0.74,
  wind: 0.24,
  turbulence: 0.22,
  sunElevation: 8.5,
  sunAzimuth: 172.0,
  exposure: 1.06,
  silverLining: 0.68,
});

/** Per-tier offscreen Cloud Lab volumetric sky settings for the lake dome & mirror reflection. */
const LAKE_CLOUD_TIERS = Object.freeze([
  Object.freeze({ width: 512, height: 256, quality: 0.85, accumulate: true, history: 0.46, filtering: 0.34 }),
  Object.freeze({ width: 384, height: 192, quality: 0.72, accumulate: true, history: 0.42, filtering: 0.38 }),
  Object.freeze({ width: 256, height: 128, quality: 0.58, accumulate: false, history: 0.0, filtering: 0.44 }),
]);

/** Clamp a numeric value to `[min, max]`, returning `fallback` on non-finite input. */
function clampFinite(value, min, max, fallback = min) {
  if (!Number.isFinite(value)) return fallback;
  return value < min ? min : (value > max ? max : value);
}

/** Return the Cloud Lab volumetric sky configuration for quality tier `0 | 1 | 2`. */
export function lakeCloudTierConfig(tier = 0) {
  const idx = Math.max(0, Math.min(LAKE_CLOUD_TIERS.length - 1, tier | 0));
  return LAKE_CLOUD_TIERS[idx];
}

/**
 * Dual-layer panoramic distant mountain ridge elevation profile in `[0.04, 1.0]`
 * as a function of azimuth `theta = atan2(worldX, -worldZ)`.
 *   - `layer = 0`: far snow-dusted alpine range with a low saddle behind the sun
 *   - `layer = 1`: closer indigo-violet foothills adding atmospheric parallax
 */
export function lakeRidgeHeight(theta, layer = 0) {
  const t = Number.isFinite(theta) ? theta : 0;
  if (layer === 1) {
    const rightFoot = Math.exp(-Math.pow((t - 0.38) / 0.42, 2)) * 0.72;
    const leftFoot = Math.exp(-Math.pow((t + 0.54) / 0.36, 2)) * 0.62;
    const baseRoll = 0.14 + Math.sin(t * 4.0 - 0.5) * 0.06;
    const detail = (
      Math.sin(t * 11.0 + 1.4) * 0.34
      + Math.cos(t * 21.0 - 0.8) * 0.22
      + Math.sin(t * 33.0 + 0.5) * 0.08
    ) * 0.5 + 0.5;
    const sunGap = 1.0 - Math.exp(-Math.pow((t + 0.13) / 0.18, 2)) * 0.72;
    const env = (Math.max(rightFoot, leftFoot) * 0.78 + baseRoll) * sunGap;
    return clampFinite(env * (detail * 0.68 + 0.32), 0.04, 1.0, 0.04);
  }

  const rightRange = Math.exp(-Math.pow((t - 0.24) / 0.34, 2));
  const leftRange = Math.exp(-Math.pow((t + 0.46) / 0.38, 2)) * 0.55;
  const farFlanks = 0.18 + Math.sin(t * 3.0 + 0.7) * 0.08;
  const peaks = (
    Math.sin(t * 9.0 - 0.6) * 0.36
    + Math.cos(t * 17.0 + 1.1) * 0.20
    + Math.sin(t * 29.0 - 2.2) * 0.09
  ) * 0.5 + 0.5;
  const sunSaddle = 1.0 - Math.exp(-Math.pow((t + 0.13) / 0.12, 2)) * 0.55;
  const envelope = (Math.max(rightRange, leftRange) * 0.82 + farFlanks) * sunSaddle;
  return clampFinite(envelope * (peaks * 0.72 + 0.28), 0.04, 1.0, 0.04);
}

/**
 * Evaluate the smooth cat's-paw wind breeze envelope in `[0.18, 1.0]` at
 * elapsed clock `clockSec`. Produces gentle calm mirror spells alternating
 * with passing breeze streaks across the lake surface.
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
 * cat's-paw breeze patches, and drifting valley fog. Mutates `state` in place
 * with zero allocations so gust speed changes never snap ripples backward.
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
