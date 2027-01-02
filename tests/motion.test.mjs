// Hand motion tests. Run: node --test tests/motion.test.mjs
//
// The renderer used to write the solved finger spread onto the bones in one
// frame, so a chord change looked like a teleport. These tests pin the timing
// that replaced it: a window in song time, an ease with no speed at either end,
// and an arrival that lands exactly on the chord.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import * as THREE from 'three';
import * as MidiNS from '@tonejs/midi';
import {
  TRAVEL_BASE_S, TRAVEL_PER_KEY_S, MAX_LEAD_S, GAP_SHARE,
  KEY_PRESS_ANGLE, MAX_TRAVEL_ARC, WRIST_SPRING_OMEGA,
  ANCHOR_ERROR_FULL, ANCHOR_ERROR_MAX,
  travelLead, easeInOut, blendPose,
  wristArcHeight, sampleWristPosition, stepCriticallyDamped,
  keyDipDepth, wristPressOffset,
  velocityStrikeScale, isFingerSustaining, isChordSustaining,
  chordSustainEnd, transitionProgress, solveFingerAnchor, anchorReachWeight,
  chordWaypointVelocity, sampleWristHermite, fingerStrikeEnvelope,
  wristShapingOffset,
  WRIST_SHAPE_UNDER_MAX_Y, WRIST_SHAPE_UNDER_MAX_Z,
  WRIST_SHAPE_OVER_MAX_Y, WRIST_SHAPE_OVER_MAX_Z,
} from '../src/motion.js';
import { assignFingering } from '../src/fingering.js';
import {
  CHAINS, REST_CURLS, STRIKE_CURLS, TIP_PAD, buildRig, solveContact, fingerTip,
  SCALE,
} from '../src/handrig.js';
import { keyX, keyTopY, isBlack, keyStrikeRange } from '../src/layout.js';
// The ramp export only exists after the issue #109 fix, so importing it here
// makes this regression test fail outright against the old hard-release code.
import { RiggedHand, sustainingAnchorWeight } from '../src/hands.js';

const FINGERS = [1, 2, 3, 4, 5];

test('the travel ease starts and ends at rest', () => {
  assert.equal(easeInOut(0), 0);
  assert.equal(easeInOut(1), 1);
  assert.ok(Math.abs(easeInOut(0.5) - 0.5) < 1e-12, 'the middle of the travel is half way');

  // Symmetric, so the hand decelerates into the strike as hard as it
  // accelerates away from the old pose.
  for (const u of [0.1, 0.25, 0.4]) {
    assert.ok(Math.abs(easeInOut(u) + easeInOut(1 - u) - 1) < 1e-12, `symmetric at ${u}`);
  }

  // Monotonic, and clamped outside the window.
  let last = -1;
  for (let i = 0; i <= 100; i++) {
    const v = easeInOut(i / 100);
    assert.ok(v >= last, `monotonic at ${i / 100}`);
    last = v;
  }
  assert.equal(easeInOut(-3), 0);
  assert.equal(easeInOut(4), 1);

  // No speed at either end: the first and last percent move far less than the
  // middle of the travel does.
  const start = easeInOut(0.01) - easeInOut(0);
  const middle = easeInOut(0.51) - easeInOut(0.5);
  assert.ok(start < middle / 10, `the ease starts gently (${start} vs ${middle})`);
});

test('a travel window scales with distance and never outruns the music', () => {
  assert.equal(travelLead(1, 10), TRAVEL_BASE_S);

  const seven = travelLead(7, 10);
  assert.ok(Math.abs(seven - (TRAVEL_BASE_S + 6 * TRAVEL_PER_KEY_S)) < 1e-12,
    'seven keys uses the per-key term');
  assert.ok(seven > travelLead(2, 10), 'a longer shift takes longer');
  assert.ok(seven > 0.2 && seven < 0.35, `seven keys takes a real moment (${seven}s)`);

  // Never more than the share of the gap, never more than the cap.
  for (const gap of [0.08, 0.2, 0.5, 2, 10]) {
    for (const dist of [0.2, 1, 4, 12]) {
      const lead = travelLead(dist, gap);
      assert.ok(lead <= gap * GAP_SHARE + 1e-12, `${lead}s fits in a ${gap}s gap`);
      assert.ok(lead <= MAX_LEAD_S + 1e-12, `${lead}s stays under the cap`);
    }
  }

  // A gap too short for the minimum window still sets the whole window, so the
  // hand never starts moving before the previous chord has sounded.
  const tight = travelLead(6, 0.04);
  assert.ok(tight <= 0.04, `a ${tight}s window fits the ${0.04}s gap`);
  assert.ok(tight > 0, 'a tight gap still allows movement');

  // A short shift across a long rest is not held for the whole rest.
  assert.equal(travelLead(1, 5), TRAVEL_BASE_S, 'the window does not grow with the rest');
  assert.equal(travelLead(40, 5), MAX_LEAD_S, 'a long leap stops at the cap');
});

test('blendPose returns each endpoint exactly', () => {
  const from = { abduction: { 1: -0.2, 2: 0.1, 3: 0, 4: 0.05, 5: 0.3 }, curls: REST_CURLS };
  const to = { abduction: { 1: 0.4, 2: -0.1, 3: 0.25, 4: -0.2, 5: 0 }, curls: REST_CURLS };

  const atStart = blendPose(from, to, 0);
  const atEnd = blendPose(from, to, 1);
  for (const f of FINGERS) {
    assert.equal(atStart.abduction[f], from.abduction[f], `finger ${f} starts on the old pose`);
    assert.equal(atEnd.abduction[f], to.abduction[f], `finger ${f} lands on the new pose`);
    assert.deepEqual(atStart.curls[f], from.curls[f]);
    assert.deepEqual(atEnd.curls[f], to.curls[f]);
  }

  // The strike is a hard requirement, so an overshoot clamps to the target.
  assert.deepEqual(blendPose(from, to, 1.4).abduction, atEnd.abduction);
  assert.deepEqual(blendPose(from, to, -0.5).abduction, atStart.abduction);
});

test('blendPose moves abduction and curls together', () => {
  const from = { abduction: { 3: -0.4 }, curls: { 3: [0.1, 0.1, 0.1] } };
  const to = { abduction: { 3: 0.6 }, curls: { 3: [0.5, 0.9, 0.5] } };

  const half = blendPose(from, to, 0.5);
  assert.ok(Math.abs(half.abduction[3] - 0.1) < 1e-12, 'the spread meets in the middle');
  half.curls[3].forEach((v, i) => {
    assert.ok(Math.abs(v - (0.1 + (to.curls[3][i] - 0.1) / 2)) < 1e-12, `curl ${i} meets in the middle`);
  });

  // A part of the pose a caller leaves out counts as the bind pose, so the
  // thumb on an unchanged chord does not jump to a stale value.
  const sparse = blendPose({}, { abduction: { 2: 0.3 } }, 0.5);
  assert.equal(sparse.abduction[1], 0, 'a missing spread counts as the bind pose');
  assert.ok(Math.abs(sparse.abduction[2] - 0.15) < 1e-12);
  assert.deepEqual(sparse.curls[4], REST_CURLS[4], 'a missing curl set counts as rest');

  // Nothing left in the pose may be NaN, whatever the caller leaves out.
  for (const f of FINGERS) {
    assert.ok(Number.isFinite(sparse.abduction[f]), `abduction ${f} is finite`);
    for (const v of sparse.curls[f]) assert.ok(Number.isFinite(v), `curl ${f} is finite`);
  }
});

test('the worst measured fan spreads over frames instead of one', () => {
  // The largest spread change the solver asks for across the test corpus is
  // 1.1 rad (63 degrees). It came with a multi-key shift, so the window is
  // a long one: 6 keys, one second of music.
  const delta = 1.1;
  const lead = travelLead(6, 1.0);
  const fps = 60;
  const frames = Math.max(1, Math.round(lead * fps));

  const samples = [];
  for (let i = 0; i <= frames; i++) samples.push(delta * easeInOut(i / frames));

  assert.equal(samples[0], 0);
  assert.ok(Math.abs(samples[frames] - delta) < 1e-12, 'the last sample is the target');

  let biggest = 0;
  for (let i = 1; i < samples.length; i++) biggest = Math.max(biggest, samples[i] - samples[i - 1]);

  // The old code took this step in a single frame. Now no frame covers more
  // than a fraction of it, and the fan needs at least five frames to arrive.
  assert.ok(frames >= 5, `the fan covers ${frames} frames`);
  assert.ok(biggest < delta * 0.15, `the largest frame moves ${(100 * biggest / delta).toFixed(1)}% of the fan`);
  assert.ok(samples[1] < delta * 0.05, 'the first frame barely moves, as a hand starts from rest');

  // No sample leaves the range the solver asked for.
  for (const v of samples) assert.ok(v >= 0 && v <= delta + 1e-12);
});

test('sampleWristPosition is exact at both endpoints and arcs smoothly in transit', () => {
  const from = { x: 0, y: 2.0, z: 4.0 };
  const to = { x: 8, y: 2.0, z: 3.0 };

  assert.deepEqual(sampleWristPosition(from, to, 0), [0, 2.0, 4.0]);
  assert.deepEqual(sampleWristPosition(from, to, 1), [8, 2.0, 3.0]);

  const mid = sampleWristPosition(from, to, 0.5);
  assert.ok(Math.abs(mid[0] - 4.0) < 1e-12, 'x reaches midpoint at s=0.5');
  assert.ok(mid[1] > 2.0, 'wrist lifts over keys at midpoint');
  assert.ok(mid[1] <= 2.0 + MAX_TRAVEL_ARC + 1e-12, 'wrist arc respects MAX_TRAVEL_ARC');
  assert.equal(wristArcHeight(10, 0), 0);
  assert.equal(wristArcHeight(10, 1), 0);
});

test('keyDipDepth and velocityStrikeScale scale monotonically with velocity and key lever', () => {
  const softWhite = keyDipDepth(0.3, false, KEY_PRESS_ANGLE);
  const loudWhite = keyDipDepth(1.0, false, KEY_PRESS_ANGLE);
  const loudBlack = keyDipDepth(1.0, true, KEY_PRESS_ANGLE);

  assert.ok(loudWhite > softWhite, 'louder velocity depresses further');
  assert.ok(loudWhite > loudBlack, 'longer white-key lever dips further than black key');
  assert.ok(loudWhite > 0.1 && loudWhite < 0.4, `realistic dip in white-key units: ${loudWhite}`);

  assert.ok(velocityStrikeScale(1.0) > velocityStrikeScale(0.2));
  assert.ok(velocityStrikeScale(0) >= 0.85 && velocityStrikeScale(1) <= 1.15);
});

test('wristPressOffset eases smoothly without a one-frame Y step and keeps s=0/s=1 exact', () => {
  const fromDip = 0.12;
  const toDip = 0.13;
  assert.equal(wristPressOffset(0, fromDip, toDip), -fromDip);
  assert.equal(wristPressOffset(1, fromDip, toDip), -toDip);

  // Sample 18 frames (~300 ms travel at 60 fps): no single-frame jump >= 0.08 u.
  let prevY = wristPressOffset(0, fromDip, toDip);
  let maxStep = 0;
  for (let i = 1; i <= 18; i++) {
    const y = wristPressOffset(i / 18, fromDip, toDip);
    maxStep = Math.max(maxStep, Math.abs(y - prevY));
    prevY = y;
  }
  assert.ok(maxStep < 0.08, `per-frame Y offset step stays smooth (${maxStep.toFixed(4)} u)`);
});

test('isFingerSustaining, isChordSustaining, and uncompressed transitionProgress', () => {
  const prevChord = {
    time: 1.0,
    end: 2.0,
    fingers: {
      1: { midi: 60, time: 1.0, end: 2.0 },
      5: { midi: 67, time: 1.0, duration: 0.4 },
    },
  };
  assert.equal(isFingerSustaining(prevChord, 1, 1.5), true);
  assert.equal(isFingerSustaining(prevChord, 1, 2.0), false);
  assert.equal(isFingerSustaining(prevChord, 5, 1.2), true);
  assert.equal(isFingerSustaining(prevChord, 5, 1.45), false);
  assert.equal(isFingerSustaining(prevChord, 3, 1.2), false);
  assert.equal(isChordSustaining(prevChord, 1.8), true);
  assert.equal(isChordSustaining(prevChord, 1.99), false);
  assert.ok(Math.abs(chordSustainEnd(prevChord) - 1.985) < 1e-12);

  // Legato / overlapping-voice next chord: transitionProgress must NOT compress
  // the travel window into < 1 frame; it starts at `to.time - lead` and lands
  // phase-locked at `to.time`.
  const nextChord = { time: 2.0, end: 2.4, fingers: { 2: { midi: 72, time: 2.0, end: 2.4 } } };
  assert.equal(transitionProgress(prevChord, nextChord, 0.30, 1.70), 0, 'starts smoothly at to.time - lead');
  const midS = transitionProgress(prevChord, nextChord, 0.30, 1.85);
  assert.ok(Math.abs(midS - 0.5) < 1e-9, `travels smoothly at midpoint (midS=${midS})`);
  assert.equal(transitionProgress(prevChord, nextChord, 0.30, 2.0), 1, 'phase-locked s=1 at boundary');
});

test('60 fps overlapping-voice and legato regression: zero skipped chords and bounded wrist step', () => {
  // Mirrors Moonlight Sonata RH chords 57..60: pinky sustains MIDI 68 across
  // inner-voice legato chords, followed by a wider shift.
  const chords = [
    {
      time: 22.97,
      end: 24.124,
      wrist: { x: 1.8, y: 2.1, z: 3.6 },
      pressDip: 0.12,
      fingers: {
        5: { midi: 68, time: 22.97, end: 24.124 },
        2: { midi: 64, time: 22.97, end: 23.477 },
      },
    },
    {
      time: 23.477,
      end: 23.80,
      wrist: { x: 0.4, y: 2.05, z: 4.1 },
      pressDip: 0.115,
      fingers: {
        2: { midi: 61, time: 23.477, end: 23.80 },
      },
    },
    {
      time: 23.80,
      end: 24.124,
      wrist: { x: 1.5, y: 2.1, z: 3.7 },
      pressDip: 0.12,
      fingers: {
        3: { midi: 64, time: 23.80, end: 24.124 },
      },
    },
    {
      time: 24.124,
      end: 24.55,
      wrist: { x: -2.8, y: 2.15, z: 5.2 },
      pressDip: 0.125,
      fingers: {
        1: { midi: 56, time: 24.124, end: 24.55 },
      },
    },
  ];

  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const leadOf = (i) => (i > 0
    ? travelLead(dist(chords[i].wrist, chords[i - 1].wrist), chords[i].time - chords[i - 1].time)
    : 0);

  let idx = 0;
  let prevIdx = 0;
  let prevPos = null;
  let maxStep = 0;
  let maxYStep = 0;
  let skipped = 0;
  const visited = new Set([0]);
  const dt = 1 / 60;

  for (let t = chords[0].time; t <= chords[chords.length - 1].end; t += dt) {
    while (idx + 1 < chords.length && chords[idx + 1].time - t <= leadOf(idx + 1)) idx++;
    if (idx - prevIdx > 1) skipped++;
    prevIdx = idx;
    visited.add(idx);

    const c = chords[idx];
    const from = idx > 0 ? chords[idx - 1] : c;
    const lead = leadOf(idx);
    const s = idx > 0 ? transitionProgress(from, c, lead, t) : 1;
    const [wx, wy, wz] = sampleWristPosition(from.wrist, c.wrist, s, lead);
    const y = wy + wristPressOffset(s, from.pressDip, c.pressDip, lead);
    const pos = [wx, y, wz];

    if (prevPos) {
      maxStep = Math.max(maxStep, Math.hypot(pos[0] - prevPos[0], pos[1] - prevPos[1], pos[2] - prevPos[2]));
      maxYStep = Math.max(maxYStep, Math.abs(pos[1] - prevPos[1]));
    }
    prevPos = pos;
  }

  assert.equal(skipped, 0, 'never skips an inner-voice chord while another finger sustains');
  assert.equal(visited.size, chords.length, `visited all ${chords.length} chords in order`);
  assert.ok(maxStep < 1.5, `max wrist step per 60 fps frame stays bounded (${maxStep.toFixed(3)} u)`);
  assert.ok(maxYStep < 0.2, `max wrist Y step per 60 fps frame stays bounded (${maxYStep.toFixed(3)} u)`);

  // Held pinky remains sustaining across the inner-voice chord 1 onset, and
  // every chord boundary lands at exact s = 1 with 0.0 u wrist error.
  assert.equal(isFingerSustaining(chords[0], 5, chords[1].time), true);
  for (let i = 1; i < chords.length; i++) {
    const sAtOnset = transitionProgress(chords[i - 1], chords[i], leadOf(i), chords[i].time);
    assert.equal(sAtOnset, 1);
    const [ex, ey, ez] = sampleWristPosition(chords[i - 1].wrist, chords[i].wrist, sAtOnset, leadOf(i));
    assert.ok(Math.hypot(ex - chords[i].wrist.x, ey - chords[i].wrist.y, ez - chords[i].wrist.z) < 1e-12);
  }
});

test('60 fps sustaining-tip anchor regression on hand-right rig: bounded wrist step, < 0.15 u tip drift, and bounded fingertip release step', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/hand-right.json', import.meta.url), 'utf8'));
  const rig = buildRig(fixture);

  // Mirrors Moonlight Sonata RH chords 57..60: pinky (f5) sustains MIDI 68
  // from 22.977 to 24.124 while inner voices strike MIDI 61 (f2) and 64 (f4).
  const chords = [
    {
      time: 22.977,
      end: 24.124,
      keyTop: keyTopY(68),
      fingers: {
        1: { midi: 56, time: 22.977, end: 23.477, velocity: 0.7 },
        5: { midi: 68, time: 22.977, end: 24.124, velocity: 0.75 },
      },
    },
    {
      time: 23.477,
      end: 23.977,
      keyTop: keyTopY(61),
      fingers: {
        2: { midi: 61, time: 23.477, end: 23.977, velocity: 0.65 },
      },
    },
    {
      time: 23.977,
      end: 24.565,
      keyTop: keyTopY(64),
      fingers: {
        4: { midi: 64, time: 23.977, end: 24.565, velocity: 0.65 },
      },
    },
    {
      time: 24.124,
      end: 24.565,
      keyTop: keyTopY(68),
      fingers: {
        5: { midi: 68, time: 24.124, end: 24.565, velocity: 0.75 },
      },
    },
  ];

  // Solve chords with sustaining-finger anchor propagation (same logic as RiggedHand.load).
  const activeNotes = new Map();
  for (const c of chords) {
    const sustained = {};
    for (const [f, info] of activeNotes.entries()) {
      if (info.note.end <= c.time + 0.015) { activeNotes.delete(f); continue; }
      if (!c.fingers[f]) sustained[f] = info;
    }
    const struckEntries = Object.entries(c.fingers).map(([f, n]) => ({
      finger: Number(f),
      midi: n.midi,
      curls: REST_CURLS[f].map((v, i) => v + STRIKE_CURLS[f][i]),
    }));
    const sustainedEntries = Object.entries(sustained).map(([f, info]) => ({
      finger: Number(f),
      midi: info.note.midi,
      curls: REST_CURLS[f].map((v, i) => v + STRIKE_CURLS[f][i]),
    }));
    const entries = [...struckEntries, ...sustainedEntries].sort((a, b) => a.finger - b.finger);
    const solve = solveContact(rig, entries);
    c.solve = solve;
    c.sustained = {};
    for (const [f, info] of Object.entries(sustained)) c.sustained[f] = info.note;

    const base = Math.max(solve.wrist[1], c.keyTop + 1.6);
    const lift = Math.max(0, ...solve.tips.map((tip, i) => keyTopY(entries[i].midi) + 0.02 - tip[1]));
    let wristZ = solve.wrist[2];
    if (sustainedEntries.length) {
      let dzSum = 0;
      for (const se of sustainedEntries) {
        const k = entries.findIndex((e) => e.finger === se.finger);
        dzSum += sustained[se.finger].anchorWorld[2] - solve.tips[k][2];
      }
      let dz = dzSum / sustainedEntries.length;
      for (const se of struckEntries) {
        const k = entries.findIndex((e) => e.finger === se.finger);
        const [zMin, zMax] = keyStrikeRange(se.midi);
        dz = Math.max(zMin - 0.6 - solve.tips[k][2], Math.min(zMax + 0.3 - solve.tips[k][2], dz));
      }
      wristZ += dz;
    }
    c.wrist = { x: solve.wrist[0], y: base + lift, z: wristZ };
    c.pressDip = Math.max(TIP_PAD, keyDipDepth(0.7, Object.values(c.fingers).every((n) => isBlack(n.midi))) * 0.55);
    c.tipAnchors = {};
    for (const [f, n] of Object.entries(c.fingers)) {
      const fn = Number(f);
      const tipLocal = fingerTip(rig, fn, solve.curls[fn], solve.spread[fn] || 0, 0);
      const anchor = [c.wrist.x + tipLocal[0], c.wrist.y - c.pressDip + tipLocal[1], c.wrist.z + tipLocal[2]];
      c.tipAnchors[fn] = anchor;
      activeNotes.set(fn, { note: n, anchorWorld: anchor });
    }
    for (const [f, info] of Object.entries(sustained)) c.tipAnchors[Number(f)] = info.anchorWorld;
  }

  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const leadOf = (i) => (i > 0
    ? travelLead(dist(chords[i].wrist, chords[i - 1].wrist), chords[i].time - chords[i - 1].time)
    : 0);

  let idx = 0;
  let prevIdx = 0;
  let prevPos = null;
  let maxStep = 0;
  let maxDrift = 0;
  let skipped = 0;
  const anchor5 = chords[0].tipAnchors[5];
  const dt = 1 / 60;

  // Issue #109: mirror RiggedHand._curl + _pose for the sustaining pinky so
  // the fingertip world step across the anchor release is measurable at 60 fps.
  let curl5 = REST_CURLS[5].slice();
  let prevTipWorld = null;
  let maxReleaseStep = 0;
  let sawRampWeight = false;

  for (let t = chords[0].time; t <= chords[chords.length - 1].time; t += dt) {
    while (idx + 1 < chords.length && chords[idx + 1].time - t <= leadOf(idx + 1)) idx++;
    if (idx - prevIdx > 1) skipped++;
    prevIdx = idx;

    const c = chords[idx];
    const from = idx > 0 ? chords[idx - 1] : c;
    const lead = leadOf(idx);
    const s = idx > 0 ? transitionProgress(from, c, lead, t) : 1;
    const [wx, wy, wz] = sampleWristPosition(from.wrist, c.wrist, s, lead);
    const pos = [wx, wy + wristPressOffset(s, from.pressDip, c.pressDip, lead), wz];
    if (prevPos) {
      maxStep = Math.max(maxStep, Math.hypot(pos[0] - prevPos[0], pos[1] - prevPos[1], pos[2] - prevPos[2]));
    }
    prevPos = pos;

    if (t >= 23.20 && t <= 24.05) {
      const localTarget = [anchor5[0] - pos[0], anchor5[1] - pos[1], anchor5[2] - pos[2]];
      const solved = solveFingerAnchor(rig, 5, c.solve.curls[5], c.solve.spread[5] || 0, localTarget);
      const tip = fingerTip(rig, 5, solved.curls, solved.abduction, 0);
      const worldTip = [pos[0] + tip[0], pos[1] + tip[1], pos[2] + tip[2]];
      const drift = Math.hypot(worldTip[0] - anchor5[0], worldTip[1] - anchor5[1], worldTip[2] - anchor5[2]);
      if (drift > maxDrift) maxDrift = drift;
    }

    // Mirror _curl for finger 5: eased curl state toward strike/sustain targets.
    const note5 = c.fingers[5];
    const active5 = t >= c.time - 0.04 && t <= c.end + 0.1;
    const sustainingCur5 = isFingerSustaining(c, 5, t);
    const striking5 = Boolean(active5 && note5 && t >= note5.time - 0.03
      && (sustainingCur5 || t <= note5.time + 0.06));
    const sustainingPrev5 = !striking5 && idx > 0 && (
      isFingerSustaining(from, 5, t)
      || Boolean(from.sustained?.[5] && isFingerSustaining({ fingers: from.sustained }, 5, t))
    );
    const sustainingHeld5 = !striking5 && !sustainingPrev5
      && Boolean(c.sustained?.[5] && isFingerSustaining({ fingers: c.sustained }, 5, t));
    const rest5 = REST_CURLS[5];
    const baseStrike5 = rest5.map((v, i) => v + STRIKE_CURLS[5][i]);
    let target5 = rest5;
    if (striking5) {
      const scale = velocityStrikeScale(note5.velocity);
      target5 = baseStrike5.map((v, i) => rest5[i] + (v - rest5[i]) * scale);
    } else if (sustainingPrev5) {
      target5 = from.strikeCurls?.[5] || rest5;
    } else if (sustainingHeld5) {
      target5 = c.strikeCurls?.[5] || rest5;
    }
    const rate5 = Math.min(1, dt * (striking5 ? 26 : (sustainingPrev5 || sustainingHeld5) ? 20 : 12));
    curl5 = curl5.map((v, i) => v + (target5[i] - v) * rate5);

    // Mirror _pose for finger 5: blended spread base plus the weighted pin.
    const spread5 = blendPose(
      { abduction: from.solve.spread },
      { abduction: c.solve.spread },
      easeInOut(s),
    ).abduction[5];
    let anchorPose5 = null;
    if (!striking5) {
      if (sustainingPrev5) anchorPose5 = from.tipAnchors?.[5];
      else if (sustainingHeld5) anchorPose5 = c.tipAnchors?.[5];
    }
    const weight5 = sustainingAnchorWeight({ from: idx > 0 ? from : c, to: c }, 5, t);
    if (weight5 > 0 && weight5 < 1) sawRampWeight = true;
    let finalCurls5 = curl5;
    let finalAbduction5 = spread5;
    if (anchorPose5) {
      const local5 = [anchorPose5[0] - pos[0], anchorPose5[1] - pos[1], anchorPose5[2] - pos[2]];
      const solved5 = solveFingerAnchor(rig, 5, curl5, spread5, local5);
      if (weight5 >= 1) {
        finalCurls5 = solved5.curls;
        finalAbduction5 = solved5.abduction;
      } else {
        finalCurls5 = solved5.curls.map((v, i) => curl5[i] + (v - curl5[i]) * weight5);
        finalAbduction5 += (solved5.abduction - spread5) * weight5;
      }
    }
    const tip5 = fingerTip(rig, 5, finalCurls5, finalAbduction5, 0);
    const worldTip5 = [pos[0] + tip5[0], pos[1] + tip5[1], pos[2] + tip5[2]];
    if (prevTipWorld && t >= 23.95) {
      maxReleaseStep = Math.max(maxReleaseStep, Math.hypot(
        worldTip5[0] - prevTipWorld[0],
        worldTip5[1] - prevTipWorld[1],
        worldTip5[2] - prevTipWorld[2],
      ));
    }
    prevTipWorld = worldTip5;
  }

  assert.equal(skipped, 0, 'zero skipped chords across overlapping pinky hold');
  assert.ok(maxStep < 1.5, `max wrist step per 60 fps frame stays bounded (${maxStep.toFixed(3)} u)`);
  assert.ok(maxDrift < 0.15, `sustaining pinky tip stays pinned within 0.15 u (measured ${maxDrift.toFixed(4)} u)`);
  // Issue #109: the anchor used to hard-drop at release, snapping the held
  // pinky tip in one frame. The weight must ramp fractionally, and the tip's
  // world step per 60 fps frame across the release must stay bounded.
  assert.ok(sawRampWeight, 'sustaining anchor weight ramps fractionally across the release instead of hard-dropping');
  assert.ok(maxReleaseStep < 1.2, `max fingertip step per 60 fps frame across the release stays bounded (${maxReleaseStep.toFixed(3)} u)`);
});

test('anchorReachWeight holds full weight below ANCHOR_ERROR_FULL and fades smoothly to 0 at ANCHOR_ERROR_MAX', () => {
  assert.equal(anchorReachWeight(0), 1);
  assert.equal(anchorReachWeight(ANCHOR_ERROR_FULL), 1);
  assert.equal(anchorReachWeight(ANCHOR_ERROR_MAX), 0);
  assert.equal(anchorReachWeight(15.05), 0);
  assert.equal(anchorReachWeight(NaN), 0);
  assert.equal(anchorReachWeight(Infinity), 0);

  const mid = (ANCHOR_ERROR_FULL + ANCHOR_ERROR_MAX) / 2;
  assert.ok(Math.abs(anchorReachWeight(mid) - 0.5) < 1e-12, 'smoothstep midpoint is 0.5');

  let prev = 1;
  for (let i = 1; i <= 20; i++) {
    const err = ANCHOR_ERROR_FULL + (ANCHOR_ERROR_MAX - ANCHOR_ERROR_FULL) * (i / 20);
    const w = anchorReachWeight(err);
    assert.ok(w <= prev + 1e-12, `monotonically non-increasing at err=${err.toFixed(3)}`);
    prev = w;
  }
});

test('issue #110: RiggedHand keeps anchored tip-to-anchor gap < 0.3 u and skips unreachable long-travel pins (Moonlight 318.38 s)', () => {
  const Midi = MidiNS.Midi || (MidiNS.default && MidiNS.default.Midi) || MidiNS.default;
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/hand-right.json', import.meta.url), 'utf8'));
  const root = new THREE.Group();
  const bonesByName = new Map();
  for (const j of fixture.joints) {
    const b = new THREE.Bone();
    b.name = j.name;
    b.position.fromArray(j.translation);
    b.quaternion.fromArray(j.rotation);
    bonesByName.set(j.name, b);
  }
  for (const j of fixture.joints) {
    const b = bonesByName.get(j.name);
    if (j.parent && bonesByName.has(j.parent)) bonesByName.get(j.parent).add(b);
    else root.add(b);
  }

  const buf = fs.readFileSync(new URL('../public/midi/mond_1.mid', import.meta.url));
  const midi = new Midi(buf);
  const raw = [];
  midi.tracks.forEach((track, ti) => {
    if (track.channel === 9) return;
    for (const n of track.notes) {
      if (n.midi < 21 || n.midi > 108) continue;
      raw.push({
        midi: n.midi,
        time: n.time,
        duration: n.duration,
        end: n.time + n.duration,
        velocity: n.velocity,
        track: ti,
      });
    }
  });
  raw.sort((a, b) => a.time - b.time || a.midi - b.midi);
  const notes = assignFingering(raw);

  const hand = new RiggedHand('R', { scene: root });
  hand.load(notes, 'R');

  const tipBones = {
    1: 'thumb-tip',
    2: 'index-finger-tip',
    3: 'middle-finger-tip',
    4: 'ring-finger-tip',
    5: 'pinky-finger-tip',
  };
  const v = new THREE.Vector3();
  const dt = 1 / 60;

  // 1. Long wrist travel window around t = 318.38 s (where the thumb's old
  // anchor previously produced a > 15 u gap while still reported as active).
  hand.seek(317.5);
  let maxLongTravelGap = 0;
  let anchoredAt31838 = false;
  let prevWrist = null;
  let prevTips = null;
  let isolatedSnaps = 0;
  for (let t = 317.5; t <= 319.5; t += dt) {
    hand.update(t, dt);
    const tr = hand._transition(t);
    const curWrist = hand.pos.clone();
    const curTips = {};
    for (const f of FINGERS) {
      hand.bones[tipBones[f]].getWorldPosition(v);
      curTips[f] = v.clone();
      const anchor = hand._sustainedAnchor(tr, f, t);
      if (anchor) {
        const gap = Math.hypot(v.x - anchor[0], v.y - anchor[1], v.z - anchor[2]);
        if (gap > maxLongTravelGap) maxLongTravelGap = gap;
        if (f === 1 && t >= 318.35 && t <= 318.42) anchoredAt31838 = true;
      }
    }
    if (prevWrist && prevTips && curWrist.distanceTo(prevWrist) < 0.6) {
      for (const f of FINGERS) {
        if (curTips[f].distanceTo(prevTips[f]) > 1.5) isolatedSnaps++;
      }
    }
    prevWrist = curWrist;
    prevTips = curTips;
  }
  assert.equal(anchoredAt31838, false, 'unreachable thumb anchor at 318.38 s is skipped');
  assert.ok(maxLongTravelGap < ANCHOR_ERROR_MAX, `anchored tip-to-anchor gap stays under ${ANCHOR_ERROR_MAX} u (measured ${maxLongTravelGap.toFixed(4)} u)`);
  assert.equal(isolatedSnaps, 0, 'no isolated > 1.5 u fingertip snaps across the 318.38 s transition');

  // 2. Reachable hold window (Moonlight RH chord 57..60, 23.20..24.00 s):
  // pinky remains actively anchored with tight tip-to-anchor tracking.
  hand.seek(22.8);
  let chord57AnchoredFrames = 0;
  let chord57MaxGap = 0;
  for (let t = 22.8; t <= 24.2; t += dt) {
    hand.update(t, dt);
    const tr = hand._transition(t);
    for (const f of FINGERS) {
      const anchor = hand._sustainedAnchor(tr, f, t);
      if (!anchor) continue;
      hand.bones[tipBones[f]].getWorldPosition(v);
      const gap = Math.hypot(v.x - anchor[0], v.y - anchor[1], v.z - anchor[2]);
      assert.ok(gap < ANCHOR_ERROR_MAX, `anchored gap at t=${t.toFixed(3)} f=${f} stays under ${ANCHOR_ERROR_MAX} u (got ${gap.toFixed(4)} u)`);
      if (f === 5 && t >= 23.20 && t <= 24.00) {
        chord57AnchoredFrames++;
        if (gap > chord57MaxGap) chord57MaxGap = gap;
      }
    }
  }
  assert.ok(chord57AnchoredFrames >= 30, `chord 57 pinky remains actively anchored (${chord57AnchoredFrames} frames)`);
  assert.ok(chord57MaxGap < 0.15, `chord 57 pinky tip-to-anchor gap stays < 0.15 u (measured ${chord57MaxGap.toFixed(4)} u)`);
});

test('stepCriticallyDamped converges monotonically without overshoot and stays stable on large dt', () => {
  let pos = 0;
  let vel = 0;
  const target = 10;
  const dt = 1 / 60;
  let prev = pos;
  for (let i = 0; i < 60; i++) {
    [pos, vel] = stepCriticallyDamped(pos, vel, target, dt, WRIST_SPRING_OMEGA);
    assert.ok(pos >= prev - 1e-12, `monotonic advance on frame ${i}`);
    assert.ok(pos <= target + 1e-9, `never overshoots target (${pos})`);
    prev = pos;
  }
  assert.ok(Math.abs(pos - target) < 0.02, `settles close to target within 1 s (pos=${pos.toFixed(4)})`);

  // Tab-switch / frame-hitch stability: large dt=2.0 s must not diverge or overshoot.
  const [bigPos, bigVel] = stepCriticallyDamped(0, 0, 10, 2.0, WRIST_SPRING_OMEGA);
  assert.ok(Number.isFinite(bigPos) && Number.isFinite(bigVel));
  assert.ok(bigPos > 9.9 && bigPos <= 10 + 1e-9, `large dt lands cleanly without blowup (${bigPos})`);

  // Brisk passages keep a breathing vertical wrist arc instead of gliding dead-flat.
  const briskArc = wristArcHeight(4, 0.5, 0.06);
  assert.ok(briskArc > 0.25 && briskArc <= MAX_TRAVEL_ARC, `brisk arc stays visible (${briskArc.toFixed(3)} u)`);
  assert.equal(wristArcHeight(4, 0, 0.06), 0);
  assert.equal(wristArcHeight(4, 1, 0.06), 0);
});

test('organic wrist spring carries momentum across consecutive chords with smooth banking tilt', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/hand-right.json', import.meta.url), 'utf8'));
  const root = new THREE.Group();
  const bonesByName = new Map();
  for (const j of fixture.joints) {
    const b = new THREE.Bone();
    b.name = j.name;
    b.position.fromArray(j.translation);
    b.quaternion.fromArray(j.rotation);
    bonesByName.set(j.name, b);
  }
  for (const j of fixture.joints) {
    const b = bonesByName.get(j.name);
    if (j.parent && bonesByName.has(j.parent)) bonesByName.get(j.parent).add(b);
    else root.add(b);
  }

  // Ascending leaps across two octaves (brisk 0.20 s spacing, wrist shifts every chord).
  const runNotes = [60, 67, 72, 79, 84, 91].map((midi, i) => ({
    midi,
    time: i * 0.20,
    duration: 0.16,
    end: i * 0.20 + 0.16,
    velocity: 0.8,
    hand: 'R',
    finger: 2,
  }));

  const hand = new RiggedHand('R', { scene: root });
  hand.load(runNotes, 'R');
  hand.seek(0);

  const dt = 1 / 60;
  let maxTiltStep = 0;
  let maxTiltMag = 0;
  let prevTiltY = hand._tiltY;
  let prevTiltZ = hand._tiltZ;
  let minMidRunSpeed = Infinity;

  for (let t = 0; t <= 1.05; t += dt) {
    hand.update(t, dt);
    const tiltStep = Math.hypot(hand._tiltY - prevTiltY, hand._tiltZ - prevTiltZ);
    if (tiltStep > maxTiltStep) maxTiltStep = tiltStep;
    maxTiltMag = Math.max(maxTiltMag, Math.hypot(hand._tiltY, hand._tiltZ));
    prevTiltY = hand._tiltY;
    prevTiltZ = hand._tiltZ;

    // During the middle of the ascending run, wrist velocity stays continuous
    // (never stops dead at every chord boundary).
    if (t >= 0.20 && t <= 0.90) {
      const speed = Math.abs(hand.vel.x);
      if (speed < minMidRunSpeed) minMidRunSpeed = speed;
    }
  }

  assert.ok(minMidRunSpeed > 1.0, `wrist maintains continuous lateral flow across ascending run (min |vx|=${minMidRunSpeed.toFixed(2)} u/s)`);
  assert.ok(maxTiltMag > 0.04, `wrist banks visibly during lateral travel (max tilt=${maxTiltMag.toFixed(3)} rad)`);
  assert.ok(maxTiltStep < 0.06, `wrist banking changes smoothly without binary snaps (max step=${maxTiltStep.toFixed(4)} rad/frame)`);
});

test('Phase 2: chordWaypointVelocity and sampleWristHermite carry momentum with 0 mm onset lag and no overshoot', () => {
  const c0 = { time: 0.0, wrist: [0, 2, 0] };
  const c1 = { time: 0.12, wrist: [4, 2, 0] };
  const c2 = { time: 0.24, wrist: [8, 2, 0] };
  const cRev = { time: 0.36, wrist: [4, 2, 0] };
  const cRest = { time: 1.50, wrist: [12, 2, 0] };

  // Same-direction brisk passage carries positive X velocity through c1.
  const vMid = chordWaypointVelocity(c0, c1, c2);
  assert.ok(vMid[0] > 10, `same-direction brisk run carries through velocity (vx=${vMid[0].toFixed(2)})`);

  // Direction reversal at c2 zeroes X carry-through so the wrist never overshoots.
  const vRev = chordWaypointVelocity(c1, c2, cRev);
  assert.equal(vRev[0], 0, 'direction reversal zeroes waypoint velocity');

  // Long rest zeroes carry-through velocity.
  const vRest = chordWaypointVelocity(c1, c2, cRest);
  assert.equal(vRest[0], 0, 'long rest zeroes waypoint velocity');

  // Hermite spline lands exactly on both endpoints and stays strictly monotone in X.
  const pos = [0, 0, 0];
  const vel = [0, 0, 0];
  const v0 = [0, 0, 0];
  sampleWristHermite(c0.wrist, c1.wrist, v0, vMid, 0, 0.12, pos, vel);
  assert.ok(Math.hypot(pos[0] - c0.wrist[0], pos[1] - c0.wrist[1], pos[2] - c0.wrist[2]) < 1e-9, 's=0 exact');

  sampleWristHermite(c0.wrist, c1.wrist, v0, vMid, 1, 0.12, pos, vel);
  assert.ok(Math.hypot(pos[0] - c1.wrist[0], pos[1] - c1.wrist[1], pos[2] - c1.wrist[2]) < 1e-9, 's=1 exact (0 mm arrival lag)');

  let prevX = -Infinity;
  for (let i = 0; i <= 20; i++) {
    const s = i / 20;
    sampleWristHermite(c0.wrist, c1.wrist, v0, vMid, s, 0.12, pos, vel);
    assert.ok(pos[0] >= prevX - 1e-9, `Hermite X is monotone at s=${s} (${pos[0]} < ${prevX})`);
    assert.ok(pos[0] >= c0.wrist[0] - 1e-9 && pos[0] <= c1.wrist[0] + 1e-9, `Hermite X stays bounded without overshoot at s=${s}`);
    prevX = pos[0];
  }
});

test('Phase 2: wristArcHeight suppresses vertical hopping on small in-position shifts (< 1.1 keys) while preserving leap arcs', () => {
  assert.equal(wristArcHeight(0.5, 0.5, 0.08), 0, 'half-key shift has zero vertical hop');
  assert.equal(wristArcHeight(1.0, 0.5, 0.08), 0, 'one-key shift has zero vertical hop');
  const midRamp = wristArcHeight(1.65, 0.5, 0.08);
  const fullLeap = wristArcHeight(3.5, 0.5, 0.08);
  assert.ok(midRamp > 0 && midRamp < fullLeap, `mid-range shift ramps smoothly (${midRamp.toFixed(3)} < ${fullLeap.toFixed(3)})`);
  assert.ok(fullLeap > 0.25 && fullLeap <= MAX_TRAVEL_ARC, `leap preserves visible arc (${fullLeap.toFixed(3)})`);
});

test('Phase 2: fingerStrikeEnvelope reaches full strike at onset, pre-lifts briefly, and rebounds cleanly on 75 ms repeats', () => {
  // Full strike at onset (zero attack lag).
  const atOnset = fingerStrikeEnvelope(1.0, 1.08, 1.075, 1.0, false);
  assert.equal(atOnset.weight, 1, 'finger is fully down at noteTime');
  assert.equal(atOnset.preLift, 0, 'no pre-lift at strike onset');

  // Anticipatory pre-lift before downstroke (suppressed if sustaining previous note).
  const beforeStrike = fingerStrikeEnvelope(1.0, 1.2, Infinity, 0.94, false);
  assert.ok(beforeStrike.preLift > 0 && beforeStrike.weight === 0, `brief pre-lift before downstroke (preLift=${beforeStrike.preLift.toFixed(3)})`);
  const beforeSustained = fingerStrikeEnvelope(1.0, 1.2, Infinity, 0.94, true);
  assert.equal(beforeSustained.preLift, 0, 'sustaining finger suppresses anticipatory pre-lift');

  // Rapid 75 ms same-finger repeat with overlapping MIDI duration (end > nextNoteTime):
  // finger must rebound completely to weight === 0 before the next downstroke.
  let minWeight = Infinity;
  for (let i = 1; i < 15; i++) {
    const t = 1.0 + (0.075 * i) / 15;
    const env = fingerStrikeEnvelope(1.0, 1.12, 1.075, t, false);
    if (env.weight < minWeight) minWeight = env.weight;
  }
  assert.equal(minWeight, 0, `75 ms repeat fully rebounds before restrike (minWeight=${minWeight})`);
});

test('Phase 2: RiggedHand lands within < 1 mm on 80 ms leaps and rebounds on 80 ms repeats at 1x and 2x speed', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/hand-right.json', import.meta.url), 'utf8'));
  const makeRig = () => {
    const root = new THREE.Group();
    const bonesByName = new Map();
    for (const j of fixture.joints) {
      const b = new THREE.Bone();
      b.name = j.name;
      b.position.fromArray(j.translation);
      b.quaternion.fromArray(j.rotation);
      bonesByName.set(j.name, b);
    }
    for (const j of fixture.joints) {
      const b = bonesByName.get(j.name);
      if (j.parent && bonesByName.has(j.parent)) bonesByName.get(j.parent).add(b);
      else root.add(b);
    }
    return root;
  };

  // Fast alternating leaps + repeated notes at 80 ms spacing.
  const midis = [60, 60, 72, 72, 64, 76, 67, 79];
  const fastNotes = midis.map((midi, i) => ({
    midi,
    time: 0.2 + i * 0.08,
    duration: 0.09,
    end: 0.2 + i * 0.08 + 0.09,
    velocity: 0.85,
    hand: 'R',
    finger: 2,
  }));

  for (const speed of [1.0, 2.0]) {
    const hand = new RiggedHand('R', { scene: makeRig() });
    hand.load(fastNotes, 'R');
    hand.seek(0);

    const frameDt = (1 / 60) * speed;
    let maxErrUnits = 0;

    for (const chord of hand.chords) {
      const tPre = Math.max(0, chord.time - frameDt);
      hand.update(tPre, frameDt);
      hand.update(chord.time, Math.max(1e-4, chord.time - tPre));
      const err = Math.hypot(hand.pos.x - chord.wrist.x, hand.pos.z - chord.wrist.z);
      assert.ok(Number.isFinite(err), 'wrist error must be finite');
      if (err > maxErrUnits) maxErrUnits = err;
    }

    // 0.06 scene units ~= 1 mm (1.38 u = 23.5 mm white key pitch).
    assert.ok(maxErrUnits < 0.06, `speed=${speed}x wrist arrival error < 1 mm (got ${(maxErrUnits * 17.03).toFixed(2)} mm)`);
  }
});

test('Phase 4: RiggedHand forearm roll damps note-rate alternation and keeps slow rocking', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/hand-right.json', import.meta.url), 'utf8'));
  const root = new THREE.Group();
  const bonesByName = new Map();
  for (const j of fixture.joints) {
    const b = new THREE.Bone();
    b.name = j.name;
    b.position.fromArray(j.translation);
    b.quaternion.fromArray(j.rotation);
    bonesByName.set(j.name, b);
  }
  for (const j of fixture.joints) {
    const b = bonesByName.get(j.name);
    if (j.parent && bonesByName.has(j.parent)) bonesByName.get(j.parent).add(b);
    else root.add(b);
  }

  // Alternating thumb/pinky octave at 90 ms spacing: the raw roll target flips
  // sign every note, so an unfiltered blend rocks the wrist at the note rate.
  const raw = [];
  for (let i = 0; i < 10; i++) {
    const t = 0.2 + i * 0.09;
    raw.push({ midi: i % 2 ? 72 : 60, time: t, duration: 0.08, end: t + 0.08, velocity: 0.8, track: 0 });
  }
  const notes = assignFingering(raw);
  const hand = new RiggedHand('R', { scene: root });
  hand.load(notes, 'R');
  hand.seek(0.1);

  const dt = 1 / 60;
  let prev = hand.roll;
  let maxRoll = 0;
  let maxRate = 0;
  for (let t = 0.1; t < 1.1; t += dt) {
    hand.update(t, dt);
    maxRoll = Math.max(maxRoll, Math.abs(hand.roll));
    maxRate = Math.max(maxRate, Math.abs(hand.roll - prev) / dt);
    prev = hand.roll;
  }

  assert.ok(Number.isFinite(maxRoll) && Number.isFinite(maxRate), 'roll stays finite');
  assert.ok(maxRoll * 180 / Math.PI > 1.0, `forearm roll still rocks on alternation (${(maxRoll * 180 / Math.PI).toFixed(2)} deg)`);
  assert.ok(maxRoll * 180 / Math.PI < 8.0, `roll amplitude damped (${(maxRoll * 180 / Math.PI).toFixed(2)} deg)`);
  assert.ok(maxRate * 180 / Math.PI < 60, `roll rate damped (${(maxRate * 180 / Math.PI).toFixed(1)} deg/s)`);
});

test('RiggedHand keeps rendered fingertips aligned with target keys across full keyboard under yaw, pitch, and roll', () => {
  const buildFixtureGltf = (file) => {
    const fixture = JSON.parse(fs.readFileSync(new URL(file, import.meta.url), 'utf8'));
    const root = new THREE.Group();
    const bonesByName = new Map();
    for (const j of fixture.joints) {
      const b = new THREE.Bone();
      b.name = j.name;
      b.position.fromArray(j.translation);
      b.quaternion.fromArray(j.rotation);
      bonesByName.set(j.name, b);
    }
    for (const j of fixture.joints) {
      const b = bonesByName.get(j.name);
      if (j.parent && bonesByName.has(j.parent)) bonesByName.get(j.parent).add(b);
      else root.add(b);
    }
    return { scene: root };
  };

  const tipWorld = new THREE.Vector3();

  // Right-hand C#4 (finger 4) + E4 (finger 5) sits well left of the right shoulder
  // (large positive shoulderWristYaw + black-key pitch). Both fingertips must land
  // squarely on their keys rather than drifting 1+ white keys left.
  const rh = new RiggedHand('R', buildFixtureGltf('./fixtures/hand-right.json'));
  rh.load([
    { midi: 61, time: 0.5, duration: 0.4, end: 0.9, velocity: 0.8, hand: 'R', finger: 4 },
    { midi: 64, time: 0.5, duration: 0.4, end: 0.9, velocity: 0.8, hand: 'R', finger: 5 },
  ], 'R');
  rh.seek(0.5);
  rh.update(0.5, 0);
  for (const [f, midi] of [[4, 61], [5, 64]]) {
    const tipBone = CHAINS[f][CHAINS[f].length - 1];
    rh.bones[tipBone].getWorldPosition(tipWorld);
    const dx = Math.abs(tipWorld.x - keyX(midi));
    assert.ok(dx < 0.25, `RH C#4+E4 finger ${f} lands on key (|dx|=${dx.toFixed(3)} keys)`);
  }

  // Sweep single-note strikes across extreme low and high octaves for both hands
  // (where shoulderWristYaw hits MAX_WRIST_YAW). Every fingertip must land within 0.15 keys.
  for (const [side, file] of [['L', './fixtures/hand-left.json'], ['R', './fixtures/hand-right.json']]) {
    const hand = new RiggedHand(side, buildFixtureGltf(file));
    const notes = [36, 48, 60, 72, 84, 96].map((midi, i) => ({
      midi,
      time: 0.5 + i * 0.5,
      duration: 0.3,
      end: 0.8 + i * 0.5,
      velocity: 0.8,
      hand: side,
      finger: 3,
    }));
    hand.load(notes, side);
    for (const n of notes) {
      hand.seek(n.time);
      hand.update(n.time, 0);
      const tipBone = CHAINS[3][CHAINS[3].length - 1];
      hand.bones[tipBone].getWorldPosition(tipWorld);
      const dx = Math.abs(tipWorld.x - keyX(n.midi));
      assert.ok(dx < 0.15, `${side} midi=${n.midi} tip aligns with key (|dx|=${dx.toFixed(3)} keys)`);
    }
  }
});

test('Phase 3: sustained chord (mond_1.mid pattern) breathes wrist while pinned fingertips drift < 0.5 mm', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/hand-right.json', import.meta.url), 'utf8'));
  const root = new THREE.Group();
  const bonesByName = new Map();
  for (const j of fixture.joints) {
    const b = new THREE.Bone();
    b.name = j.name;
    b.position.fromArray(j.translation);
    b.quaternion.fromArray(j.rotation);
    bonesByName.set(j.name, b);
  }
  for (const j of fixture.joints) {
    const b = bonesByName.get(j.name);
    if (j.parent && bonesByName.has(j.parent)) bonesByName.get(j.parent).add(b);
    else root.add(b);
  }

  // Sustained C#m triad (Moonlight Sonata 1st mvt pattern: soft-expressive 1.2 s hold on fingers 1, 3, 5).
  const sustainedChord = [
    { midi: 61, time: 0.5, duration: 1.2, end: 1.7, velocity: 0.55, hand: 'R', finger: 1 },
    { midi: 64, time: 0.5, duration: 1.2, end: 1.7, velocity: 0.55, hand: 'R', finger: 3 },
    { midi: 68, time: 0.5, duration: 1.2, end: 1.7, velocity: 0.55, hand: 'R', finger: 5 },
  ];

  const hand = new RiggedHand('R', { scene: root });
  hand.load(sustainedChord, 'R');
  hand.seek(0.5);
  hand.update(0.5, 0);
  hand.root.updateMatrixWorld(true);

  const tipWorld = new THREE.Vector3();
  const impactTips = {};
  for (const f of [1, 3, 5]) {
    const tipName = CHAINS[f][CHAINS[f].length - 1];
    hand.bones[tipName].getWorldPosition(tipWorld);
    impactTips[f] = tipWorld.clone();
  }
  const impactWristY = hand.pos.y;
  const impactWristPitch = hand.wristPitch;

  const dt = 1 / 60;
  const maxAllowedDriftUnits = 0.0005 * SCALE; // 0.5 mm in scene units (~0.0213 u)
  let maxWristDrop = 0;
  let maxPitchDelta = 0;
  let maxIdleRelax = 0;
  let maxTipDrift = 0;

  for (let t = 0.5 + dt; t <= 1.65; t += dt) {
    hand.update(t, dt);
    hand.root.updateMatrixWorld(true);
    const drop = impactWristY - hand.pos.y;
    const pitchDelta = hand.wristPitch - impactWristPitch;
    if (drop > maxWristDrop) maxWristDrop = drop;
    if (pitchDelta > maxPitchDelta) maxPitchDelta = pitchDelta;
    if (hand._holdIdleRelax > maxIdleRelax) maxIdleRelax = hand._holdIdleRelax;

    for (const f of [1, 3, 5]) {
      const tipName = CHAINS[f][CHAINS[f].length - 1];
      hand.bones[tipName].getWorldPosition(tipWorld);
      const drift = tipWorld.distanceTo(impactTips[f]);
      if (drift > maxTipDrift) maxTipDrift = drift;
    }
  }

  assert.ok(maxWristDrop > 0.04, `expected visible wrist drop-roll breathing > 0.04 u, got ${maxWristDrop.toFixed(4)} u`);
  assert.ok(maxPitchDelta > 0.015, `expected visible wrist pitch breathing > 0.015 rad, got ${maxPitchDelta.toFixed(4)} rad`);
  assert.ok(maxIdleRelax > 0.02, `expected idle-finger relaxation during >0.35 s hold, got ${maxIdleRelax.toFixed(4)} rad`);
  assert.ok(
    maxTipDrift < maxAllowedDriftUnits,
    `pinned fingertip drift must stay < 0.5 mm (${maxAllowedDriftUnits.toFixed(4)} u), measured ${(maxTipDrift / SCALE * 1000).toFixed(3)} mm (${maxTipDrift.toFixed(4)} u)`,
  );
});

test('Issue #204 Phase 2: wristShapingOffset writes bounded U / inverted-U ellipses and vanishes at the ends', () => {
  const out = new Float32Array(3);
  const whiteC = { time: 1.0, wrist: [2, 0, 0], entries: [{ midi: 60, finger: 1 }] };
  const whiteG = { time: 1.3, wrist: [6, 0, 0], entries: [{ midi: 67, finger: 5 }] };

  // Identically zero at u = 0 and u = 1 (fingertip landing error stays 0).
  for (const u of [0, 1]) {
    const r = wristShapingOffset(whiteC, whiteG, u, 1, out);
    assert.equal(r, out, 'must write into the caller-owned buffer');
    assert.deepEqual([...out], [0, 0, 0], `offset must be exactly 0 at u = ${u}`);
  }

  // Ascending RH arpeggio sweep -> U-curve under-shape (dip Y, pull +Z).
  const up = [...wristShapingOffset(whiteC, whiteG, 0.5, 1, out)];
  assert.ok(up[1] < 0 && up[2] > 0, `ascending RH sweep dips and pulls back (${up.map((v) => v.toFixed(3))})`);
  assert.ok(Math.abs(up[1]) <= WRIST_SHAPE_UNDER_MAX_Y + 1e-6, 'under-shape Y dip within bound');
  assert.ok(Math.abs(up[2]) <= WRIST_SHAPE_UNDER_MAX_Z + 1e-6, 'under-shape Z pull-back within bound');
  assert.ok(Math.abs(up[1]) > 0.05 && Math.abs(up[2]) > 0.05, 'the ellipse is visible at mid-shift');

  // Descending LH arpeggio sweep -> the same under-shape family (side-aware sign).
  const lhDown = [...wristShapingOffset(
    { time: 1.0, wrist: [6, 0, 0], entries: [{ midi: 67, finger: 2 }] },
    { time: 1.3, wrist: [2, 0, 0], entries: [{ midi: 60, finger: 5 }] },
    0.5, -1, new Float32Array(3),
  )];
  assert.ok(lhDown[1] < 0 && lhDown[2] > 0, 'descending LH sweep is an under-shape too');

  // White -> black cluster entry -> inverted-U over-shape (lift Y, glide -Z).
  const over = [...wristShapingOffset(
    { time: 1.0, wrist: [2, 0, 0], entries: [{ midi: 60, finger: 1 }] },
    { time: 1.3, wrist: [4, 0, 0], entries: [{ midi: 61, finger: 3 }] },
    0.5, 1, new Float32Array(3),
  )];
  assert.ok(over[1] > 0 && over[2] < 0, `white-to-black entry lifts and glides forward (${over.map((v) => v.toFixed(3))})`);
  assert.ok(over[1] <= WRIST_SHAPE_OVER_MAX_Y + 1e-6 && Math.abs(over[2]) <= WRIST_SHAPE_OVER_MAX_Z + 1e-6, 'over-shape within bounds');

  // Sustained chords scale the ellipse down; tight gaps (< 0.08 s) shrink it further.
  const sustained = [...wristShapingOffset({ ...whiteC, hasSustained: true }, whiteG, 0.5, 1, new Float32Array(3))];
  assert.ok(Math.abs(sustained[1]) > 0 && Math.abs(sustained[1]) < Math.abs(up[1]) * 0.5, `sustained chords shrink the ellipse (${sustained[1].toFixed(3)})`);
  const tight = [...wristShapingOffset({ ...whiteC, time: 1.0 }, { ...whiteG, time: 1.03 }, 0.5, 1, new Float32Array(3))];
  assert.ok(Math.abs(tight[1]) < Math.abs(up[1]) * 0.25, 'tight gaps scale the ellipse down');

  // The sin(pi*u) envelope is symmetric around u = 0.5.
  const q1 = [...wristShapingOffset(whiteC, whiteG, 0.25, 1, new Float32Array(3))];
  const q3 = [...wristShapingOffset(whiteC, whiteG, 0.75, 1, new Float32Array(3))];
  assert.ok(Math.abs(q1[1] - q3[1]) < 1e-9, 'the shaping envelope is symmetric around u = 0.5');

  // Same chord or missing input -> exact zero, and the reused buffer is cleared.
  assert.deepEqual([...wristShapingOffset(whiteC, whiteC, 0.5, 1, out)], [0, 0, 0]);
  assert.equal(wristShapingOffset(null, whiteG, 0.5, 1, out), out);
  assert.deepEqual([...out], [0, 0, 0], 'a reused buffer is cleared on the zero path');
});

test('Issue #204 Phase 2: wristShapingOffset reuses internal scratch buffer when out is omitted and honours isPhrasePeak', () => {
  const whiteC = { time: 1.0, wrist: [2, 0, 0], entries: [{ midi: 60, finger: 1 }] };
  const whiteG = { time: 1.3, wrist: [6, 0, 0], entries: [{ midi: 67, finger: 5 }] };

  const r1 = wristShapingOffset(whiteC, whiteG, 0.5, 1);
  assert.ok(r1[1] < 0 && r1[2] > 0, 'default scratch buffer carries under-shape values');
  const r2 = wristShapingOffset(whiteC, whiteG, 0, 1);
  assert.equal(r1, r2, 'omitting out must reuse the module scratch buffer without allocating');
  assert.deepEqual([...r2], [0, 0, 0], 'zero path clears the shared scratch buffer');

  // Explicit phrase peak overrides ascending sweep to produce over-shape (lift +Y, glide -Z).
  const peakG = { time: 1.3, wrist: [2, 0, 0], entries: [{ midi: 67, finger: 3 }], isPhrasePeak: true };
  const peakOff = [...wristShapingOffset(whiteC, peakG, 0.5, 1, new Float32Array(3))];
  assert.ok(peakOff[1] > 0 && peakOff[2] < 0, `phrase peak lifts +Y and glides -Z (${peakOff.map((v) => v.toFixed(3))})`);
});

test('Issue #204 Phase 2: RiggedHand ascending arpeggio stays under-shape despite wrist stabilization, phrase peaks over-shape, and seek matches update', () => {
  const buildRig = () => {
    const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/hand-right.json', import.meta.url), 'utf8'));
    const root = new THREE.Group();
    const bonesByName = new Map();
    for (const j of fixture.joints) {
      const b = new THREE.Bone();
      b.name = j.name;
      b.position.fromArray(j.translation);
      b.quaternion.fromArray(j.rotation);
      bonesByName.set(j.name, b);
    }
    for (const j of fixture.joints) {
      const b = bonesByName.get(j.name);
      if (j.parent && bonesByName.has(j.parent)) bonesByName.get(j.parent).add(b);
      else root.add(b);
    }
    return new RiggedHand('R', { scene: root });
  };

  // Blocker 1 repro: RH C4(f1) -> E4(f3) -> G4(f5) at 300 ms spacing.
  // Phase 1 stabilizeArpeggioWrist pulls wrist.x slightly backward, but pitch-based
  // classification must still produce under-shape (y < 0, z > 0) on both ascending legs.
  const arpHand = buildRig();
  arpHand.load([
    { midi: 60, time: 0.5, duration: 0.25, end: 0.75, velocity: 0.75, hand: 'R', finger: 1 },
    { midi: 64, time: 0.8, duration: 0.25, end: 1.05, velocity: 0.75, hand: 'R', finger: 3 },
    { midi: 67, time: 1.1, duration: 0.25, end: 1.35, velocity: 0.75, hand: 'R', finger: 5 },
  ], 'R');
  for (const idx of [1, 2]) {
    const lead = arpHand._lead(idx);
    assert.ok(lead > 0, `arpeggio leg ${idx} has positive travel lead`);
    const midT = arpHand.chords[idx].time - lead * 0.5;
    arpHand.seek(midT);
    const seekY = arpHand.pos.y;
    const seekZ = arpHand.pos.z;
    const seekShapeY = arpHand._shapeY;
    const seekShapeZ = arpHand._shapeZ;
    assert.ok(seekShapeY < 0 && seekShapeZ > 0,
      `RH ascending arpeggio leg ${idx} must under-shape on seek (y=${seekShapeY.toFixed(4)}, z=${seekShapeZ.toFixed(4)})`);
    arpHand.update(midT, 0);
    assert.ok(arpHand._shapeY < 0 && arpHand._shapeZ > 0,
      `RH ascending arpeggio leg ${idx} must under-shape on update (y=${arpHand._shapeY.toFixed(4)}, z=${arpHand._shapeZ.toFixed(4)})`);
    assert.ok(Math.abs(arpHand._shapeY - seekShapeY) < 1e-9 && Math.abs(arpHand._shapeZ - seekShapeZ) < 1e-9,
      'seek() and update() compute identical wrist shaping offsets');
    assert.ok(Math.abs(arpHand.pos.y - seekY) < 1e-6 && Math.abs(arpHand.pos.z - seekZ) < 1e-6,
      'seek() and update() place the wrist at the same shaped Y/Z at mid-transition');
  }

  // Blocker 2 repro: RH C4(f1) -> G4(f3) -> C4(f1) at 300 ms spacing.
  // G4 is tagged as a phrase peak; transition INTO G4 must over-shape (y > 0, z < 0),
  // and transition OUT of G4 is the descent (also over-shape, not a dip).
  const peakHand = buildRig();
  peakHand.load([
    { midi: 60, time: 0.5, duration: 0.25, end: 0.75, velocity: 0.75, hand: 'R', finger: 1 },
    { midi: 67, time: 0.8, duration: 0.25, end: 1.05, velocity: 0.75, hand: 'R', finger: 3 },
    { midi: 60, time: 1.1, duration: 0.25, end: 1.35, velocity: 0.75, hand: 'R', finger: 1 },
  ], 'R');
  assert.equal(peakHand.chords[0].isPhrasePeak, false, 'opening chord is not a phrase peak');
  assert.equal(peakHand.chords[1].isPhrasePeak, true, 'G4 between C4s is tagged as a phrase peak');
  assert.equal(peakHand.chords[2].isPhrasePeak, false, 'closing chord is not a phrase peak');

  const intoPeakT = peakHand.chords[1].time - peakHand._lead(1) * 0.5;
  peakHand.seek(intoPeakT);
  peakHand.update(intoPeakT, 0);
  assert.ok(peakHand._shapeY > 0 && peakHand._shapeZ < 0,
    `transition into phrase peak G4 must over-shape (y=${peakHand._shapeY.toFixed(4)}, z=${peakHand._shapeZ.toFixed(4)})`);

  const outOfPeakT = peakHand.chords[2].time - peakHand._lead(2) * 0.5;
  peakHand.seek(outOfPeakT);
  peakHand.update(outOfPeakT, 0);
  assert.ok(peakHand._shapeY > 0 && peakHand._shapeZ < 0,
    `descent out of phrase peak G4 must over-shape (y=${peakHand._shapeY.toFixed(4)}, z=${peakHand._shapeZ.toFixed(4)})`);
});

test('Issue #204 Phase 2: a sub-semitone phrase peak is tagged and lifts on the approach', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/hand-right.json', import.meta.url), 'utf8'));
  const root = new THREE.Group();
  const byName = new Map();
  for (const j of fixture.joints) {
    const b = new THREE.Bone();
    b.name = j.name;
    b.position.fromArray(j.translation);
    b.quaternion.fromArray(j.rotation);
    byName.set(j.name, b);
  }
  for (const j of fixture.joints) {
    const b = byName.get(j.name);
    if (j.parent && byName.has(j.parent)) byName.get(j.parent).add(b);
    else root.add(b);
  }
  const rh = new RiggedHand('R', { scene: root });
  const dyad = (a, b, t) => [
    { midi: a, time: t, duration: 0.25, end: t + 0.25, velocity: 0.8, hand: 'R', finger: 1 },
    { midi: b, time: t, duration: 0.25, end: t + 0.25, velocity: 0.8, hand: 'R', finger: 3 },
  ];
  // Means are 62, 62.5 and 62: the middle chord exceeds both neighbours by 0.5 semitones only.
  rh.load([...dyad(60, 64, 0), ...dyad(60, 65, 0.3), ...dyad(60, 64, 0.6)], 'R');
  assert.equal(rh.chords.length, 3, 'three dyad chords loaded');
  assert.deepEqual(rh.chords.map((c) => c.isPhrasePeak), [false, true, false], 'only the middle chord is a peak');
  const out = new Float32Array(3);
  wristShapingOffset(rh.chords[0], rh.chords[1], 0.5, 1, out);
  assert.ok(out[1] > 0 && out[2] < 0, `the small-margin peak approach lifts (y=${out[1].toFixed(4)}, z=${out[2].toFixed(4)})`);
});

test('Issue #204 Phase 2: smoothForearmRoll does not leak forearm roll into sustained (pinned) chords', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/hand-right.json', import.meta.url), 'utf8'));
  const root = new THREE.Group();
  const byName = new Map();
  for (const j of fixture.joints) {
    const b = new THREE.Bone();
    b.name = j.name;
    b.position.fromArray(j.translation);
    b.quaternion.fromArray(j.rotation);
    byName.set(j.name, b);
  }
  for (const j of fixture.joints) {
    const b = byName.get(j.name);
    if (j.parent && byName.has(j.parent)) byName.get(j.parent).add(b);
    else root.add(b);
  }
  const rh = new RiggedHand('R', { scene: root });
  // 300 ms C4-E4-C4 sequence with C4 held for 400 ms across E4's onset:
  // chord 0 (sustains into chord 1) and chord 1 (hasSustained) are Z-pinned
  // and must keep forearmRoll === 0 even though chord 2 has lyrical roll.
  rh.load([
    { midi: 60, time: 0.0, duration: 0.40, end: 0.40, velocity: 0.8, hand: 'R', finger: 1 },
    { midi: 64, time: 0.30, duration: 0.25, end: 0.55, velocity: 0.8, hand: 'R', finger: 3 },
    { midi: 60, time: 0.60, duration: 0.25, end: 0.85, velocity: 0.8, hand: 'R', finger: 1 },
  ], 'R');
  assert.equal(rh.chords.length, 3);
  assert.equal(rh.chords[0].forearmRoll, 0, 'sustaining origin chord keeps forearmRoll === 0');
  assert.equal(rh.chords[1].forearmRoll, 0, 'hasSustained chord E4 keeps forearmRoll === 0 after smoothing');
  assert.ok(rh.chords[2].forearmRoll > 0, `unpinned lyrical return C4 retains positive forearmRoll (${rh.chords[2].forearmRoll})`);
});

test('Issue #204 Phase 2: phrase-peak tagging requires at least a 0.5-semitone rise above both neighbours', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/hand-right.json', import.meta.url), 'utf8'));
  const root = new THREE.Group();
  const byName = new Map();
  for (const j of fixture.joints) {
    const b = new THREE.Bone();
    b.name = j.name;
    b.position.fromArray(j.translation);
    b.quaternion.fromArray(j.rotation);
    byName.set(j.name, b);
  }
  for (const j of fixture.joints) {
    const b = byName.get(j.name);
    if (j.parent && byName.has(j.parent)) byName.get(j.parent).add(b);
    else root.add(b);
  }
  const build = (midis, t) => midis.map((m, k) => ({
    midi: m, time: t, duration: 0.25, end: t + 0.25, velocity: 0.8, hand: 'R', finger: [1, 2, 3, 5][k],
  }));
  // Mean pitches 65.75 -> 66.0 -> 65.75: a 0.25-semitone rise must NOT be tagged.
  const small = new RiggedHand('R', { scene: root });
  small.load([
    ...build([60, 64, 67, 72], 0),
    ...build([60, 65, 67, 72], 0.3),
    ...build([60, 64, 67, 72], 0.6),
  ], 'R');
  assert.equal(small.chords.length, 3, 'three four-note chords loaded');
  assert.deepEqual(small.chords.map((c) => c.isPhrasePeak), [false, false, false],
    'a 0.25-semitone rise is below the 0.5-semitone peak margin');

  // Mean pitches 65.75 -> 66.25 -> 65.75: an exact 0.5-semitone rise is tagged.
  const exact = new RiggedHand('R', { scene: root });
  exact.load([
    ...build([60, 64, 67, 72], 0),
    ...build([60, 66, 67, 72], 0.3),
    ...build([60, 64, 67, 72], 0.6),
  ], 'R');
  assert.deepEqual(exact.chords.map((c) => c.isPhrasePeak), [false, true, false],
    'exactly 0.5 semitones above both neighbours is a phrase peak');
});

test('Issue #204 Phase 2: a phrase peak gets a 1.25x amplitude gain before the bound clamp', () => {
  const from = { time: 1.0, wrist: [0, 0, 0], entries: [{ midi: 60, finger: 1 }] };
  const plain = { time: 1.3, wrist: [0.58, 0, 0], entries: [{ midi: 61, finger: 2 }], isPhrasePeak: false };
  const peak = { time: 1.3, wrist: [0.58, 0, 0], entries: [{ midi: 61, finger: 2 }], isPhrasePeak: true };
  const a = wristShapingOffset(from, plain, 0.5, 1, new Float32Array(3));
  const b = wristShapingOffset(from, peak, 0.5, 1, new Float32Array(3));
  assert.ok(a[1] > 0 && b[1] > 0, `both transitions over-shape (plain=${a[1].toFixed(4)}, peak=${b[1].toFixed(4)})`);
  const ratio = b[1] / a[1];
  assert.ok(Math.abs(ratio - 1.25) < 1e-6, `peak gain must be 1.25x (got ${ratio.toFixed(6)})`);
  assert.ok(b[1] <= WRIST_SHAPE_OVER_MAX_Y + 1e-9, 'peak lift stays inside the over-shape bound');
});
