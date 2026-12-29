// Pure policy & stateful shallow-water wetness helpers for the 3D coastal beach backdrop.
// Zero Three.js or DOM imports so every swash, drainage, and motion rule is
// unit-testable in Node and zero-allocation on the per-frame hot path.

/** Warm coastal afternoon cumulus defaults for Cloud Lab sky & wet-sand reflections. */
export const BEACH_CLOUD_DEFAULTS = Object.freeze({
  form: 'cumulus',
  preset: 'day',
  coverage: 0.36,
  density: 0.72,
  wind: 0.56,
  turbulence: 0.24,
  sunElevation: 28.0,
  sunAzimuth: 155.0,
  exposure: 1.06,
  silverLining: 0.74,
});

const BEACH_CLOUD_TIERS = Object.freeze([
  Object.freeze({ width: 512, height: 256, quality: 0.80, accumulate: true, history: 0.44, filtering: 0.36 }),
  Object.freeze({ width: 384, height: 192, quality: 0.68, accumulate: true, history: 0.40, filtering: 0.40 }),
  Object.freeze({ width: 256, height: 128, quality: 0.54, accumulate: false, history: 0.0, filtering: 0.46 }),
]);

/** Swash pulse parameters shared between GPU shoreline and CPU stateful wetness simulation. */
export const BEACH_SWASH_PULSES = Object.freeze([
  Object.freeze({ period: 3.2, phase: 0.00, amp: 11.2 }),
  Object.freeze({ period: 4.85, phase: 0.32, amp: 6.8 }),
  Object.freeze({ period: 6.65, phase: 0.67, amp: 4.0 }),
]);

export const BEACH_SWASH_SWEEP = 0.004;
export const BEACH_SWASH_RUN_PEAK = BEACH_SWASH_PULSES.reduce((acc, p) => acc + p.amp, 0);

function clampFinite(value, min, max, fallback = min) {
  if (!Number.isFinite(value)) return fallback;
  return value < min ? min : (value > max ? max : value);
}

function smoothstepCPU(edge0, edge1, x) {
  const t = clampFinite((x - edge0) / (edge1 - edge0), 0, 1, 0);
  return t * t * (3 - 2 * t);
}

/** Return the Cloud Lab coastal cumulus config for quality tier `0 | 1 | 2`. */
export function beachCloudTierConfig(tier = 0) {
  const idx = Math.max(0, Math.min(BEACH_CLOUD_TIERS.length - 1, tier | 0));
  return BEACH_CLOUD_TIERS[idx];
}

/** CPU mirror of the GPU asymmetric swash run-up at plate `along` (X) and time `t`. */
export function evaluateSwashRunUp(t, along) {
  let run = 0;
  for (let i = 0; i < BEACH_SWASH_PULSES.length; i++) {
    const p = BEACH_SWASH_PULSES[i];
    let u = (t / p.period + p.phase - along * BEACH_SWASH_SWEEP) % 1;
    if (u < 0) u += 1;
    const uprush = smoothstepCPU(0.0, 0.16, u);
    const drain = smoothstepCPU(0.62, 0.26, u);
    run += uprush * drain * p.amp;
  }
  const tide = Math.sin(t * 0.66) * 1.80;
  const lapping = Math.sin(t * 4.8 + along * 0.35) * 0.55 + Math.sin(t * 7.4 - along * 0.22) * 0.26;
  return run + tide + lapping;
}

/**
 * Monotonic C¹ phase integrator for beach swash, refracted caustics, and
 * flowmap whitewater advection. Mutates `state` in place with zero allocations.
 */
export function stepBeachMotion(state, dt, input = null) {
  const step = clampFinite(dt, 0, 0.25, 0);
  const energy = clampFinite(input && input.energy, 0, 1, 0);

  state.clock = (Number.isFinite(state.clock) ? state.clock : 0) + step;
  const swellSet = 0.86 + 0.24 * Math.sin(state.clock * 0.48 + 0.5) + 0.22 * energy;
  const clampedSet = clampFinite(swellSet, 0.65, 1.45, 1.0);

  state.causticPhase = (Number.isFinite(state.causticPhase) ? state.causticPhase : 0) + step * (2.0 + 0.50 * energy);
  state.foamFlowPhase = (Number.isFinite(state.foamFlowPhase) ? state.foamFlowPhase : 0) + step * (0.84 + 0.40 * clampedSet);
  state.swellSet = clampedSet;
  return state;
}

/**
 * Zero-allocation stateful 2D coastal wetness & foam-residue simulation over
 * `width` along-shore samples (`along in [-90, +90]`) by `height` cross-shore
 * samples (`restDist in [-32, +8]`, where `< 0` is inland sand and `> 0` is sea).
 *
 * Writes RGBA bytes into `rgbaOut`:
 *   - R: persistent sand saturation (`wetness`) that spikes to 1 when washed
 *        and drains/evaporates slowly over ~5.5 seconds.
 *   - G: lingering lacy foam residue left behind as the swash recedes.
 *   - B: thin mirror water film right behind the retreating waterline.
 */
export function stepBeachWetnessField(wetBuf, residueBuf, rgbaOut, width, height, dt, swashTime) {
  const w = width | 0;
  const h = height | 0;
  if (w <= 0 || h <= 0 || !wetBuf || !residueBuf || !rgbaOut) return;

  const step = clampFinite(dt, 0, 0.1, 1 / 60);
  const t = Number.isFinite(swashTime) ? swashTime : 0;
  const wetDrain = Math.exp(-step / 5.5);
  const resDrain = Math.exp(-step / 2.2);

  const alongMin = -90;
  const alongSpan = 180;
  const distMin = -32;
  const distSpan = 40;

  for (let x = 0; x < w; x++) {
    const along = alongMin + (x / Math.max(1, w - 1)) * alongSpan;
    const runUp = evaluateSwashRunUp(t, along);

    for (let y = 0; y < h; y++) {
      const restDist = distMin + (y / Math.max(1, h - 1)) * distSpan;
      const waterDist = restDist + runUp;
      const idx = y * w + x;

      let wet = wetBuf[idx] * wetDrain;
      let res = residueBuf[idx] * resDrain;
      let film = 0;

      if (waterDist >= 0) {
        // Actively submerged by swash or surf: instant full saturation.
        wet = 1.0;
        film = 1.0;
        // Inject foam residue near the leading/retreating swash edge.
        if (waterDist < 2.2) {
          const edgeBoost = 1.0 - waterDist / 2.2;
          res = Math.max(res, 0.45 + 0.55 * edgeBoost);
        }
      } else {
        // Exposed sand: capillary seepage slightly ahead of the waterline.
        const dryGap = -waterDist;
        if (dryGap < 1.8) {
          wet = Math.max(wet, (1.0 - dryGap / 1.8) * 0.72);
        }
        // Thin reflective film lingers briefly on high-wetness sand.
        film = wet > 0.55 ? (wet - 0.55) / 0.45 : 0;
      }

      wetBuf[idx] = wet;
      residueBuf[idx] = res;

      const p4 = idx * 4;
      rgbaOut[p4] = Math.max(0, Math.min(255, Math.round(wet * 255)));
      rgbaOut[p4 + 1] = Math.max(0, Math.min(255, Math.round(res * 255)));
      rgbaOut[p4 + 2] = Math.max(0, Math.min(255, Math.round(film * 255)));
      rgbaOut[p4 + 3] = 255;
    }
  }
}
