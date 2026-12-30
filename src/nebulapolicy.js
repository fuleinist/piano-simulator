// Pure policy & math helpers for the clean-room WebGPU/TSL volumetric Nebula
// backdrop (#191). Zero Three.js, Tone.js, or DOM imports so Node unit tests
// can exercise every tier, VRAM budget, camera pose, and motion invariant
// headlessly.

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

function finiteOr(v, fallback) {
  return Number.isFinite(v) ? v : fallback;
}

/**
 * Default artistic & physical parameters for the bipolar cosmic nebula.
 * Inspired by near-infrared bipolar outflows: twin luminous copper/teal wings,
 * a hollow central ionization cavity, and an absorbing equatorial dust belt.
 */
export const NEBULA_DEFAULTS = Object.freeze({
  wingSpan: 1.42,
  cavityRadius: 0.26,
  dustBeltThickness: 0.19,
  dustBeltTilt: 0.34,
  filamentStrength: 0.78,
  excitation: 0.85,
  dustContrast: 1.05,
  driftSpeed: 0.032,
  spinSpeed: 0.018,
  exposure: 1.08,
});

/**
 * Tiered volumetric quality ladder matching Backdrop's 3-tier system (0..2).
 *
 * - Tier 0 (Desktop): 128x64x64 RGBA8 density + illumination (~8 MB total VRAM),
 *   56 volumetric march steps, incremental 8-slab/frame compute bake.
 * - Tier 1 (Mobile / Mid): 96x48x48 RGBA8 volumes (~3.4 MB total VRAM),
 *   36 march steps, 6-slab/frame bake.
 * - Tier 2 (Low-memory / WebGL 2 fallback): analytical TSL bipolar nebula with
 *   zero 3D volume allocation and zero ray-march loop overhead.
 */
export const NEBULA_TIERS = Object.freeze([
  Object.freeze({
    tier: 0,
    grid: Object.freeze([128, 64, 64]),
    steps: 56,
    lightSteps: 16,
    bakeSlabsPerFrame: 8,
    starDensity: 1.0,
    useVolume: true,
  }),
  Object.freeze({
    tier: 1,
    grid: Object.freeze([96, 48, 48]),
    steps: 36,
    lightSteps: 12,
    bakeSlabsPerFrame: 6,
    starDensity: 0.7,
    useVolume: true,
  }),
  Object.freeze({
    tier: 2,
    grid: Object.freeze([0, 0, 0]),
    steps: 0,
    lightSteps: 0,
    bakeSlabsPerFrame: 0,
    starDensity: 0.45,
    useVolume: false,
  }),
]);

/** Return the frozen tier configuration for `tier` (clamped to 0..2). */
export function nebulaTierConfig(tier = 0) {
  const idx = Math.round(clamp(finiteOr(tier, 0), 0, NEBULA_TIERS.length - 1));
  return NEBULA_TIERS[idx];
}

/**
 * Exact steady-state VRAM footprint in bytes for the two packed RGBA8 3D
 * volumes (density/morphology + pre-baked illumination) at `tier`.
 * Stays well below 16 MB on all tiers so the backdrop coexists cleanly with
 * the grand piano, VRM character, PMREM probes, GTAO, SSR, and SMAA.
 */
export function nebulaVramBytes(tier = 0) {
  const cfg = nebulaTierConfig(tier);
  if (!cfg.useVolume) return 0;
  const [w, h, d] = cfg.grid;
  const voxels = w * h * d;
  // Two RGBA8 (4 bytes/voxel) 3D storage textures: density + illumination.
  return voxels * 4 * 2;
}

/**
 * Compute how many incremental compute frames are needed to finish baking
 * both 3D volumes (density pass + illumination pass) at `tier`.
 */
export function nebulaBakeFrames(tier = 0) {
  const cfg = nebulaTierConfig(tier);
  if (!cfg.useVolume || cfg.bakeSlabsPerFrame <= 0) return 0;
  const depth = cfg.grid[2];
  return Math.ceil(depth / cfg.bakeSlabsPerFrame) * 2;
}

/**
 * Map a piano stage camera (`{ position: [x,y,z], forward: [x,y,z], fov }`)
 * into a bounded nebula view pose (`out`) with gentle parallax.
 * Keeps the luminous bipolar core framed behind the fallboard/horizon across
 * all 5 presets (`top`, `perform`, `front`, `side`, `close`) without letting
 * the camera clip inside the bright central star.
 */
export function stageCameraToNebulaPose(stageCam, out = null) {
  const target = out || {
    yaw: 0,
    pitch: 0.08,
    fov: 48,
    parallaxX: 0,
    parallaxY: 0,
    coreOffsetY: 0.14,
  };

  if (!stageCam || !stageCam.forward) {
    target.yaw = 0;
    target.pitch = 0.08;
    target.fov = 48;
    target.parallaxX = 0;
    target.parallaxY = 0;
    target.coreOffsetY = 0.14;
    return target;
  }

  const fx = finiteOr(stageCam.forward[0], 0);
  const fy = finiteOr(stageCam.forward[1], 0);
  const fz = finiteOr(stageCam.forward[2], -1);
  const len = Math.hypot(fx, fy, fz) || 1;
  const nx = fx / len;
  const ny = fy / len;
  const nz = fz / len;

  // Gentle angular parallax derived from camera forward vector, damped so
  // steep top-down piano views still look into a rich cosmic canopy.
  const rawYaw = Math.atan2(nx, -nz);
  const rawPitch = Math.asin(clamp(ny, -0.98, 0.98));

  const px = stageCam.position ? finiteOr(stageCam.position[0], 0) : 0;
  const py = stageCam.position ? finiteOr(stageCam.position[1], 18) : 18;

  target.yaw = clamp(rawYaw * 0.42, -0.95, 0.95);
  target.pitch = clamp(rawPitch * 0.35 + 0.10, -0.52, 0.58);
  target.fov = clamp(finiteOr(stageCam.fov, 48), 32, 72);
  target.parallaxX = clamp(px * 0.0045, -0.28, 0.28);
  target.parallaxY = clamp((py - 18) * 0.0035, -0.18, 0.22);
  // Shift the core slightly upward in wide views so it crowns the piano lid.
  target.coreOffsetY = clamp(0.14 - rawPitch * 0.06, 0.06, 0.22);
  return target;
}

/**
 * Integrate monotonic nebula drift, slow rotation, and MIDI-coupled excitation
 * in place with zero hot-path allocations. Clamps non-finite inputs and
 * oversized frame deltas so tab switches never cause visual pops.
 */
export function stepNebulaMotion(state, dt, input = null) {
  const safeDt = clamp(finiteOr(dt, 0), 0, 0.1);
  const driftSpeed = clamp(finiteOr(input && input.driftSpeed, NEBULA_DEFAULTS.driftSpeed), 0, 0.25);
  const spinSpeed = clamp(finiteOr(input && input.spinSpeed, NEBULA_DEFAULTS.spinSpeed), 0, 0.25);
  const energy = clamp(finiteOr(input && input.energy, 0), 0, 1);
  const reduced = Boolean(input && input.reducedMotion);
  const motionScale = reduced ? 0.12 : 1.0;

  state.clock = finiteOr(state.clock, 0) + safeDt * motionScale;
  state.phase = finiteOr(state.phase, 0) + safeDt * motionScale * (driftSpeed + energy * 0.018);
  state.rotation = finiteOr(state.rotation, 0) + safeDt * motionScale * (spinSpeed + energy * 0.010);

  // Smooth exponential attack/release for MIDI excitation pulse.
  const targetPulse = energy;
  const currentPulse = clamp(finiteOr(state.pulse, 0), 0, 1);
  const alpha = safeDt > 0 ? 1 - Math.exp(-safeDt * (targetPulse > currentPulse ? 9.0 : 3.2)) : 0;
  state.pulse = clamp(currentPulse + (targetPulse - currentPulse) * alpha, 0, 1);
  return state;
}

/**
 * Derive per-frame shader uniform parameters from current motion state and
 * MIDI energy/pitch balance, reusing `out` for zero GC pressure.
 */
export function nebulaSimParams(input, out = null) {
  const target = out || {
    excitation: NEBULA_DEFAULTS.excitation,
    dustContrast: NEBULA_DEFAULTS.dustContrast,
    wingGlow: 1.0,
    warmth: 0.5,
    driftX: 0,
    driftY: 0,
  };
  const base = (input && input.base) || NEBULA_DEFAULTS;
  const phase = finiteOr(input && input.phase, 0);
  const pulse = clamp(finiteOr(input && input.pulse, 0), 0, 1);
  const pitchBalance = clamp(finiteOr(input && input.pitchBalance, 0.5), 0, 1);

  target.excitation = clamp(finiteOr(base.excitation, NEBULA_DEFAULTS.excitation) + pulse * 0.42, 0.4, 1.8);
  target.dustContrast = clamp(finiteOr(base.dustContrast, NEBULA_DEFAULTS.dustContrast) - pulse * 0.08, 0.6, 1.5);
  target.wingGlow = clamp(0.92 + pulse * 0.36, 0.6, 1.6);
  target.warmth = clamp(0.32 + pitchBalance * 0.46 + pulse * 0.12, 0.0, 1.0);
  target.driftX = Math.sin(phase * 0.7) * 0.045;
  target.driftY = Math.cos(phase * 0.53) * 0.032;
  return target;
}
