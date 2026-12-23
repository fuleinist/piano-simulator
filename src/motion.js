// Hand motion timing, in song time. Pure module: no Three.js, no window, so
// Node tests and `tools/measure-fingering.mjs` share the timing the renderer
// uses.
//
// The renderer used to write the solved abduction straight onto the bones. A
// chord change therefore moved the fingers sideways in one frame: 21.7% of
// transitions changed a finger's spread by more than 0.05 rad, the worst by
// 1.1 rad, or 63 degrees, in a single frame. A hand does not do that. It leaves
// the old pose, fans open or closed over the keys, and arrives before the
// strike.
//
// The window ends exactly at the chord's own time, so the fingers are in place
// when the note sounds, and it is measured in the music's clock rather than in
// frames or in wall-clock seconds. Two consequences follow: the pose does not
// depend on the frame rate, and a seek samples the same path a playthrough
// would have travelled.

import { FINGERS, REST_CURLS, MAX_ABDUCTION, fingerTip } from './handrig.js';

/** Seconds a shift of one white key takes. */
export const TRAVEL_BASE_S = 0.09;

/**
 * Extra seconds per white key past the first. A seven-key shift takes 0.29 s,
 * which is about the speed a pianist's hand actually moves.
 */
export const TRAVEL_PER_KEY_S = 0.033;

/**
 * Longest window. A distant chord should not draw the hand in for seconds.
 */
export const MAX_LEAD_S = 0.35;

/**
 * Share of the gap between two chords the hand may spend travelling. The rest
 * belongs to the previous chord: a finger that is still holding its key must
 * not be dragged sideways off it the moment the next chord exists.
 */
export const GAP_SHARE = 0.75;

/**
 * How long the hand takes to reach a chord, in seconds.
 *
 * The shortest shift, one key, already asks for `TRAVEL_BASE_S`, so there is no
 * separate floor: a gap too short to hold the ask shortens the window rather
 * than letting the travel start while the previous chord is still sounding.
 *
 * @param {number} distanceKeys how far the wrist travels, in white keys
 * @param {number} gapSeconds time since the previous chord
 */
export function travelLead(distanceKeys, gapSeconds) {
  const want = TRAVEL_BASE_S + TRAVEL_PER_KEY_S * Math.max(0, distanceKeys - 1);
  const room = Math.min(MAX_LEAD_S, Number.isFinite(gapSeconds) ? gapSeconds * GAP_SHARE : Infinity);
  return Math.min(want, room);
}

/**
 * Travel ease: 0 at rest, 1 at the chord, with no speed at either end. A hand
 * accelerates off the old pose and decelerates into the strike, so the fan is
 * fastest in the middle of the travel.
 */
export function easeInOut(u) {
  const t = Math.min(1, Math.max(0, u));
  return 0.5 - 0.5 * Math.cos(Math.PI * t);
}

/**
 * Blend two poses. `s` is the raw travel fraction: 0 returns `from` exactly,
 * 1 returns `to` exactly, so contact at the strike is unchanged.
 *
 * A pose is `{ abduction, curls }`, both keyed by finger number. A missing
 * abduction counts as the bind pose (0 rad) and a missing curl set as the rest
 * curls, so a caller can pass only the part of the pose that moves.
 *
 * The renderer blends abduction and palm roll only: each finger's strike is
 * animated off its own note onset, so its curl belongs to the press and not to
 * the travel. `blendPose` still carries the curl set because the timed path of
 * a crossing moves fingers without moving the wrist, and that path has no note
 * onset to hang a press on.
 *
 * @param {{abduction?: object, curls?: object}} from
 * @param {{abduction?: object, curls?: object}} to
 * @param {number} s
 */
export function blendPose(from, to, s) {
  const t = Math.min(1, Math.max(0, s));
  const pose = { abduction: {}, curls: {} };
  for (const finger of FINGERS) {
    const a = from?.abduction?.[finger] ?? 0;
    const b = to?.abduction?.[finger] ?? 0;
    // The endpoints are exact, not merely close: the strike pose the solve
    // placed a fingertip with must be the pose the renderer writes.
    pose.abduction[finger] = t >= 1 ? b : t <= 0 ? a : a + (b - a) * t;

    const ca = from?.curls?.[finger] ?? REST_CURLS[finger];
    const cb = to?.curls?.[finger] ?? REST_CURLS[finger];
    pose.curls[finger] = cb.map((value, i) => {
      const start = ca[i] ?? value;
      return t >= 1 ? value : t <= 0 ? start : start + (value - start) * t;
    });
  }
  return pose;
}

/** Key depression angle in radians, matching `PRESS_ANGLE` in `src/piano.js`. */
export const KEY_PRESS_ANGLE = 0.05;

/** Approximate pivot-to-strike-point lever length, in white-key scene units. */
export const WHITE_KEY_LEVER = 5.4;
export const BLACK_KEY_LEVER = 3.4;

/** Maximum vertical travel arc height (scene units) and growth per white key travelled. */
export const MAX_TRAVEL_ARC = 0.95;
export const TRAVEL_ARC_PER_KEY = 0.16;

/** Natural angular frequency (rad/s) for the critically-damped wrist spring. */
export const WRIST_SPRING_OMEGA = 15;

/** Time constant (seconds) for easing idle hover when resting between distant phrases. */
export const PRESS_EASE_S = 0.055;

function smoothstep(edge0, edge1, x) {
  const span = edge1 - edge0;
  if (!(span > 0)) return x >= edge1 ? 1 : 0;
  const u = Math.min(1, Math.max(0, (x - edge0) / span));
  return u * u * (3 - 2 * u);
}

/**
 * Exact analytical step for a critically-damped spring along one axis:
 * solves x'' + 2*w*x' + w^2*(x - target) = 0 over `dt`. Unconditionally
 * stable for any `dt >= 0`, preserving natural wrist momentum and carry-through
 * across consecutive chords with zero overshoot.
 */
export function stepCriticallyDamped(pos, vel, target, dt, omega = WRIST_SPRING_OMEGA) {
  if (!(dt > 0) || !Number.isFinite(dt)) return [pos, vel];
  const w = Number.isFinite(omega) && omega > 0 ? omega : WRIST_SPRING_OMEGA;
  const d = pos - target;
  const decay = Math.exp(-w * dt);
  const c = vel + w * d;
  return [
    target + (d + c * dt) * decay,
    (vel - w * c * dt) * decay,
  ];
}

/**
 * Parabolic-like vertical lift arc over the keys during a hand shift.
 * Zero at both endpoints (s = 0 and s = 1) so strike contact is untouched,
 * while keeping a breathing floor on brisk passages so hands never glide flat.
 */
export function wristArcHeight(distanceKeys, s, leadSeconds = null) {
  const u = Math.min(1, Math.max(0, Number.isFinite(s) ? s : 0));
  if (u <= 0 || u >= 1) return 0;
  const dist = Number.isFinite(distanceKeys) ? Math.max(0, distanceKeys) : 0;
  const timeScale = leadSeconds == null
    ? 1
    : 0.45 + 0.55 * smoothstep(0.05, 0.18, Number.isFinite(leadSeconds) ? leadSeconds : 0);
  return Math.sin(Math.PI * u) * Math.min(MAX_TRAVEL_ARC, dist * TRAVEL_ARC_PER_KEY) * timeScale;
}

/**
 * Deterministic song-time wrist position `[x, y, z]` along a chord transition.
 * Both `update()` and `seek()` sample this path, eliminating spring lag and
 * keeping wrist arrival phase-locked with finger spread and palm roll at any
 * playback speed.
 *
 * @param {{x:number,y:number,z:number}|number[]} fromWrist
 * @param {{x:number,y:number,z:number}|number[]} toWrist
 * @param {number} s raw travel fraction in [0, 1]
 * @returns {[number, number, number]}
 */
export function sampleWristPosition(fromWrist, toWrist, s, leadSeconds = null) {
  const fx = Array.isArray(fromWrist) ? fromWrist[0] : fromWrist.x;
  const fy = Array.isArray(fromWrist) ? fromWrist[1] : fromWrist.y;
  const fz = Array.isArray(fromWrist) ? fromWrist[2] : fromWrist.z;
  const tx = Array.isArray(toWrist) ? toWrist[0] : toWrist.x;
  const ty = Array.isArray(toWrist) ? toWrist[1] : toWrist.y;
  const tz = Array.isArray(toWrist) ? toWrist[2] : toWrist.z;

  const u = easeInOut(s);
  const dist = Math.hypot(tx - fx, ty - fy, tz - fz);
  const arc = wristArcHeight(dist, s, leadSeconds);
  return [
    fx + (tx - fx) * u,
    fy + (ty - fy) * u + arc,
    fz + (tz - fz) * u,
  ];
}

/**
 * Downward key depression depth at the fingertip strike point (scene units),
 * matching `PRESS_ANGLE = 0.05` rad and modulated gently by MIDI velocity.
 *
 * @param {number} velocity MIDI velocity in [0, 1]
 * @param {boolean} black whether the key is a black key
 * @param {number} pressAngle key press angle in radians
 */
export function keyDipDepth(velocity = 0.8, black = false, pressAngle = KEY_PRESS_ANGLE) {
  const v = Number.isFinite(velocity) ? Math.min(1, Math.max(0.25, velocity)) : 0.8;
  const lever = black ? BLACK_KEY_LEVER : WHITE_KEY_LEVER;
  const angle = Number.isFinite(pressAngle) ? Math.max(0, pressAngle) : KEY_PRESS_ANGLE;
  const weight = 0.72 + 0.28 * v;
  return Math.sin(angle) * lever * weight;
}

/**
 * Smooth vertical press-dip offset during a chord transition: starts at
 * `-fromPressDip` at `s = 0`, eases smoothly to `0` across the opening travel
 * frames, and eases smoothly back to `-toPressDip` by `s = 1` so the chord
 * boundary endpoint is exact with zero single-frame Y step.
 */
export function wristPressOffset(s, fromPressDip, toPressDip, leadSeconds = null) {
  const u = Math.min(1, Math.max(0, Number.isFinite(s) ? s : 1));
  if (u <= 0) return -fromPressDip;
  if (u >= 1) return -toPressDip;
  const linearDip = -(fromPressDip + (toPressDip - fromPressDip) * easeInOut(u));
  const release = 1 - smoothstep(0.0, 0.5, u);
  const land = smoothstep(0.5, 1.0, u);
  const fullLift = -fromPressDip * release - toPressDip * land;
  const liftScale = leadSeconds == null
    ? 1
    : smoothstep(0.09, 0.22, Number.isFinite(leadSeconds) ? leadSeconds : 0);
  return linearDip + (fullLift - linearDip) * liftScale;
}

/**
 * Velocity-driven multiplier for extra strike curl depth: soft notes press
 * lightly (0.85x), forte notes press with fuller finger weight (1.12x).
 */
export function velocityStrikeScale(velocity = 0.8) {
  const v = Number.isFinite(velocity) ? Math.min(1, Math.max(0, velocity)) : 0.8;
  return 0.85 + 0.27 * v;
}

function noteEndTime(note) {
  if (!note) return -Infinity;
  if (Number.isFinite(note.end)) return note.end;
  if (Number.isFinite(note.time) && Number.isFinite(note.duration)) return note.time + note.duration;
  return -Infinity;
}

/**
 * True when `finger` in `prevChord` is still sustaining a key at song time `t`,
 * so the renderer can keep that fingertip anchored down until release.
 */
export function isFingerSustaining(prevChord, finger, t, releaseMargin = 0.015) {
  const note = prevChord?.fingers?.[finger];
  if (!note || !Number.isFinite(t)) return false;
  return t >= note.time - 0.03 && noteEndTime(note) > t + releaseMargin;
}

/**
 * True when any finger in `chord` is still sustaining a key at song time `t`.
 */
export function isChordSustaining(chord, t, releaseMargin = 0.015) {
  if (!chord?.fingers || !Number.isFinite(t)) return false;
  for (const finger of [1, 2, 3, 4, 5]) {
    if (isFingerSustaining(chord, finger, t, releaseMargin)) return true;
  }
  return false;
}

/**
 * Latest song time at which any finger in `chord` is still sustaining
 * (accounting for `releaseMargin`), or `-Infinity` if none.
 */
export function chordSustainEnd(chord, releaseMargin = 0.015) {
  if (!chord?.fingers) return -Infinity;
  let maxEnd = -Infinity;
  for (const finger of [1, 2, 3, 4, 5]) {
    const end = noteEndTime(chord.fingers[finger]);
    if (end - releaseMargin > maxEnd) maxEnd = end - releaseMargin;
  }
  return maxEnd;
}

/**
 * Song-time transition progress `s` in `[0, 1]` from `fromChord` to `toChord`.
 * Never compresses the travel window on legato or overlapping-voice passages:
 * starts smoothly at `toChord.time - lead` (`s = 0`) and lands phase-locked at
 * `toChord.time` (`s = 1`).
 */
export function transitionProgress(fromChord, toChord, lead, t) {
  if (!fromChord || !toChord || fromChord === toChord) return 1;
  if (!Number.isFinite(t)) return 1;
  if (t >= toChord.time) return 1;
  const safeLead = Number.isFinite(lead) ? Math.max(0, lead) : 0;
  if (!(safeLead > 0)) return 0;
  const start = toChord.time - safeLead;
  if (t <= start) return 0;
  return Math.min(1, Math.max(0, (t - start) / safeLead));
}

/**
 * Solve `(curls, abduction)` for a single sustaining finger so its fingertip
 * stays pinned to `localTarget` (in calibrated scene space relative to wrist)
 * while the wrist travels or other fingers strike. Bounded to anatomical joint
 * limits so unreachable holds degrade smoothly without inverting joints.
 */
export function solveFingerAnchor(rig, finger, initCurls, initAbduction, localTarget) {
  const curls = initCurls.slice();
  let abduction = Number.isFinite(initAbduction) ? initAbduction : 0;
  const nC = curls.length;
  const minAbd = -MAX_ABDUCTION - 0.15;
  const maxAbd = MAX_ABDUCTION + 0.15;
  const minC = finger === 1 ? [-0.4, -0.3] : [-0.3, -0.1, -0.1];
  const maxC = finger === 1 ? [1.2, 1.4] : [1.45, 1.75, 1.35];

  const errAt = (c, a) => {
    const tip = fingerTip(rig, finger, c, a, 0);
    const dx = tip[0] - localTarget[0];
    const dy = tip[1] - localTarget[1];
    const dz = tip[2] - localTarget[2];
    return dx * dx + dy * dy + dz * dz;
  };

  let bestErr = errAt(curls, abduction);
  const eps = 1e-3;
  for (let iter = 0; iter < 8 && bestErr > 1e-5; iter++) {
    const ePlusA = errAt(curls, Math.min(maxAbd, abduction + eps));
    const eMinusA = errAt(curls, Math.max(minAbd, abduction - eps));
    const gA = (ePlusA - eMinusA) / (2 * eps);
    const hA = Math.max(1e-2, (ePlusA - 2 * bestErr + eMinusA) / (eps * eps));
    const candA = Math.max(minAbd, Math.min(maxAbd, abduction + Math.max(-0.25, Math.min(0.25, -gA / (hA + 0.1)))));
    const errA = errAt(curls, candA);
    if (errA < bestErr) { abduction = candA; bestErr = errA; }

    for (let j = 0; j < nC; j++) {
      const orig = curls[j];
      curls[j] = Math.min(maxC[j], orig + eps);
      const ePlus = errAt(curls, abduction);
      curls[j] = Math.max(minC[j], orig - eps);
      const eMinus = errAt(curls, abduction);
      curls[j] = orig;
      const g = (ePlus - eMinus) / (2 * eps);
      const h = Math.max(1e-2, (ePlus - 2 * bestErr + eMinus) / (eps * eps));
      const cand = Math.max(minC[j], Math.min(maxC[j], orig + Math.max(-0.35, Math.min(0.35, -g / (h + 0.1)))));
      curls[j] = cand;
      const err = errAt(curls, abduction);
      if (err < bestErr) bestErr = err;
      else curls[j] = orig;
    }
  }
  return { curls, abduction, error: Math.sqrt(bestErr) };
}

/**
 * Residual distance thresholds (scene units) for `solveFingerAnchor`.
 * Below `ANCHOR_ERROR_FULL` the pin keeps full weight; between full and
 * `ANCHOR_ERROR_MAX` it fades smoothly to 0; at or above `ANCHOR_ERROR_MAX`
 * the key is out of reach and the pin is skipped so the finger follows the wrist.
 */
export const ANCHOR_ERROR_FULL = 0.12;
export const ANCHOR_ERROR_MAX = 0.30;

/**
 * Reachability weight in `[0, 1]` for a sustaining fingertip anchor given the
 * Euclidean residual returned by `solveFingerAnchor`.
 */
export function anchorReachWeight(error, fullError = ANCHOR_ERROR_FULL, maxError = ANCHOR_ERROR_MAX) {
  if (!Number.isFinite(error) || error >= maxError) return 0;
  if (error <= fullError) return 1;
  const span = maxError - fullError;
  if (!(span > 0)) return 0;
  const u = (maxError - error) / span;
  return u * u * (3 - 2 * u);
}
