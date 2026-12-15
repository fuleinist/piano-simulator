// The effect that plays on a key when it is struck: fire, sparkle, lighting,
// oil painting, or quantum entanglement. Pure module: no three.js imports, so
// Node can test the particle lists, link pairing, and colour rules.
// src/fx.js draws what this module describes as true 3D procedural TSL meshes.
//
// One unit is one white key width. A particle list from `burstFor` is a set of
// plain descriptors: where each 3D particle starts, how it moves, how long it
// lives, and how its scale, spin and colour change.

import { keyX, keyTopY, keyStrikeZ, keyFxZ } from './layout.js';

/** The effects in cycle order. `off` draws nothing. */
export const FX_ORDER = ['off', 'fire', 'sparkle', 'lighting', 'oil', 'quantum'];

/** The name of each effect on its button. */
export const FX_NAMES = {
  off: 'Off',
  fire: 'Fire',
  sparkle: 'Sparkle',
  lighting: 'Lighting',
  oil: 'Oil Painting',
  quantum: 'Quantum',
};

/** The main colour of each effect, until the player picks another one. */
export const FX_COLOURS = {
  fire: '#ff7a1a',
  sparkle: '#ffe066',
  lighting: '#5ce1ff',
  oil: '#e86f3a',
  quantum: '#b366ff',
};

/** The colour the picker shows while the effect is off. */
export const DEFAULT_COLOUR = FX_COLOURS.fire;

/**
 * The pool sizes. A burst that finds its pool full wraps the ring buffer.
 * Only the active effect draws, so each 3D system holds the same cap and
 * the frame uploads only the slots written by a strike.
 */
export const MAX_POINTS = 400;
export const MAX_GLOWS = 24;
export const MAX_LINKS = 48;

/**
 * Master size multiplier for the drawn effects. `FX_PARAMS` is authored at
 * 1.0 for a particle, its key-top glow, and its link tube. This one value
 * scales all three together, so the effect keeps its proportions when the
 * whole look grows or shrinks.
 */
export const FX_SIZE_SCALE = 2.25;

/**
 * The pool of strike lights. Fixed from startup so a press never changes the
 * shader program. Each light sits above the struck key and fades over time.
 */
export const LIGHT_COUNT = 4;
export const LIGHT_HEIGHT = 2.4;
export const LIGHT_DISTANCE = 10;
export const LIGHT_DECAY = 8;
export const LIGHT_MIN = 0.02;

/**
 * How each true-3D effect breaks into procedural meshes. Ranges are [min, max]
 * and a particle takes a value between them at random.
 *
 * - `geometry`: 3D mesh primitive built in src/fx.js ('flame', 'crystal',
 *   'bolt', 'impasto', 'orbital'). Zero external PNG textures required.
 * - `points`: 3D instance count per strike. `life` in seconds. `size` in scene
 *   units at birth; the mesh scales toward `size * grow` by death.
 * - `aspect`: [sx, sy, sz] non-uniform 3D proportions for the mesh.
 * - `rise`: upward speed at birth. `spread`: sideways speed. `drag` acts on
 *   the speed every second. `spin`: 3D rotation rate range in radians/second.
 * - `alpha`: peak opacity. Fades in over `alphaRise` of life, then out to 0.
 * - `tone0`/`tone1`: mix toward white at birth and death (never pure white on
 *   a white key).
 * - `wander`: sideways curl/sway in units. `blink`: pulse rate range in hertz.
 * - `emissive`: selective-bloom emissive boost when PostFx bloom is enabled.
 * - `link`: optional 3D bridge parameters connecting simultaneous or harmonic
 *   keys (`lighting` electric arcs, `quantum` entanglement filaments).
 * - `glow`: one soft pool of light on the key top per strike so the effect
 *   reads cleanly from the top-down preset as well as angled 3D views.
 * - `light`: peak intensity of the strike point light, in candela.
 */
export const FX_PARAMS = {
  fire: {
    geometry: 'flame',
    points: [14, 20], life: [0.5, 0.9], size: [0.42, 0.72], grow: [1.35, 1.85],
    aspect: [0.65, 1.85, 0.65],
    rise: [1.8, 3.4], spread: 1.35, drag: 1.6, spin: [-2.2, 2.2],
    alpha: 0.92, alphaRise: 0.22, tone0: 0.55, tone1: 0,
    emissive: 1.35,
    glow: { life: 0.6, r0: 0.6, r1: 2.0, alpha: 0.5 },
    light: 110,
  },
  sparkle: {
    geometry: 'crystal',
    points: [7, 11], life: [1.1, 2.0], size: [0.22, 0.38], grow: [0.95, 1.25],
    aspect: [0.8, 1.45, 0.8],
    rise: [0.4, 0.95], spread: 0.45, drag: 0.35, spin: [-3.0, 3.0],
    alpha: 0.95, alphaRise: 0.15, tone0: 0.38, tone1: 0.1,
    wander: 0.28, blink: [2.2, 4.2],
    emissive: 1.5,
    glow: { life: 1.4, r0: 0.5, r1: 1.6, alpha: 0.35 },
    light: 55,
  },
  lighting: {
    geometry: 'bolt',
    points: [8, 13], life: [0.24, 0.48], size: [0.35, 0.68], grow: [1.1, 1.55],
    aspect: [0.22, 2.6, 0.22],
    rise: [2.6, 4.8], spread: 1.2, drag: 2.8, spin: [-5.0, 5.0],
    alpha: 0.96, alphaRise: 0.08, tone0: 0.68, tone1: 0.12,
    blink: [8, 14],
    emissive: 2.1,
    link: {
      window: 0.16,
      harmonicOnly: false,
      life: [0.2, 0.36],
      arch: [0.9, 2.2],
      radius: 0.065,
      jitterAmp: 0.28,
      jitterFreq: 18,
      alpha: 0.92,
      mode: 0,
    },
    glow: { life: 0.42, r0: 0.65, r1: 2.3, alpha: 0.58 },
    light: 135,
  },
  oil: {
    geometry: 'impasto',
    points: [9, 14], life: [1.1, 1.9], size: [0.46, 0.78], grow: [1.3, 1.75],
    aspect: [1.35, 0.42, 0.58],
    rise: [0.75, 1.55], spread: 0.85, drag: 1.05, spin: [-1.4, 1.4],
    alpha: 0.9, alphaRise: 0.24, tone0: 0.18, tone1: 0.04,
    wander: 0.32,
    emissive: 0.25,
    glow: { life: 1.1, r0: 0.55, r1: 1.85, alpha: 0.42 },
    light: 65,
  },
  quantum: {
    geometry: 'orbital',
    points: [8, 12], life: [1.25, 2.1], size: [0.34, 0.56], grow: [1.15, 1.5],
    aspect: [1.0, 1.0, 1.0],
    rise: [0.55, 1.25], spread: 0.6, drag: 0.55, spin: [-2.6, 2.6],
    alpha: 0.92, alphaRise: 0.18, tone0: 0.42, tone1: 0.08,
    wander: 0.34, blink: [1.8, 3.6],
    emissive: 1.75,
    link: {
      window: 0.45,
      harmonicOnly: true,
      life: [0.85, 1.35],
      arch: [1.2, 2.8],
      radius: 0.055,
      jitterAmp: 0.16,
      jitterFreq: 7.5,
      alpha: 0.84,
      mode: 1,
    },
    glow: { life: 1.3, r0: 0.55, r1: 2.1, alpha: 0.44 },
    light: 85,
  },
};

const HEX_RE = /^#?[0-9a-f]{6}$/i;

/** Next effect in cycle order, wrapping back to `off`. */
export function nextFx(id) {
  const i = FX_ORDER.indexOf(id);
  return FX_ORDER[(i + 1) % FX_ORDER.length];
}

/** Normalise a `#rrggbb` hex colour to lowercase `#rrggbb`, or null if invalid. */
export function normaliseHex(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!HEX_RE.test(s)) return null;
  return (s[0] === '#' ? s : `#${s}`).toLowerCase();
}

function unit(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.8;
}

/** Where the finger meets the key (used by the strike point light). */
export function strikePoint(midi) {
  return { x: keyX(midi), y: keyTopY(midi), z: keyStrikeZ(midi) };
}

/** Where the 3D key-touch effect pools (just above the top edge of the key). */
export function fxPoint(midi) {
  return { x: keyX(midi), y: keyTopY(midi), z: keyFxZ() };
}

/** Peak intensity of the strike light for this effect and velocity. */
export function lightPeak(effect, velocity = 0.8) {
  const p = FX_PARAMS[effect];
  if (!p) return 0;
  return p.light * (0.55 + 0.45 * unit(velocity));
}

/**
 * True when two MIDI notes form a consonant / entangled harmonic interval:
 * octave (0), minor/major third (3, 4), fourth (5), or fifth (7).
 */
export function isHarmonicInterval(midiA, midiB) {
  if (midiA === midiB) return false;
  const interval = Math.abs(midiA - midiB) % 12;
  return interval === 0 || interval === 3 || interval === 4 || interval === 5 || interval === 7;
}

/** Module-level RNG state for zero-allocation burst emission. */
let _rngState = 0;

function nextRand() {
  _rngState = (_rngState + 0x6d2b79f5) >>> 0;
  let t = _rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function betweenRand(range) {
  return range[0] + (range[1] - range[0]) * nextRand();
}

// Reused descriptor objects populated in place by emitBurst / emitLink so
// hot-path callers copy fields directly into typed arrays with zero allocations.
const SCRATCH_POINT = {
  kind: 'point',
  x: 0,
  y: 0,
  z: 0,
  vx: 0,
  vy: 0,
  vz: 0,
  drag: 0,
  life: 0,
  delay: 0,
  size: 0,
  grow: 0,
  angle: 0,
  spin: 0,
  tone0: 0,
  tone1: 0,
  alpha: 0,
  alphaRise: 0,
  wanderAmp: 0,
  wanderFreq: 0,
  wanderPhase: 0,
  blinkFreq: 0,
  blinkPhase: 0,
  pitchNorm: 0.5,
};

const SCRATCH_GLOW = {
  kind: 'glow',
  x: 0,
  y: 0,
  z: 0,
  life: 0,
  delay: 0,
  r0: 0,
  r1: 0,
  alpha: 0,
};

const SCRATCH_LINK = {
  kind: 'link',
  x0: 0,
  y0: 0,
  z0: 0,
  x1: 0,
  y1: 0,
  z1: 0,
  life: 0,
  arch: 0,
  phase: 0,
  radius: 0,
  jitterAmp: 0,
  jitterFreq: 0,
  alpha: 0,
  mode: 0,
};

/**
 * Emit the 3D particles and key-top glow of one strike into callbacks with
 * zero JS allocations.
 *
 * The descriptors passed to `onPoint` and `onGlow` are reused module-level
 * objects; callers must copy out any fields they need before returning.
 */
export function emitBurst(effect, midi, velocity = 0.8, seed = 1, onPoint = null, onGlow = null) {
  const p = FX_PARAMS[effect];
  if (!p) return;
  const v = unit(velocity);
  const atX = keyX(midi);
  const atY = keyTopY(midi);
  const atZ = keyFxZ();
  const pitchNorm = Math.min(1, Math.max(0, (midi - 21) / 87));

  if (onPoint) {
    const prevState = _rngState;
    const s = seed * 7919 + midi * 31 + 7;
    _rngState = (Math.imul(s | 0, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;
    const count = Math.round(betweenRand(p.points) * (0.7 + 0.3 * v));
    const pt = SCRATCH_POINT;
    for (let i = 0; i < count; i++) {
      const angle = nextRand() * Math.PI * 2;
      const speed = p.spread * (0.3 + 0.7 * nextRand()) * (0.7 + 0.3 * v);
      pt.kind = 'point';
      pt.x = atX + (nextRand() - 0.5) * 0.3;
      pt.y = atY + 0.08;
      pt.z = atZ + (nextRand() - 0.5) * 0.2;
      pt.vx = Math.cos(angle) * speed;
      pt.vy = betweenRand(p.rise) * (0.7 + 0.3 * v);
      pt.vz = Math.sin(angle) * speed;
      pt.drag = p.drag;
      pt.life = betweenRand(p.life);
      pt.delay = 0;
      pt.size = betweenRand(p.size) * (0.7 + 0.3 * v) * FX_SIZE_SCALE;
      pt.grow = betweenRand(p.grow);
      pt.angle = nextRand() * Math.PI * 2;
      pt.spin = betweenRand(p.spin);
      pt.tone0 = p.tone0;
      pt.tone1 = p.tone1;
      pt.alpha = p.alpha;
      pt.alphaRise = p.alphaRise;
      pt.wanderAmp = p.wander ? p.wander * (0.5 + nextRand()) : 0;
      pt.wanderFreq = 1.5 + nextRand() * 2;
      pt.wanderPhase = nextRand() * Math.PI * 2;
      pt.blinkFreq = p.blink ? betweenRand(p.blink) : 0;
      pt.blinkPhase = nextRand() * Math.PI * 2;
      pt.pitchNorm = pitchNorm;
      onPoint(pt);
    }
    _rngState = prevState;
  }

  // One soft pool of light on the key top. It spreads over the struck key and
  // its neighbours, so the effect reads cleanly from straight above.
  if (p.glow && onGlow) {
    const gl = SCRATCH_GLOW;
    gl.kind = 'glow';
    gl.x = atX;
    gl.y = atY + 0.02;
    gl.z = atZ;
    gl.life = p.glow.life;
    gl.delay = 0;
    gl.r0 = p.glow.r0 * FX_SIZE_SCALE;
    gl.r1 = p.glow.r1 * (0.8 + 0.3 * v) * FX_SIZE_SCALE;
    gl.alpha = p.glow.alpha * (0.7 + 0.3 * v);
    onGlow(gl);
  }
}

/**
 * Emit a 3D bridge link (electric arc for `lighting`, helical entanglement
 * filament for `quantum`) between two struck keys with zero JS allocations.
 */
export function emitLink(effect, midiA, midiB, velocity = 0.8, seed = 1, onLink = null) {
  const p = FX_PARAMS[effect];
  if (!p || !p.link || !onLink || midiA === midiB) return false;
  const spec = p.link;
  const v = unit(velocity);
  const prevState = _rngState;
  const s = seed * 6151 + midiA * 97 + midiB * 53;
  _rngState = (Math.imul(s | 0, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;

  const ax = keyX(midiA);
  const ay = keyTopY(midiA) + 0.14;
  const az = keyFxZ();
  const bx = keyX(midiB);
  const by = keyTopY(midiB) + 0.14;
  const bz = keyFxZ();
  const span = Math.abs(bx - ax);

  const l = SCRATCH_LINK;
  l.kind = 'link';
  l.x0 = ax;
  l.y0 = ay;
  l.z0 = az;
  l.x1 = bx;
  l.y1 = by;
  l.z1 = bz;
  l.life = betweenRand(spec.life);
  // Wider intervals arch slightly higher over the keybed for clear 3D parallax.
  l.arch = betweenRand(spec.arch) * Math.min(1.6, 0.75 + span * 0.045);
  l.phase = nextRand() * Math.PI * 2;
  l.radius = spec.radius * (0.75 + 0.45 * v) * FX_SIZE_SCALE;
  l.jitterAmp = spec.jitterAmp * (0.7 + 0.3 * v);
  l.jitterFreq = spec.jitterFreq;
  l.alpha = spec.alpha * (0.7 + 0.3 * v);
  l.mode = spec.mode;

  _rngState = prevState;
  onLink(l);
  return true;
}

/** Collect a link descriptor for tests and deterministic replay. */
export function linkFor(effect, midiA, midiB, velocity = 0.8, seed = 1) {
  let out = null;
  emitLink(effect, midiA, midiB, velocity, seed, (l) => { out = { ...l }; });
  return out;
}

/**
 * The particles of one strike.
 *
 * The same seed gives the same list, so a test or a capture can replay a
 * burst. A strike at the low end of the velocity range makes fewer, slower,
 * and shorter particles.
 *
 * @returns {{points: object[], glows: object[]}}
 */
export function burstFor(effect, midi, velocity = 0.8, seed = 1) {
  const points = [];
  const glows = [];
  emitBurst(
    effect, midi, velocity, seed,
    (pt) => points.push({ ...pt }),
    (gl) => glows.push({ ...gl }),
  );
  return { points, glows };
}

/** Holds the active effect and one remembered colour per effect. */
export class FxSettings {
  constructor() {
    this._effect = 'off';
    this._colours = { ...FX_COLOURS };
  }

  get effect() { return this._effect; }

  get colour() {
    return this._effect === 'off' ? DEFAULT_COLOUR : this._colours[this._effect];
  }

  setEffect(id) {
    this._effect = FX_ORDER.includes(id) ? id : 'off';
    return this._effect;
  }

  setColour(hex) {
    if (this._effect === 'off') return false;
    const norm = normaliseHex(hex);
    if (!norm) return false;
    this._colours[this._effect] = norm;
    return true;
  }

  cycle() {
    return this.setEffect(nextFx(this._effect));
  }
}
