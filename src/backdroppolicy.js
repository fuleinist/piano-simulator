// The backdrop scenes and the quality policy, with no three.js and no browser
// global, so node --test can import every function here.
//
// A backdrop is a procedural sky-and-ground scene drawn under the piano: a
// golden-hour cloud deck, waves on a beach, the Milky Way, or a sand sea.
// Each scene also carries the colours the stage must take on, so the fog, the
// lights and the reflections agree with the ground the piano sits over.
//
// Every colour is a 0xRRGGBB integer in sRGB, which is how three's Color
// constructor reads a hex. Positions are scene units.

// The stage numbers the plate and the far plane derive from. src/scene.js
// imports these, so the fog, the camera limits and the plate agree.

/** The depth range the fog fades over, at the default view distance. */
export const FOG_NEAR = 70;
export const FOG_FAR = 160;
/** The view distance where the fog is tuned: the top preset's height. */
export const FOG_REFERENCE = 46;
/** The farthest the controls let the camera go from the keys. */
export const MAX_DISTANCE = 150;

/**
 * The camera's far plane. A pull-back stretches the fog to FOG_FAR times the
 * pull, and the farthest pull is MAX_DISTANCE over FOG_REFERENCE. The far
 * plane sits half again past that, so the fog is complete before anything
 * clips, and a viewer never sees the clip line on the ground.
 */
export function cameraFar(fogFar = FOG_FAR, maxDistance = MAX_DISTANCE, reference = FOG_REFERENCE) {
  return Math.ceil(fogFar * (maxDistance / reference) * 1.5 / 100) * 100;
}

/** The old floor's depth below the keys, the reference for the plate's drop. */
export const FLOOR_Y = -1.7;
/** How many times deeper than the floor the plate hangs. */
export const PLATE_DROP = 5;
/** The plate's height: the ground the scenes are drawn on. */
export const PLATE_Y = FLOOR_Y * PLATE_DROP;

/**
 * The plate's side. From the farthest camera position the plate must reach
 * past the far clip in every direction, so it fills the frame to the horizon
 * and reads as infinite. The plate's size costs nothing: the shader runs once
 * per screen pixel, whatever the plate's area.
 */
export function plateSize(farPlane, maxDistance = MAX_DISTANCE) {
  return 2 * Math.ceil((farPlane + maxDistance) / 100) * 100;
}

/** The wind over the scenes: the direction it blows on the ground (x, z), unit length. */
export const WIND = [0.923, 0.385];
/** How fast the cloud deck drifts downwind, in scene units per second. */
export const CLOUD_DRIFT = 1.0;
/** The cloud shader's scale, in its own units per scene unit. */
export const CLOUD_SCALE = 0.12;
/** The cloud deck's drift in the cloud shader's units per second. */
export function cloudDrift(drift = CLOUD_DRIFT, scale = CLOUD_SCALE) {
  return drift * scale;
}

/** One turn of the night sky in this many seconds. */
export const STARS_PERIOD_S = 360;
/** The night sky's spin, in radians per second. */
export function starsSpinRate(period = STARS_PERIOD_S) {
  return (2 * Math.PI) / period;
}

/**
 * Where the horizon sits in the sky texture, as a share of the screen height
 * from the bottom. The front preset puts it at 0.69. The sky gradient runs
 * from the fog colour at that line to the top colour at the top of the screen,
 * and holds the fog colour below it, so the plate fades into the sky without
 * a seam. A camera that looks level sees the haze band above the plate.
 */
export const SKY_HORIZON = 0.7;

/** A screen share from the bottom, mapped onto the sky's gradient. */
export function skyShare(t, horizon = SKY_HORIZON) {
  return t <= horizon ? 0 : (t - horizon) / (1 - horizon);
}

export const BACKDROPS = {
  off: {
    label: 'Off',
    // The stage as it was before this feature: keep the numbers here, so
    // "off" is one more entry and not a special case in the renderer.
    fog: 0x07090f,
    key: { color: 0xfff0da, intensity: 2.4, pos: [20, 44, 26] },
    hemi: { sky: 0x93a7cc, ground: 0x0c0f16, intensity: 0.55 },
    rim: { color: 0x5f7dff, intensity: 0.9 },
    warm: { color: 0xffb877, intensity: 0.5 },
    environmentIntensity: 0.55,
    background: { top: 0x07090f, bottom: 0x07090f, stars: false },
    shadow: 0,
  },
  clouds: {
    label: 'Clouds',
    // A low sun from the front right. Warm light on the keys, violet shade in
    // the cloud gaps, and a warm haze that the fog and the horizon share.
    fog: 0xe9a870,
    key: { color: 0xffb070, intensity: 2.6, pos: [60, 16, 34] },
    hemi: { sky: 0xffc08a, ground: 0x4a3a5a, intensity: 0.6 },
    rim: { color: 0x7a6cff, intensity: 0.7 },
    warm: { color: 0xffb877, intensity: 0.45 },
    environmentIntensity: 0.6,
    background: { top: 0x6d6a9c, bottom: 0xe9a870, stars: false },
    shadow: 0.35,
    sun: [60, 16, 34],
  },
  ocean: {
    label: 'Ocean',
    // A high afternoon sun. The water reflects a pale sky, so the piano gets
    // more of its environment light than it does under the clouds.
    fog: 0xcfe9f5,
    key: { color: 0xfff4e0, intensity: 2.6, pos: [30, 50, 20] },
    hemi: { sky: 0xbfe8ff, ground: 0x2a4a6a, intensity: 0.7 },
    rim: { color: 0x5f9fff, intensity: 0.8 },
    warm: { color: 0xffe0b0, intensity: 0.3 },
    environmentIntensity: 0.7,
    background: { top: 0x4a9be0, bottom: 0xcfe9f5, stars: false },
    shadow: 0.4,
    sun: [30, 50, 20],
  },
  stars: {
    label: 'Stars',
    // Moonlight from behind the left shoulder. No sun, a dim cool key, and no
    // shadow on the star field, because nothing there takes one.
    fog: 0x05070f,
    key: { color: 0x9fb4ff, intensity: 2.1, pos: [-20, 40, -10] },
    hemi: { sky: 0x3a4a80, ground: 0x05070f, intensity: 0.6 },
    rim: { color: 0x6a7dff, intensity: 0.9 },
    warm: { color: 0xffb877, intensity: 0.3 },
    environmentIntensity: 0.45,
    background: { top: 0x05070f, bottom: 0x05070f, stars: true },
    shadow: 0,
    sun: [-20, 40, -10],
  },
  dunes: {
    label: 'Dunes',
    // A late-afternoon sun from the front left, low enough to light the long
    // windward slopes and shade the slip faces. The sand throws warm light back
    // up, so the hemisphere's ground colour is sand.
    fog: 0xe6cfa8,
    key: { color: 0xffd2a0, intensity: 2.4, pos: [-50, 28, 20] },
    hemi: { sky: 0xbcd0f0, ground: 0xa8865a, intensity: 0.6 },
    rim: { color: 0x6a8cff, intensity: 0.7 },
    warm: { color: 0xffb877, intensity: 0.4 },
    environmentIntensity: 0.6,
    background: { top: 0x7fa8d8, bottom: 0xe6cfa8, stars: false },
    shadow: 0.4,
    sun: [-50, 28, 20],
  },
};

export const BACKDROP_ORDER = ['off', 'clouds', 'ocean', 'stars', 'dunes'];

/** The next backdrop in the cycle, so one key or button walks through them. */
export function nextBackdrop(id) {
  const at = BACKDROP_ORDER.indexOf(id);
  return BACKDROP_ORDER[(at + 1) % BACKDROP_ORDER.length];
}

/**
 * Quality tiers, highest first. A tier sets how much work the shaders do and
 * how large the offscreen target is. `scale` is the share of the drawing
 * buffer the backdrop renders at, and `cadence` is the number of frames
 * between two backdrop draws (1 draws every frame).
 */
export const TIERS = [
  { octaves: 5, march: 8, scale: 0.75, cadence: 1 },
  { octaves: 4, march: 4, scale: 0.6, cadence: 2 },
  { octaves: 3, march: 0, scale: 0.5, cadence: 2 },
];

/**
 * The tier a device starts on. A coarse pointer is a phone or a tablet, and
 * it starts one tier down. A device with few cores or little memory starts at
 * the lowest tier, whatever its pointer.
 */
export function initialTier({ cores = 8, memory = 8, coarse = false } = {}) {
  if (cores <= 4 || memory <= 4) return TIERS.length - 1;
  if (coarse) return 1;
  return 0;
}

/** Mean frame time over a window that steps the tier up, in milliseconds. */
export const TIER_UP_MS = 20;
/** Mean frame time over a window that steps the tier down, in milliseconds. */
export const TIER_DOWN_MS = 14;
/** How long a slow window must last before the tier steps up, in seconds. */
export const TIER_UP_S = 2;
/** How long a fast window must last before the tier steps down, in seconds. */
export const TIER_DOWN_S = 5;

/**
 * The tier after a window of frames. `slowFor` is how long the mean has been
 * above TIER_UP_MS and `fastFor` how long it has been below TIER_DOWN_MS,
 * both in seconds, or 0 when the mean is inside the band. The tier never
 * goes below `floor`, the tier the device started on, so a device that had a
 * fast moment does not climb into a tier it was judged too slow for.
 */
export function nextTier(tier, { meanMs, slowFor = 0, fastFor = 0 }, floor = 0) {
  if (slowFor >= TIER_UP_S && tier < TIERS.length - 1) return tier + 1;
  if (fastFor >= TIER_DOWN_S && tier > floor) return tier - 1;
  return tier;
}

/**
 * The pixel size of the offscreen target: the drawing buffer at the tier's
 * scale, never below one pixel, and never above `cap` on either side.
 */
export function targetSize(width, height, scale, cap = 2048) {
  const w = Math.max(1, Math.min(cap, Math.round(width * scale)));
  const h = Math.max(1, Math.min(cap, Math.round(height * scale)));
  return [w, h];
}

/** The backdrop draw cadence for a frame: every frame while recording. */
export function dueThisFrame(frame, cadence, recording = false) {
  return recording || frame % Math.max(1, cadence) === 0;
}

/** How the backdrop's clock runs. Reduced motion holds the scene still. */
export function timeScale(reducedMotion = false) {
  return reducedMotion ? 0.1 : 1;
}

/** A mean over an array of frame times, in milliseconds. */
export function meanMs(samples) {
  if (!samples.length) return 0;
  return samples.reduce((a, b) => a + b, 0) / samples.length;
}
