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
