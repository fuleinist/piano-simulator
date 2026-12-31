// The backdrop scenes and the quality policy, with no three.js and no browser
// global, so node --test can import every function here.
//
// A backdrop is a procedural sky-and-ground scene drawn under the piano: a
// golden-hour cloud deck, blue-hour ocean, sunlit sandy beach, reflective
// mirror lake, a snowing pine forest fly-through, the Milky Way, a sand sea, a 3D Starry Night oil painting, a
// relativistic black hole, or a concert stage. Each scene also carries the colours the stage must take on, so
// the fog, the lights and the reflections agree with the ground the piano sits
// over.
//
// Every colour is a 0xRRGGBB integer in sRGB, which is how three's Color
// constructor reads a hex. Positions are scene units.

import { OCEAN_RENDER_PARAMS } from './oceanpolicy.js';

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

/** Reference vertical unit below the keys, paired with PLATE_DROP for PLATE_Y. */
export const FLOOR_Y = -6.2;
/** Multiplier placing the stage floor and backdrop plate at real piano floor height. */
export const PLATE_DROP = 5;
/** The plate's height: the ground the scenes and piano rest on (-31.0 u ≈ -728.5 mm). */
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
    rim: { color: 0x6c8cff, intensity: 0.78, pos: [-24, 18, -34] },
    warm: { color: 0xffb877, intensity: 0.5 },
    treble: { color: 0xffc88a, intensity: 38, pos: [22, 28, 4] },
    environmentIntensity: 0.55,
    background: { top: 0x07090f, bottom: 0x07090f, stars: false },
    shadow: 0,
  },
  clouds: {
    label: 'Clouds',
    // Golden hour: a low sun ahead and to the right. Warm light on the keys,
    // violet shade in the cloud gaps, and a warm haze that the fog and the
    // horizon share.
    fog: 0xe8a978,
    key: { color: 0xffb36b, intensity: 2.8, pos: [8, 5, -42] },
    hemi: { sky: 0xffb882, ground: 0x3b2c4e, intensity: 0.65 },
    rim: { color: 0x8ea2ff, intensity: 1.0, pos: [-26, 16, 24] },
    warm: { color: 0xffb26b, intensity: 55 },
    treble: { color: 0xffc688, intensity: 42, pos: [22, 28, 4] },
    environmentIntensity: 0.65,
    background: {
      top: 0x343f74,
      mid: 0xbd7d7c,
      bottom: 0xe8a978,
      stars: false,
      glow: { x: 0.62, y: 0.88, rx: 0.36, ry: 0.14, color: 0xffd79b, strength: 0.72, disc: 0.030 },
    },
    shadow: 0,
    shadowColor: 0x2a1d3d,
    sun: [8, 5, -42],
  },
  ocean: {
    label: 'Ocean',
    // Daylight open ocean: azure sky and deep sapphire swells over a sea set
    // low beneath the keyboard, with turquoise crests and a tempered glitter path.
    // The palette is 40% below the midday draft so the white keys stay legible.
    fog: 0x748592,
    key: { color: 0xfff8ec, intensity: 2.0, pos: [-16, 36, -44] },
    hemi: { sky: 0x99ccfa, ground: 0x1b4c6e, intensity: 0.92 },
    rim: { color: 0x82bfff, intensity: 0.95, pos: [24, 18, 26] },
    warm: { color: 0xffe4be, intensity: 36 },
    treble: { color: 0xfff0d4, intensity: 32, pos: [22, 28, 4] },
    environmentIntensity: 0.82,
    background: {
      top: 0x0d2c5c,
      mid: 0x2d5580,
      bottom: 0x748592,
      stars: false,
      glow: { x: 0.36, y: 0.62, rx: 0.34, ry: 0.18, color: 0xfff8e8, strength: 0.56, disc: 0.022 },
    },
    shadow: 0.12,
    shadowColor: 0x0d2842,
    /** Shadow catcher on the water surface, `waterDrop` below the plate. */
    shadowY: PLATE_Y - OCEAN_RENDER_PARAMS.waterDrop,
    sun: [-16, 36, -44],
  },
  beach: {
    label: 'Beach',
    // Sunlit coastal afternoon: half warm golden sand beach and half gentle
    // turquoise ocean waves lapping over glossy wet sand under a clear sky.
    fog: 0xb8dce8,
    key: { color: 0xfff1d6, intensity: 2.55, pos: [12, 6.5, -42] },
    hemi: { sky: 0xaad8f5, ground: 0xc2a87e, intensity: 0.72 },
    rim: { color: 0x6cb8ff, intensity: 0.9, pos: [-26, 18, 26] },
    warm: { color: 0xffd296, intensity: 44 },
    treble: { color: 0xffd49e, intensity: 30, pos: [22, 28, 4] },
    environmentIntensity: 0.68,
    background: {
      top: 0x1d5fa6,
      mid: 0x5094cc,
      bottom: 0xb8dce8,
      stars: false,
      glow: { x: 0.65, y: 0.86, rx: 0.36, ry: 0.14, color: 0xfff0c8, strength: 0.52, disc: 0.028 },
    },
    shadow: 0,
    shadowColor: 0x2a3b4c,
    sun: [12, 6.5, -42],
  },
  lake: {
    label: 'Lake',
    // Salar de Uyuni flooded salt flat near sunset: low warm sun toward
    // (0.19, 0.115, -0.975) beside eroded Tunupa volcano, reflecting baked
    // volumetric clouds and deep cobalt zenith across a mirror brine sheet
    // bordered by warped polygonal salt-crust rims.
    fog: 0xd99b7c,
    key: { color: 0xffc985, intensity: 2.65, pos: [9, 5.5, -46] },
    hemi: { sky: 0x6a96e0, ground: 0x3b3348, intensity: 0.74 },
    rim: { color: 0x7298ff, intensity: 1.02, pos: [-26, 18, 28] },
    warm: { color: 0xffb46e, intensity: 52 },
    treble: { color: 0xffc688, intensity: 36, pos: [22, 28, 4] },
    environmentIntensity: 0.68,
    background: {
      top: 0x14336d,
      mid: 0x5c7eb8,
      bottom: 0xd99b7c,
      stars: false,
      glow: { x: 0.56, y: 0.76, rx: 0.42, ry: 0.16, color: 0xffd794, strength: 0.74, disc: 0.028 },
    },
    shadow: 0,
    shadowColor: 0x2a243e,
    sun: [9, 5.5, -46],
  },
  forest: {
    label: 'Forest',
    // Snowing winter forest fly-through: pastel twilight-blue sky warming to
    // peach-gold clouds above a misty snow-laden evergreen canopy rushing backward.
    fog: 0xc6d4e4,
    key: { color: 0xffe2c4, intensity: 2.5, pos: [-16, 18, -46] },
    hemi: { sky: 0x9cb8e0, ground: 0x4b6384, intensity: 0.85 },
    rim: { color: 0x82b2ff, intensity: 1.15, pos: [26, 18, 28] },
    warm: { color: 0xffc694, intensity: 54 },
    treble: { color: 0xffcca0, intensity: 32, pos: [22, 28, 4] },
    environmentIntensity: 0.70,
    background: {
      top: 0x325086,
      mid: 0xc2a8b8,
      bottom: 0xc6d4e4,
      stars: false,
      glow: { x: 0.38, y: 0.80, rx: 0.48, ry: 0.22, color: 0xffcfa0, strength: 0.62, disc: 0.022 },
    },
    shadow: 0,
    shadowColor: 0x2a3c58,
    sun: [-16, 18, -46],
  },
  stars: {
    label: 'Stars',
    // Night: silver-blue moonlight from the upper left balances the Milky Way
    // rising on the right. A front fill keeps the wrists and keys lit.
    fog: 0x040712,
    key: { color: 0xa4bcff, intensity: 2.2, pos: [-20, 22, -42] },
    hemi: { sky: 0x4e68b0, ground: 0x0b1024, intensity: 0.82 },
    rim: { color: 0x7ca0ff, intensity: 1.85, pos: [24, 18, 30] },
    warm: { color: 0xffc88c, intensity: 72 },
    treble: { color: 0xffc88a, intensity: 28, pos: [22, 28, 4] },
    environmentIntensity: 0.62,
    background: {
      top: 0x02040a,
      mid: 0x091024,
      bottom: 0x040712,
      stars: true,
      glow: { x: 0.18, y: 0.85, rx: 0.20, ry: 0.13, color: 0xaec6ff, strength: 0.36, disc: 0.022 },
    },
    shadow: 0,
    shadowColor: 0x040712,
    sun: [-20, 22, -42],
  },
  dunes: {
    label: 'Dunes',
    // Late afternoon: warm sun from the front-left lights the long windward slopes
    // and leaves cool violet shade on the slip faces.
    fog: 0xdca972,
    key: { color: 0xffcf92, intensity: 2.6, pos: [-18, 17, -42] },
    hemi: { sky: 0x8db6eb, ground: 0xb28248, intensity: 0.65 },
    rim: { color: 0x6e9eff, intensity: 0.95, pos: [28, 16, 24] },
    warm: { color: 0xffba74, intensity: 45 },
    treble: { color: 0xffc88a, intensity: 36, pos: [22, 28, 4] },
    environmentIntensity: 0.62,
    background: {
      top: 0x1e4c96,
      mid: 0x5e84b8,
      bottom: 0xdca972,
      stars: false,
      glow: { x: 0.22, y: 0.78, rx: 0.44, ry: 0.16, color: 0xffd28e, strength: 0.62, disc: 0.026 },
    },
    shadow: 0,
    shadowColor: 0x282034,
    sun: [-18, 17, -42],
  },
  impasto: {
    label: 'Impasto',
    // Van Gogh Starry Night 3D impasto: deep Prussian and ultramarine sky
    // vortices with a warm golden star/moon key from the upper right and cool
    // cobalt rim lighting keeping the keys, hands, and note bars clear.
    fog: 0x0b1f48,
    key: { color: 0xffe6a3, intensity: 2.45, pos: [26, 26, -34] },
    hemi: { sky: 0x5c8ad6, ground: 0x0a1632, intensity: 0.65 },
    rim: { color: 0x5ea2ff, intensity: 1.15, pos: [-26, 18, 26] },
    warm: { color: 0xffd27a, intensity: 60 },
    treble: { color: 0xffd088, intensity: 34, pos: [22, 28, 4] },
    environmentIntensity: 0.56,
    background: {
      top: 0x040d26,
      mid: 0x0a1f4c,
      bottom: 0x0b1f48,
      stars: true,
      glow: { x: 0.78, y: 0.78, rx: 0.28, ry: 0.16, color: 0xffe488, strength: 0.52, disc: 0.022 },
    },
    shadow: 0.14,
    shadowColor: 0x050d24,
    sun: [26, 26, -34],
  },
  blackhole: {
    label: 'Blackhole',
    // Relativistic black hole: deep obsidian cosmos keeps falling note bars
    // high-contrast while warm amber accretion light rims the piano silhouette.
    fog: 0x04050c,
    key: { color: 0xffd2a0, intensity: 2.3, pos: [14, 20, -42] },
    hemi: { sky: 0x4e5d8c, ground: 0x0b0706, intensity: 0.62 },
    rim: { color: 0xff9a44, intensity: 1.35, pos: [-22, 16, 28] },
    warm: { color: 0xffb870, intensity: 64 },
    treble: { color: 0xffc282, intensity: 30, pos: [22, 28, 4] },
    environmentIntensity: 0.52,
    background: {
      top: 0x020308,
      mid: 0x060814,
      bottom: 0x04050c,
      stars: true,
      glow: { x: 0.50, y: 0.78, rx: 0.34, ry: 0.14, color: 0xffa858, strength: 0.32, disc: 0 },
    },
    shadow: 0,
    sun: [14, 20, -42],
  },
  nebula: {
    label: 'Nebula',
    // Bipolar cosmic nebula: deep cosmic obsidian keeps falling note bars
    // legible while warm copper ionization light and cool teal-violet rim light
    // sculpt the ebony grand lacquer.
    fog: 0x050712,
    key: { color: 0xffc896, intensity: 2.35, pos: [16, 22, -40] },
    hemi: { sky: 0x4c6e99, ground: 0x090814, intensity: 0.64 },
    rim: { color: 0x7c8eff, intensity: 1.32, pos: [-22, 18, 26] },
    warm: { color: 0xffb478, intensity: 60 },
    treble: { color: 0xffbe88, intensity: 32, pos: [22, 28, 4] },
    environmentIntensity: 0.54,
    background: {
      top: 0x02040a,
      mid: 0x070c1b,
      bottom: 0x050712,
      stars: true,
      glow: { x: 0.50, y: 0.74, rx: 0.38, ry: 0.18, color: 0xe88a56, strength: 0.34, disc: 0 },
    },
    shadow: 0,
    sun: [16, 22, -40],
  },
  stage: {
    label: 'Stage',
    // Concert void: near-black reflective stage floor rising into a mid-grey
    // horizon haze, with crisp front-top key lighting for keys and hands.
    fog: 0x3b3f4a,
    key: { color: 0xfff0dc, intensity: 2.5, pos: [18, 36, 20] },
    hemi: { sky: 0x8e9bb8, ground: 0x0b0c12, intensity: 0.6 },
    rim: { color: 0x6f94ff, intensity: 1.25, pos: [-24, 18, -32] },
    warm: { color: 0xffc482, intensity: 62 },
    treble: { color: 0xffc88a, intensity: 36, pos: [22, 28, 4] },
    environmentIntensity: 0.55,
    background: {
      top: 0x05060a,
      mid: 0x191c24,
      bottom: 0x3b3f4a,
      stars: false,
      glow: { x: 0.5, y: 0.72, rx: 0.65, ry: 0.12, color: 0x6a7284, strength: 0.26, disc: 0 },
    },
    shadow: 0.14,
    shadowColor: 0x040508,
    sun: [18, 36, 20],
  },
};

export const BACKDROP_ORDER = ['off', 'clouds', 'ocean', 'beach', 'lake', 'forest', 'stars', 'dunes', 'impasto', 'blackhole', 'nebula', 'stage'];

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
  { octaves: 5, march: 8, scale: 1.0, cadence: 1 },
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
export function targetSize(width, height, scale, cap = 3072) {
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

/**
 * Hard per-world resource ceiling across every backdrop (including future 3D
 * worlds). Every world's measured budget and its declared entry in
 * WORLD_BUDGETS must sit at or below these limits.
 */
export const MAX_BUDGET = Object.freeze({
  /** Maximum renderable scene objects (meshes, points, sprites, lines) in a world group. */
  objects: 40,
  /** Maximum total triangle count across all mesh geometries in a world group. */
  triangles: 120000,
  /** Maximum particle count (points vertices or sprites) in a world group. */
  particles: 4096,
});

/**
 * Per-world resource budgets (`{ objects, triangles, particles }`).
 */
export const WORLD_BUDGETS = Object.freeze({
  off: Object.freeze({
    /** Plate quad mesh. */
    objects: 1,
    /** Two triangles forming the ground plate. */
    triangles: 2,
    /** No particles on the off plate. */
    particles: 0,
  }),
  clouds: Object.freeze({
    /** Fullscreen composite quad displaying Cloud Lab's real-time WebGL 2 volumetric cloud canvas. */
    objects: 1,
    /** Two triangles forming the fullscreen Cloud Lab composite quad. */
    triangles: 2,
    /** No particle systems. */
    particles: 0,
  }),
  ocean: Object.freeze({
    /** 3D ocean: sky dome, sun disc on glitter axis, and displaced water plane. */
    objects: 10,
    /** Upper bound across sky dome, sun disc, and high-tier displaced water grid. */
    triangles: 80000,
    /** No particle systems. */
    particles: 0,
  }),
  beach: Object.freeze({
    /** 3D coastal beach: sunny sky dome, afternoon sun disc, and half-sand/half-ocean mesh. */
    objects: 10,
    /** Upper bound across sky dome, sun disc, and high-tier coastal mesh. */
    triangles: 80000,
    /** No particle systems. */
    particles: 0,
  }),
  lake: Object.freeze({
    /** 3D mirror lake: golden-hour sky dome, starburst sun disc, distant mountain ring, and reflective lake/salt-flat mesh. */
    objects: 10,
    /** Upper bound across sky dome, sun disc, mountain silhouette ring, and high-tier mirror lake mesh. */
    triangles: 80000,
    /** No particle systems. */
    particles: 0,
  }),
  forest: Object.freeze({
    /** 3D snowing forest fly-through: twilight sky dome, veiled sun disc, scrolling snow ground, near/far instanced 3D pines, and falling snowflakes. */
    objects: 12,
    /** Upper bound across sky dome, sun disc, snow ground, instanced 3D pine layers, and snowflake billboards at tier 0. */
    triangles: 100000,
    /** Falling & rushing 3D winter snowflakes. */
    particles: 1024,
  }),
  stars: Object.freeze({
    /** 3D cosmos: night sky dome, 3 star shells, Milky Way ribbon, and nebula billboards. */
    objects: 20,
    /** Upper bound across sky dome, star shells, Milky Way, and nebula billboards at tier 0. */
    triangles: 40000,
    /** No particle systems. */
    particles: 0,
  }),
  dunes: Object.freeze({
    /** 3D desert: sky dome, sun disc, displaced heightfield terrain, and instanced dust motes. */
    objects: 40,
    /** Upper bound across sky dome, sun disc, heightfield terrain, and dust motes at tier 0. */
    triangles: 120000,
    /** Wind-blown dust motes near dune crests. */
    particles: 1024,
  }),
  impasto: Object.freeze({
    /** 3D Starry Night oil painting: sky dome, sculpted canvas/vortex relief slabs, and instanced curved 3D impasto brushstrokes. */
    objects: 30,
    /** Upper bound across sky dome, sculpted slabs, and high-tier instanced 3D brushstroke ribbons. */
    triangles: 100000,
    /** No particle systems. */
    particles: 0,
  }),
  blackhole: Object.freeze({
    /** 3D black hole: sky dome, shadow sphere, photon ring, lensing arch, accretion disc, polar jets, and blackbody star shells. */
    objects: 16,
    /** Upper bound across sky dome, shadow sphere, accretion disc, jets, and instanced star shells at tier 0. */
    triangles: 40000,
    /** No particle systems. */
    particles: 0,
  }),
  nebula: Object.freeze({
    /** Fullscreen ray-marched TSL volumetric nebula quad (backed by WebGPU 3D textures or analytical fallback). */
    objects: 1,
    /** Two triangles forming the fullscreen volumetric nebula quad. */
    triangles: 2,
    /** No particle systems. */
    particles: 0,
  }),
  stage: Object.freeze({
    /** 3D concert stage: dark sky dome, reflective floor, truss, lamps, lenses, volume beams, and floor haze. */
    objects: 25,
    /** Upper bound across sky dome, floor plane, rigging, volumetric cones, and floor haze puffs. */
    triangles: 60000,
    /** Low drifting stage-floor haze billboard puffs. */
    particles: 512,
  }),
});

/** Return the declared `{ objects, triangles, particles }` budget for `id`, or null if unknown. */
export function budgetFor(id) {
  const b = WORLD_BUDGETS[id];
  return b ? { objects: b.objects, triangles: b.triangles, particles: b.particles } : null;
}

/** Return true iff `measured` is non-negative, finite, and fits both `WORLD_BUDGETS[id]` and `MAX_BUDGET`. */
export function fitsBudget(id, measured) {
  const limit = WORLD_BUDGETS[id];
  if (!limit || !measured) return false;
  const objects = measured.objects;
  const triangles = measured.triangles;
  const particles = measured.particles;
  if (
    !Number.isFinite(objects) || !Number.isFinite(triangles) || !Number.isFinite(particles) ||
    objects < 0 || triangles < 0 || particles < 0
  ) {
    return false;
  }
  return (
    objects <= Math.min(limit.objects, MAX_BUDGET.objects) &&
    triangles <= Math.min(limit.triangles, MAX_BUDGET.triangles) &&
    particles <= Math.min(limit.particles, MAX_BUDGET.particles)
  );
}

/** Return `{ id, field, value, ceiling }` entries for every budget field exceeding policy or MAX_BUDGET. */
export function budgetViolations(id, measured) {
  const out = [];
  if (!measured) return out;
  const limit = WORLD_BUDGETS[id];
  for (const field of ['objects', 'triangles', 'particles']) {
    const ceiling = limit ? Math.min(limit[field], MAX_BUDGET[field]) : MAX_BUDGET[field];
    const value = measured[field];
    if (Number.isFinite(value) && value > ceiling) out.push({ id, field, value, ceiling });
  }
  return out;
}

// Per-backdrop IBL / PMREM environment probe specifications.
// Keeps zenith luminance strictly restrained (`zenithScale <= 0.08`) so
// horizontal satin-ebony black keys never pick up a grey glare veil from
// high/top-down views, while giving tilted glossy piano lids, curved rims,
// gold harp, and brass pedals rich world-matched horizon & accent reflections.

/**
 * Pure IBL / PMREM probe descriptor for a backdrop id.
 * Derives zenith, horizon, ground, key, rim, and intensity directly from
 * `BACKDROPS[id]` so `Scene`'s cached PMREM cubemap always agrees with
 * `Backdrop`'s stage lights and sky dome.
 */
export function environmentProbeSpec(id) {
  const known = typeof id === 'string' && Object.prototype.hasOwnProperty.call(BACKDROPS, id);
  const resolvedId = known ? id : (id === 'video' ? 'video' : 'off');
  const preset = BACKDROPS[known ? id : 'off'];
  const bg = preset.background || null;
  const zenithColor = bg && Number.isFinite(bg.top) ? bg.top : preset.hemi.sky;
  const horizonColor = bg && Number.isFinite(bg.mid) ? bg.mid : (bg && Number.isFinite(bg.bottom) ? bg.bottom : preset.fog);
  const groundColor = preset.hemi.ground;
  const keyStripColor = preset.key.color;
  const rimStripColor = preset.rim.color;
  const environmentIntensity = Number.isFinite(preset.environmentIntensity) ? preset.environmentIntensity : 0.55;

  // Darker nocturnal / cosmic worlds use slightly lower ambient panel fill so
  // rim and key reflection strips stay crisp against deep lacquer.
  const isNocturnal = resolvedId === 'stars' || resolvedId === 'blackhole' || resolvedId === 'nebula' || resolvedId === 'impasto';

  return Object.freeze({
    id: resolvedId,
    zenithColor,
    horizonColor,
    groundColor,
    keyStripColor,
    rimStripColor,
    keyStripIntensity: isNocturnal ? 0.72 : 0.88,
    rimStripIntensity: isNocturnal ? 0.62 : 0.44,
    zenithScale: 0.06,
    panelScale: isNocturnal ? 0.24 : 0.32,
    environmentIntensity,
    blurSigma: 0.16,
  });
}

// ── Adaptive per-camera-preset directional shadow frustums (#168) ──────────

/**
 * Per-camera-preset orthographic shadow frustums for the primary directional
 * key light. Tightening bounds in `close` and `top` views concentrates the
 * 2048x2048 shadow map onto the visible keys and fingers (~2.5x–3.5x higher
 * effective texel density), while `perform`, `front`, and `side` retain full
 * piano-case and floor shadow coverage.
 */
export const PRESET_SHADOW_FRUSTUMS = Object.freeze({
  close: Object.freeze({
    left: -18,
    right: 18,
    top: 14,
    bottom: -14,
    near: 8,
    far: 95,
    bias: -0.00025,
    normalBias: 0.025,
    radius: 2.2,
  }),
  top: Object.freeze({
    left: -30,
    right: 30,
    top: 18,
    bottom: -18,
    near: 10,
    far: 115,
    bias: -0.0003,
    normalBias: 0.03,
    radius: 2.5,
  }),
  perform: Object.freeze({
    left: -46,
    right: 46,
    top: 40,
    bottom: -40,
    near: 10,
    far: 145,
    bias: -0.0004,
    normalBias: 0.04,
    radius: 3.0,
  }),
  front: Object.freeze({
    left: -46,
    right: 46,
    top: 40,
    bottom: -40,
    near: 10,
    far: 145,
    bias: -0.0004,
    normalBias: 0.04,
    radius: 3.0,
  }),
  side: Object.freeze({
    left: -46,
    right: 46,
    top: 40,
    bottom: -40,
    near: 10,
    far: 145,
    bias: -0.0004,
    normalBias: 0.04,
    radius: 3.0,
  }),
});

/** Return the directional shadow frustum config for a camera preset (falls back to `'top'`). */
export function shadowFrustumForPreset(presetName) {
  if (typeof presetName === 'string' && Object.prototype.hasOwnProperty.call(PRESET_SHADOW_FRUSTUMS, presetName)) {
    return PRESET_SHADOW_FRUSTUMS[presetName];
  }
  return PRESET_SHADOW_FRUSTUMS.top;
}
