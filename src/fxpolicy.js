// The effect that plays on a key when it is struck: fire, smoke, or sparkle.
// Pure module: no three.js imports, so Node can test the particle lists and
// the colour rules. src/fx.js draws what this module describes.
//
// The effects follow Bobby Roe's "Simple Particle Effects" tutorial
// (https://github.com/bobbyroe/Simple-Particle-Effects, MIT licence): textured
// point sprites with a per-particle size, spin and colour, an alpha curve over
// life, and an upward velocity with drag. Fire, smoke and sparkle are his three
// effects. The pools, the strike anchor and the colour rules are this app's.
//
// One unit is one white key width. A particle list from `burstFor` is a set of
// plain descriptors: where each particle starts, how it moves, how long it
// lives, and how it fades. The draw code only integrates them.

import { keyX, keyTopY, keyStrikeZ, keyFxZ } from './layout.js';

/** The effects in cycle order. `off` draws nothing. */
export const FX_ORDER = ['off', 'fire', 'smoke', 'sparkle'];

/** The name of each effect on its button. */
export const FX_NAMES = { off: 'Off', fire: 'Fire', smoke: 'Smoke', sparkle: 'Sparkle' };

/** The main colour of each effect, until the player picks another one. */
export const FX_COLOURS = { fire: '#ff7a1a', smoke: '#6b7684', sparkle: '#ffe066' };

/** The colour the picker shows while the effect is off. */
export const DEFAULT_COLOUR = FX_COLOURS.fire;

/**
 * The pool sizes. A burst that finds its pool full draws fewer particles.
 * Only the active effect draws, so each point system holds the same cap and
 * the frame uploads one buffer set, not three.
 */
export const MAX_POINTS = 400;
export const MAX_GLOWS = 24;

/**
 * The lights that carry the effect onto the piano and the hands. A fixed pool
 * keeps the shader program stable: a light count that changes at a press
 * compiles a new program and the frame stalls.
 */
export const LIGHT_COUNT = 4;
/**
 * The height of a light above the key it was struck on. The back of a hand is
 * higher than the key, so a light at key level cannot reach it. At 2.4 units
 * the light reaches the keys, the key bed, and the back of the hand.
 */
export const LIGHT_HEIGHT = 2.4;
/** The reach of a light, in scene units. */
export const LIGHT_DISTANCE = 9;
/** How fast a light fades, as a rate per second. */
export const LIGHT_DECAY = 9;
/** A light below this intensity is set to zero. */
export const LIGHT_MIN = 0.02;

/**
 * How each effect breaks into particles. Ranges are [min, max] and a particle
 * takes a value between them at random.
 *
 * Every particle is a textured point sprite, after the tutorial:
 * - `points`: count per strike. `life` in seconds. `size` in scene units at
 *   birth; the sprite grows toward `size * grow` by death.
 * - `rise`: upward speed at birth. `spread`: sideways speed. `drag` acts on
 *   the speed every second. `spin`: rotation rate range in radians/second.
 * - `alpha`: peak opacity. The sprite fades in over the first `alphaRise` of
 *   its life, then out to zero - the tutorial's alpha spline, as two numbers.
 * - `tone0`/`tone1`: the mix toward white at birth and at death. A particle is
 *   never pure white at birth: on a white key pure white shows nothing.
 * - `wander`: sideways sway in units. `blink`: pulse rate range in hertz.
 * - `glow`: one soft pool of light on the key top per strike. It spreads from
 *   `r0` to `r1` over `life` seconds at `alpha` strength. This is the layer
 *   that reads in a top-down view, where a rising point moves end-on.
 * - `light`: the peak intensity of the strike light, in candela, at full
 *   velocity.
 * - `texture`: the sprite file under public/fx/, from the tutorial's assets.
 */
export const FX_PARAMS = {
  fire: {
    texture: 'fire.png',
    points: [14, 20], life: [0.5, 0.9], size: [0.7, 1.2], grow: [1.5, 2.1],
    rise: [1.6, 3.2], spread: 1.4, drag: 1.6, spin: [-1.2, 1.2],
    alpha: 0.9, alphaRise: 0.25, tone0: 0.55, tone1: 0,
    glow: { life: 0.6, r0: 0.6, r1: 2.0, alpha: 0.5 },
    light: 110,
  },
  // Smoke reads by darkening the key, not by glowing: a mid-grey tint at low
  // alpha, a long life and a wide grow. A pale haze on a white key shows nothing.
  smoke: {
    texture: 'smoke.png',
    points: [8, 12], life: [1.6, 2.6], size: [0.8, 1.3], grow: [2.2, 3.0],
    rise: [0.7, 1.3], spread: 0.5, drag: 0.8, spin: [-0.5, 0.5],
    alpha: 0.45, alphaRise: 0.3, tone0: 0, tone1: 0.25,
    glow: { life: 1.0, r0: 0.5, r1: 1.8, alpha: 0.3 },
    light: 40,
  },
  sparkle: {
    texture: 'circle.png',
    points: [6, 10], life: [1.2, 2.2], size: [0.3, 0.5], grow: [1.0, 1.3],
    rise: [0.3, 0.8], spread: 0.3, drag: 0.3, spin: [-1.5, 1.5],
    alpha: 0.95, alphaRise: 0.15, tone0: 0.35, tone1: 0.1,
    wander: 0.25, blink: [2, 4],
    glow: { life: 1.4, r0: 0.5, r1: 1.6, alpha: 0.35 },
    light: 55,
  },
};

/** The next effect in cycle order. */
export function nextFx(id) {
  const i = FX_ORDER.indexOf(id);
  return FX_ORDER[(i + 1) % FX_ORDER.length];
}

/**
 * A colour as `#rrggbb`, or null when the text is not one. The picker sends
 * lower-case hex, and a restored value may arrive in any case.
 */
export function normaliseHex(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? '').trim());
  return m ? `#${m[1].toLowerCase()}` : null;
}

/** Where a finger meets this key: the point the strike light sits over. */
export function strikePoint(midi) {
  return { x: keyX(midi), y: keyTopY(midi), z: keyStrikeZ(midi) };
}

/**
 * Where the visible effect pools: the top (back edge) of the struck key. The
 * burst sits here rather than at the finger, so the animation aligns with the
 * top of the keyboard in the top-down view.
 */
export function fxPoint(midi) {
  return { x: keyX(midi), y: keyTopY(midi), z: keyFxZ() };
}

/** Velocity from 0 to 1. A value outside that range is clipped. */
function unit(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.8;
}

/** The peak intensity of the strike light of one effect. */
export function lightPeak(effect, velocity) {
  const p = FX_PARAMS[effect];
  if (!p) return 0;
  return p.light * (0.55 + 0.45 * unit(velocity));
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

// Reused descriptor objects populated in place by emitBurst so hot-path
// callers copy fields directly into typed arrays with zero allocations.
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

/**
 * Emit the particles of one strike into callbacks with zero JS allocations.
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
      pt.y = atY + 0.06;
      pt.z = atZ + (nextRand() - 0.5) * 0.2;
      pt.vx = Math.cos(angle) * speed;
      pt.vy = betweenRand(p.rise) * (0.7 + 0.3 * v);
      pt.vz = Math.sin(angle) * speed;
      pt.drag = p.drag;
      pt.life = betweenRand(p.life);
      pt.delay = 0;
      pt.size = betweenRand(p.size) * (0.7 + 0.3 * v);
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
      onPoint(pt);
    }
    _rngState = prevState;
  }

  // One soft pool of light on the key top. It spreads over the struck key and
  // its neighbours, so the effect reads from straight above.
  if (p.glow && onGlow) {
    const gl = SCRATCH_GLOW;
    gl.kind = 'glow';
    gl.x = atX;
    gl.y = atY + 0.02;
    gl.z = atZ;
    gl.life = p.glow.life;
    gl.delay = 0;
    gl.r0 = p.glow.r0;
    gl.r1 = p.glow.r1 * (0.8 + 0.3 * v);
    gl.alpha = p.glow.alpha * (0.7 + 0.3 * v);
    onGlow(gl);
  }
}

/**
 * The particles of one strike.
 *
 * Each point carries a position, a speed, a lifetime, and how its size, spin
 * and tone change over that lifetime. `tone` is 0 for the main colour and 1
 * for white: fire starts white-hot and cools to the main colour. The alpha
 * curve rises to `alpha` over `alphaRise` of the life, then falls to zero.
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

/**
 * The effect and its colours as the player set them. Each effect keeps the
 * colour the player picked for it, so a return to an effect brings its colour
 * back. No storage: a reload starts from the defaults.
 */
export class FxSettings {
  constructor(effect = 'off') {
    this.colours = { ...FX_COLOURS };
    this.effect = 'off';
    this.setEffect(effect);
  }

  /** Set the effect. An unknown name selects `off`. */
  setEffect(id) {
    this.effect = FX_ORDER.includes(id) ? id : 'off';
    return this.effect;
  }

  /** Move to the next effect in cycle order. */
  cycle() {
    return this.setEffect(nextFx(this.effect));
  }

  /** The main colour of the current effect. */
  get colour() {
    return this.colours[this.effect] || DEFAULT_COLOUR;
  }

  /**
   * Set the main colour of the current effect. A value that is not `#rrggbb`
   * changes nothing and returns false. The effect `off` has no colour to set.
   */
  setColour(hex) {
    const c = normaliseHex(hex);
    if (!c || this.effect === 'off') return false;
    this.colours[this.effect] = c;
    return true;
  }
}
