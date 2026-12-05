// The effect that plays on a key when it is struck: fire, a water ripple, or
// fireflies. Pure module: no three.js imports, so Node can test the particle
// lists and the colour rules. src/fx.js draws what this module describes.
//
// One unit is one white key width. A particle list from `burstFor` is a set of
// plain descriptors: where each particle starts, how it moves, how long it
// lives, and how it fades. The draw code only integrates them.

import { keyX, keyTopY, keyStrikeZ, keyFxZ } from './layout.js';

/** The effects in cycle order. `off` draws nothing. */
export const FX_ORDER = ['off', 'fire', 'ripple', 'firefly'];

/** The name of each effect on its button. */
export const FX_NAMES = { off: 'Off', fire: 'Fire', ripple: 'Ripple', firefly: 'Firefly' };

/** The main colour of each effect, until the player picks another one. */
export const FX_COLOURS = { fire: '#ff7a1a', ripple: '#4fc3ff', firefly: '#ffe066' };

/** The colour the picker shows while the effect is off. */
export const DEFAULT_COLOUR = FX_COLOURS.fire;

/** The pool sizes. A burst that finds its pool full draws fewer particles. */
export const MAX_SPRITES = 400;
export const MAX_RINGS = 48;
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
 * - `sparks`: sprite count per strike. `life` in seconds. `size` in scene
 *   units, from `size[0]` at birth to `size[1]` at death.
 * - `rise`: upward speed at birth. `spread`: sideways speed. `gravity` and
 *   `drag` act on the speed every second.
 * - `ring`: one flat ring per strike, with `r0` the start radius, `r1` the end
 *   radius, and `life` in seconds. `rings` with `delay` make a ripple of
 *   several rings.
 * - `wander`: sideways sway of a firefly, in units. `blink`: the range of its
 *   pulse rate, in hertz.
 * - `glow`: one soft pool of light on the key top per strike. It spreads from
 *   `r0` to `r1` over `life` seconds at `alpha` strength. This is the layer
 *   that reads in a top-down view, where a rising spark does not move on
 *   screen.
 * - `light`: the peak intensity of the strike light, in candela, at full
 *   velocity.
 */
export const FX_PARAMS = {
  fire: {
    sparks: [14, 20], life: [0.45, 0.85], size: [0.8, 1.3],
    rise: [1.8, 3.6], spread: 1.6, gravity: 2.5, drag: 1.6,
    ring: { life: 0.35, r0: 0.1, r1: 1.1 },
    glow: { life: 0.6, r0: 0.6, r1: 2.0, alpha: 0.5 },
    light: 110,
  },
  ripple: {
    sparks: [6, 8], life: [0.5, 0.7], size: [0.36, 0.16],
    rise: [1.2, 2.2], spread: 0.7, gravity: 6, drag: 0.4,
    rings: 3, delay: 0.18, ring: { life: 1.0, r0: 0.15, r1: 1.6 },
    glow: { life: 1.1, r0: 0.5, r1: 2.3, alpha: 0.45 },
    light: 70,
  },
  firefly: {
    sparks: [5, 8], life: [1.4, 2.4], size: [0.6, 0.9],
    rise: [0.25, 0.6], spread: 0.25, gravity: 0, drag: 0.3,
    wander: 0.35, blink: [1.5, 3],
    glow: { life: 1.6, r0: 0.5, r1: 1.7, alpha: 0.35 },
    light: 45,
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

/** A small deterministic random generator, so a seed replays a burst. */
function rng(seed) {
  let a = (Math.imul(seed | 0, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The particles of one strike.
 *
 * Each sprite carries a position, a speed, a lifetime, and how its size and
 * tone change over that lifetime. `tone` is 0 for the main colour and 1 for
 * white: fire starts white-hot and cools to the main colour. A ring lies flat
 * on the key and grows from `r0` to `r1`.
 *
 * The same seed gives the same list, so a test or a capture can replay a
 * burst. A strike at the low end of the velocity range makes fewer, slower,
 * and shorter particles.
 *
 * @returns {{sprites: object[], rings: object[], glows: object[]}}
 */
export function burstFor(effect, midi, velocity = 0.8, seed = 1) {
  const p = FX_PARAMS[effect];
  if (!p) return { sprites: [], rings: [], glows: [] };
  const v = unit(velocity);
  const r = rng(seed * 7919 + midi * 31 + 7);
  const at = fxPoint(midi);
  const between = ([a, b]) => a + (b - a) * r();
  const count = Math.round(between(p.sparks) * (0.7 + 0.3 * v));

  const sprites = [];
  for (let i = 0; i < count; i++) {
    const angle = r() * Math.PI * 2;
    const speed = p.spread * (0.3 + 0.7 * r()) * (0.7 + 0.3 * v);
    const life = between(p.life);
    sprites.push({
      kind: 'sprite',
      x: at.x + (r() - 0.5) * 0.3,
      y: at.y + 0.06,
      z: at.z + (r() - 0.5) * 0.2,
      vx: Math.cos(angle) * speed,
      vy: between(p.rise) * (0.7 + 0.3 * v),
      vz: Math.sin(angle) * speed,
      gravity: p.gravity,
      drag: p.drag,
      life,
      delay: 0,
      size0: between(p.size),
      size1: between(p.size),
      // Fire starts near white and cools to the main colour, but never at
      // pure white: a white particle is invisible on a white key. Water and
      // fireflies stay near the main colour with a little white in them.
      tone0: effect === 'fire' ? 0.55 : 0.25,
      tone1: effect === 'fire' ? 0 : 0.1,
      wanderAmp: p.wander ? p.wander * (0.5 + r()) : 0,
      wanderFreq: 1.5 + r() * 2,
      wanderPhase: r() * Math.PI * 2,
      blinkFreq: p.blink ? between(p.blink) : 0,
      blinkPhase: r() * Math.PI * 2,
    });
  }

  const rings = [];
  const ringCount = p.rings ?? (p.ring ? 1 : 0);
  for (let i = 0; i < ringCount; i++) {
    rings.push({
      kind: 'ring',
      x: at.x,
      y: at.y + 0.03,
      z: at.z,
      life: p.ring.life,
      delay: (p.delay ?? 0) * i,
      r0: p.ring.r0,
      r1: p.ring.r1 * (0.8 + 0.3 * v),
      tone: effect === 'fire' ? 0.5 : 0.15,
    });
  }
  // One soft pool of light on the key top. It spreads over the struck key and
  // its neighbours, so the effect reads from straight above.
  const glows = [];
  if (p.glow) {
    glows.push({
      kind: 'glow',
      x: at.x,
      y: at.y + 0.02,
      z: at.z,
      life: p.glow.life,
      delay: 0,
      r0: p.glow.r0,
      r1: p.glow.r1 * (0.8 + 0.3 * v),
      alpha: p.glow.alpha * (0.7 + 0.3 * v),
    });
  }
  return { sprites, rings, glows };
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
