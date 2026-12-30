import {
  MIDI_MIN, MIDI_MAX, KEY_BACK_Z, KEY_FRONT_Z, BLACK_FRONT_Z, X_MIN,
  isBlack, keyX, keyTopY,
} from './layout.js';

// Per-key press highlight, as plain numbers so the curve is testable in Node.
//
// White keys are lit at nearly full brightness before any highlight is added,
// so an emissive-only glow is a few percent of what they already emit and tone
// mapping flattens it back to white: the key looks unpressed. Their body colour
// has to move towards the hand colour to read as pressed, which is an albedo
// change and survives tone mapping. Black keys reflect almost nothing, so
// emissive alone already reads as neon there and their body colour is left
// alone. Pure module: no three.js imports, like layout.js and fingering.js.

/** How far an ivory key's body colour shifts towards the hand colour at full glow. */
export const WHITE_TINT = 1;
/**
 * What is left of the old emissive glow on white keys. Kept small on purpose:
 * added light desaturates the tint (measured: emissive 0.3 renders the key
 * paler than 0.15), it only has to keep the key lit in the dimmer views.
 */
export const WHITE_EMISSIVE = 0.15;
/** Black keys keep the emissive-only highlight they always had. */
export const BLACK_EMISSIVE = 0.6;

/** Crimson backrail felt hex used for subtle warm rear-slot bounce on depressed keys. */
export const FELT_BOUNCE_HEX = 0x7d0d1a;

/**
 * Highlight multipliers for one key.
 * `tint` is the lerp amount from the key's base colour towards the hand colour;
 * `emissive` is the multiplier on the hand colour for `material.emissive`.
 */
export function keyHighlight(glow, black) {
  const g = Number.isFinite(glow) ? Math.min(1, Math.max(0, glow)) : 0;
  return black
    ? { tint: 0, emissive: g * BLACK_EMISSIVE }
    : { tint: g * WHITE_TINT, emissive: g * WHITE_EMISSIVE };
}

/** Velocity-responsive key-gap light bleed and key-contact shading parameters (#166). */
export const KEY_CONTACT_CONFIG = Object.freeze({
  maxCreviceAo: 0.42,
  maxGapGlow: 0.34,
  blackGapGlowScale: 0.55,
  maxFeltBounce: 0.22,
  blackFeltBounceScale: 0.35,
  selfCreviceShade: 0.28,
  neighborCreviceShade: 0.12,
  whiteGapEmissiveScale: 0.45,
  blackGapEmissiveScale: 0.35,
  neighborGapBleedScale: 0.18,
  whiteFeltBounceScale: 0.28,
  blackFeltBounceScale: 0.15,
});

/**
 * Pure per-key contact shading and velocity-responsive gap light bleed.
 * - `creviceAo`: darkens the recessed slot beside a depressed key (0 at rest).
 * - `gapGlow`: subtle hand-colour light bleed along the depressed key gap, scaled
 *   by strike velocity and restrained on black keys to preserve satin-ebony contrast.
 * - `feltBounce`: warm crimson keybed felt bounce near the rear slot.
 *
 * Pass an optional pre-allocated `out` object in hot frame loops to avoid heap allocations.
 */
export function keyContactResponse({ depth = 0, velocity = 0.7, black = false } = {}, out = null) {
  const target = out || { creviceAo: 0, gapGlow: 0, feltBounce: 0 };
  const d = Number.isFinite(depth) ? Math.min(1, Math.max(0, depth)) : 0;
  const v = Number.isFinite(velocity) ? Math.min(1, Math.max(0, velocity)) : 0;
  if (d <= 0) {
    target.creviceAo = 0;
    target.gapGlow = 0;
    target.feltBounce = 0;
    return target;
  }
  const velFactor = 0.45 + 0.55 * v;
  target.creviceAo = d * KEY_CONTACT_CONFIG.maxCreviceAo;
  target.gapGlow =
    d * velFactor * KEY_CONTACT_CONFIG.maxGapGlow * (black ? KEY_CONTACT_CONFIG.blackGapGlowScale : 1);
  target.feltBounce =
    d * KEY_CONTACT_CONFIG.maxFeltBounce * (black ? KEY_CONTACT_CONFIG.blackFeltBounceScale : 1);
  return target;
}

/** Overhead fingertip contact shading parameters (#186 Phase 4). */
export const FINGER_SHADOW_CONFIG = Object.freeze({
  maxClearanceMm: 15,
  maxClearanceU: 15 / 23.5,
  tipPadU: 0.06,
  lateralRadiusWhite: 0.58,
  lateralRadiusBlack: 0.42,
  maxWhiteDarken: 0.24,
  maxBlackDarken: 0.14,
});

const KEY_COUNT = MIDI_MAX - MIDI_MIN + 1;
const KEY_X_LUT = new Float32Array(KEY_COUNT);
const KEY_TOP_LUT = new Float32Array(KEY_COUNT);
const KEY_BLACK_LUT = new Uint8Array(KEY_COUNT);
for (let i = 0; i < KEY_COUNT; i++) {
  const m = MIDI_MIN + i;
  KEY_X_LUT[i] = keyX(m);
  KEY_TOP_LUT[i] = keyTopY(m);
  KEY_BLACK_LUT[i] = isBlack(m) ? 1 : 0;
}

/**
 * Pure height- and laterally-modulated contact shadow weight in `[0, 1]` for a
 * fingertip hovering `clearanceU` scene units above a key surface (`0..15 mm`).
 */
export function fingertipShadowWeight(clearanceU, lateralDistU = 0, black = false) {
  if (!Number.isFinite(clearanceU) || !Number.isFinite(lateralDistU)) return 0;
  const maxH = FINGER_SHADOW_CONFIG.maxClearanceU;
  if (clearanceU >= maxH) return 0;
  const radius = black
    ? FINGER_SHADOW_CONFIG.lateralRadiusBlack
    : FINGER_SHADOW_CONFIG.lateralRadiusWhite;
  const absDx = Math.abs(lateralDistU);
  if (absDx >= radius) return 0;

  const hNorm = clearanceU <= 0 ? 0 : clearanceU / maxH;
  const hFalloff = 1 - hNorm * hNorm * (3 - 2 * hNorm);
  const xNorm = absDx / radius;
  const xFalloff = 1 - xNorm * xNorm * (3 - 2 * xNorm);
  return hFalloff * xFalloff;
}

/**
 * Zero-allocation accumulation of overhead fingertip contact shading across all
 * 88 keys from a flat `Float32Array` of world-space fingertip `[x, y, z, ...]`
 * coordinates into caller-owned `outShadows` (length >= 88, indexed `midi - 21`).
 */
export function accumulateFingertipShadows(tips, tipCount, outShadows) {
  const out = outShadows || new Float32Array(KEY_COUNT);
  for (let i = 0; i < KEY_COUNT; i++) out[i] = 0;
  if (!tips || !(tipCount > 0)) return out;

  const maxTips = Math.min(tipCount, Math.floor(tips.length / 3));
  const padU = FINGER_SHADOW_CONFIG.tipPadU;
  const rWhite = FINGER_SHADOW_CONFIG.lateralRadiusWhite;
  const rBlack = FINGER_SHADOW_CONFIG.lateralRadiusBlack;

  for (let t = 0; t < maxTips; t++) {
    const base = t * 3;
    const tx = tips[base];
    const ty = tips[base + 1];
    const tz = tips[base + 2];
    if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz)) continue;
    if (tz < KEY_BACK_Z - 0.25 || tz > KEY_FRONT_Z + 0.25) continue;

    // Approximate MIDI index from white-key X coordinate (~12/7 keys per unit)
    // and scan a tight local window of +/- 4 keys in O(1).
    const approx = Math.round((tx - X_MIN) * (12 / 7));
    const lo = Math.max(0, approx - 4);
    const hi = Math.min(KEY_COUNT - 1, approx + 4);
    for (let i = lo; i <= hi; i++) {
      const black = KEY_BLACK_LUT[i] === 1;
      if (black && tz > BLACK_FRONT_Z + 0.25) continue;
      const dx = Math.abs(tx - KEY_X_LUT[i]);
      if (dx >= (black ? rBlack : rWhite)) continue;
      const clearanceU = Math.max(0, (ty - padU) - KEY_TOP_LUT[i]);
      const w = fingertipShadowWeight(clearanceU, dx, black);
      if (w > 0) {
        out[i] = 1 - (1 - out[i]) * (1 - w);
      }
    }
  }
  return out;
}
