// Pure hand ergonomics & forearm fade policy. No Three.js imports so Node
// tests can verify symmetry, clamping, and opacity invariants directly.

/** Half-shoulder width from keyboard centre, in white-key units (~176 mm). */
export const SHOULDER_X_OFFSET = 7.5;

/** Seated pianist shoulder distance behind the keyboard front edge, in white-key units (~52 cm). */
export const SHOULDER_Z = 22;

/** Maximum ergonomic radial/ulnar wrist yaw in radians (~13.75 deg). */
export const MAX_WRIST_YAW = 0.24;

/** Fraction of the shoulder-to-wrist azimuth transferred into wrist yaw. */
export const WRIST_YAW_GAIN = 0.42;

/** Subtle upward wrist pitch in radians when a chord is played entirely on black keys. */
export const BLACK_KEY_WRIST_PITCH = 0.055;

/** Tapered forearm cuff dimensions in rig metres (matching WebXR generic-hand units). */
export const FOREARM_LENGTH_M = 0.14;
export const FOREARM_WRIST_RADIUS_M = 0.027;
export const FOREARM_CUFF_RADIUS_M = 0.035;
export const FOREARM_OVAL_X = 1.15;
export const FOREARM_OVAL_Y = 0.78;

/** Axial fraction [0..1] along the forearm where the soft cuff fade starts and finishes. */
export const FOREARM_FADE_START = 0.25;
export const FOREARM_FADE_END = 1.0;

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
 * Ergonomic wrist yaw (rotation around scene +Y) anchored to a seated shoulder.
 *
 * In scene coordinates (+X right, +Y up, -Z fingers forward), a hand to the
 * right of its shoulder (dx > 0) angles slightly toward +X (negative Y yaw),
 * and a hand to the left of its shoulder (dx < 0) angles toward -X (positive Y
 * yaw). Mirror-symmetric across left (side = -1) and right (side = 1) hands.
 *
 * @param {number} wristX wrist X in white-key units
 * @param {number} side -1 for left hand, 1 for right hand
 * @returns {number} clamped yaw in radians
 */
export function shoulderWristYaw(wristX, side) {
  if (!Number.isFinite(wristX)) return 0;
  const s = side < 0 ? -1 : 1;
  const shoulderX = s * SHOULDER_X_OFFSET;
  const dx = wristX - shoulderX;
  const raw = -Math.atan2(dx, SHOULDER_Z) * WRIST_YAW_GAIN;
  return clamp(raw, -MAX_WRIST_YAW, MAX_WRIST_YAW) || 0;
}

/**
 * Subtle wrist pitch (X rotation) for chords that sit on elevated black keys.
 *
 * @param {number} blackRatio share of chord notes on black keys in [0, 1]
 * @returns {number} pitch in radians
 */
export function blackKeyWristPitch(blackRatio) {
  return clamp(blackRatio, 0, 1) * BLACK_KEY_WRIST_PITCH;
}

/**
 * Effective alpha at axial fraction `t` (0 at wrist, 1 at cuff end) along the
 * procedural forearm, scaled by the user's hand opacity control in [0, 1].
 *
 * @param {number} t normalized distance from wrist toward elbow in [0, 1]
 * @param {number} handOpacity overall hand opacity in [0, 1]
 * @returns {number} alpha in [0, 1]
 */
export function forearmFadeAlpha(t, handOpacity = 1) {
  const op = clamp(handOpacity, 0, 1);
  if (op <= 0) return 0;
  const fade = 1 - smoothstep(FOREARM_FADE_START, FOREARM_FADE_END, t);
  return fade * op;
}
