// Pure hand ergonomics, tailored suit sleeve, and forearm fade policy.
// No Three.js imports so Node tests can verify symmetry, clamping, button
// placement, and opacity invariants directly.

import { keyX, keyStrikeZ, isBlack } from './layout.js';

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

/** Tapered concert-pianist suit sleeve dimensions in rig metres (WebXR generic-hand units). */
export const FOREARM_LENGTH_M = 0.16;
export const FOREARM_WRIST_RADIUS_M = 0.031;
export const FOREARM_CUFF_RADIUS_M = 0.039;
export const FOREARM_OVAL_X = 1.15;
export const FOREARM_OVAL_Y = 0.80;

/** Axial fraction [0..1] along the sleeve where the soft cuff fade starts and finishes. */
export const FOREARM_FADE_START = 0.42;
export const FOREARM_FADE_END = 1.0;

/** Tailored black suit jacket sleeve & cuff button palette (physical PBR parameters). */
export const SUIT_SLEEVE_PALETTE = Object.freeze({
  fabricHex: 0x14161b,
  fabricRoughness: 0.78,
  fabricMetalness: 0.04,
  fabricSheen: 0.35,
  fabricSheenRoughness: 0.65,
  fabricSheenHex: 0x353944,
  buttonHex: 0x1e222a,
  buttonRoughness: 0.18,
  buttonMetalness: 0.25,
  buttonClearcoat: 0.9,
  buttonClearcoatRoughness: 0.12,
});

/** Row of four tailored suit cuff buttons along the outer (ulnar/pinky) sleeve seam. */
export const SUIT_BUTTON_COUNT = 4;
export const SUIT_BUTTON_RADIUS_M = 0.0042;
export const SUIT_BUTTON_THICKNESS_M = 0.0022;
export const SUIT_BUTTON_START_M = 0.017;
export const SUIT_BUTTON_SPACING_M = 0.012;
/** Slight dorsal elevation angle (radians) so cuff buttons read cleanly from top, side, and close views. */
export const SUIT_BUTTON_DORSAL_ANGLE = 0.45;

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
 * Effective alpha at axial fraction `t` (0 at wrist, 1 at sleeve end) along the
 * procedural suit sleeve, scaled by the user's hand opacity control in [0, 1].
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

/** Base sleeve radius (before oval scaling) at axial fraction `t` in [0, 1]. */
export function forearmRadiusAt(t) {
  const u = clamp(t, 0, 1);
  return FOREARM_WRIST_RADIUS_M + (FOREARM_CUFF_RADIUS_M - FOREARM_WRIST_RADIUS_M) * u;
}

/**
 * Compute local-space placement (`position`, unit outward `normal`, `axialT`)
 * for the row of suit cuff buttons along the outer ulnar (pinky-side) seam of
 * the sleeve. In sleeve local space, -Y extends behind the wrist, +X is scene
 * right (`rig.lateral`), and +Z is dorsal (`-rig.normal`).
 *
 * @param {number} ulnarSign +1 for right hand (pinky at +X), -1 for left hand (pinky at -X)
 */
export function suitButtonTransforms(ulnarSign) {
  const sign = ulnarSign < 0 ? -1 : 1;
  const cosA = Math.cos(SUIT_BUTTON_DORSAL_ANGLE);
  const sinA = Math.sin(SUIT_BUTTON_DORSAL_ANGLE);
  const buttons = [];

  for (let i = 0; i < SUIT_BUTTON_COUNT; i++) {
    const dist = SUIT_BUTTON_START_M + i * SUIT_BUTTON_SPACING_M;
    const axialT = clamp(dist / FOREARM_LENGTH_M, 0, 1);
    const r = forearmRadiusAt(axialT);
    const rx = r * FOREARM_OVAL_X;
    const rz = r * FOREARM_OVAL_Y;

    // Outward normal of ellipse (x/rx)^2 + (z/rz)^2 = 1 at angle A.
    const nxRaw = (sign * cosA) / rx;
    const nzRaw = sinA / rz;
    const nLen = Math.hypot(nxRaw, nzRaw) || 1;
    const nx = nxRaw / nLen;
    const nz = nzRaw / nLen;

    // Seat the button cleanly on the sleeve surface (half thickness proud).
    const lift = SUIT_BUTTON_THICKNESS_M * 0.45;
    buttons.push({
      axialT,
      position: [
        sign * rx * cosA + nx * lift,
        -dist,
        rz * sinA + nz * lift,
      ],
      normal: [nx, 0, nz],
    });
  }
  return buttons;
}

/** Lookahead/lookbehind phrase window (seconds) for wrist-Z stabilization. */
export const WRIST_Z_LOOKAHEAD_S = 0.25;

/** Maximum lateral distance (white keys) within which chords share a phrase Z plane. */
export const WRIST_Z_MAX_X_SPAN = 6.0;

/** Maximum ergonomic bidirectional forearm pronation/supination roll (radians, ~12.6 deg). */
export const FOREARM_ROT_MAX_RAD = 0.22;

/** Inter-chord gap (seconds) marking the lyrical knee (`FOREARM_ROT_LYRICAL_GAIN = 0.38`) at the end of the 0.14–0.26 s fast-tempo taper. */
export const FOREARM_ROT_FAST_GAP_S = 0.26;

/** Inter-chord gap (seconds) above which lyrical moderate-tempo forearm rotation fades cleanly to 0. */
export const FOREARM_ROT_LYRICAL_GAP_S = 0.55;

/** Forearm rotation weight at the lyrical tempo knee (0.26 s) before fading to 0 at 0.55 s. */
export const FOREARM_ROT_LYRICAL_GAIN = 0.38;

/**
 * Phrase-level wrist-Z stabilization across fast white/black alternations.
 *
 * Prevents high-frequency in/out wrist pumping by averaging chord wrist-Z
 * targets across a bidirectional `WRIST_Z_LOOKAHEAD_S` phrase window (biasing
 * slightly toward black-key chords so the hand stays comfortably "in"), then
 * clamping every chord strictly inside the intersection of its struck fingers'
 * `keyStrikeRange(midi)` intervals. Chords marked `pinZ: true` (e.g., active
 * sustaining-finger anchors) keep their exact solved Z unchanged.
 *
 * @param {Array<{time:number, wristX:number, wristZ:number, entries:Array<{midi:number}>, tips:Array<number[]>, hasBlack?:boolean, pinZ?:boolean}>} chords
 * @param {(midi:number)=>[number,number]} keyStrikeRangeFn
 * @returns {number[]} stabilized wrist Z per chord
 */
export function stabilizePhraseWristZ(chords, keyStrikeRangeFn) {
  if (!Array.isArray(chords) || chords.length === 0) return [];
  const n = chords.length;
  const out = new Array(n);

  // Precompute safe [minZ, maxZ] bounds for each chord from its struck fingers.
  const minZ = new Array(n);
  const maxZ = new Array(n);
  for (let i = 0; i < n; i++) {
    const c = chords[i];
    const z0 = Number.isFinite(c?.wristZ) ? c.wristZ : 0;
    if (!c || c.pinZ || !Array.isArray(c.entries) || !Array.isArray(c.tips) || typeof keyStrikeRangeFn !== 'function') {
      minZ[i] = z0;
      maxZ[i] = z0;
      continue;
    }
    let lo = -Infinity;
    let hi = Infinity;
    for (let k = 0; k < c.entries.length; k++) {
      const tip = c.tips[k];
      if (!tip || !Number.isFinite(tip[2])) continue;
      const [rMin, rMax] = keyStrikeRangeFn(c.entries[k].midi);
      // tip[2] is the solved world Z at wristZ = z0; shifting wristZ by dz shifts tip Z by dz.
      const dzMin = (rMin - 0.35) - tip[2];
      const dzMax = (rMax + 0.25) - tip[2];
      if (z0 + dzMin > lo) lo = z0 + dzMin;
      if (z0 + dzMax < hi) hi = z0 + dzMax;
    }
    // Always keep the original solved z0 inside the feasible interval.
    if (lo > hi) {
      minZ[i] = z0;
      maxZ[i] = z0;
    } else {
      minZ[i] = Math.min(lo, z0);
      maxZ[i] = Math.max(hi, z0);
    }
  }

  for (let i = 0; i < n; i++) {
    const c = chords[i];
    const z0 = Number.isFinite(c?.wristZ) ? c.wristZ : 0;
    if (!c || c.pinZ || minZ[i] >= maxZ[i] - 1e-6) {
      out[i] = z0;
      continue;
    }

    let wSum = 1.0;
    let zSum = z0;

    // Look backward within the 250 ms phrase window.
    for (let j = i - 1; j >= 0; j--) {
      const nb = chords[j];
      const dt = c.time - nb.time;
      if (dt > WRIST_Z_LOOKAHEAD_S) break;
      if (Math.abs((nb.wristX ?? 0) - (c.wristX ?? 0)) > WRIST_Z_MAX_X_SPAN) break;
      const w = (1 - dt / WRIST_Z_LOOKAHEAD_S) * (nb.hasBlack ? 1.45 : 1.0);
      wSum += w;
      zSum += nb.wristZ * w;
    }

    // Look forward within the 250 ms phrase window.
    for (let j = i + 1; j < n; j++) {
      const nb = chords[j];
      const dt = nb.time - c.time;
      if (dt > WRIST_Z_LOOKAHEAD_S) break;
      if (Math.abs((nb.wristX ?? 0) - (c.wristX ?? 0)) > WRIST_Z_MAX_X_SPAN) break;
      const w = (1 - dt / WRIST_Z_LOOKAHEAD_S) * (nb.hasBlack ? 1.45 : 1.0);
      wSum += w;
      zSum += nb.wristZ * w;
    }

    out[i] = clamp(zSum / wSum, minZ[i], maxZ[i]);
  }

  return out;
}

function fingerCentroid(fingers) {
  if (!fingers) return null;
  let sum = 0;
  let count = 0;
  if (Array.isArray(fingers)) {
    for (const f of fingers) {
      const n = Number(f);
      if (n >= 1 && n <= 5) { sum += n; count++; }
    }
  } else if (typeof fingers === 'object') {
    for (const key of Object.keys(fingers)) {
      if (!fingers[key]) continue;
      const n = Number(key);
      if (n >= 1 && n <= 5) { sum += n; count++; }
    }
  }
  return count > 0 ? sum / count : null;
}

/**
 * Dynamic bidirectional forearm pronation/supination roll offset (radians) for
 * brisk alternations (Alberti bass, tremolos, broken octaves, trills, arpeggios).
 *
 * Uses the same sign convention as `solve.roll` in `src/handrig.js` (before
 * multiplying by `rig.rollSign`):
 *  - Positive (`> 0`): pronation (dips thumb side, fingers 1–2)
 *  - Negative (`< 0`): supination (dips pinky side, fingers 4–5)
 *
 * Returns 0 on slow/isolated chords (`gapSeconds >= FOREARM_ROT_LYRICAL_GAP_S`, 0.55 s)
 * or when `hasSustained` is true so anchored holds remain flat and stable.
 *
 * @param {object|number[]} fingers active finger map or array for current chord
 * @param {object|number[]|null} prevFingers active finger map or array for previous chord
 * @param {number} gapSeconds song-time gap since previous chord
 * @param {boolean} hasSustained whether any finger is sustaining across this chord
 * @returns {number} roll offset in `[-FOREARM_ROT_MAX_RAD, FOREARM_ROT_MAX_RAD]`
 */
export function forearmRotation(fingers, prevFingers = null, gapSeconds = Infinity, hasSustained = false) {
  if (hasSustained || !Number.isFinite(gapSeconds) || gapSeconds <= 0 || gapSeconds >= FOREARM_ROT_LYRICAL_GAP_S) {
    return 0;
  }
  const curAvg = fingerCentroid(fingers);
  if (curAvg == null) return 0;

  // Two-stage tempo curve: full weight <= 0.14 s, smooth taper to FOREARM_ROT_LYRICAL_GAIN (0.38)
  // across 0.14..0.26 s, and clean fade to 0 by FOREARM_ROT_LYRICAL_GAP_S (0.55 s).
  let tempoWeight;
  if (gapSeconds <= 0.14) {
    tempoWeight = 1;
  } else if (gapSeconds <= FOREARM_ROT_FAST_GAP_S) {
    tempoWeight = 1 - (1 - FOREARM_ROT_LYRICAL_GAIN) * smoothstep(0.14, FOREARM_ROT_FAST_GAP_S, gapSeconds);
  } else {
    tempoWeight = FOREARM_ROT_LYRICAL_GAIN * (1 - smoothstep(FOREARM_ROT_FAST_GAP_S, FOREARM_ROT_LYRICAL_GAP_S, gapSeconds));
  }
  if (tempoWeight <= 0) return 0;

  // Static leverage toward thumb (+) or pinky (-) relative to middle finger (3).
  const leverage = (3 - curAvg) / 2; // [-1, +1]
  // Alternation impulse when rocking from pinky -> thumb (+) or thumb -> pinky (-).
  const prevAvg = fingerCentroid(prevFingers);
  const swing = prevAvg == null ? 0 : clamp((prevAvg - curAvg) / 3, -1, 1);

  const raw = (leverage * 0.11 + swing * 0.12) * tempoWeight;
  return clamp(raw, -FOREARM_ROT_MAX_RAD, FOREARM_ROT_MAX_RAD) || 0;
}

/** Time constant (seconds) of the zero-phase forearm roll phrase smoother. */
export const FOREARM_ROLL_SMOOTH_TAU_S = 0.14;

/** Inertia (rad/s) of the critically damped forearm roll follower. */
export const FOREARM_ROLL_OMEGA = 10;

/**
 * Zero-phase phrase smoother for per-chord forearm roll targets.
 *
 * `forearmRotation` returns one value per chord, and on brisk alternations the
 * value flips sign every note. Feeding that step signal straight into the
 * blend makes the wrist rock at the note rate. This exponential-kernel average
 * filters the sequence in song time: note-rate flips cancel out, and slower
 * phrase-level rocking keeps its shape. A rest longer than the kernel window
 * isolates neighbouring phrases.
 *
 * @param {number[]} rolls raw per-chord roll targets (radians)
 * @param {number[]} times per-chord onset times (seconds, ascending)
 * @param {number} [tau] smoother time constant in seconds
 * @returns {number[]} smoothed roll targets, clamped to +/-FOREARM_ROT_MAX_RAD
 */
export function smoothForearmRoll(rolls, times, tau = FOREARM_ROLL_SMOOTH_TAU_S) {
  if (!Array.isArray(rolls) || rolls.length === 0) return [];
  const n = rolls.length;
  const out = new Array(n);
  if (!(Number.isFinite(tau) && tau > 0)) {
    for (let i = 0; i < n; i++) out[i] = clamp(Number(rolls[i]) || 0, -FOREARM_ROT_MAX_RAD, FOREARM_ROT_MAX_RAD);
    return out;
  }
  const window = tau * 4;
  for (let i = 0; i < n; i++) {
    const ti = Number.isFinite(times?.[i]) ? times[i] : i;
    let wSum = 1;
    let vSum = Number(rolls[i]) || 0;
    for (let j = i - 1; j >= 0; j--) {
      const tj = Number.isFinite(times?.[j]) ? times[j] : j;
      const dt = ti - tj;
      if (!(dt >= 0) || dt > window) break;
      const w = Math.exp(-dt / tau);
      wSum += w;
      vSum += (Number(rolls[j]) || 0) * w;
    }
    for (let j = i + 1; j < n; j++) {
      const tj = Number.isFinite(times?.[j]) ? times[j] : j;
      const dt = tj - ti;
      if (!(dt >= 0) || dt > window) break;
      const w = Math.exp(-dt / tau);
      wSum += w;
      vSum += (Number(rolls[j]) || 0) * w;
    }
    out[i] = clamp(vSum / wSum, -FOREARM_ROT_MAX_RAD, FOREARM_ROT_MAX_RAD);
  }
  return out;
}

/**
 * Apply scene-space wrist rotations in the exact order used by `RiggedHand._place()`:
 *   R_y(yaw) * R_x(pitch) * R_z(rollRad) * offset
 * where `rollRad` is already signed by `rig.rollSign`.
 *
 * @param {number[]} offset scene-space vector `[x, y, z]` relative to wrist
 * @param {number} [yaw] rotation around scene +Y (radians)
 * @param {number} [pitch] rotation around scene +X (radians)
 * @param {number} [rollRad] signed rotation around scene +Z (radians)
 * @returns {[number, number, number]}
 */
export function rotateWristOffset(offset, yaw = 0, pitch = 0, rollRad = 0) {
  let x = Number(offset?.[0]) || 0;
  let y = Number(offset?.[1]) || 0;
  let z = Number(offset?.[2]) || 0;

  if (Number.isFinite(rollRad) && rollRad !== 0) {
    const cr = Math.cos(rollRad);
    const sr = Math.sin(rollRad);
    const nx = x * cr - y * sr;
    const ny = x * sr + y * cr;
    x = nx;
    y = ny;
  }
  if (Number.isFinite(pitch) && pitch !== 0) {
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const ny = y * cp - z * sp;
    const nz = y * sp + z * cp;
    y = ny;
    z = nz;
  }
  if (Number.isFinite(yaw) && yaw !== 0) {
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const nx = x * cy + z * sy;
    const nz = -x * sy + z * cy;
    x = nx;
    z = nz;
  }
  return [x, y, z];
}

/**
 * Compute the wrist translation offset `[dx, dy, dz]` that keeps the mean
 * active fingertip position anchored on its solved key contacts when post-solve
 * wrist rotations (`yaw`, `pitch`, `totalRoll`) are applied around the wrist.
 *
 * Without this compensation, rotating around the wrist swings fingertips
 * (6-7.5 white keys forward of the wrist) sideways by up to +/-1.55 white keys
 * from shoulder yaw and +/-0.48 white keys from forearm roll.
 *
 * @param {number[][]} solvedOffsets scene-space tip offsets at `solve.roll` (yaw=0, pitch=0)
 * @param {number[][]} rotatedOffsets scene-space tip offsets after `(yaw, pitch, totalRoll)`
 * @returns {[number, number, number]} translation to add to wrist position
 */
export function wristRotationCompensation(solvedOffsets, rotatedOffsets) {
  if (!Array.isArray(solvedOffsets) || !Array.isArray(rotatedOffsets) || solvedOffsets.length === 0) {
    return [0, 0, 0];
  }
  const n = Math.min(solvedOffsets.length, rotatedOffsets.length);
  let dx = 0;
  let dy = 0;
  let dz = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    const s = solvedOffsets[i];
    const r = rotatedOffsets[i];
    if (!s || !r) continue;
    dx += (Number(s[0]) || 0) - (Number(r[0]) || 0);
    dy += (Number(s[1]) || 0) - (Number(r[1]) || 0);
    dz += (Number(s[2]) || 0) - (Number(r[2]) || 0);
    count++;
  }
  if (count === 0) return [0, 0, 0];
  return [dx / count, dy / count, dz / count];
}

/**
 * Anatomical inter-finger sympathetic coupling matrix (juncturae tendinum /
 * shared flexor-extensor enslavement). Row `i` gives the influence of neighbor
 * finger `j` on idle finger `i` (indices 0..4 correspond to fingers 1..5).
 */
export const SYMPATHETIC_COUPLING_MATRIX = Object.freeze([
  Object.freeze([0.00, 0.04, 0.00, 0.00, 0.00]), // 1: thumb (nearly independent)
  Object.freeze([0.04, 0.00, 0.12, 0.02, 0.00]), // 2: index
  Object.freeze([0.00, 0.12, 0.00, 0.24, 0.04]), // 3: middle
  Object.freeze([0.00, 0.02, 0.24, 0.00, 0.20]), // 4: ring (strongest coupling)
  Object.freeze([0.00, 0.00, 0.04, 0.20, 0.00]), // 5: pinky
]);

/** Maximum downward sympathetic curl offset (rad) before world-space clearance clamping. */
export const SYMPATHETIC_MAX_DOWN_RAD = 0.075;

/** Maximum upward sympathetic pre-lift offset (rad) when a neighbor cocks up. */
export const SYMPATHETIC_MAX_UP_RAD = 0.065;

/** Minimum positive clearance (world units, ~0.94 mm) an idle tip must keep above keyTopAtX. */
export const SYMPATHETIC_MIN_CLEARANCE = 0.04;

/** Maximum downward tip drop (world units, ~1.9 mm) allowed from sympathetic coupling. */
export const SYMPATHETIC_MAX_DROP_UNITS = 0.08;

/** Per-phalanx distribution weights `[MCP, PIP, DIP]` for sympathetic curl offsets. */
export const SYMPATHETIC_PHALANX_WEIGHTS = Object.freeze([1.0, 0.65, 0.25]);

/**
 * Compute anatomical sympathetic curl offsets (radians) for idle fingers based
 * on neighboring fingers' strike depth (`weights`) and anticipatory pre-lift
 * (`preLifts`). Active or sustaining fingers (`activeMask[i] !== 0`) always
 * receive `0` so struck and pinned key contacts are never disturbed.
 *
 * Writes into optional caller-owned `outCoupling` (length 5) for zero hot-path
 * allocations.
 *
 * @param {ArrayLike<number>} weights per-finger strike weights in `[0, 1]` (length 5)
 * @param {ArrayLike<number>} preLifts per-finger pre-lift amounts in `[0, 1]` (length 5)
 * @param {ArrayLike<number|boolean>} activeMask truthy for active/sustaining fingers (length 5)
 * @param {number[]|Float32Array} [outCoupling] optional 5-element output buffer
 * @returns {number[]|Float32Array} per-finger sympathetic curl offsets in radians
 */
export function sympatheticFingerCoupling(
  weights,
  preLifts,
  activeMask,
  outCoupling = [0, 0, 0, 0, 0],
) {
  for (let i = 0; i < 5; i++) {
    if (activeMask && activeMask[i]) {
      outCoupling[i] = 0;
      continue;
    }
    const row = SYMPATHETIC_COUPLING_MATRIX[i];
    let down = 0;
    let up = 0;
    for (let j = 0; j < 5; j++) {
      if (j === i) continue;
      const k = row[j];
      if (k <= 0) continue;
      const w = weights ? clamp(Number(weights[j]) || 0, 0, 1) : 0;
      const p = preLifts ? clamp(Number(preLifts[j]) || 0, 0, 1) : 0;
      down += k * w;
      up += k * p;
    }
    const raw = down * 0.26 - up * 0.22;
    outCoupling[i] = clamp(raw, -SYMPATHETIC_MAX_UP_RAD, SYMPATHETIC_MAX_DOWN_RAD) || 0;
  }
  return outCoupling;
}

/**
 * Clamp a downward sympathetic curl offset (`symp > 0`) in world units so an
 * idle fingertip never drops below `surfaceY + minClearance` and never drops
 * more than `maxDrop` world units below its solved rest pose.
 *
 * Upward sympathetic pre-lift (`symp <= 0`) increases clearance and is returned
 * unchanged. Pure and allocation-free.
 *
 * @param {number} symp raw sympathetic curl offset in radians
 * @param {number} restTipY idle fingertip world Y at rest curls
 * @param {number} candTipY idle fingertip world Y at `rest + symp * weights`
 * @param {number} surfaceY key surface Y under the tip (`keyTopAtX`)
 * @param {number} [minClearance] minimum positive margin above `surfaceY`
 * @param {number} [maxDrop] maximum allowed downward tip drop in world units
 * @returns {number} clearance-safe sympathetic curl offset in radians
 */
export function clampSympatheticByClearance(
  symp,
  restTipY,
  candTipY,
  surfaceY,
  minClearance = SYMPATHETIC_MIN_CLEARANCE,
  maxDrop = SYMPATHETIC_MAX_DROP_UNITS,
) {
  if (!Number.isFinite(symp)) return 0;
  if (symp <= 0) return symp;
  if (!Number.isFinite(restTipY) || !Number.isFinite(candTipY) || !Number.isFinite(surfaceY)) {
    return 0;
  }
  const floorY = surfaceY + Math.max(0, minClearance);
  const clearance = restTipY - floorY;
  if (clearance <= 0) return 0;
  const drop = restTipY - candTipY;
  if (drop <= 0) return symp;
  const allowedDrop = Math.min(clearance, Math.max(0, maxDrop));
  if (allowedDrop <= 0) return 0;
  if (drop <= allowedDrop) return symp;
  return symp * (allowedDrop / drop);
}

// --- Phase 2: Per-finger anticipatory pre-positioning & scale crossings -----

/** Lookahead window (seconds) over which idle fingers pre-spread toward upcoming keys. */
export const ANTICIPATION_LOOKAHEAD_S = 0.24;

/** Blend gain toward the upcoming finger's solved abduction (0.35–0.55 range). */
export const ANTICIPATION_SPREAD_GAIN = 0.45;

/** Max per-finger anticipatory abduction delta (rad) so idle tips avoid neighbor collisions. */
export const ANTICIPATION_MAX_ABD_DELTA = 0.14;

/** Maximum inter-chord gap (seconds) classified as a connected scale crossing. */
export const CROSSING_MAX_GAP_S = 0.35;

/** Subtle wrist-Y arch clearance (white-key units, ~9.9 mm) during thumb-under / finger-over crossings. */
export const CROSSING_WRIST_ARCH_Y = 0.42;

/** Subtle pronation pivot (rad, <= 0.06) during a thumb-under crossing. */
export const CROSSING_PRONATION_RAD = 0.05;

/** Early thumb CMC adduction/tuck offset (rad) toward the palm during thumb-under preparation. */
export const CROSSING_THUMB_TUCK_RAD = 0.18;

/**
 * Smoothstep anticipation weight over `[0, lookaheadS]` seconds before a
 * finger's next chord onset: `0` when far away (`>= lookaheadS`), `1` at onset.
 *
 * @param {number} timeToNext seconds until the finger's next chord onset
 * @param {number} [lookaheadS] lookahead window in seconds
 * @returns {number} weight in `[0, 1]`
 */
export function fingerAnticipationWeight(timeToNext, lookaheadS = ANTICIPATION_LOOKAHEAD_S) {
  if (!Number.isFinite(timeToNext) || !Number.isFinite(lookaheadS) || lookaheadS <= 0) return 0;
  if (timeToNext >= lookaheadS) return 0;
  if (timeToNext <= 0) return 1;
  return 1 - smoothstep(0, lookaheadS, timeToNext);
}

/**
 * Smooth bell envelope `sin(pi * u)` for scale-crossing prep so wrist arch,
 * pronation pivot, and early thumb tuck all resolve cleanly to `0` at onset.
 *
 * @param {number} progress normalized progress in `[0, 1]`
 * @returns {number} envelope in `[0, 1]`
 */
export function crossingPrepEnvelope(progress) {
  if (!Number.isFinite(progress) || progress <= 0 || progress >= 1) return 0;
  return Math.sin(Math.PI * progress);
}

function chordFingerMidiSummary(chord) {
  const fingers = chord?.fingers;
  if (!fingers || typeof fingers !== 'object') return null;
  let has1 = false;
  let has34 = false;
  let midiSum = 0;
  let count = 0;
  for (const key of Object.keys(fingers)) {
    const note = fingers[key];
    if (!note) continue;
    const f = Number(key);
    if (f === 1) has1 = true;
    if (f === 3 || f === 4) has34 = true;
    if (Number.isFinite(note.midi)) {
      midiSum += note.midi;
      count++;
    }
  }
  if (count === 0) return null;
  return { has1, has34, avgMidi: midiSum / count };
}

/**
 * Detect thumb-under and finger-over scale crossings between consecutive chords.
 *
 * - **Thumb-under:** `prev` plays `{3, 4}` (without `1`) -> `next` plays `1`
 *   moving in the crossing direction (`+X` / ascending for RH, `-X` / descending for LH)
 *   within `CROSSING_MAX_GAP_S`.
 * - **Finger-over:** `prev` plays `1` (without `{3, 4}`) -> `next` plays `{3, 4}`
 *   moving in the opposite direction within `CROSSING_MAX_GAP_S`.
 *
 * @param {{time:number, fingers:object}} prevChord
 * @param {{time:number, fingers:object}} nextChord
 * @param {'R'|'L'|number} side hand side (`'R'`/`1` or `'L'`/`-1`)
 * @returns {{kind:'thumb-under'|'finger-over', gap:number, direction:1|-1}|null}
 */
export function detectScaleCrossing(prevChord, nextChord, side) {
  if (!prevChord || !nextChord) return null;
  const gap = nextChord.time - prevChord.time;
  if (!Number.isFinite(gap) || gap <= 0 || gap > CROSSING_MAX_GAP_S) return null;

  const prev = chordFingerMidiSummary(prevChord);
  const next = chordFingerMidiSummary(nextChord);
  if (!prev || !next) return null;

  const dMidi = next.avgMidi - prev.avgMidi;
  if (!Number.isFinite(dMidi) || dMidi === 0) return null;

  const isRight = side === 'R' || side === 1;
  const crossDir = isRight ? 1 : -1;
  const moveDir = dMidi > 0 ? 1 : -1;

  if (prev.has34 && !prev.has1 && next.has1 && moveDir === crossDir) {
    return { kind: 'thumb-under', gap, direction: crossDir };
  }
  if (prev.has1 && !prev.has34 && next.has34 && moveDir === -crossDir) {
    return { kind: 'finger-over', gap, direction: -crossDir };
  }
  return null;
}

// --- Phase 3: Articulation touch profiles & hold drop-roll breathing --------

/** Minimum chord hold duration (seconds) required to engage wrist drop-and-float breathing. */
export const HOLD_BREATH_MIN_DURATION_S = 0.25;

/** Minimum chord hold duration (seconds) required for subtle idle-finger curl relaxation. */
export const HOLD_IDLE_RELAX_MIN_DURATION_S = 0.35;

/** Maximum deterministic idle-finger curl relaxation (radians) during sustained holds. */
export const HOLD_IDLE_RELAX_MAX_RAD = 0.08;

/** Peak vertical wrist follow-through dip (white-key units, ~3.3 mm) during long holds. */
export const HOLD_BREATH_MAX_DY = 0.14;

/** Peak wrist pitch settle offset (radians, ~3.1 deg) during long holds. */
export const HOLD_BREATH_MAX_PITCH_RAD = 0.055;

/** Maximum brief post-impact wrist-drop absorption (white-key units, ~2.3 mm) on forte strikes. */
export const TOUCH_FORTE_DROP_MAX_Y = 0.10;

/**
 * Articulation-aware touch profile for a single note strike or chord.
 *
 * Differentiates soft/legato, crisp staccato, and heavy forte touches:
 * - Soft / legato (`velocity < 0.45` and overlapping/long duration): reduced
 *   `preLiftScale` (~0.45), slightly flatter pad (`archBias < 0`), gentler release.
 * - Staccato (`duration < 0.08 s`): steeper arch (`archBias > 0`), snappier
 *   release (`releaseScale ~1.25+`), brisker rebound.
 * - Forte / heavy chords (`velocity > 0.78`): stronger MCP arch firmness
 *   (`archBias > 0`) plus brief post-impact wrist-drop absorption (`wristDropDip`).
 *
 * Pass caller-owned `outProfile` for zero hot-path allocations.
 *
 * @param {number} velocity MIDI velocity in `[0, 1]`
 * @param {number} duration note duration in seconds
 * @param {number} [nextGap] gap in seconds until next onset (`Infinity` if none)
 * @param {object} [outProfile] optional caller-owned object to mutate and return
 * @returns {{preLiftScale:number, archBias:number, releaseScale:number, wristDropDip:number}}
 */
export function fingerTouchProfile(
  velocity,
  duration,
  nextGap = Infinity,
  outProfile = null,
) {
  const v = clamp(Number.isFinite(velocity) ? velocity : 0.7, 0, 1);
  const dur = Number.isFinite(duration) && duration > 0 ? duration : 0.25;
  const gap = Number.isFinite(nextGap) && nextGap > 0 ? nextGap : Infinity;

  const softness = 1 - smoothstep(0.22, 0.48, v);
  const longFactor = smoothstep(0.22, 0.55, dur);
  const overlapFactor = Number.isFinite(gap) ? smoothstep(gap * 0.75, gap * 1.02, dur) : 0;
  const legato = softness * Math.max(longFactor, overlapFactor);

  const staccato = 1 - smoothstep(0.035, 0.085, dur);
  const forte = smoothstep(0.74, 0.96, v);

  const preLiftScale = clamp(1 - 0.55 * legato + 0.12 * staccato + 0.15 * forte, 0.35, 1.35);
  const archBias = clamp(-0.08 * legato + 0.075 * staccato + 0.095 * forte, -0.10, 0.14);
  const releaseScale = clamp(1 - 0.20 * legato + 0.28 * staccato, 0.72, 1.40);
  const wristDropDip = clamp(TOUCH_FORTE_DROP_MAX_Y * forte, 0, TOUCH_FORTE_DROP_MAX_Y);

  const target = outProfile || { preLiftScale: 1, archBias: 0, releaseScale: 1, wristDropDip: 0 };
  target.preLiftScale = preLiftScale;
  target.archBias = archBias;
  target.releaseScale = releaseScale;
  target.wristDropDip = wristDropDip;
  return target;
}

/**
 * Hold "drop-and-float" wrist breathing `[dy, pitchOffset]` for sustained notes
 * and chords (`holdDuration > 0.25 s`).
 *
 * - Initial `~0.08–0.14 s` after impact: soft downward wrist dip (`dy <= 0`)
 *   and subtle forward pitch settle (`pitchOffset >= 0`) absorbing key weight.
 * - Remainder of hold: smooth C1 float/exhale back to `[0, 0]` before release
 *   with zero overshoot.
 *
 * Pass caller-owned 2-element `out` for zero hot-path allocations.
 *
 * @param {number} holdElapsed seconds elapsed since chord onset
 * @param {number} holdDuration total hold duration in seconds
 * @param {number} [velocity] chord velocity in `[0, 1]`
 * @param {number[]|Float32Array} [out] optional 2-element output buffer
 * @returns {number[]|Float32Array} `[dy, pitchOffset]`
 */
export function wristHoldFollowThrough(
  holdElapsed,
  holdDuration,
  velocity = 0.7,
  out = null,
) {
  const target = out || [0, 0];
  if (
    !Number.isFinite(holdElapsed)
    || !Number.isFinite(holdDuration)
    || holdDuration <= HOLD_BREATH_MIN_DURATION_S
    || holdElapsed <= 0
    || holdElapsed >= holdDuration
  ) {
    target[0] = 0;
    target[1] = 0;
    return target;
  }

  const v = clamp(Number.isFinite(velocity) ? velocity : 0.7, 0, 1);
  const durScale = smoothstep(HOLD_BREATH_MIN_DURATION_S, 0.55, holdDuration);
  const amp = (0.45 + 0.55 * v) * durScale;

  const dipTime = clamp(holdDuration * 0.24, 0.08, 0.14);
  let env;
  if (holdElapsed <= dipTime) {
    const u = holdElapsed / dipTime;
    env = 0.5 * (1 - Math.cos(Math.PI * u));
  } else {
    const rem = Math.max(1e-6, holdDuration - dipTime);
    const u = (holdElapsed - dipTime) / rem;
    env = 0.5 * (1 + Math.cos(Math.PI * u));
  }

  target[0] = -HOLD_BREATH_MAX_DY * amp * env || 0;
  target[1] = HOLD_BREATH_MAX_PITCH_RAD * amp * env || 0;
  return target;
}

/**
 * Deterministic idle-finger curl relaxation (radians, `<= 0.08 rad`) during
 * sustained holds (`holdDuration > 0.35 s`) so non-playing fingers soften
 * instead of staying rigidly splayed. Smoothly ramps in after impact and back
 * to `0` before the hold ends.
 *
 * @param {number} holdElapsed seconds elapsed since chord onset
 * @param {number} holdDuration total hold duration in seconds
 * @returns {number} relaxation curl offset in `[0, HOLD_IDLE_RELAX_MAX_RAD]`
 */
export function idleFingerHoldRelaxation(holdElapsed, holdDuration) {
  if (
    !Number.isFinite(holdElapsed)
    || !Number.isFinite(holdDuration)
    || holdDuration <= HOLD_IDLE_RELAX_MIN_DURATION_S
    || holdElapsed <= 0
    || holdElapsed >= holdDuration
  ) {
    return 0;
  }
  const durScale = smoothstep(HOLD_IDLE_RELAX_MIN_DURATION_S, 0.85, holdDuration);
  const rampIn = smoothstep(0.08, Math.min(0.28, holdDuration * 0.45), holdElapsed);
  const rampOut = 1 - smoothstep(Math.max(holdDuration - 0.12, holdDuration * 0.72), holdDuration, holdElapsed);
  return clamp(HOLD_IDLE_RELAX_MAX_RAD * durScale * rampIn * rampOut, 0, HOLD_IDLE_RELAX_MAX_RAD);
}

// --- Issue #204 Phase 1: Chord-geometry wrist yaw & arpeggio framing --------

/** Maximum diagonal chord-geometry wrist yaw offset (radians, ~8 deg). */
export const CHORD_YAW_MAX_RAD = 0.14;

/** Fraction of chord diagonal slope transferred into wrist yaw. */
const CHORD_YAW_GAIN = 0.42;

/** Maximum inter-note gap (seconds) for notes in a broken-chord arpeggio frame. */
export const ARPEGGIO_MAX_GAP_S = 0.55;

/** Maximum white-key span across a broken-chord arpeggio frame. */
export const ARPEGGIO_MAX_SPAN_KEYS = 10;

const ARPEGGIO_MIN_NOTES = 3;
const ARPEGGIO_MIN_SPAN_KEYS = 1.5;
const ARPEGGIO_PULL_GAIN = 0.45;

function extractChordEntries(chordOrEntries) {
  if (!chordOrEntries) return [];
  if (Array.isArray(chordOrEntries)) return chordOrEntries;
  if (Array.isArray(chordOrEntries.entries)) return chordOrEntries.entries;
  if (chordOrEntries.fingers && typeof chordOrEntries.fingers === 'object') {
    const out = [];
    for (const [k, n] of Object.entries(chordOrEntries.fingers)) {
      if (n && Number.isFinite(n.midi)) {
        out.push({ finger: Number(k), midi: n.midi });
      }
    }
    return out;
  }
  if (Array.isArray(chordOrEntries.midis)) {
    return chordOrEntries.midis.map((midi) => ({ midi }));
  }
  return [];
}

/**
 * Diagonal chord-geometry wrist yaw (radians around scene +Y) aligning the palm
 * with black/white key depth geometry and wide thumb/outer-finger spans.
 *
 * Uses the same sign convention as `shoulderWristYaw`:
 *  - Negative (`< 0`): clockwise from above (+X moves forward/+Z, -X deeper/-Z)
 *  - Positive (`> 0`): counter-clockwise from above (+X deeper/-Z, -X forward/+Z)
 *
 * Returns `0` on neutral single notes or empty/invalid input, and is mirror-
 * antisymmetric between left and right hands.
 *
 * @param {Array<{midi:number,finger?:number}>|object} entries
 * @param {number|'L'|'R'} [side=1]
 * @returns {number} yaw offset in `[-CHORD_YAW_MAX_RAD, CHORD_YAW_MAX_RAD]`
 */
export function chordGeometryWristYaw(entries, side = 1) {
  void side;
  const raw = extractChordEntries(entries);
  if (raw.length < 2) return 0;

  const pts = [];
  let minX = Infinity;
  let maxX = -Infinity;
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i];
    if (!e || !Number.isFinite(e.midi)) continue;
    let x;
    try {
      x = keyX(e.midi);
    } catch {
      continue;
    }
    const z = keyStrikeZ(e.midi);
    const finger = Number.isFinite(e.finger) ? Number(e.finger) : null;
    pts.push({ x, z, finger });
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
  }
  if (pts.length < 2) return 0;

  const spanX = maxX - minX;
  if (spanX < 1e-4) return 0;

  // On wide spans (>= 3 white keys), the shorter thumb anchors slightly closer
  // to the front key edge (+Z), creating a natural diagonal palm alignment.
  const thumbZBias = spanX >= 3.0 ? 0.35 : 0;
  let sumX = 0;
  let sumZ = 0;
  for (let i = 0; i < pts.length; i++) {
    const zEff = pts[i].z + (pts[i].finger === 1 ? thumbZBias : 0);
    pts[i].zEff = zEff;
    sumX += pts[i].x;
    sumZ += zEff;
  }
  const meanX = sumX / pts.length;
  const meanZ = sumZ / pts.length;

  let sxx = 0;
  let sxz = 0;
  for (let i = 0; i < pts.length; i++) {
    const dx = pts[i].x - meanX;
    const dz = pts[i].zEff - meanZ;
    sxx += dx * dx;
    sxz += dx * dz;
  }
  if (sxx < 1e-6 || Math.abs(sxz) < 1e-9) return 0;

  const rawAngle = -Math.atan2(sxz, Math.max(sxx, 0.5)) * CHORD_YAW_GAIN;
  return clamp(rawAngle, -CHORD_YAW_MAX_RAD, CHORD_YAW_MAX_RAD) || 0;
}

/**
 * Detect contiguous broken-chord / arpeggio frames in a single hand's chord list.
 *
 * Groups runs of >= 3 consecutive single-note (or dyad) chords whose inter-note
 * gaps stay within `ARPEGGIO_MAX_GAP_S` (0.55 s) and whose total lateral span
 * stays within `ARPEGGIO_MAX_SPAN_KEYS` (10 white keys) while spanning at least
 * 1.5 white keys (so repeated single pitches are excluded).
 *
 * @param {Array<object>} chords ordered chord list for one hand
 * @param {number|'L'|'R'} [side=1]
 * @returns {Array<{start:number,end:number,side:number,minX:number,maxX:number,spanKeys:number,centerX:number,hasBlack:boolean}>}
 */
export function detectArpeggioFrames(chords, side = 1) {
  if (!Array.isArray(chords) || chords.length < ARPEGGIO_MIN_NOTES) return [];
  const sideSign = side === 'L' || side === -1 ? -1 : 1;
  const frames = [];

  let runStart = -1;
  let runEnd = -1;
  let runMinX = Infinity;
  let runMaxX = -Infinity;
  let runHasBlack = false;

  const flush = () => {
    if (runStart >= 0 && (runEnd - runStart + 1) >= ARPEGGIO_MIN_NOTES) {
      const spanKeys = runMaxX - runMinX;
      if (spanKeys >= ARPEGGIO_MIN_SPAN_KEYS) {
        frames.push({
          start: runStart,
          end: runEnd,
          side: sideSign,
          minX: runMinX,
          maxX: runMaxX,
          spanKeys,
          centerX: (runMinX + runMaxX) * 0.5,
          hasBlack: runHasBlack,
        });
      }
    }
    runStart = -1;
    runEnd = -1;
    runMinX = Infinity;
    runMaxX = -Infinity;
    runHasBlack = false;
  };

  for (let i = 0; i < chords.length; i++) {
    const c = chords[i];
    const entries = extractChordEntries(c);
    const eligible = c && Number.isFinite(c.time) && entries.length >= 1 && entries.length <= 2;
    if (!eligible) {
      flush();
      continue;
    }

    let cMinX = Infinity;
    let cMaxX = -Infinity;
    let cHasBlack = false;
    let valid = true;
    for (let k = 0; k < entries.length; k++) {
      const m = entries[k]?.midi;
      if (!Number.isFinite(m)) { valid = false; break; }
      let x;
      try {
        x = keyX(m);
      } catch {
        valid = false;
        break;
      }
      if (x < cMinX) cMinX = x;
      if (x > cMaxX) cMaxX = x;
      if (isBlack(m)) cHasBlack = true;
    }
    if (!valid || !Number.isFinite(cMinX)) {
      flush();
      continue;
    }

    if (runStart < 0) {
      runStart = i;
      runEnd = i;
      runMinX = cMinX;
      runMaxX = cMaxX;
      runHasBlack = cHasBlack;
      continue;
    }

    const dt = c.time - chords[runEnd].time;
    const nextMinX = Math.min(runMinX, cMinX);
    const nextMaxX = Math.max(runMaxX, cMaxX);
    const nextSpan = nextMaxX - nextMinX;

    if (dt > 0 && dt <= ARPEGGIO_MAX_GAP_S && nextSpan <= ARPEGGIO_MAX_SPAN_KEYS) {
      runEnd = i;
      runMinX = nextMinX;
      runMaxX = nextMaxX;
      runHasBlack = runHasBlack || cHasBlack;
    } else {
      flush();
      runStart = i;
      runEnd = i;
      runMinX = cMinX;
      runMaxX = cMaxX;
      runHasBlack = cHasBlack;
    }
  }
  flush();
  return frames;
}

function readChordWristXZ(chord) {
  let x = 0;
  let z = 0;
  if (chord) {
    if (Array.isArray(chord.wrist)) {
      if (Number.isFinite(chord.wrist[0])) x = chord.wrist[0];
      if (Number.isFinite(chord.wrist[2])) z = chord.wrist[2];
    } else if (chord.wrist && typeof chord.wrist === 'object') {
      if (Number.isFinite(chord.wrist.x)) x = chord.wrist.x;
      if (Number.isFinite(chord.wrist.z)) z = chord.wrist.z;
    } else {
      if (Number.isFinite(chord.wristX)) x = chord.wristX;
      if (Number.isFinite(chord.wristZ)) z = chord.wristZ;
    }
  }
  return { wristX: x, wristZ: z };
}

/**
 * Stabilize wrist X/Z across detected broken-chord arpeggio frames by pulling
 * each chord toward its frame centroid while clamping strictly within per-chord
 * reach and strike-depth bounds. Pure function: does not mutate `chords`.
 *
 * @param {Array<object>} chords chord list or descriptors
 * @param {Array<{start:number,end:number}>} frames output of `detectArpeggioFrames`
 * @param {(chord:object, index:number) => {xMin?:number,xMax?:number,zMin?:number,zMax?:number}|null} [boundsFn]
 * @returns {Array<{wristX:number,wristZ:number}>}
 */
export function stabilizeArpeggioWrist(chords, frames, boundsFn = null) {
  if (!Array.isArray(chords) || chords.length === 0) return [];
  const out = chords.map((c) => readChordWristXZ(c));
  if (!Array.isArray(frames) || frames.length === 0) return out;

  for (let f = 0; f < frames.length; f++) {
    const fr = frames[f];
    if (!fr) continue;
    const start = Math.max(0, Math.floor(fr.start));
    const end = Math.min(chords.length - 1, Math.floor(fr.end));
    if (end <= start) continue;

    let sumX = 0;
    let sumZ = 0;
    let count = 0;
    for (let i = start; i <= end; i++) {
      sumX += out[i].wristX;
      sumZ += out[i].wristZ;
      count++;
    }
    if (count === 0) continue;
    const meanX = sumX / count;
    const meanZ = sumZ / count;

    for (let i = start; i <= end; i++) {
      const c = chords[i];
      if (c?.pinZ) continue;
      let tx = out[i].wristX + (meanX - out[i].wristX) * ARPEGGIO_PULL_GAIN;
      let tz = out[i].wristZ + (meanZ - out[i].wristZ) * ARPEGGIO_PULL_GAIN;

      const b = typeof boundsFn === 'function' ? boundsFn(c, i) : null;
      const xMin = Number.isFinite(b?.xMin) ? b.xMin : (Array.isArray(c?.reachX) ? c.reachX[0] : -Infinity);
      const xMax = Number.isFinite(b?.xMax) ? b.xMax : (Array.isArray(c?.reachX) ? c.reachX[1] : Infinity);
      const zMin = Number.isFinite(b?.zMin) ? b.zMin : (Array.isArray(c?.zRange) ? c.zRange[0] : -Infinity);
      const zMax = Number.isFinite(b?.zMax) ? b.zMax : (Array.isArray(c?.zRange) ? c.zRange[1] : Infinity);

      if (Number.isFinite(xMin) && Number.isFinite(xMax) && xMin <= xMax) {
        tx = clamp(tx, xMin, xMax);
      }
      if (Number.isFinite(zMin) && Number.isFinite(zMax) && zMin <= zMax) {
        tz = clamp(tz, zMin, zMax);
      }
      out[i] = { wristX: tx, wristZ: tz };
    }
  }
  return out;
}
