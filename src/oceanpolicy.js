// Pure policy & spectral wave helpers for the 3D blue-hour ocean backdrop.
// Zero Three.js or DOM imports so every spectral formula, monotonic gust
// integrator, and persistent foam advection step is Node-testable and
// zero-allocation on the per-frame hot path.

/** Blue-hour dusk volumetric cloud defaults for Cloud Lab sky & water reflection. */
export const OCEAN_CLOUD_DEFAULTS = Object.freeze({
  form: 'stratus',
  preset: 'dusk',
  coverage: 0.48,
  density: 0.78,
  wind: 0.68,
  turbulence: 0.28,
  sunElevation: 6.0,
  sunAzimuth: 168.0,
  exposure: 1.04,
  silverLining: 0.62,
});

const OCEAN_CLOUD_TIERS = Object.freeze([
  Object.freeze({ width: 512, height: 256, quality: 0.82, accumulate: true, history: 0.44, filtering: 0.36 }),
  Object.freeze({ width: 384, height: 192, quality: 0.68, accumulate: true, history: 0.40, filtering: 0.40 }),
  Object.freeze({ width: 256, height: 128, quality: 0.54, accumulate: false, history: 0.0, filtering: 0.46 }),
]);

/**
 * 10-band JONSWAP-inspired directional spectral wave cascades in plate XY
 * (world XZ = (x, -y)). Uses deep-water gravity dispersion (omega ~ sqrt(g * k))
 * and Hasselman directional spreading across macro swell, wind-sea, and chop.
 */
export const OCEAN_SPECTRUM = Object.freeze([
  Object.freeze({ dir: [0.18, -0.984], freq: 0.19, speed: 0.96, amp: 1.68, steep: 0.36, orbital: 0.36, weight: 0.24, fadeNear: 88, fadeFar: 270 }),
  Object.freeze({ dir: [-0.36, -0.933], freq: 0.31, speed: 1.22, amp: 1.16, steep: 0.34, orbital: 0.32, weight: 0.18, fadeNear: 72, fadeFar: 230 }),
  Object.freeze({ dir: [0.49, -0.872], freq: 0.48, speed: 1.52, amp: 0.76, steep: 0.30, orbital: 0.28, weight: 0.14, fadeNear: 58, fadeFar: 185 }),
  Object.freeze({ dir: [-0.62, -0.785], freq: 0.72, speed: 1.86, amp: 0.48, steep: 0.27, orbital: 0.24, weight: 0.11, fadeNear: 44, fadeFar: 145 }),
  Object.freeze({ dir: [0.71, -0.704], freq: 1.04, speed: 2.24, amp: 0.30, steep: 0.24, orbital: 0.20, weight: 0.09, fadeNear: 34, fadeFar: 112 }),
  Object.freeze({ dir: [-0.79, -0.613], freq: 1.46, speed: 2.66, amp: 0.20, steep: 0.21, orbital: 0.16, weight: 0.07, fadeNear: 25, fadeFar: 86 }),
  Object.freeze({ dir: [0.88, -0.475], freq: 1.98, speed: 3.10, amp: 0.136, steep: 0.18, orbital: 0.13, weight: 0.06, fadeNear: 19, fadeFar: 66 }),
  Object.freeze({ dir: [-0.24, -0.971], freq: 2.62, speed: 3.56, amp: 0.092, steep: 0.16, orbital: 0.10, weight: 0.05, fadeNear: 15, fadeFar: 52 }),
  Object.freeze({ dir: [0.34, -0.940], freq: 3.38, speed: 4.04, amp: 0.064, steep: 0.14, orbital: 0.08, weight: 0.035, fadeNear: 12, fadeFar: 42 }),
  Object.freeze({ dir: [-0.51, -0.860], freq: 4.25, speed: 4.54, amp: 0.044, steep: 0.12, orbital: 0.065, weight: 0.025, fadeNear: 10, fadeFar: 34 }),
]);

function clampFinite(value, min, max, fallback = min) {
  if (!Number.isFinite(value)) return fallback;
  return value < min ? min : (value > max ? max : value);
}

/** Return the Cloud Lab volumetric dusk sky config for quality tier `0 | 1 | 2`. */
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
 * Zero-allocation persistent foam advection step on a small periodic 2D grid
 * (`size x size`). Injects breaking-crest whitecaps where synthetic spectral
 * swell energy crosses threshold, advects existing foam along the dominant
 * wind-swell velocity, and decays trails exponentially so foam lingers and
 * stretches in troughs instead of popping out instantaneously.
 */
export function stepOceanFoamField(foamA, foamB, rgbaOut, size, dt, swellPhase, seaState = 1.0) {
  const n = size | 0;
  if (n <= 0 || !foamA || !foamB || !rgbaOut) return;
  const step = clampFinite(dt, 0, 0.1, 1 / 60);
  const decay = Math.exp(-step * 0.64);
  const advectY = step * (1.8 + 0.90 * seaState);
  const advectX = step * 0.36 * seaState;
  const ph = Number.isFinite(swellPhase) ? swellPhase : 0;
  const invN = 1 / n;

  for (let y = 0; y < n; y++) {
    // Semi-Lagrangian backward trace in periodic tile coordinates.
    let sy = y - advectY * n * 0.08;
    sy = ((sy % n) + n) % n;
    const y0 = Math.floor(sy);
    const y1 = (y0 + 1) % n;
    const fy = sy - y0;
    const vNorm = y * invN * Math.PI * 2;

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

      // Inject lacy breaking-crest foam packets from interfering spectral swell bands.
      const uNorm = x * invN * Math.PI * 2;
      const crestA = Math.sin(uNorm * 2.0 - vNorm * 3.0 - ph * 1.15);
      const crestB = Math.cos(uNorm * 3.0 + vNorm * 2.0 - ph * 1.62 + 0.9);
      const crestC = Math.sin(uNorm * 5.0 - vNorm * 4.0 - ph * 2.18);
      const breakSignal = (crestA * 0.48 + crestB * 0.34 + crestC * 0.18) * seaState;
      if (breakSignal > 0.56) {
        const inject = Math.min(1.0, (breakSignal - 0.56) * 2.2) * step * 2.6;
        val = Math.min(1.0, val + inject);
      }

      const outIdx = y * n + x;
      foamB[outIdx] = val;

      const byte = Math.max(0, Math.min(255, Math.round(val * 255)));
      const p4 = outIdx * 4;
      rgbaOut[p4] = byte;
      rgbaOut[p4 + 1] = byte;
      rgbaOut[p4 + 2] = byte;
      rgbaOut[p4 + 3] = 255;
    }
  }
}
