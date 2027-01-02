// Hand ergonomics, suit sleeve, & forearm fade policy tests.
// Run: node --test tests/handpolicy.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SHOULDER_X_OFFSET,
  MAX_WRIST_YAW,
  CHORD_YAW_MAX_RAD,
  ARPEGGIO_MAX_GAP_S,
  ARPEGGIO_MAX_SPAN_KEYS,
  chordGeometryWristYaw,
  detectArpeggioFrames,
  stabilizeArpeggioWrist,
  BLACK_KEY_WRIST_PITCH,
  FOREARM_FADE_START,
  FOREARM_FADE_END,
  SUIT_SLEEVE_PALETTE,
  SUIT_BUTTON_COUNT,
  shoulderWristYaw,
  blackKeyWristPitch,
  forearmFadeAlpha,
  suitButtonTransforms,
  WRIST_Z_LOOKAHEAD_S,
  FOREARM_ROT_MAX_RAD,
  FOREARM_ROT_FAST_GAP_S,
  FOREARM_ROT_LYRICAL_GAP_S,
  FOREARM_ROT_LYRICAL_GAIN,
  stabilizePhraseWristZ,
  forearmRotation,
  smoothForearmRoll,
  rotateWristOffset,
  wristRotationCompensation,
  SYMPATHETIC_COUPLING_MATRIX,
  SYMPATHETIC_MAX_DOWN_RAD,
  SYMPATHETIC_MAX_UP_RAD,
  SYMPATHETIC_MIN_CLEARANCE,
  SYMPATHETIC_MAX_DROP_UNITS,
  SYMPATHETIC_PHALANX_WEIGHTS,
  sympatheticFingerCoupling,
  clampSympatheticByClearance,
  ANTICIPATION_LOOKAHEAD_S,
  CROSSING_MAX_GAP_S,
  fingerAnticipationWeight,
  crossingPrepEnvelope,
  detectScaleCrossing,
  HOLD_BREATH_MIN_DURATION_S,
  HOLD_IDLE_RELAX_MIN_DURATION_S,
  HOLD_IDLE_RELAX_MAX_RAD,
  fingerTouchProfile,
  wristHoldFollowThrough,
  idleFingerHoldRelaxation,
} from '../src/handpolicy.js';
import { keyX, keyStrikeRange } from '../src/layout.js';

test('shoulderWristYaw is zero directly in front of each shoulder', () => {
  assert.equal(shoulderWristYaw(-SHOULDER_X_OFFSET, -1), 0);
  assert.equal(shoulderWristYaw(SHOULDER_X_OFFSET, 1), 0);
});

test('shoulderWristYaw is mirror-symmetric across left and right hands', () => {
  for (const x of [0, 4, 12, 24, -6]) {
    const right = shoulderWristYaw(x, 1);
    const left = shoulderWristYaw(-x, -1);
    assert.ok(Math.abs(right + left) < 1e-12, `mirror symmetry failed at x=${x}`);
  }
});

test('shoulderWristYaw clamps extreme keyboard reaches and handles non-finite input', () => {
  assert.equal(shoulderWristYaw(1000, 1), -MAX_WRIST_YAW);
  assert.equal(shoulderWristYaw(-1000, -1), MAX_WRIST_YAW);
  assert.equal(shoulderWristYaw(Number.NaN, 1), 0);
  assert.equal(shoulderWristYaw(Infinity, -1), 0);
});

test('blackKeyWristPitch scales smoothly and clamps to [0, BLACK_KEY_WRIST_PITCH]', () => {
  assert.equal(blackKeyWristPitch(0), 0);
  assert.ok(Math.abs(blackKeyWristPitch(0.5) - BLACK_KEY_WRIST_PITCH * 0.5) < 1e-12);
  assert.equal(blackKeyWristPitch(1), BLACK_KEY_WRIST_PITCH);
  assert.equal(blackKeyWristPitch(2), BLACK_KEY_WRIST_PITCH);
  assert.equal(blackKeyWristPitch(-1), 0);
});

test('forearmFadeAlpha holds opaque near wrist, fades monotonically to zero, and scales with handOpacity', () => {
  assert.equal(forearmFadeAlpha(0, 1), 1);
  assert.equal(forearmFadeAlpha(FOREARM_FADE_START, 1), 1);
  assert.equal(forearmFadeAlpha(FOREARM_FADE_END, 1), 0);
  assert.equal(forearmFadeAlpha(0.5, 0), 0);

  let prev = 1;
  for (let i = 0; i <= 40; i++) {
    const t = i / 40;
    const a = forearmFadeAlpha(t, 0.6);
    assert.ok(a <= prev + 1e-12, `monotonic fade failed at t=${t}`);
    assert.ok(a >= 0 && a <= 0.6 + 1e-12, `bounds failed at t=${t}`);
    prev = a;
  }
});

test('suitButtonTransforms places 4 mirror-symmetric buttons in the opaque cuff zone', () => {
  const right = suitButtonTransforms(1);
  const left = suitButtonTransforms(-1);
  assert.equal(right.length, SUIT_BUTTON_COUNT);
  assert.equal(left.length, SUIT_BUTTON_COUNT);

  for (let i = 0; i < SUIT_BUTTON_COUNT; i++) {
    const r = right[i];
    const l = left[i];
    assert.ok(r.axialT <= FOREARM_FADE_START, `button ${i} sits in opaque cuff zone (${r.axialT})`);
    assert.equal(forearmFadeAlpha(r.axialT, 1), 1);
    assert.ok(Math.abs(r.position[0] + l.position[0]) < 1e-12, `X mirror symmetry at button ${i}`);
    assert.ok(Math.abs(r.position[1] - l.position[1]) < 1e-12, `Y match at button ${i}`);
    assert.ok(Math.abs(r.position[2] - l.position[2]) < 1e-12, `Z match at button ${i}`);
    assert.ok(Math.abs(Math.hypot(...r.normal) - 1) < 1e-12, `unit normal at button ${i}`);
  }

  assert.ok(SUIT_SLEEVE_PALETTE.buttonRoughness < SUIT_SLEEVE_PALETTE.fabricRoughness,
    'buttons are glossier than matte suit wool');
});

test('Phase 3: stabilizePhraseWristZ dampens fast white/black Z chatter while respecting keyStrikeRange and pinZ', () => {
  // Alternating white (C4=60) and black (C#4=61) 16th-note run at 100 ms spacing.
  const chords = [];
  for (let i = 0; i < 6; i++) {
    const black = i % 2 === 1;
    const midi = black ? 61 : 60;
    const [rMin, rMax] = keyStrikeRange(midi);
    const tipZ = (rMin + rMax) * 0.5;
    // Wrist sits ~3.8 u behind tip.
    const wristZ = tipZ + 3.8;
    chords.push({
      time: i * 0.10,
      wristX: 0,
      wristZ,
      entries: [{ midi }],
      tips: [[0, 0, tipZ]],
      hasBlack: black,
      pinZ: false,
    });
  }

  const rawMaxDZ = Math.max(...chords.slice(1).map((c, i) => Math.abs(c.wristZ - chords[i].wristZ)));
  const stableZ = stabilizePhraseWristZ(chords, keyStrikeRange);
  const stabMaxDZ = Math.max(...stableZ.slice(1).map((z, i) => Math.abs(z - stableZ[i])));

  assert.ok(stabMaxDZ < rawMaxDZ * 0.65, `fast Z chatter reduced (${rawMaxDZ.toFixed(3)} -> ${stabMaxDZ.toFixed(3)})`);

  // Every chord's shifted fingertip Z stays strictly inside its keyStrikeRange margin.
  for (let i = 0; i < chords.length; i++) {
    const dz = stableZ[i] - chords[i].wristZ;
    const newTipZ = chords[i].tips[0][2] + dz;
    const [rMin, rMax] = keyStrikeRange(chords[i].entries[0].midi);
    assert.ok(newTipZ >= rMin - 0.35 - 1e-9 && newTipZ <= rMax + 0.25 + 1e-9,
      `chord ${i} tip Z stays inside keyStrikeRange (${newTipZ.toFixed(3)} in [${rMin - 0.35}, ${rMax + 0.25}])`);
  }

  // Pinned chords (e.g. active sustaining anchors) never move in Z.
  chords[2].pinZ = true;
  const pinnedOut = stabilizePhraseWristZ(chords, keyStrikeRange);
  assert.equal(pinnedOut[2], chords[2].wristZ, 'pinZ chord preserves exact solved wristZ');

  // Distant rest (> WRIST_Z_LOOKAHEAD_S) isolates unrelated phrases.
  const isolated = [
    { ...chords[0], time: 0 },
    { ...chords[1], time: WRIST_Z_LOOKAHEAD_S + 0.5 },
  ];
  const isoOut = stabilizePhraseWristZ(isolated, keyStrikeRange);
  assert.equal(isoOut[0], isolated[0].wristZ);
  assert.equal(isoOut[1], isolated[1].wristZ);
});

test('Phase 3: forearmRotation pronates on brisk thumb strikes, supinates on pinky strikes, and zeroes on slow/sustained chords', () => {
  // Alberti-bass / broken-octave alternation at 90 ms spacing.
  const toThumb = forearmRotation({ 1: {} }, { 5: {} }, 0.09, false);
  const toPinky = forearmRotation({ 5: {} }, { 1: {} }, 0.09, false);

  assert.ok(toThumb > 0.08 && toThumb <= FOREARM_ROT_MAX_RAD, `rocking 5->1 pronates positively (${toThumb.toFixed(4)})`);
  assert.ok(toPinky < -0.08 && toPinky >= -FOREARM_ROT_MAX_RAD, `rocking 1->5 supinates negatively (${toPinky.toFixed(4)})`);
  assert.ok(Math.abs(toThumb + toPinky) < 1e-12, 'thumb/pinky alternation is symmetric');

  // Slow or sustained passages return 0. Issue #204 Phase 2 moved the fade-out
  // from 0.26 s to 0.55 s, so the 0.26 s knee keeps a partial lyrical weight
  // and 0.5 s keeps only a residual.
  const knee = forearmRotation({ 1: {} }, { 5: {} }, FOREARM_ROT_FAST_GAP_S, false);
  assert.ok(knee > 0.05 && knee < 0.15, `the 0.26 s knee keeps partial lyrical weight (${knee.toFixed(4)})`);
  assert.ok(forearmRotation({ 1: {} }, { 5: {} }, 0.5, false) < 0.02, 'the 0.5 s fade leaves a residual only');
  assert.equal(forearmRotation({ 1: {} }, { 5: {} }, FOREARM_ROT_LYRICAL_GAP_S, false), 0);
  assert.equal(forearmRotation({ 1: {} }, { 5: {} }, 0.6, false), 0);
  assert.equal(forearmRotation({ 1: {} }, { 5: {} }, 0.09, true), 0);

  // Middle finger alone with no prior swing is neutral.
  assert.equal(forearmRotation({ 3: {} }, { 3: {} }, 0.09, false), 0);
});

test('Issue #204 Phase 2: two-stage lyrical forearm rotation curve', () => {
  assert.equal(FOREARM_ROT_LYRICAL_GAP_S, 0.55);
  assert.ok(FOREARM_ROT_LYRICAL_GAIN > 0 && FOREARM_ROT_LYRICAL_GAIN < 1);

  // 300-450 ms arpeggios keep a non-zero, bounded, antisymmetric roll.
  const r300 = forearmRotation({ 1: {} }, { 5: {} }, 0.3, false);
  const r450 = forearmRotation({ 1: {} }, { 5: {} }, 0.45, false);
  const r300Mirror = forearmRotation({ 5: {} }, { 1: {} }, 0.3, false);
  assert.ok(r300 > 0, `a 300 ms arpeggio keeps the lyrical roll (${r300.toFixed(4)})`);
  assert.ok(r450 > 0 && r450 < r300, `a 450 ms arpeggio fades monotonically (${r450.toFixed(4)})`);
  assert.ok(Math.abs(r300 + r300Mirror) < 1e-12, 'the lyrical roll is antisymmetric with respect to sweep direction');
  assert.ok(r300 <= FOREARM_ROT_MAX_RAD * FOREARM_ROT_LYRICAL_GAIN + 1e-9,
    `the taper never exceeds the lyrical gain share (${r300.toFixed(4)})`);

  // Full weight is kept below 0.14 s, and the hasSustained guard still zeroes it.
  assert.equal(forearmRotation({ 1: {} }, { 5: {} }, 0.09, false), FOREARM_ROT_MAX_RAD);
  assert.equal(forearmRotation({ 1: {} }, { 5: {} }, 0.3, true), 0);
  assert.equal(forearmRotation({ 1: {} }, { 5: {} }, FOREARM_ROT_LYRICAL_GAP_S, false), 0);
  assert.equal(forearmRotation({ 1: {} }, { 5: {} }, 0.7, false), 0);
});

test('Phase 4: smoothForearmRoll damps note-rate roll flips and keeps slow phrase rocking', () => {
  // 100 ms alternation of opposite full-amplitude roll targets.
  const times = Array.from({ length: 8 }, (_, i) => i * 0.1);
  const rolls = times.map((_, i) => (i % 2 ? -0.22 : 0.22));
  const out = smoothForearmRoll(rolls, times);
  const maxIn = 0.22;
  const maxOut = Math.max(...out.map(Math.abs));
  assert.ok(maxOut < maxIn * 0.45, `alternation amplitude cut (${maxOut.toFixed(3)} vs ${maxIn})`);
  assert.ok(maxOut > 0.02, `roll still moves (${maxOut.toFixed(3)})`);

  let maxStepIn = 0;
  let maxStepOut = 0;
  for (let i = 1; i < rolls.length; i++) {
    maxStepIn = Math.max(maxStepIn, Math.abs(rolls[i] - rolls[i - 1]));
    maxStepOut = Math.max(maxStepOut, Math.abs(out[i] - out[i - 1]));
  }
  assert.ok(maxStepOut < maxStepIn * 0.6, `note-rate step reduced (${maxStepOut.toFixed(3)} vs ${maxStepIn.toFixed(3)})`);

  // A steady nonzero roll holds its value exactly.
  const steady = smoothForearmRoll([0.12, 0.12, 0.12, 0.12], [0, 0.1, 0.2, 0.3]);
  for (const v of steady) assert.ok(Math.abs(v - 0.12) < 1e-12, `steady roll preserved (${v})`);

  // A long rest isolates neighbouring phrases.
  const isolated = smoothForearmRoll([0.15, 0.15, 0, 0], [0, 0.1, 5, 5.1]);
  assert.ok(Math.abs(isolated[0] - 0.15) < 1e-9, 'phrase before the rest keeps its roll');
  assert.ok(Math.abs(isolated[2]) < 1e-9, 'phrase after the rest starts from zero');
  assert.deepEqual(smoothForearmRoll([], []), []);
});

test('rotateWristOffset and wristRotationCompensation cancel post-solve yaw, pitch, and roll tip drift', () => {
  const tip = [1.2, -2.1, -6.5];
  // Identity rotation leaves vector unchanged.
  assert.deepEqual(rotateWristOffset(tip, 0, 0, 0), tip);

  // Positive yaw (right hand left of shoulder) swings a forward tip (-Z) toward -X;
  // compensation shifts the wrist +X by the exact opposite amount so the tip stays pinned.
  const yaw = 0.20;
  const pitch = 0.05;
  const roll = -0.18;
  const rot = rotateWristOffset(tip, yaw, pitch, roll);
  assert.ok(rot[0] < tip[0] - 1.0, `uncompensated yaw+roll drifts tip left (dx=${(rot[0] - tip[0]).toFixed(2)})`);

  const comp = wristRotationCompensation([tip], [rot]);
  assert.ok(Math.abs((rot[0] + comp[0]) - tip[0]) < 1e-12, 'X drift cancelled exactly');
  assert.ok(Math.abs((rot[1] + comp[1]) - tip[1]) < 1e-12, 'Y drift cancelled exactly');
  assert.ok(Math.abs((rot[2] + comp[2]) - tip[2]) < 1e-12, 'Z drift cancelled exactly');

  // Empty inputs return zero vector cleanly.
  assert.deepEqual(wristRotationCompensation([], []), [0, 0, 0]);
});

test('Phase 1: sympatheticFingerCoupling follows anatomical hierarchy, zeroes active fingers, and clamps clearance', () => {
  // Middle finger (index 2) striking at full weight pulls idle ring (3) > index (1) > thumb (0).
  const out = new Float32Array(5);
  const ret = sympatheticFingerCoupling(
    [0, 0, 1, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 1, 0, 0],
    out,
  );
  assert.strictEqual(ret, out, 'reuses caller-owned scratch buffer with zero allocations');
  assert.equal(out[2], 0, 'active striking finger receives zero sympathetic offset');
  assert.ok(out[3] > out[1] && out[1] > out[0] && out[0] === 0,
    `anatomical hierarchy holds: ring(${out[3].toFixed(4)}) > index(${out[1].toFixed(4)}) > thumb(${out[0].toFixed(4)})`);
  assert.ok(out[3] <= SYMPATHETIC_MAX_DOWN_RAD + 1e-6, 'downward dip respects clearance clamp');

  // Flanking strikes (middle + pinky) clamp idle ring finger to SYMPATHETIC_MAX_DOWN_RAD.
  sympatheticFingerCoupling([0, 0, 1, 0, 1], [0, 0, 0, 0, 0], [0, 0, 1, 0, 1], out);
  assert.ok(out[3] > 0.05 && out[3] <= SYMPATHETIC_MAX_DOWN_RAD + 1e-6,
    `flanked ring finger stays within clearance clamp (${out[3].toFixed(4)})`);

  // Active/sustaining mask always zeros target finger even when neighbors strike hard.
  sympatheticFingerCoupling([0, 0, 1, 1, 1], [0, 0, 0, 0, 0], [0, 0, 1, 1, 1], out);
  assert.equal(out[2], 0);
  assert.equal(out[3], 0);
  assert.equal(out[4], 0);

  // Neighbor pre-lift induces subtle upward (negative) sympathetic lift on idle ring finger.
  sympatheticFingerCoupling([0, 0, 0, 0, 0], [0, 0, 1, 0, 1], [0, 0, 1, 0, 1], out);
  assert.ok(out[3] < 0 && out[3] >= -SYMPATHETIC_MAX_UP_RAD - 1e-6,
    `pre-lift sympathy lifts idle neighbor within bounds (${out[3].toFixed(4)})`);

  // Coupling matrix is symmetric with zero diagonal and monotonically decreasing phalanx weights.
  for (let i = 0; i < 5; i++) {
    assert.equal(SYMPATHETIC_COUPLING_MATRIX[i][i], 0);
    for (let j = 0; j < 5; j++) {
      assert.equal(SYMPATHETIC_COUPLING_MATRIX[i][j], SYMPATHETIC_COUPLING_MATRIX[j][i]);
    }
  }
  assert.ok(SYMPATHETIC_PHALANX_WEIGHTS[0] > SYMPATHETIC_PHALANX_WEIGHTS[1]
    && SYMPATHETIC_PHALANX_WEIGHTS[1] > SYMPATHETIC_PHALANX_WEIGHTS[2]);
});

test('clampSympatheticByClearance bounds downward sympathetic drop in world units', () => {
  // Upward pre-lift increases clearance and passes through unchanged.
  assert.equal(clampSympatheticByClearance(-0.04, 0.14, 0.25, 0), -0.04);
  assert.equal(clampSympatheticByClearance(0, 0.14, 0.14, 0), 0);

  // Already at or below floor (surfaceY + minClearance) -> zero downward curl.
  assert.equal(clampSympatheticByClearance(0.05, 0.04, -0.1, 0), 0);
  assert.equal(clampSympatheticByClearance(0.05, 0.52, 0.35, 0.5), 0);

  // When candidate drop exceeds remaining clearance, scales symp proportionally.
  // restTipY=0.14, surfaceY=0, minClearance=0.04 -> clearance=0.10, maxDrop=0.08 -> allowed=0.08.
  // candTipY=-0.16 -> drop=0.30 -> scale = 0.08 / 0.30.
  const scaled = clampSympatheticByClearance(0.075, 0.14, -0.16, 0);
  assert.ok(Math.abs(scaled - 0.075 * (SYMPATHETIC_MAX_DROP_UNITS / 0.30)) < 1e-9,
    `expected drop-capped symp, got ${scaled}`);

  // When remaining clearance is tighter than maxDrop, clearance governs.
  // restTipY=0.57, surfaceY=0.5, minClearance=0.04 -> clearance=0.03 < maxDrop(0.08).
  const tight = clampSympatheticByClearance(0.06, 0.57, 0.45, 0.5);
  assert.ok(Math.abs(tight - 0.06 * (0.03 / 0.12)) < 1e-9,
    `expected clearance-capped symp, got ${tight}`);

  // Non-finite inputs fail closed to 0.
  assert.equal(clampSympatheticByClearance(NaN, 0.2, 0.1, 0), 0);
  assert.equal(clampSympatheticByClearance(0.05, NaN, 0.1, 0), 0);
});

test('Phase 2: fingerAnticipationWeight ramps monotonically over lookahead window and clamps cleanly', () => {
  assert.equal(fingerAnticipationWeight(ANTICIPATION_LOOKAHEAD_S + 0.1), 0);
  assert.equal(fingerAnticipationWeight(ANTICIPATION_LOOKAHEAD_S), 0);
  assert.equal(fingerAnticipationWeight(0), 1);
  assert.equal(fingerAnticipationWeight(-0.05), 1);
  assert.equal(fingerAnticipationWeight(Infinity), 0);
  assert.equal(fingerAnticipationWeight(NaN), 0);

  let prev = 0;
  for (let i = 0; i <= 20; i++) {
    const timeToNext = ANTICIPATION_LOOKAHEAD_S * (1 - i / 20);
    const w = fingerAnticipationWeight(timeToNext);
    assert.ok(w >= prev - 1e-12, `monotonicity failed at dt=${timeToNext}`);
    assert.ok(w >= 0 && w <= 1);
    prev = w;
  }

  assert.equal(crossingPrepEnvelope(0), 0);
  assert.equal(crossingPrepEnvelope(1), 0);
  assert.ok(Math.abs(crossingPrepEnvelope(0.5) - 1) < 1e-12);
});

test('Phase 2: detectScaleCrossing identifies RH/LH thumb-under and finger-over crossings and rejects non-crossings', () => {
  // RH ascending thumb-under: 3 on E4(64) -> 1 on F4(65) within 0.2 s
  const rhUnder = detectScaleCrossing(
    { time: 1.0, fingers: { 3: { midi: 64 } } },
    { time: 1.2, fingers: { 1: { midi: 65 } } },
    'R',
  );
  assert.equal(rhUnder.kind, 'thumb-under');
  assert.equal(rhUnder.direction, 1);
  assert.ok(Math.abs(rhUnder.gap - 0.2) < 1e-12, `expected gap ~0.2, got ${rhUnder.gap}`);

  // RH descending finger-over: 1 on F4(65) -> 3 on E4(64) within 0.2 s
  const rhOver = detectScaleCrossing(
    { time: 1.0, fingers: { 1: { midi: 65 } } },
    { time: 1.2, fingers: { 3: { midi: 64 } } },
    'R',
  );
  assert.equal(rhOver.kind, 'finger-over');
  assert.equal(rhOver.direction, -1);
  assert.ok(Math.abs(rhOver.gap - 0.2) < 1e-12, `expected gap ~0.2, got ${rhOver.gap}`);

  // LH descending thumb-under: 3 on G3(55) -> 1 on F3(53)
  const lhUnder = detectScaleCrossing(
    { time: 1.0, fingers: { 3: { midi: 55 } } },
    { time: 1.18, fingers: { 1: { midi: 53 } } },
    'L',
  );
  assert.ok(lhUnder && lhUnder.kind === 'thumb-under' && lhUnder.direction === -1);

  // LH ascending finger-over: 1 on F3(53) -> 4 on G3(55)
  const lhOver = detectScaleCrossing(
    { time: 1.0, fingers: { 1: { midi: 53 } } },
    { time: 1.18, fingers: { 4: { midi: 55 } } },
    'L',
  );
  assert.ok(lhOver && lhOver.kind === 'finger-over' && lhOver.direction === 1);

  // Non-crossings: gap too long, wrong direction, or adjacent fingers.
  assert.equal(detectScaleCrossing(
    { time: 1.0, fingers: { 3: { midi: 64 } } },
    { time: 1.0 + CROSSING_MAX_GAP_S + 0.05, fingers: { 1: { midi: 65 } } },
    'R',
  ), null);
  assert.equal(detectScaleCrossing(
    { time: 1.0, fingers: { 3: { midi: 64 } } },
    { time: 1.2, fingers: { 1: { midi: 60 } } },
    'R',
  ), null);
  assert.equal(detectScaleCrossing(
    { time: 1.0, fingers: { 2: { midi: 62 } } },
    { time: 1.2, fingers: { 1: { midi: 65 } } },
    'R',
  ), null);
});

test('Phase 3: fingerTouchProfile separates soft legato, crisp staccato, and heavy forte touches and reuses outProfile', () => {
  const scratch = { preLiftScale: 0, archBias: 0, releaseScale: 0, wristDropDip: 0 };

  // Soft / legato (velocity < 0.45, long/overlapping duration)
  const legato = fingerTouchProfile(0.28, 0.65, 0.55, scratch);
  assert.strictEqual(legato, scratch, 'reuses caller-owned scratch object');
  assert.ok(legato.preLiftScale < 0.60, `soft legato reduces preLiftScale (${legato.preLiftScale.toFixed(3)})`);
  assert.ok(legato.archBias < -0.04, `soft legato flattens pad archBias (${legato.archBias.toFixed(4)})`);
  assert.ok(legato.releaseScale < 0.90, `soft legato softens releaseScale (${legato.releaseScale.toFixed(3)})`);
  assert.equal(legato.wristDropDip, 0, 'soft legato has zero forte wristDropDip');

  // Crisp staccato (duration < 0.08 s)
  const staccato = fingerTouchProfile(0.62, 0.045, 0.24);
  assert.ok(staccato.archBias > 0.04, `staccato steepens archBias (${staccato.archBias.toFixed(4)})`);
  assert.ok(staccato.releaseScale >= 1.20, `staccato speeds releaseScale (${staccato.releaseScale.toFixed(3)})`);
  assert.equal(staccato.wristDropDip, 0, 'mezzo staccato has zero forte wristDropDip');

  // Heavy forte chord (velocity > 0.78)
  const forte = fingerTouchProfile(0.94, 0.42, 0.50);
  assert.ok(forte.archBias > 0.06, `forte firms MCP archBias (${forte.archBias.toFixed(4)})`);
  assert.ok(forte.wristDropDip > 0.06, `forte adds post-impact wristDropDip (${forte.wristDropDip.toFixed(4)})`);
  assert.ok(forte.preLiftScale > legato.preLiftScale, 'forte preLiftScale exceeds soft legato');
});

test('Phase 3: wristHoldFollowThrough starts at 0, dips smoothly, and returns cleanly without overshoot', () => {
  const out = [99, 99];
  // Short holds (<= 0.25 s) stay exactly 0.
  assert.deepEqual(wristHoldFollowThrough(0.10, HOLD_BREATH_MIN_DURATION_S, 0.8), [0, 0]);
  assert.deepEqual(wristHoldFollowThrough(0.10, 0.18, 0.8), [0, 0]);

  // Endpoints at t=0 and t=holdDuration are exactly 0.
  const start = wristHoldFollowThrough(0, 1.2, 0.75, out);
  assert.strictEqual(start, out, 'reuses caller-owned 2-element scratch array');
  assert.deepEqual(start, [0, 0]);
  assert.deepEqual(wristHoldFollowThrough(1.2, 1.2, 0.75, out), [0, 0]);

  // Sample across full 1.2 s hold: dips down smoothly in initial 0.08–0.14 s, then floats up without overshoot.
  let minDy = 0;
  let maxPitch = 0;
  let peakT = 0;
  for (let i = 0; i <= 120; i++) {
    const elapsed = (1.2 * i) / 120;
    const [dy, pitch] = wristHoldFollowThrough(elapsed, 1.2, 0.8, out);
    assert.ok(dy <= 1e-12, `dy never overshoots above 0 at t=${elapsed.toFixed(3)} (got ${dy})`);
    assert.ok(pitch >= -1e-12, `pitch never overshoots below 0 at t=${elapsed.toFixed(3)} (got ${pitch})`);
    if (dy < minDy) {
      minDy = dy;
      peakT = elapsed;
    }
    if (pitch > maxPitch) maxPitch = pitch;
  }
  assert.ok(minDy < -0.06, `visible downward wrist settle dip (minDy=${minDy.toFixed(4)})`);
  assert.ok(maxPitch > 0.025, `visible wrist pitch settle (maxPitch=${maxPitch.toFixed(4)})`);
  assert.ok(peakT >= 0.07 && peakT <= 0.16, `peak dip occurs in initial ~0.08–0.14 s settle window (peakT=${peakT.toFixed(3)} s)`);
});

test('Phase 3: idleFingerHoldRelaxation activates only on holds > 0.35 s and stays within <= 0.08 rad', () => {
  assert.equal(idleFingerHoldRelaxation(0.18, HOLD_IDLE_RELAX_MIN_DURATION_S), 0);
  assert.equal(idleFingerHoldRelaxation(0, 1.0), 0);
  assert.equal(idleFingerHoldRelaxation(1.0, 1.0), 0);

  let peak = 0;
  for (let i = 0; i <= 100; i++) {
    const r = idleFingerHoldRelaxation(i / 100, 1.0);
    assert.ok(r >= 0 && r <= HOLD_IDLE_RELAX_MAX_RAD + 1e-9, `bounded relaxation (${r})`);
    if (r > peak) peak = r;
  }
  assert.ok(peak > 0.02 && peak <= HOLD_IDLE_RELAX_MAX_RAD + 1e-9, `noticeable bounded idle relaxation (peak=${peak.toFixed(4)})`);
});

test('Issue #204 Phase 1: chordGeometryWristYaw is zero on neutral single notes, mirror-symmetric L/R, and clamped', () => {
  assert.equal(CHORD_YAW_MAX_RAD, 0.14);
  // Zero on neutral single notes and empty/invalid inputs.
  assert.equal(chordGeometryWristYaw([{ midi: 60, finger: 1 }], 1), 0);
  assert.equal(chordGeometryWristYaw([{ midi: 53, finger: 5 }], -1), 0);
  assert.equal(chordGeometryWristYaw({ 3: { midi: 64 } }, 1), 0);
  assert.equal(chordGeometryWristYaw([], 1), 0);
  assert.equal(chordGeometryWristYaw(null, -1), 0);

  // Exact keyboard mirror across D4 (62): LH F3-Ab3-C4 vs RH E4-G#4-B4.
  const lhChord = [
    { midi: 53, finger: 5 },
    { midi: 56, finger: 3 },
    { midi: 60, finger: 1 },
  ];
  const rhMirror = [
    { midi: 64, finger: 1 },
    { midi: 68, finger: 3 },
    { midi: 71, finger: 5 },
  ];
  const yawL = chordGeometryWristYaw(lhChord, -1);
  const yawR = chordGeometryWristYaw(rhMirror, 1);
  assert.ok(yawL < -0.01, `LH F-Ab-C pivots clockwise (< 0), got ${yawL}`);
  assert.ok(yawR > 0.01, `RH mirror pivots counter-clockwise (> 0), got ${yawR}`);
  assert.ok(Math.abs(yawL + yawR) < 1e-12, `exact L/R sign symmetry (${yawL} vs ${yawR})`);

  // Steep diagonal clamps cleanly to [-CHORD_YAW_MAX_RAD, CHORD_YAW_MAX_RAD].
  const steepL = chordGeometryWristYaw([{ midi: 56, finger: 3 }, { midi: 57, finger: 1 }], -1);
  const steepR = chordGeometryWristYaw([{ midi: 67, finger: 1 }, { midi: 68, finger: 3 }], 1);
  assert.ok(Math.abs(steepL) <= CHORD_YAW_MAX_RAD + 1e-12, `clamped LH (${steepL})`);
  assert.ok(Math.abs(steepR) <= CHORD_YAW_MAX_RAD + 1e-12, `clamped RH (${steepR})`);
  assert.ok(Math.abs(steepL + steepR) < 1e-12, `clamped L/R symmetry (${steepL} vs ${steepR})`);
});

test('Issue #204 Phase 1: wristRotationCompensation keeps fingertip error < 1e-4 with chord yaw', () => {
  const chord = [
    { midi: 53, finger: 5 },
    { midi: 56, finger: 3 },
    { midi: 60, finger: 1 },
  ];
  const yawLimit = MAX_WRIST_YAW + 0.08;
  const combinedYaw = Math.max(
    -yawLimit,
    Math.min(yawLimit, shoulderWristYaw(-4.5, -1) + chordGeometryWristYaw(chord, -1)),
  );
  const pitch = blackKeyWristPitch(1 / 3);
  const roll = 0.08;

  // Single-tip exact cancellation.
  const tipOffset = [-1.4, -2.1, -5.8];
  const rotated = rotateWristOffset(tipOffset, combinedYaw, pitch, roll);
  const comp = wristRotationCompensation([tipOffset], [rotated]);
  const err = Math.hypot(
    (rotated[0] + comp[0]) - tipOffset[0],
    (rotated[1] + comp[1]) - tipOffset[1],
    (rotated[2] + comp[2]) - tipOffset[2],
  );
  assert.ok(err < 1e-4, `fingertip compensation error ${err} should be < 1e-4`);
});

test('Issue #204 Phase 1: detectArpeggioFrames & stabilizeArpeggioWrist reduce wristX jitter on F-Ab-C and C-Eb-G', () => {
  assert.equal(ARPEGGIO_MAX_GAP_S, 0.55);
  assert.equal(ARPEGGIO_MAX_SPAN_KEYS, 10);

  // Two broken-chord phrases separated by a 0.9 s phrase break (> ARPEGGIO_MAX_GAP_S):
  // Phrase 1: F3-Ab3-C4 (53, 56, 60), Phrase 2: C4-Eb4-G4 (60, 63, 67).
  const spec = [
    { time: 0.0, midi: 53, finger: 5 },
    { time: 0.3, midi: 56, finger: 3 },
    { time: 0.6, midi: 60, finger: 1 },
    { time: 1.5, midi: 60, finger: 5 },
    { time: 1.8, midi: 63, finger: 3 },
    { time: 2.1, midi: 67, finger: 1 },
  ];
  const chords = spec.map((s) => {
    const x = keyX(s.midi);
    const [zLo, zHi] = keyStrikeRange(s.midi);
    return {
      time: s.time,
      entries: [{ midi: s.midi, finger: s.finger }],
      wristX: x,
      wristZ: 4.5,
      reachX: [x - 1.8, x + 1.8],
      zRange: [zLo + 4.0, zHi + 4.0],
    };
  });

  const frames = detectArpeggioFrames(chords, -1);
  assert.equal(frames.length, 2, `expected 2 broken-chord frames, got ${frames.length}`);
  assert.equal(frames[0].start, 0);
  assert.equal(frames[0].end, 2);
  assert.equal(frames[1].start, 3);
  assert.equal(frames[1].end, 5);

  const stabilized = stabilizeArpeggioWrist(chords, frames);
  for (const [start, end, label] of [[0, 2, 'F-Ab-C'], [3, 5, 'C-Eb-G']]) {
    const rawXs = chords.slice(start, end + 1).map((c) => c.wristX);
    const stabXs = stabilized.slice(start, end + 1).map((s) => s.wristX);
    const rawJitter = Math.max(...rawXs) - Math.min(...rawXs);
    const stabJitter = Math.max(...stabXs) - Math.min(...stabXs);
    assert.ok(
      stabJitter < rawJitter * 0.75,
      `${label}: stabilized peak-to-peak wristX (${stabJitter.toFixed(3)}) < raw (${rawJitter.toFixed(3)})`,
    );
    for (let i = start; i <= end; i++) {
      const [xMin, xMax] = chords[i].reachX;
      assert.ok(
        stabilized[i].wristX >= xMin - 1e-9 && stabilized[i].wristX <= xMax + 1e-9,
        `${label}[${i}]: wristX ${stabilized[i].wristX.toFixed(3)} stays within reach [${xMin.toFixed(3)}, ${xMax.toFixed(3)}]`,
      );
    }
  }
});
