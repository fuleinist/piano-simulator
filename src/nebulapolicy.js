// Pure policy & math helpers for the clean-room WebGPU/TSL volumetric Nebula
// backdrop (#191). Zero Three.js, Tone.js, or DOM imports so Node unit tests
// can exercise every tier, VRAM budget, flythrough pose, and motion invariant
// headlessly.

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

function finiteOr(v, fallback) {
  return Number.isFinite(v) ? v : fallback;
}

/**
 * Default artistic & physical parameters for the stellar-nursery slow flythrough.
 * Inspired by deep-space stellar nurseries: towering dark molecular dust cliffs
 * with incandescent gold-copper ionization fronts, an open sapphire-indigo
 * cavity lit by a 4-star O/B quartet, lifting cyan/rose filaments, and embedded
 * crimson protostar embers.
 */
export const NEBULA_DEFAULTS = Object.freeze({
  flySpeed: 0.045,
  swayAmp: 0.24,
  riseAmp: 0.09,
  rollAmp: 0.032,
  filamentStrength: 0.88,
  excitation: 0.96,
  dustContrast: 1.18,
  driftSpeed: 0.045,
  spinSpeed: 0.022,
  exposure: 1.12,
});

/**
 * Tiered volumetric quality ladder matching Backdrop's 3-tier system (0..2).
 *
 * - Tier 0 (Desktop WebGPU): 128x64x64 seamless periodic RGBA8 density +
 *   illumination volumes (~8 MB total VRAM), 40 adaptive ray-march steps with
 *   early-out transmittance cutoff, incremental 8-slab/frame compute bake.
 * - Tier 1 (Mobile / Mid WebGPU): 96x48x48 RGBA8 volumes (~3.4 MB total VRAM),
 *   26 adaptive march steps, 6-slab/frame bake.
 * - Tier 2 (Low-memory / WebGL 2 fallback): multi-layer parallax analytical
 *   TSL stellar-nursery flythrough with zero 3D volume allocation.
 */
export const NEBULA_TIERS = Object.freeze([
  Object.freeze({
    tier: 0,
    grid: Object.freeze([128, 64, 64]),
    steps: 40,
    lightSteps: 14,
    bakeSlabsPerFrame: 8,
    starDensity: 1.0,
    useVolume: true,
  }),
  Object.freeze({
    tier: 1,
    grid: Object.freeze([96, 48, 48]),
    steps: 26,
    lightSteps: 10,
    bakeSlabsPerFrame: 6,
    starDensity: 0.72,
    useVolume: true,
  }),
  Object.freeze({
    tier: 2,
    grid: Object.freeze([0, 0, 0]),
    steps: 0,
    lightSteps: 0,
    bakeSlabsPerFrame: 0,
    starDensity: 0.55,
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
 * volumes (seamless periodic density/filaments + pre-baked directional
 * illumination/AO) at `tier`. Stays well below 16 MB on all tiers so the
 * backdrop coexists cleanly with the grand piano, VRM character, PMREM probes,
 * GTAO, SSR, and SMAA.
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
 * Keeps the luminous cavity and dust ridge framed cleanly behind the piano
 * across all 5 presets (`top`, `perform`, `front`, `side`, `close`).
 */
export function stageCameraToNebulaPose(stageCam, out = null) {
  const target = out || {
    yaw: 0,
    pitch: 0.06,
    fov: 48,
    parallaxX: 0,
    parallaxY: 0,
    coreOffsetY: 0.12,
  };

  if (!stageCam || !stageCam.forward) {
    target.yaw = 0;
    target.pitch = 0.06;
    target.fov = 48;
    target.parallaxX = 0;
    target.parallaxY = 0;
    target.coreOffsetY = 0.12;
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
  // steep top-down piano views still look straight down the cosmic corridor.
  const rawYaw = Math.atan2(nx, -nz);
  const rawPitch = Math.asin(clamp(ny, -0.98, 0.98));

  const px = stageCam.position ? finiteOr(stageCam.position[0], 0) : 0;
  const py = stageCam.position ? finiteOr(stageCam.position[1], 18) : 18;

  target.yaw = clamp(rawYaw * 0.36, -0.82, 0.82);
  target.pitch = clamp(rawPitch * 0.30 + 0.08, -0.45, 0.52);
  target.fov = clamp(finiteOr(stageCam.fov, 48), 34, 70);
  target.parallaxX = clamp(px * 0.0045, -0.26, 0.26);
  target.parallaxY = clamp((py - 18) * 0.0032, -0.16, 0.20);
  target.coreOffsetY = clamp(0.12 - rawPitch * 0.05, 0.06, 0.20);
  return target;
}

/**
 * Compute the continuous slow-flythrough 3D camera pose (`eyeX, eyeY, eyeZ`
 * plus subtle weave `yaw, pitch, roll`) from monotonic `phase` and the damped
 * `stagePose`, reusing `out` for zero hot-path allocations.
 *
 * The eye glides smoothly forward along `-Z` through the repeating 3D stellar
 * nursery corridor while tracing a gentle S-curve past the backlit dust cliffs
 * and ionized sapphire cavity.
 */
export function nebulaFlythroughPose(phase, stagePose, out = null) {
  const target = out || {
    eyeX: 0,
    eyeY: 0,
    eyeZ: 0,
    yaw: 0,
    pitch: 0.06,
    roll: 0,
    fov: 48,
  };

  const p = finiteOr(phase, 0);
  const sp = stagePose || null;
  const baseYaw = sp ? finiteOr(sp.yaw, 0) : 0;
  const basePitch = sp ? finiteOr(sp.pitch, 0.06) : 0.06;
  const baseFov = sp ? finiteOr(sp.fov, 48) : 48;
  const parX = sp ? finiteOr(sp.parallaxX, 0) : 0;
  const parY = sp ? finiteOr(sp.parallaxY, 0) : 0;

  const sway = Math.sin(p * 0.52) * NEBULA_DEFAULTS.swayAmp;
  const swayVel = Math.cos(p * 0.52);
  const rise = Math.cos(p * 0.37) * NEBULA_DEFAULTS.riseAmp;
  const riseVel = -Math.sin(p * 0.37);

  // Continuous slow forward glide into -Z with gentle S-curve lateral weave.
  target.eyeX = sway + parX * 0.65;
  target.eyeY = 0.06 + rise + parY * 0.55;
  target.eyeZ = -p * 1.35;

  // Look slightly into the curve and add a delicate cinema roll.
  target.yaw = clamp(baseYaw * 0.55 + swayVel * 0.095, -0.95, 0.95);
  target.pitch = clamp(basePitch * 0.48 + riseVel * 0.042, -0.52, 0.58);
  target.roll = clamp(Math.sin(p * 0.52) * NEBULA_DEFAULTS.rollAmp, -0.06, 0.06);
  target.fov = clamp(baseFov, 34, 70);
  return target;
}

/**
 * Integrate monotonic nebula flythrough progress, weave rotation, and
 * MIDI-coupled excitation in place with zero hot-path allocations. Clamps
 * non-finite inputs and oversized frame deltas so tab switches never pop.
 */
export function stepNebulaMotion(state, dt, input = null) {
  const safeDt = clamp(finiteOr(dt, 0), 0, 0.1);
  const flySpeed = clamp(
    finiteOr(input && (input.flySpeed ?? input.driftSpeed), NEBULA_DEFAULTS.flySpeed),
    0,
    0.25,
  );
  const spinSpeed = clamp(finiteOr(input && input.spinSpeed, NEBULA_DEFAULTS.spinSpeed), 0, 0.25);
  const energy = clamp(finiteOr(input && input.energy, 0), 0, 1);
  const reduced = Boolean(input && input.reducedMotion);
  const motionScale = reduced ? 0.12 : 1.0;

  state.clock = finiteOr(state.clock, 0) + safeDt * motionScale;
  state.phase = finiteOr(state.phase, 0) + safeDt * motionScale * (flySpeed + energy * 0.014);
  state.rotation = finiteOr(state.rotation, 0) + safeDt * motionScale * (spinSpeed + energy * 0.008);

  // Smooth exponential attack/release for MIDI excitation pulse.
  const targetPulse = energy;
  const currentPulse = clamp(finiteOr(state.pulse, 0), 0, 1);
  const alpha = safeDt > 0 ? 1 - Math.exp(-safeDt * (targetPulse > currentPulse ? 8.5 : 3.0)) : 0;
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

  target.excitation = clamp(finiteOr(base.excitation, NEBULA_DEFAULTS.excitation) + pulse * 0.42, 0.4, 1.85);
  target.dustContrast = clamp(finiteOr(base.dustContrast, NEBULA_DEFAULTS.dustContrast) - pulse * 0.06, 0.65, 1.55);
  target.wingGlow = clamp(1.0 + pulse * 0.34, 0.65, 1.65);
  target.warmth = clamp(0.34 + pitchBalance * 0.46 + pulse * 0.12, 0.0, 1.0);
  target.driftX = Math.sin(phase * 0.52) * 0.055;
  target.driftY = Math.cos(phase * 0.37) * 0.036;
  return target;
}
