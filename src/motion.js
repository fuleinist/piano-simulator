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

import { FINGERS, REST_CURLS, MAX_ABDUCTION, fingerTip, fingerTipInto } from './handrig.js';
import { isBlack } from './layout.js';
export { fingerTouchProfile } from './handpolicy.js';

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
export function stepCriticallyDamped(pos, vel, target, dt, omega = WRIST_SPRING_OMEGA, out = null) {
  const res = out || [0, 0];
  if (!(dt > 0) || !Number.isFinite(dt)) {
    res[0] = pos;
    res[1] = vel;
    return res;
  }
  const w = Number.isFinite(omega) && omega > 0 ? omega : WRIST_SPRING_OMEGA;
  const d = pos - target;
  const decay = Math.exp(-w * dt);
  const c = vel + w * d;
  res[0] = target + (d + c * dt) * decay;
  res[1] = (vel - w * c * dt) * decay;
  return res;
}

/**
 * Parabolic-like vertical lift arc over the keys during a hand shift.
 * Zero at both endpoints (s = 0 and s = 1) so strike contact is untouched,
 * while keeping a breathing floor on brisk passages so hands never glide flat.
 */
/** Distance (white keys) below which in-position shifts suppress vertical hopping. */
export const ARC_MIN_DIST_KEYS = 1.1;
export const ARC_FULL_DIST_KEYS = 2.2;

export function wristArcHeight(distanceKeys, s, leadSeconds = null) {
  const u = Math.min(1, Math.max(0, Number.isFinite(s) ? s : 0));
  if (u <= 0 || u >= 1) return 0;
  const dist = Number.isFinite(distanceKeys) ? Math.max(0, distanceKeys) : 0;
  const distScale = smoothstep(ARC_MIN_DIST_KEYS, ARC_FULL_DIST_KEYS, dist);
  if (distScale <= 0) return 0;
  const timeScale = leadSeconds == null
    ? 1
    : 0.45 + 0.55 * smoothstep(0.05, 0.18, Number.isFinite(leadSeconds) ? leadSeconds : 0);
  return Math.sin(Math.PI * u) * Math.min(MAX_TRAVEL_ARC, dist * TRAVEL_ARC_PER_KEY) * distScale * timeScale;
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
const _anchorTipScratch = [0, 0, 0];

export function solveFingerAnchor(rig, finger, initCurls, initAbduction, localTarget) {
  const curls = initCurls.slice();
  let abduction = Number.isFinite(initAbduction) ? initAbduction : 0;
  const nC = curls.length;
  const minAbd = -MAX_ABDUCTION - 0.15;
  const maxAbd = MAX_ABDUCTION + 0.15;
  const minC = finger === 1 ? [-0.4, -0.3] : [-0.3, -0.1, -0.1];
  const maxC = finger === 1 ? [1.2, 1.4] : [1.45, 1.75, 1.35];

  const errAt = (c, a) => {
    const tip = fingerTipInto(rig, finger, c, a, 0, _anchorTipScratch);
    const dx = tip[0] - localTarget[0];
    const dy = tip[1] - localTarget[1];
    const dz = tip[2] - localTarget[2];
    return dx * dx + dy * dy + dz * dz;
  };

  let bestErr = errAt(curls, abduction);
  const eps = 1e-3;
  for (let iter = 0; iter < 24 && bestErr > 1e-5; iter++) {
    const iterStartErr = bestErr;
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
    if (iterStartErr - bestErr < 1e-8) break;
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

/** Subtle upward extension (radians) during anticipatory pre-strike finger cocking. */
export const PRELIFT_CURLS = Object.freeze({
  1: Object.freeze([-0.05, -0.04]),
  2: Object.freeze([-0.14, -0.10, -0.04]),
  3: Object.freeze([-0.14, -0.10, -0.04]),
  4: Object.freeze([-0.13, -0.09, -0.04]),
  5: Object.freeze([-0.12, -0.08, -0.04]),
});

/** Maximum lateral/depth carry-through tangent speed (white keys / s). */
export const MAX_WAYPOINT_SPEED = 42;

function axisCoord(p, idx) {
  return Array.isArray(p) ? p[idx] : (idx === 0 ? p.x : idx === 1 ? p.y : p.z);
}

/**
 * Compute monotone carry-through wrist velocity `[vx, vy, vz]` at chord `cur`
 * given optional neighbours `prev` and `next` (`{ time, wrist }`). Preserves
 * continuous lateral flow across rapid same-direction runs (scales, arpeggios,
 * ascending leaps) while returning 0 on direction reversals or long rests so
 * Hermite interpolation never overshoots.
 */
export function chordWaypointVelocity(prev, cur, next) {
  if (!prev || !cur || !next || !prev.wrist || !cur.wrist || !next.wrist) {
    return [0, 0, 0];
  }
  const dtPrev = cur.time - prev.time;
  const dtNext = next.time - cur.time;
  if (!(dtPrev > 1e-4) || !(dtNext > 1e-4)) return [0, 0, 0];

  const flowWeight = (1 - smoothstep(0.12, 0.48, Math.max(dtPrev, dtNext))) * 0.65;
  if (flowWeight <= 0) return [0, 0, 0];

  const out = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const dPrev = axisCoord(cur.wrist, i) - axisCoord(prev.wrist, i);
    const dNext = axisCoord(next.wrist, i) - axisCoord(cur.wrist, i);
    // Only carry momentum when both segments travel in the same direction.
    if (dPrev * dNext <= 0) continue;
    const sPrev = dPrev / dtPrev;
    const sNext = dNext / dtNext;
    // Harmonic mean (Fritsch-Carlson) prevents overshoot across uneven gaps.
    const raw = (2 * sPrev * sNext) / (sPrev + sNext);
    const v = raw * flowWeight;
    out[i] = Math.max(-MAX_WAYPOINT_SPEED, Math.min(MAX_WAYPOINT_SPEED, v));
  }
  return out;
}

/**
 * Velocity-continuous cubic Hermite wrist sample in song time with optional
 * travel arc. Lands with 0.0 mm lag at `s = 1` regardless of tempo or playback
 * speed while preserving organic carry-through velocity across consecutive
 * chords. Writes into optional `outPos` and `outVel` arrays to avoid hot-path
 * allocations.
 */
export function sampleWristHermite(
  fromWrist,
  toWrist,
  vFrom = null,
  vTo = null,
  s = 1,
  leadSeconds = 0,
  outPos = [0, 0, 0],
  outVel = [0, 0, 0],
) {
  const u = Math.min(1, Math.max(0, Number.isFinite(s) ? s : 1));
  const lead = Number.isFinite(leadSeconds) && leadSeconds > 1e-4 ? leadSeconds : 0;

  const fx = axisCoord(fromWrist, 0);
  const fy = axisCoord(fromWrist, 1);
  const fz = axisCoord(fromWrist, 2);
  const tx = axisCoord(toWrist, 0);
  const ty = axisCoord(toWrist, 1);
  const tz = axisCoord(toWrist, 2);

  if (lead <= 0 || u <= 0 || u >= 1) {
    const atEnd = u >= 1 || lead <= 0;
    outPos[0] = atEnd ? tx : fx;
    outPos[1] = atEnd ? ty : fy;
    outPos[2] = atEnd ? tz : fz;
    const v = atEnd ? vTo : vFrom;
    outVel[0] = v ? (v[0] || 0) : 0;
    outVel[1] = v ? (v[1] || 0) : 0;
    outVel[2] = v ? (v[2] || 0) : 0;
    return { pos: outPos, vel: outVel };
  }

  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;

  const dh00 = 6 * u2 - 6 * u;
  const dh10 = 3 * u2 - 4 * u + 1;
  const dh01 = -6 * u2 + 6 * u;
  const dh11 = 3 * u2 - 2 * u;

  const p0 = [fx, fy, fz];
  const p1 = [tx, ty, tz];
  for (let i = 0; i < 3; i++) {
    const delta = p1[i] - p0[i];
    let m0 = (vFrom ? (vFrom[i] || 0) : 0) * lead;
    let m1 = (vTo ? (vTo[i] || 0) : 0) * lead;
    // Fritsch-Carlson monotonicity clamp: guarantees zero overshoot past [p0, p1].
    if (Math.abs(delta) < 1e-9) {
      m0 = 0;
      m1 = 0;
    } else {
      const sign = Math.sign(delta);
      const maxM = Math.abs(delta) * 2.5;
      m0 = (m0 * sign > 0) ? sign * Math.min(Math.abs(m0), maxM) : 0;
      m1 = (m1 * sign > 0) ? sign * Math.min(Math.abs(m1), maxM) : 0;
    }
    outPos[i] = h00 * p0[i] + h10 * m0 + h01 * p1[i] + h11 * m1;
    outVel[i] = (dh00 * p0[i] + dh10 * m0 + dh01 * p1[i] + dh11 * m1) / lead;
  }

  const dist = Math.hypot(tx - fx, ty - fy, tz - fz);
  const arc = wristArcHeight(dist, u, lead);
  if (arc > 0) {
    outPos[1] += arc;
    // Approximate d(arc)/dt for vertical velocity continuity.
    const arcPeak = arc / Math.max(1e-6, Math.sin(Math.PI * u));
    outVel[1] += (Math.PI * Math.cos(Math.PI * u) * arcPeak) / lead;
  }
  return { pos: outPos, vel: outVel };
}

/**
 * Ballistic, gap-clamped finger strike/release envelope in song time.
 *
 * Returns `{ weight, preLift }` in `[0, 1]`:
 *  - `weight = 1` right at `noteTime` (crisp 15–25 ms downstroke, never lagging
 *    on fast passages), holds for `noteEnd` clamped against `nextNoteTime` so
 *    rapid repeated notes (< 90 ms) always rebound to 0 before re-striking.
 *  - `preLift` peaks briefly before the attack downstroke to cock the finger.
 */
export function fingerStrikeEnvelope(
  noteTime,
  noteEnd,
  nextNoteTime = Infinity,
  t = 0,
  isSustainingPrev = false,
) {
  if (!Number.isFinite(noteTime) || !Number.isFinite(t)) {
    return { weight: 0, preLift: 0 };
  }
  const nextGap = Number.isFinite(nextNoteTime) && nextNoteTime > noteTime
    ? nextNoteTime - noteTime
    : Infinity;
  const attackS = Math.min(0.024, Math.max(0.010, nextGap * 0.25));
  const releaseS = Math.min(0.042, Math.max(0.012, nextGap * 0.26));
  const minHold = Math.min(0.052, nextGap * 0.36);

  const rawEnd = Number.isFinite(noteEnd) ? noteEnd - 0.012 : noteTime + minHold;
  const maxHoldEnd = Number.isFinite(nextNoteTime)
    ? nextNoteTime - attackS - releaseS
    : Infinity;
  const holdEnd = Math.max(noteTime + 0.004, Math.min(Math.max(rawEnd, noteTime + minHold), maxHoldEnd));
  const releaseEnd = holdEnd + releaseS;

  // Anticipatory pre-lift (finger cocking) just before the downstroke.
  let preLift = 0;
  if (!isSustainingPrev) {
    const liftDur = Math.min(0.045, Math.max(0.014, nextGap * 0.28));
    const liftStart = noteTime - attackS - liftDur;
    const liftEnd = noteTime - attackS * 0.35;
    if (t > liftStart && t < liftEnd) {
      const u = (t - liftStart) / (liftEnd - liftStart);
      preLift = Math.sin(Math.PI * u);
    }
  }

  // Ballistic downstroke -> hold -> rebound release.
  const attackStart = noteTime - attackS;
  if (t <= attackStart || t >= releaseEnd) {
    return { weight: 0, preLift };
  }
  if (t < noteTime) {
    const u = (t - attackStart) / attackS;
    // Fast cubic ease-out into keybed impact.
    const w = 1 - (1 - u) * (1 - u) * (1 - u);
    return { weight: w, preLift };
  }
  if (t <= holdEnd) {
    return { weight: 1, preLift: 0 };
  }
  const u = (t - holdEnd) / Math.max(1e-6, releaseS);
  const w = 1 - easeInOut(u);
  return { weight: w, preLift: 0 };
}

/**
 * Phalanx-staggered ballistic strike/release weights `[wMCP, wPIP, wDIP]` in
 * song time.
 *
 * - Downstroke: MCP leads slightly ahead of PIP and DIP so the knuckle initiates
 *   the strike, while all three phalanges converge to `1.0` at exact `noteTime`.
 * - Hold: all phalanges stay at `1.0` through `holdEnd`.
 * - Release: MCP initiates lift first while PIP and DIP peel off with a small
 *   tempo-clamped lag (`<= 15 ms`), guaranteeing all phalanges reach `0.0` at or
 *   before `releaseEnd` so rapid `< 90 ms` repeats rebound cleanly.
 *
 * Pass caller-owned `outWeights` (length 3) and `outMeta` (`{ preLift, baseWeight }`)
 * for zero hot-path allocations.
 */
export function phalanxStrikeWeights(
  noteTime,
  noteEnd,
  nextNoteTime = Infinity,
  t = 0,
  isSustainingPrev = false,
  outWeights = [0, 0, 0],
  outMeta = null,
  touchProfile = null,
) {
  if (!Number.isFinite(noteTime) || !Number.isFinite(t)) {
    outWeights[0] = 0;
    outWeights[1] = 0;
    outWeights[2] = 0;
    if (outMeta) {
      outMeta.preLift = 0;
      outMeta.baseWeight = 0;
      return outWeights;
    }
    return { weights: outWeights, preLift: 0, baseWeight: 0 };
  }

  const nextGap = Number.isFinite(nextNoteTime) && nextNoteTime > noteTime
    ? nextNoteTime - noteTime
    : Infinity;
  const attackS = Math.min(0.024, Math.max(0.010, nextGap * 0.25));
  const rawRelScale = touchProfile && Number.isFinite(touchProfile.releaseScale)
    ? Math.max(0.65, Math.min(1.5, touchProfile.releaseScale))
    : 1;
  const baseReleaseS = Math.min(0.042, Math.max(0.012, nextGap * 0.26));
  const releaseS = Math.min(
    Math.min(0.055, nextGap * 0.32),
    Math.max(0.010, baseReleaseS / rawRelScale),
  );
  const minHold = Math.min(0.052, nextGap * 0.36);

  const rawEnd = Number.isFinite(noteEnd) ? noteEnd - 0.012 : noteTime + minHold;
  const maxHoldEnd = Number.isFinite(nextNoteTime)
    ? nextNoteTime - attackS - releaseS
    : Infinity;
  const holdEnd = Math.max(noteTime + 0.004, Math.min(Math.max(rawEnd, noteTime + minHold), maxHoldEnd));
  const releaseEnd = holdEnd + releaseS;

  // Anticipatory pre-lift (finger cocking) just before the downstroke.
  let preLift = 0;
  if (!isSustainingPrev) {
    const liftDur = Math.min(0.045, Math.max(0.014, nextGap * 0.28));
    const liftStart = noteTime - attackS - liftDur;
    const liftEnd = noteTime - attackS * 0.35;
    if (t > liftStart && t < liftEnd) {
      const u = (t - liftStart) / (liftEnd - liftStart);
      const liftScale = touchProfile && Number.isFinite(touchProfile.preLiftScale)
        ? Math.max(0.25, Math.min(1.5, touchProfile.preLiftScale))
        : 1;
      preLift = Math.sin(Math.PI * u) * liftScale;
    }
  }

  // Downstroke durations: MCP starts earliest, DIP latest; all hit 1.0 at noteTime.
  const mcpAttackS = Math.min(attackS * 1.35, Math.max(attackS, nextGap * 0.30));
  const pipAttackS = attackS;
  const dipAttackS = Math.max(0.006, attackS * 0.72);

  // Release stagger: MCP lifts first; PIP/DIP peel off slightly after while
  // still completing by releaseEnd so rapid repeats always reach 0.0.
  const mcpRelS = Math.max(1e-6, releaseS * 0.78);
  const lagPIP = Math.min(0.008, releaseS * 0.20);
  const lagDIP = Math.min(0.015, releaseS * 0.36);
  const pipRelS = Math.max(1e-6, releaseS - lagPIP);
  const dipRelS = Math.max(1e-6, releaseS - lagDIP);

  let w0 = 0;
  let w1 = 0;
  let w2 = 0;
  if (t >= releaseEnd) {
    w0 = 0;
    w1 = 0;
    w2 = 0;
  } else if (t < noteTime) {
    if (t > noteTime - mcpAttackS) {
      const u = (t - (noteTime - mcpAttackS)) / mcpAttackS;
      w0 = 1 - (1 - u) * (1 - u) * (1 - u);
    }
    if (t > noteTime - pipAttackS) {
      const u = (t - (noteTime - pipAttackS)) / pipAttackS;
      w1 = 1 - (1 - u) * (1 - u) * (1 - u);
    }
    if (t > noteTime - dipAttackS) {
      const u = (t - (noteTime - dipAttackS)) / dipAttackS;
      w2 = 1 - (1 - u) * (1 - u) * (1 - u);
    }
  } else if (t <= holdEnd) {
    w0 = 1;
    w1 = 1;
    w2 = 1;
    preLift = 0;
  } else {
    preLift = 0;
    const elapsed = t - holdEnd;
    w0 = elapsed >= mcpRelS ? 0 : 1 - easeInOut(elapsed / mcpRelS);
    w1 = elapsed <= lagPIP ? 1 : 1 - easeInOut((elapsed - lagPIP) / pipRelS);
    w2 = elapsed <= lagDIP ? 1 : 1 - easeInOut((elapsed - lagDIP) / dipRelS);
  }

  outWeights[0] = w0;
  outWeights[1] = w1;
  outWeights[2] = w2;

  if (outMeta) {
    outMeta.preLift = preLift;
    outMeta.baseWeight = w1;
    return outWeights;
  }
  return { weights: outWeights, preLift, baseWeight: w1 };
}

// --- Issue #204 Phase 2: Curvilinear wrist shaping (under-shape / over-shape) ---

/** Max downward Y dip (white-key units) for U-curve under-shaping near mid-transition. */
export const WRIST_SHAPE_UNDER_MAX_Y = 0.16;

/** Max outward +Z pull-back (white-key units) for U-curve under-shaping near mid-transition. */
export const WRIST_SHAPE_UNDER_MAX_Z = 0.18;

/** Max upward Y lift (white-key units) for inverted-U over-shaping near mid-transition. */
export const WRIST_SHAPE_OVER_MAX_Y = 0.18;

/** Max forward -Z glide (white-key units) for inverted-U over-shaping near mid-transition. */
export const WRIST_SHAPE_OVER_MAX_Z = 0.16;

/** Minimum rise, in semitones, that a chord mean pitch must clear above BOTH neighbours to be a phrase peak. */
export const PHRASE_PEAK_MIN_RISE = 0.5;

/** Amplitude gain applied to an over-shaping phrase peak before the bound clamp. */
export const PHRASE_PEAK_GAIN = 1.25;

function readChordX(chord) {
  if (!chord) return NaN;
  if (chord.wrist) {
    if (Array.isArray(chord.wrist) && Number.isFinite(chord.wrist[0])) return chord.wrist[0];
    if (typeof chord.wrist === 'object' && Number.isFinite(chord.wrist.x)) return chord.wrist.x;
  }
  if (Number.isFinite(chord.wristX)) return chord.wristX;
  return NaN;
}

function chordHasBlack(chord) {
  if (!chord) return false;
  if (chord.allBlack === true || chord.hasBlack === true) return true;
  if (Array.isArray(chord.entries) && chord.entries.length > 0) {
    for (let i = 0; i < chord.entries.length; i++) {
      const m = chord.entries[i]?.midi;
      if (Number.isFinite(m) && isBlack(m)) return true;
    }
    return false;
  }
  if (chord.fingers && typeof chord.fingers === 'object') {
    for (const k in chord.fingers) {
      const n = chord.fingers[k];
      if (n && Number.isFinite(n.midi) && isBlack(n.midi)) return true;
    }
  }
  return false;
}

function chordMeanFinger(chord) {
  if (!chord) return NaN;
  let sum = 0;
  let count = 0;
  if (Array.isArray(chord.entries) && chord.entries.length > 0) {
    for (let i = 0; i < chord.entries.length; i++) {
      const f = Number(chord.entries[i]?.finger);
      if (f >= 1 && f <= 5) { sum += f; count++; }
    }
  } else if (chord.fingers && typeof chord.fingers === 'object') {
    for (const k in chord.fingers) {
      if (!chord.fingers[k]) continue;
      const f = Number(k);
      if (f >= 1 && f <= 5) { sum += f; count++; }
    }
  }
  return count > 0 ? sum / count : NaN;
}

function chordMeanMidi(chord) {
  if (!chord) return NaN;
  let sum = 0;
  let count = 0;
  if (Array.isArray(chord.entries) && chord.entries.length > 0) {
    for (let i = 0; i < chord.entries.length; i++) {
      const m = chord.entries[i]?.midi;
      if (Number.isFinite(m)) { sum += m; count++; }
    }
  } else if (chord.fingers && typeof chord.fingers === 'object') {
    for (const k in chord.fingers) {
      const n = chord.fingers[k];
      if (n && Number.isFinite(n.midi)) { sum += n.midi; count++; }
    }
  }
  return count > 0 ? sum / count : NaN;
}

/**
 * Zero-allocation curvilinear wrist shaping offset `[dx, dy, dz]` along a
 * chord transition (`u` in `[0, 1]`), written directly into caller-owned `out`:
 *
 * - **Under-shape (U-curve):** ascending RH or descending LH arpeggio sweeps
 *   and outer-to-inner transitions (finger 5 -> 1) dip downward in Y (up to
 *   `0.16`) and pull outward in `+Z` (up to `0.18`) near mid-transition
 *   (`sin(pi * u)`).
 * - **Over-shape (inverted U):** white-to-black cluster entries, phrase peaks,
 *   and descents lift upward in Y (up to `0.18`) and glide forward in `-Z`
 *   (up to `0.16`) near mid-transition.
 * - Automatically scales down for short gaps (`< 0.08 s`) and when either
 *   chord has `hasSustained === true`.
 * - Exactly `[0, 0, 0]` at `u <= 0` and `u >= 1` so fingertip landing error
 *   stays 0.
 *
 * @param {object} fromChord
 * @param {object} toChord
 * @param {number} u normalized transition progress in `[0, 1]`
 * @param {number|'L'|'R'} [side=1]
 * @param {number[]|Float32Array} [out] caller-owned 3-element output buffer
 * @returns {number[]|Float32Array} `out`
 */
const _shapeScratch = [0, 0, 0];

export function wristShapingOffset(fromChord, toChord, u, side = 1, out = _shapeScratch) {
  if (!out) out = _shapeScratch;
  out[0] = 0;
  out[1] = 0;
  out[2] = 0;
  if (!fromChord || !toChord || fromChord === toChord || !Number.isFinite(u) || u <= 0 || u >= 1) {
    return out;
  }

  const gap = (Number.isFinite(fromChord.time) && Number.isFinite(toChord.time))
    ? (toChord.time - fromChord.time)
    : 0.25;
  if (!(gap > 0)) return out;

  const gapScale = smoothstep(0.02, 0.08, gap);
  if (gapScale <= 0) return out;

  const sustainScale = (fromChord.hasSustained || toChord.hasSustained) ? 0.25 : 1.0;

  // Classify sweep direction from pitch first (stabilizeArpeggioWrist can pull
  // wrist.x toward the frame centroid on ascending RH / descending LH sweeps),
  // falling back to wrist X only when pitch is unavailable.
  const fm = chordMeanMidi(fromChord);
  const tm = chordMeanMidi(toChord);
  let dx = 0;
  if (Number.isFinite(fm) && Number.isFinite(tm)) {
    dx = (tm - fm) * 0.58;
  } else {
    const fx = readChordX(fromChord);
    const tx = readChordX(toChord);
    if (Number.isFinite(fx) && Number.isFinite(tx)) dx = tx - fx;
  }

  const fromF = chordMeanFinger(fromChord);
  const toF = chordMeanFinger(toChord);
  const df = (Number.isFinite(fromF) && Number.isFinite(toF)) ? (toF - fromF) : 0;

  const fromBlack = chordHasBlack(fromChord);
  const toBlack = chordHasBlack(toChord);
  const whiteToBlack = !fromBlack && toBlack;
  const isPeak = toChord.isPhrasePeak === true;

  const sideSign = (side === 'L' || side === -1) ? -1 : 1;
  const sweepDir = dx * sideSign;
  const outerToInner = df < -0.5;
  const innerToOuter = df > 0.5;

  // Classify transition shape: +1 = over-shape (inverted U), -1 = under-shape (U-curve), 0 = none.
  let shape = 0;
  if (whiteToBlack || isPeak) {
    shape = 1;
  } else if (sweepDir > 0.25) {
    shape = -1;
  } else if (sweepDir < -0.25) {
    shape = 1;
  } else if (outerToInner) {
    shape = -1;
  } else if (innerToOuter) {
    shape = 1;
  } else {
    return out;
  }

  const dist = Math.max(Math.abs(dx), Math.abs(df) * 0.5);
  const magScale = Math.min(1, Math.max((whiteToBlack || isPeak) ? 0.5 : 0.35, dist / 4.0));
  const env = Math.sin(Math.PI * u);
  const peakGain = isPeak ? PHRASE_PEAK_GAIN : 1;
  const amp = Math.min(1, magScale * peakGain) * gapScale * sustainScale * env;

  if (shape < 0) {
    out[1] = -WRIST_SHAPE_UNDER_MAX_Y * amp;
    out[2] = WRIST_SHAPE_UNDER_MAX_Z * amp;
  } else {
    out[1] = WRIST_SHAPE_OVER_MAX_Y * amp;
    out[2] = -WRIST_SHAPE_OVER_MAX_Z * amp;
  }
  return out;
}
