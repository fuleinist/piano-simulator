// Hand motion tests. Run: node --test tests/motion.test.mjs
//
// The renderer used to write the solved finger spread onto the bones in one
// frame, so a chord change looked like a teleport. These tests pin the timing
// that replaced it: a window in song time, an ease with no speed at either end,
// and an arrival that lands exactly on the chord.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TRAVEL_BASE_S, TRAVEL_PER_KEY_S, MAX_LEAD_S, GAP_SHARE,
  KEY_PRESS_ANGLE, MAX_TRAVEL_ARC,
  travelLead, easeInOut, blendPose,
  wristArcHeight, sampleWristPosition, keyDipDepth, wristPressOffset,
  velocityStrikeScale, isFingerSustaining, isChordSustaining,
  chordSustainEnd, transitionProgress,
} from '../src/motion.js';
import { REST_CURLS } from '../src/handrig.js';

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

test('isFingerSustaining, isChordSustaining, and transitionProgress gate travel during sustain', () => {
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

  // Next chord at t = 2.15 with lead = 0.30 (normal start 1.85 < sustainEnd 1.985).
  const nextChord = { time: 2.15, end: 2.5, fingers: { 2: { midi: 72, time: 2.15, end: 2.5 } } };
  assert.equal(transitionProgress(prevChord, nextChord, 0.30, 1.90), 0, 'holds s=0 during sustain');
  assert.equal(transitionProgress(prevChord, nextChord, 0.30, 1.985), 0, 'continuous s=0 at release');
  const midS = transitionProgress(prevChord, nextChord, 0.30, 2.0675);
  assert.ok(Math.abs(midS - 0.5) < 1e-9, `travels smoothly after release (midS=${midS})`);
  assert.equal(transitionProgress(prevChord, nextChord, 0.30, 2.15), 1, 'phase-locked s=1 at boundary');
});

test('world-space held-key regression: sustaining fingertip stays within 0.02 u while next chord is > 2 u away', () => {
  // Mirrors Moonlight Sonata RH chord 58: pinky sustains MIDI 68 while the next
  // chord sits > 3 u away in X/Z, with lead window overlapping the sustain.
  const prevChord = {
    time: 23.477,
    end: 24.124,
    wrist: { x: 2.0, y: 2.1, z: 3.5 },
    pressDip: 0.118,
    fingers: {
      5: { midi: 68, time: 23.477, duration: 24.124 - 23.477 },
    },
  };
  const nextChord = {
    time: 24.22,
    end: 24.60,
    wrist: { x: -1.4, y: 2.1, z: 6.2 }, // > 4.3 u away (> 2 u threshold)
    pressDip: 0.118,
    fingers: {
      1: { midi: 61, time: 24.22, duration: 0.38 },
    },
  };
  const travelDist = Math.hypot(
    nextChord.wrist.x - prevChord.wrist.x,
    nextChord.wrist.y - prevChord.wrist.y,
    nextChord.wrist.z - prevChord.wrist.z,
  );
  assert.ok(travelDist > 2.0, `next chord travels > 2 u (${travelDist.toFixed(2)} u)`);

  const lead = travelLead(travelDist, nextChord.time - prevChord.time);
  const tipOffsetLocal = [0.0, -0.9, -4.9]; // solved pinky tip relative to wrist
  const anchorTip = [
    prevChord.wrist.x + tipOffsetLocal[0],
    prevChord.wrist.y - prevChord.pressDip + tipOffsetLocal[1],
    prevChord.wrist.z + tipOffsetLocal[2],
  ];

  // Sample 30 frames across the entire sustain window [23.477, 24.109].
  const sustainEnd = chordSustainEnd(prevChord);
  let maxDrift = 0;
  for (let i = 0; i <= 30; i++) {
    const t = prevChord.time + (sustainEnd - prevChord.time) * (i / 30);
    const s = transitionProgress(prevChord, nextChord, lead, t);
    const [wx, wy, wz] = sampleWristPosition(prevChord.wrist, nextChord.wrist, s);
    const yOff = wristPressOffset(s, prevChord.pressDip, nextChord.pressDip);
    const tip = [wx + tipOffsetLocal[0], wy + yOff + tipOffsetLocal[1], wz + tipOffsetLocal[2]];
    const drift = Math.hypot(tip[0] - anchorTip[0], tip[1] - anchorTip[1], tip[2] - anchorTip[2]);
    if (drift > maxDrift) maxDrift = drift;
  }
  assert.ok(maxDrift < 0.02, `sustaining fingertip world-space drift (${maxDrift.toFixed(6)} u) stays < 0.02 u`);

  // After release, wrist still arrives at nextChord.wrist with 0.0 u error at t = nextChord.time.
  const sEnd = transitionProgress(prevChord, nextChord, lead, nextChord.time);
  const [ex, ey, ez] = sampleWristPosition(prevChord.wrist, nextChord.wrist, sEnd);
  assert.equal(sEnd, 1);
  assert.ok(Math.hypot(ex - nextChord.wrist.x, ey - nextChord.wrist.y, ez - nextChord.wrist.z) < 1e-12);
});
