// Pure policy & motion-integration helpers for the 3D winter pine forest backdrop.
// Zero Three.js or DOM imports so every gust-coupling curve and monotonic phase
// integrator is unit-testable in Node and zero-allocation on the per-frame hot path.

/** Winter twilight volumetric cloud defaults for the forest sky dome. */
export const FOREST_CLOUD_DEFAULTS = Object.freeze({
  form: 'stratus',
  preset: 'dusk',
  coverage: 0.52,
  density: 0.72,
  wind: 0.32,
  turbulence: 0.26,
  sunElevation: 7.5,
  sunAzimuth: 176.0,
  exposure: 1.05,
  silverLining: 0.58,
});

const FOREST_CLOUD_TIERS = Object.freeze([
  Object.freeze({ width: 512, height: 256, quality: 0.80, accumulate: true, history: 0.44, filtering: 0.36 }),
  Object.freeze({ width: 384, height: 192, quality: 0.66, accumulate: true, history: 0.40, filtering: 0.40 }),
  Object.freeze({ width: 256, height: 128, quality: 0.52, accumulate: false, history: 0.0, filtering: 0.46 }),
]);

function clampFinite(value, min, max, fallback = min) {
  if (!Number.isFinite(value)) return fallback;
  return value < min ? min : (value > max ? max : value);
}

/** Return the Cloud Lab volumetric sky configuration for quality tier `0 | 1 | 2`. */
export function forestCloudTierConfig(tier = 0) {
  const idx = Math.max(0, Math.min(FOREST_CLOUD_TIERS.length - 1, tier | 0));
  return FOREST_CLOUD_TIERS[idx];
}

/**
 * Monotonic C¹ phase & damped canopy-bend integrator for the winter forest.
 * Mutates `state` in place (zero allocations) so gust surges smoothly bend pine
 * trunks along the storm vector, accelerate high-frequency bough flutter, and
 * drive drifting valley mist & ground spindrift without ever jumping backward.
 *
 * @param {object} state  Mutable `{ clock, windPhase, flutterPhase, mistPhase, spindriftPhase, canopyBendX, canopyBendY, gustSmooth }`
 * @param {number} dt     Frame delta in seconds
 * @param {object} input  `{ gust, crossSpeed, flightFactor, dirX, dirY }`
 */
export function stepForestMotion(state, dt, input = {}) {
  const step = clampFinite(dt, 0, 0.1, 0);
  const gust = clampFinite(input.gust, 0, 1.5, 0);
  const crossSpeed = clampFinite(input.crossSpeed, -40, 40, 0);
  const flightFactor = clampFinite(input.flightFactor, 0, 2, 1);
  const dirX = clampFinite(input.dirX, -1, 1, 0);
  const dirY = clampFinite(input.dirY, -1, 1, 1);

  if (!Number.isFinite(state.clock)) state.clock = 0;
  if (!Number.isFinite(state.windPhase)) state.windPhase = 0;
  if (!Number.isFinite(state.flutterPhase)) state.flutterPhase = 0;
  if (!Number.isFinite(state.mistPhase)) state.mistPhase = 0;
  if (!Number.isFinite(state.spindriftPhase)) state.spindriftPhase = 0;
  if (!Number.isFinite(state.canopyBendX)) state.canopyBendX = 0;
  if (!Number.isFinite(state.canopyBendY)) state.canopyBendY = 0;
  if (!Number.isFinite(state.gustSmooth)) state.gustSmooth = 0;

  if (step > 0) {
    state.clock += step;
    // Monotonic phase rates: calm sway/mist continue softly even when flight slows.
    const windRate = 1.28 + gust * 1.45;
    const flutterRate = 3.8 + gust * 5.2;
    const mistRate = 0.24 + flightFactor * 0.28 + gust * 0.22;
    const spindriftRate = 0.65 + flightFactor * 0.85 + gust * 1.65;

    state.windPhase += step * windRate;
    state.flutterPhase += step * flutterRate;
    state.mistPhase += step * mistRate;
    state.spindriftPhase += step * spindriftRate;

    // Exponentially damped canopy lean along crosswind + headwind drag so trees
    // bend with physical inertia during gusts and rebound smoothly in lulls.
    const horizLen = Math.hypot(dirX, dirY) || 1;
    const fx = dirX / horizLen;
    const fy = dirY / horizLen;
    const px = -fy;
    const py = fx;

    const headDrag = (0.28 + gust * 1.15) * Math.min(1.4, flightFactor);
    const crossLean = crossSpeed * 0.14;
    const targetBendX = clampFinite(-fx * headDrag + px * crossLean, -2.4, 2.4, 0);
    const targetBendY = clampFinite(-fy * headDrag + py * crossLean, -2.4, 2.4, 0);

    const alphaBend = 1 - Math.exp(-step * 3.4);
    const alphaGust = 1 - Math.exp(-step * 4.2);
    state.canopyBendX += (targetBendX - state.canopyBendX) * alphaBend;
    state.canopyBendY += (targetBendY - state.canopyBendY) * alphaBend;
    state.gustSmooth += (gust - state.gustSmooth) * alphaGust;
  }

  return state;
}

/** Bounded per-flake speed variation around the blizzard stream speed. */
export const SNOW_SPEED_MULT_MIN = 0.8;
export const SNOW_SPEED_MULT_MAX = 1.4;
/** Base stream speed multiplier over the blizzard wind vector (`>= 1.5` at flightFactor 1). */
export const SNOW_STREAM_BASE_MULT = 1.55;
/** Additional stream speed multiplier at peak gust (`gust = 1`). */
export const SNOW_STREAM_GUST_BOOST = 0.55;
/** Max along-wind surge flutter amplitude as a fraction of 1 s drift distance (`<= 0.12`). */
export const SNOW_ALONG_FLUTTER_SHARE = 0.04;

/**
 * Pure plate-frame blizzard snowflake stream velocity helper.
 * Scales the blizzard wind vector (`storm.uSnowVel`) strictly along its own
 * direction so every flake streams fast in ONE direction with zero cross-wind
 * oscillation, scaling monotonically with the gust envelope and staying within
 * the bounded per-flake `speedMult` band `[0.8, 1.4]`.
 *
 * Reuses `out` when provided for zero hot-path allocations in `ForestWorld.update()`.
 *
 * @param {object} input  `{ wind: { x, y, z } | [x, y, z], gust?: number, speedMult?: number }`
 * @param {object|null} [out] Optional pre-allocated destination object
 * @returns {{ x: number, y: number, z: number, speed: number, scale: number, dirX: number, dirY: number, dirZ: number, flutterAmp: number }}
 */
export function snowStreamVelocity(input = {}, out = null) {
  const dst = out || { x: 0, y: 0, z: 0, speed: 0, scale: 1, dirX: 0, dirY: 0, dirZ: 0, flutterAmp: 0 };
  const w = input && input.wind;
  const rawX = Array.isArray(w) ? w[0] : (w ? w.x : 0);
  const rawY = Array.isArray(w) ? w[1] : (w ? w.y : 0);
  const rawZ = Array.isArray(w) ? w[2] : (w ? w.z : 0);
  const wx = Number.isFinite(rawX) ? rawX : 0;
  const wy = Number.isFinite(rawY) ? rawY : 0;
  const wz = Number.isFinite(rawZ) ? rawZ : 0;

  const gust = clampFinite(input ? input.gust : 0, 0, 1.5, 0);
  const speedMult = clampFinite(
    input && input.speedMult !== undefined ? input.speedMult : 1.0,
    SNOW_SPEED_MULT_MIN,
    SNOW_SPEED_MULT_MAX,
    1.0,
  );

  const gustMult = SNOW_STREAM_BASE_MULT + SNOW_STREAM_GUST_BOOST * gust;
  const scale = gustMult * speedMult;
  const vx = wx * scale;
  const vy = wy * scale;
  const vz = wz * scale;
  const speed = Math.hypot(vx, vy, vz);

  if (speed > 1e-6) {
    dst.dirX = vx / speed;
    dst.dirY = vy / speed;
    dst.dirZ = vz / speed;
  } else {
    dst.dirX = 0;
    dst.dirY = 0;
    dst.dirZ = 0;
  }

  dst.x = vx;
  dst.y = vy;
  dst.z = vz;
  dst.speed = speed;
  dst.scale = scale;
  dst.flutterAmp = speed * SNOW_ALONG_FLUTTER_SHARE;
  return dst;
}
