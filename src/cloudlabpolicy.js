// Pure Node-testable policy for integrating lovisdotio/cloud-lab into the
// Clouds backdrop world: default cloud family and golden-hour lighting rig,
// per-tier resolution/quality/denoising scaling, stage-to-Cloud-Lab camera
// mapping across all 5 camera presets (top, perform, front, side, close),
// continuous wind-gust integration, and MIDI-reactive modulation.
// Zero Three.js or DOM imports.

/** Default Cloud Lab scene configuration matched to BACKDROPS.clouds golden-hour lighting. */
export const CLOUD_LAB_DEFAULTS = Object.freeze({
  cloud: 'sea',
  lighting: 'gold',
  seed: 18,
  density: 1.0,
  erosion: 1.38,
  wind: 1.4,
  shear: 0.48,
  lift: 0.62,
  swirl: 0.36,
  scattering: 1.05,
  rays: 1.1,
  haze: 1.0,
  exposure: 0.0,
});

/**
 * Per-tier Cloud Lab resolution caps, raymarch quality, motion-safe temporal
 * accumulation history, and range-weighted bilateral denoising strength.
 * Lower temporal history paired with bilateral filtering eliminates ghosting
 * trails while clouds drift naturally across the sky.
 */
export const CLOUD_LAB_TIERS = Object.freeze([
  Object.freeze({ quality: 1, scale: 0.75, maxWidth: 960, maxHeight: 540, accumulate: true, history: 0.42, filtering: 0.36 }),
  Object.freeze({ quality: 0, scale: 0.55, maxWidth: 640, maxHeight: 360, accumulate: true, history: 0.34, filtering: 0.64 }),
  Object.freeze({ quality: 0, scale: 0.40, maxWidth: 480, maxHeight: 270, accumulate: true, history: 0.28, filtering: 0.74 }),
]);

const MIN_WIDTH = 160;
const MIN_HEIGHT = 90;
const MAX_PITCH_RAD = 1.54; // ~88.2 deg; keeps Cloud Lab's up-vector well-defined in straight-down top view.
const STAGE_TO_KM = 0.025;
const ANCHOR_POS = Object.freeze([0, 3.6, -4.2]);
const DEFAULT_WIND_X = 0.923;
const DEFAULT_WIND_Y = 0.385;

/** Return the frozen Cloud Lab tier configuration for a quality tier (clamped to 0..2). */
export function cloudLabTierConfig(tier = 0) {
  const idx = Math.max(0, Math.min(CLOUD_LAB_TIERS.length - 1, Number.isFinite(tier) ? (tier | 0) : 0));
  return CLOUD_LAB_TIERS[idx];
}

/**
 * Compute integer `[width, height]` for Cloud Lab's offscreen WebGL 2 canvas
 * from the stage drawing buffer size and quality tier, preserving aspect ratio
 * and capping pixel count to protect 60 FPS frame pacing.
 */
export function cloudLabCanvasSize(targetW, targetH, tier = 0) {
  const cfg = cloudLabTierConfig(tier);
  const rawW = Number.isFinite(targetW) && targetW > 0 ? targetW : 960;
  const rawH = Number.isFinite(targetH) && targetH > 0 ? targetH : 540;
  let w = rawW * cfg.scale;
  let h = rawH * cfg.scale;

  const down = Math.min(1, cfg.maxWidth / Math.max(w, 1), cfg.maxHeight / Math.max(h, 1));
  w *= down;
  h *= down;

  const width = Math.max(MIN_WIDTH, Math.min(cfg.maxWidth, Math.round(w)));
  const height = Math.max(MIN_HEIGHT, Math.min(cfg.maxHeight, Math.round(h)));
  return [width, height];
}

/**
 * Map stage 2D wind `(windX, windY)` (stage `+X, +Z`) into a normalized 2D
 * horizontal drift direction `[wx, wz]` in Cloud Lab's XZ plane (`+X` right,
 * `+Z` forward into the scene, opposite stage `+Z`).
 * Reuses `out` when provided for zero hot-path allocations.
 */
export function cloudLabWindDirection(windX = DEFAULT_WIND_X, windY = DEFAULT_WIND_Y, out = null) {
  const dst = out || [DEFAULT_WIND_X, -DEFAULT_WIND_Y];
  const wx = Number.isFinite(windX) ? windX : DEFAULT_WIND_X;
  const wz = Number.isFinite(windY) ? -windY : -DEFAULT_WIND_Y;
  const len = Math.hypot(wx, wz);
  if (len > 1e-6) {
    dst[0] = wx / len;
    dst[1] = wz / len;
  } else {
    dst[0] = DEFAULT_WIND_X;
    dst[1] = -DEFAULT_WIND_Y;
  }
  return dst;
}

/**
 * Smooth, strictly positive atmospheric wind-gust envelope combining two
 * incommensurate low-frequency swells with a subtle MIDI energy breeze lift.
 * Always remains strictly positive so clouds gently surge and ease without
 * ever stalling or reversing direction.
 */
export function cloudLabGustMultiplier(clockTime = 0, energy = 0) {
  const t = Number.isFinite(clockTime) && clockTime >= 0 ? clockTime : 0;
  const e = Math.max(0, Math.min(1, Number.isFinite(energy) ? energy : 0));
  const swell = 1.0 + 0.16 * Math.sin(t * 0.14) + 0.09 * Math.sin(t * 0.31 + 1.3);
  return swell + e * 0.28;
}

/**
 * Advance continuous cloud advection state `{ clock, phase, speed }` by `dt`
 * seconds. Integrating `phase += dt * speed` instead of multiplying `time * wind`
 * guarantees C1-smooth, monotonic cloud motion with zero position jumps when
 * wind speed, gusts, MIDI energy, or reduced-motion scaling change.
 */
export function stepCloudLabMotion(
  state,
  dt = 0,
  {
    baseWind = CLOUD_LAB_DEFAULTS.wind,
    windX = DEFAULT_WIND_X,
    windY = DEFAULT_WIND_Y,
    drift = 0.12,
    energy = 0,
  } = {},
) {
  const dst = state || { clock: 0, phase: 0, speed: 0 };
  const step = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.25) : 0;
  const wx = Number.isFinite(windX) ? windX : DEFAULT_WIND_X;
  const wy = Number.isFinite(windY) ? windY : DEFAULT_WIND_Y;
  const d = Number.isFinite(drift) && drift >= 0 ? drift : 0.12;
  const bw = Number.isFinite(baseWind) && baseWind >= 0 ? baseWind : CLOUD_LAB_DEFAULTS.wind;

  const windMag = Math.hypot(wx, wy) || 1;
  const driftScale = (d / 0.12) * windMag;
  dst.clock = (Number.isFinite(dst.clock) ? dst.clock : 0) + step;
  const gust = cloudLabGustMultiplier(dst.clock, energy);
  const speed = bw * driftScale * gust;
  dst.speed = speed;
  dst.phase = (Number.isFinite(dst.phase) ? dst.phase : 0) + step * speed;
  return dst;
}

/**
 * Convert a Three.js stage camera (`position: [x,y,z]`, `forward: [fx,fy,fz]`,
 * `fov` in vertical degrees) into a Cloud Lab camera `{ position, yaw, pitch, roll, fov }`.
 *
 * Stage looks along `-Z` with `+X` right and `+Y` up; Cloud Lab looks along `+Z`
 * with `+X` right and `+Y` up. Mapping `yaw = atan2(fx, -fz)` preserves left/right
 * orbit parity, and clamping `pitch` to `[-1.54, 1.54]` keeps the straight-down
 * `top` preset stable above the golden-hour cloud deck.
 *
 * Reuses `out` when provided for zero hot-path allocations.
 */
export function stageCameraToCloudLabCamera(stageCam, out = null) {
  const target = out || { position: [0, 0, 0], yaw: 0, pitch: 0, roll: 0, fov: 45 };
  const pos = target.position;

  if (!stageCam || !stageCam.position || !stageCam.forward) {
    pos[0] = ANCHOR_POS[0];
    pos[1] = ANCHOR_POS[1];
    pos[2] = ANCHOR_POS[2];
    target.yaw = 0;
    target.pitch = -0.17;
    target.roll = 0;
    target.fov = 45;
    return target;
  }

  const px = Number.isFinite(stageCam.position[0]) ? stageCam.position[0] : 0;
  const py = Number.isFinite(stageCam.position[1]) ? stageCam.position[1] : 0;
  const pz = Number.isFinite(stageCam.position[2]) ? stageCam.position[2] : 0;

  let fx = Number.isFinite(stageCam.forward[0]) ? stageCam.forward[0] : 0;
  let fy = Number.isFinite(stageCam.forward[1]) ? stageCam.forward[1] : 0;
  let fz = Number.isFinite(stageCam.forward[2]) ? stageCam.forward[2] : -1;
  const len = Math.hypot(fx, fy, fz);
  if (len > 1e-6) {
    fx /= len;
    fy /= len;
    fz /= len;
  } else {
    fx = 0;
    fy = 0;
    fz = -1;
  }

  const pitch = Math.max(-MAX_PITCH_RAD, Math.min(MAX_PITCH_RAD, Math.asin(Math.max(-1, Math.min(1, fy)))));
  const horiz = Math.hypot(fx, fz);
  const yaw = horiz > 1e-4 ? Math.atan2(fx, -fz) : 0;

  pos[0] = ANCHOR_POS[0] + px * STAGE_TO_KM;
  pos[1] = Math.max(2.3, ANCHOR_POS[1] + py * STAGE_TO_KM);
  pos[2] = ANCHOR_POS[2] - pz * STAGE_TO_KM;

  target.yaw = yaw;
  target.pitch = pitch;
  target.roll = 0;
  const rawFov = Number.isFinite(stageCam.fov) ? stageCam.fov : 45;
  target.fov = Math.max(25, Math.min(80, rawFov));
  return target;
}

/**
 * Derive live Cloud Lab advection and light-scattering parameters from the
 * shared backdrop uniforms (`uTime`, `uWind`, `uDrift`, `uEnergy`, `uPitchBalance`)
 * and optional integrated `phase`. Reuses `out` and `out.windDir` when provided
 * for zero per-frame allocations.
 */
export function cloudLabSimParams(
  {
    base = CLOUD_LAB_DEFAULTS,
    time = 0,
    phase = null,
    windX = DEFAULT_WIND_X,
    windY = DEFAULT_WIND_Y,
    drift = 0.12,
    energy = 0,
    pitchBalance = 0.5,
  } = {},
  out = null,
) {
  const dst = out || {};
  const e = Math.max(0, Math.min(1, Number.isFinite(energy) ? energy : 0));
  const pb = Math.max(0, Math.min(1, Number.isFinite(pitchBalance) ? pitchBalance : 0.5));
  const wx = Number.isFinite(windX) ? windX : DEFAULT_WIND_X;
  const wy = Number.isFinite(windY) ? windY : DEFAULT_WIND_Y;
  const d = Number.isFinite(drift) && drift >= 0 ? drift : 0.12;
  const t = Number.isFinite(time) && time >= 0 ? time : 0;
  const useIntegratedPhase = Number.isFinite(phase) && phase >= 0;

  const windMag = Math.hypot(wx, wy) || 1;
  const driftScale = (d / 0.12) * windMag;

  dst.cloud = base.cloud ?? CLOUD_LAB_DEFAULTS.cloud;
  dst.lighting = base.lighting ?? CLOUD_LAB_DEFAULTS.lighting;
  dst.seed = base.seed ?? CLOUD_LAB_DEFAULTS.seed;
  dst.density = base.density ?? CLOUD_LAB_DEFAULTS.density;
  dst.erosion = base.erosion ?? CLOUD_LAB_DEFAULTS.erosion;
  // When using an integrated phase, wind speed is already folded into `seconds`
  // so `wind` stays at 1.0 to avoid multiplying a changing speed by total time.
  dst.wind = useIntegratedPhase ? 1.0 : (base.wind ?? CLOUD_LAB_DEFAULTS.wind) * driftScale;
  dst.windDir = cloudLabWindDirection(wx, wy, dst.windDir);
  dst.shear = (base.shear ?? CLOUD_LAB_DEFAULTS.shear);
  dst.lift = (base.lift ?? CLOUD_LAB_DEFAULTS.lift) + e * 0.16;
  dst.swirl = (base.swirl ?? CLOUD_LAB_DEFAULTS.swirl) + e * 0.10;
  dst.scattering = (base.scattering ?? CLOUD_LAB_DEFAULTS.scattering) + e * (0.08 + pb * 0.08);
  dst.rays = (base.rays ?? CLOUD_LAB_DEFAULTS.rays) + e * 0.25;
  dst.haze = base.haze ?? CLOUD_LAB_DEFAULTS.haze;
  dst.exposure = (base.exposure ?? CLOUD_LAB_DEFAULTS.exposure) + e * 0.06;
  dst.seconds = useIntegratedPhase ? phase : t;
  return dst;
}
