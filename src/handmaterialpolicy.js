// Pure policy and parameter definitions for procedural TSL hand skin shading
// and keyboard-scoped contact shadows. No Three.js imports so Node tests can
// validate texel density, roughness bounds, and nail masking directly.

export const SKIN_PALETTE = Object.freeze({
  baseHex: 0xc8875f,
  warmSubsurfaceHex: 0xde936d,
  creaseHex: 0x9b6245,
  nailHex: 0xedd1c2,
  baseRoughness: 0.52,
  knuckleRoughness: 0.38,
  nailRoughness: 0.22,
  baseClearcoat: 0.06,
  nailClearcoat: 0.78,
  sheen: 0.26,
  sheenRoughness: 0.68,
  sheenHex: 0xe89a70,
});

/**
 * Tighter orthographic shadow frustum scoped to the 88-key keyboard (~52 white
 * keys wide) and pianist hands, increasing fingertip contact-shadow texel
 * density from ~12 texels/key (+/-85) to ~22 texels/key in X and ~42 in Z
 * without adding extra shadow passes.
 */
export const KEYBOARD_SHADOW_FRUSTUM = Object.freeze({
  left: -46,
  right: 46,
  top: 24,
  bottom: -24,
  near: 1,
  far: 150,
  mapSize: 2048,
  bias: -0.00025,
  normalBias: 0.012,
  radius: 2.5,
});

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

function smoothstep(edge0, edge1, x) {
  const span = edge1 - edge0;
  if (!(span > 0)) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / span, 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Compute shadow-map texel density per white-key scene unit along X and Z.
 *
 * @param {typeof KEYBOARD_SHADOW_FRUSTUM} frustum
 * @returns {{ texelsPerKeyX: number, texelsPerKeyZ: number }}
 */
export function shadowTexelsPerKey(frustum = KEYBOARD_SHADOW_FRUSTUM) {
  const spanX = Math.max(1e-6, frustum.right - frustum.left);
  const spanZ = Math.max(1e-6, frustum.top - frustum.bottom);
  return {
    texelsPerKeyX: frustum.mapSize / spanX,
    texelsPerKeyZ: frustum.mapSize / spanZ,
  };
}

/**
 * Pure reference evaluator for the procedural skin shading weights used by
 * `src/handmaterial.js`. Distal dorsal tips receive fingernail gloss; dorsal
 * knuckle ridges receive slightly warmer tone and lower roughness.
 *
 * @param {number} distalRatio normalized distance along hand from wrist (0) to fingertips (1)
 * @param {number} dorsalRatio alignment with the dorsal (back-of-hand) normal in [0, 1]
 */
export function computeSkinToneWeights(distalRatio, dorsalRatio) {
  const d = clamp(distalRatio, 0, 1);
  const dorsal = clamp(dorsalRatio, 0, 1);
  const nailWeight = smoothstep(0.86, 0.96, d) * smoothstep(0.45, 0.85, dorsal);
  const knuckleWeight = smoothstep(0.32, 0.62, d) * (1 - smoothstep(0.68, 0.85, d)) * dorsal;
  const skinRough = SKIN_PALETTE.baseRoughness
    + (SKIN_PALETTE.knuckleRoughness - SKIN_PALETTE.baseRoughness) * knuckleWeight;
  const roughness = clamp(
    skinRough + (SKIN_PALETTE.nailRoughness - skinRough) * nailWeight,
    0.18,
    0.72,
  );
  const clearcoat = clamp(
    SKIN_PALETTE.baseClearcoat + (SKIN_PALETTE.nailClearcoat - SKIN_PALETTE.baseClearcoat) * nailWeight,
    0,
    1,
  );
  return { nailWeight, knuckleWeight, roughness, clearcoat };
}
