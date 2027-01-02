// Rig math tests. Run: node --test tests/handrig.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  JOINT_NAMES, CHAINS, REST_CURLS, SCALE, SPREAD_UNIT, MAX_ABDUCTION,
  MIN_TIP_GAP, MIN_SHAFT_GAP, IDLE_HOVER,
  WIDE_SPAN_KEYS, MAX_PALM_RELAX, palmArchRelaxation,
  ABDUCTION_FLATTEN_MAX, OUTER_SPLAY_MAX_RAD, abductionCurlFlattening,
  buildRig, applyCalibration, fingerTip, fingerTipInto, fingerSamples,
  placeFingers, solveContact, poseChain,
  segmentLengths, metacarpalSpacing, flexionAxis, keyContact,
  qMul, qFromAxisAngle,
} from '../src/handrig.js';
import { keyTopAtX } from '../src/layout.js';

const fixtureDir = path.join(import.meta.dirname, 'fixtures');
const load = (side) =>
  buildRig(JSON.parse(fs.readFileSync(path.join(fixtureDir, `hand-${side}.json`), 'utf8')));

const right = load('right');
const left = load('left');

const near = (a, b, tol, msg) =>
  assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} expected ${b} +/- ${tol}, got ${a}`);
const qDist = (a, b) =>
  Math.min(
    Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3]),
    Math.hypot(a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]),
  );

test('fixture carries the WebXR 25-joint skeleton', () => {
  for (const rig of [right, left]) {
    assert.equal(rig.joints.length, 25);
    for (const name of JOINT_NAMES) {
      assert.ok(rig.byName.has(name), `missing ${name}`);
      assert.ok(rig.worldPos.has(name), `no world position for ${name}`);
    }
    assert.equal(right.segments[3].length, 3, 'a finger has three phalanx segments');
    assert.equal(right.segments[1].length, 2, 'a thumb has two phalanges after the metacarpal');
  }
});

test('calibration maps the bind pose into scene axes', () => {
  for (const [label, rig] of [['right', right], ['left', left]]) {
    const f = applyCalibration(rig, rig.forward);
    const n = applyCalibration(rig, rig.normal);
    assert.ok(Math.abs(f[0]) < 1e-6 && Math.abs(f[1]) < 1e-6, `${label}: forward has no lateral lean`);
    near(f[2], -1, 1e-6, `${label}: forward points at -Z`);
    assert.ok(Math.abs(n[0]) < 1e-6, `${label}: palm normal has no lateral lean`);
    near(n[1], -1, 1e-6, `${label}: palm normal points down`);

    // The rotation must be proper, not a mirror.
    const det =
      rig.rotation[0] * (rig.rotation[4] * rig.rotation[8] - rig.rotation[5] * rig.rotation[7]) -
      rig.rotation[1] * (rig.rotation[3] * rig.rotation[8] - rig.rotation[5] * rig.rotation[6]) +
      rig.rotation[2] * (rig.rotation[3] * rig.rotation[7] - rig.rotation[4] * rig.rotation[6]);
    near(det, 1, 1e-6, `${label}: calibration determinant`);
  }
});

test('rig proportions match the measured reference hand', () => {
  const middle = segmentLengths(right, 3);
  near(middle[0], 46.9, 2.4, 'proximal phalanx mm');
  near(middle[1], 27.5, 1.4, 'intermediate phalanx mm');
  near(middle[2], 12.2, 0.7, 'distal phalanx mm');

  // The thumb is short, the pinky is shorter than the middle finger.
  const pinky = segmentLengths(right, 5);
  assert.ok(pinky[0] < middle[0], 'pinky proximal is shorter than the middle proximal');
});

test('a curl moves the fingertip toward the palm', () => {
  const flat = fingerTip(right, 3, [0, 0, 0]);
  const curled = fingerTip(right, 3, REST_CURLS[3]);

  const dropMm = (flat[1] - curled[1]) * 23.5;
  assert.ok(dropMm > 10, `tip drops toward the palm by ${dropMm.toFixed(1)} mm`);

  const toWrist = (p) => Math.hypot(p[0], p[1], p[2]);
  assert.ok(toWrist(curled) < toWrist(flat), 'curled finger is closer to the wrist');
});

test('a single note solves to the key surface', () => {
  const chord = [{ finger: 3, midi: 60 }];
  const { residuals, wrist, maxResidual } = solveContact(right, chord);

  assert.ok(Number.isFinite(maxResidual));
  assert.ok(maxResidual < 0.5, `single-note residual ${maxResidual.toFixed(3)} mm`);

  const target = keyContact(60);
  near(wrist[0], target[0], 0.5, 'wrist x tracks the key');
  assert.ok(wrist[1] > 1, `wrist sits above the keys (y=${wrist[1].toFixed(2)})`);
  assert.ok(residuals.every((r) => Number.isFinite(r)));
});

test('a triad reports bounded residuals and stays finite', () => {
  const chord = [
    { finger: 2, midi: 60 },
    { finger: 3, midi: 64 },
    { finger: 5, midi: 67 },
  ];
  const { residuals, abductions, wrist, maxResidual } = solveContact(right, chord);

  assert.equal(residuals.length, 3);
  assert.ok(residuals.every((r) => Number.isFinite(r) && r >= 0));
  assert.ok(maxResidual < 25, `triad residual ${maxResidual.toFixed(1)} mm`);
  for (const a of abductions) {
    assert.ok(Math.abs(a) <= MAX_ABDUCTION + 1e-9, 'abduction stays inside the limit');
  }
  assert.ok(wrist[1] > 1 && wrist[1] < 4, 'wrist height is plausible');
});

test('poseChain reproduces the accumulated rotation and the fingertip', () => {
  const curls = [0.4, 0.5, 0.2];
  const abduction = 0.12;
  const { bones, tip } = poseChain(right, 3, curls, abduction);

  assert.equal(bones.length, 5, 'metacarpal, three phalanx bones, and the tip');

  const axis = flexionAxis(right, 3);
  const abduct = qFromAxisAngle(right.normal, abduction);
  // The fan starts at the knuckle, so the metacarpal keeps its bind rotation.
  let rotation = [0, 0, 0, 1];
  let total = 0;

  bones.forEach((bone, i) => {
    near(Math.hypot(...bone.world), 1, 1e-9, `${bone.name} world quaternion length`);
    near(Math.hypot(...bone.localQuaternion), 1, 1e-9, `${bone.name} local quaternion length`);

    const expected = qMul(rotation, right.worldQuat.get(bone.name));
    assert.ok(qDist(bone.world, expected) < 1e-9, `${bone.name} world rotation matches`);

    // Joints in this asset hang off the armature, so local equals absolute.
    assert.ok(qDist(bone.localQuaternion, bone.world) < 1e-9, `${bone.name} local equals world`);

    // The bone at each joint carries the curl applied before it, so the last
    // bone (the tip leaf) repeats the distal rotation.
    if (i < curls.length) {
      total += curls[i];
      rotation = qMul(abduct, qFromAxisAngle(axis, total));
    }
  });

  // The chain's tip must agree with fingerTip, which solves the same pose.
  const wristModel = right.worldPos.get('wrist');
  const offset = [tip[0] - wristModel[0], tip[1] - wristModel[1], tip[2] - wristModel[2]];
  const calibrated = applyCalibration(right, offset).map((v) => v * SCALE);
  const direct = fingerTip(right, 3, curls, abduction);
  near(Math.hypot(...direct.map((v, i) => v - calibrated[i])), 0, 1e-9, 'tip agrees with fingerTip');
});

test('a fan turns at the knuckle and leaves the palm its width', () => {
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const knuckleOf = (finger) => right.worldPos.get(CHAINS[finger][1]);
  const palmWidth = (abduction) => dist(
    poseChain(right, 2, REST_CURLS[2], abduction).bones[1].position,
    poseChain(right, 5, REST_CURLS[5], abduction).bones[1].position,
  );
  const width = palmWidth(0);

  for (const finger of [2, 3, 4, 5]) {
    const lo = poseChain(right, finger, REST_CURLS[finger], -MAX_ABDUCTION);
    const hi = poseChain(right, finger, REST_CURLS[finger], MAX_ABDUCTION);

    for (const pose of [lo, hi]) {
      // The metacarpal bone and its head hold the bind pose.
      assert.ok(qDist(pose.bones[0].world, right.worldQuat.get(CHAINS[finger][0])) < 1e-12,
        `finger ${finger} metacarpal keeps its bind rotation`);
      assert.ok(dist(pose.bones[1].position, knuckleOf(finger)) < 1e-12,
        `finger ${finger} knuckle keeps its bind position`);
    }

    // The tip still fans: abduction must move the distal end sideways.
    assert.ok(dist(lo.tip, hi.tip) > 0.01,
      `finger ${finger} tip fans ${(dist(lo.tip, hi.tip) * 1000).toFixed(0)} mm`);
  }

  // Palm width across the knuckles does not follow the fan.
  for (const a of [-MAX_ABDUCTION, MAX_ABDUCTION]) {
    near(palmWidth(a), width, 1e-12, 'palm width across the knuckles');
  }

  // The thumb is the exception: its metacarpal swings from the base joint.
  const thumbLo = poseChain(right, 1, REST_CURLS[1], -MAX_ABDUCTION).bones[1].position;
  const thumbHi = poseChain(right, 1, REST_CURLS[1], MAX_ABDUCTION).bones[1].position;
  assert.ok(dist(thumbLo, thumbHi) > 0.01, 'the thumb metacarpal swings with abduction');
});

test('a posed hand keeps thumb-to-pinky order without crossing', () => {
  const chord = [
    { finger: 1, midi: 55 },
    { finger: 2, midi: 59 },
    { finger: 3, midi: 62 },
    { finger: 4, midi: 64 },
    { finger: 5, midi: 67 },
  ];
  const solved = solveContact(left, chord);
  const lateral = [1, 2, 3, 4, 5].map((finger) => solved.tips.find((_, i) => chord[i].finger === finger)[0]);
  for (let i = 1; i < lateral.length; i++) {
    assert.ok(Math.abs(lateral[i] - lateral[i - 1]) >= 0.5,
      `fingers ${i} and ${i + 1} keep at least half a key between their tips`);
  }
});

test('zero curls leave every bone at rest', () => {
  const { bones } = poseChain(right, 2, [0, 0, 0], 0);
  for (const bone of bones) {
    assert.ok(qDist(bone.world, right.worldQuat.get(bone.name)) < 1e-9, `${bone.name} keeps its bind rotation`);
    const restPos = right.worldPos.get(bone.name);
    near(
      Math.hypot(...bone.position.map((v, i) => v - restPos[i])),
      0,
      1e-9,
      `${bone.name} keeps its bind position`,
    );
  }
});

test('metacarpal spacing matches the spread unit', () => {
  const spacing = metacarpalSpacing(right);
  assert.equal(spacing.length, 3);
  for (const gap of spacing) {
    assert.ok(gap > 15 && gap < 24, `MCP gap ${gap} mm sits inside a hand's range`);
  }
  const mean = spacing.reduce((a, b) => a + b, 0) / spacing.length;
  near(mean, SPREAD_UNIT * 23.5, 2.0, 'mean gap matches SPREAD_UNIT');
  assert.ok(SCALE > 40 && SCALE < 45, 'metres to scene units');
});

test('flexion axes are perpendicular to their fingers', () => {
  for (const finger of [1, 2, 3, 4, 5]) {
    const axis = flexionAxis(right, finger);
    const chain = CHAINS[finger];
    const tip = right.worldPos.get(chain[chain.length - 1]);
    const base = right.worldPos.get(chain[0]);
    const dir = [tip[0] - base[0], tip[1] - base[1], tip[2] - base[2]];
    const dot = axis[0] * dir[0] + axis[1] * dir[1] + axis[2] * dir[2];
    assert.ok(Math.abs(dot) < 1e-6, `finger ${finger} axis is perpendicular (${dot})`);
    near(Math.hypot(...axis), 1, 1e-9, 'axis is a unit vector');
  }
});

test('the left hand solves as well as the right', () => {
  const { maxResidual } = solveContact(left, [{ finger: 3, midi: 60 }]);
  assert.ok(maxResidual < 0.5, `left-hand single note ${maxResidual.toFixed(3)} mm`);
});

test('no rig output is NaN', () => {
  const { residuals, abductions } = solveContact(left, [
    { finger: 1, midi: 55 },
    { finger: 5, midi: 72 },
  ]);
  for (const value of [...residuals, ...abductions]) {
    assert.ok(Number.isFinite(value), `finite value expected, got ${value}`);
  }
  const { bones } = poseChain(right, 1, REST_CURLS[1], 0.1);
  for (const bone of bones) {
    assert.ok([...bone.world, ...bone.position].every(Number.isFinite), `${bone.name} is finite`);
  }
});

test('a pose built from the solve lands on the solved tips', () => {
  const chord = [
    { finger: 2, midi: 64 },
    { finger: 3, midi: 67 },
  ];
  const solved = solveContact(right, chord);
  const wristModel = right.worldPos.get('wrist');

  chord.forEach((note, i) => {
    // The solve trims each finger's curl, so pose from the curls it returns.
    const { tip } = poseChain(right, note.finger, solved.curls[note.finger], solved.abductions[i]);
    const offset = applyCalibration(right, [
      tip[0] - wristModel[0],
      tip[1] - wristModel[1],
      tip[2] - wristModel[2],
    ]).map((v) => v * SCALE);
    const expected = solved.tips[i];
    const actual = [solved.wrist[0] + offset[0], solved.wrist[1] + offset[1], solved.wrist[2] + offset[2]];
    const gapMm = Math.hypot(actual[0] - expected[0], actual[1] - expected[1], actual[2] - expected[2]) * 23.5;
    assert.ok(gapMm < 0.05, `finger ${note.finger} pose matches the solve (${gapMm.toFixed(3)} mm)`);
  });
});

test('Phase 4: palmArchRelaxation stays 0 on <= octave spans and ramps smoothly up to 0.14 rad', () => {
  assert.equal(WIDE_SPAN_KEYS, 8);
  assert.equal(MAX_PALM_RELAX, 0.14);
  for (const span of [-1, 0, 1, 5, 8, Number.NaN]) {
    assert.equal(palmArchRelaxation(span), 0, `span ${span} must not relax palm`);
  }
  const r9 = palmArchRelaxation(9);
  const r10 = palmArchRelaxation(10);
  const r12 = palmArchRelaxation(12);
  assert.ok(r9 > 0 && r9 < MAX_PALM_RELAX, `9th relaxation ${r9.toFixed(4)} rad sits strictly inside (0, 0.14)`);
  assert.equal(r10, MAX_PALM_RELAX, '10th reaches bounded MAX_PALM_RELAX');
  assert.equal(r12, MAX_PALM_RELAX, 'spans past 10th stay clamped at MAX_PALM_RELAX');
});

test('Phase 4: wide-span 9th/10th chords reduce residual while <= octave chords keep zero palm-width change', () => {
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const basePalmWidth = dist(
    poseChain(right, 2, REST_CURLS[2], 0, 0).bones[1].position,
    poseChain(right, 5, REST_CURLS[5], 0, 0).bones[1].position,
  );

  // Octave (8 white keys inclusive): zero palm relaxation, zero palm-width distortion.
  const octave = solveContact(right, [{ finger: 1, midi: 60 }, { finger: 5, midi: 72 }]);
  assert.equal(octave.palmRelax, 0, 'octave must not trigger wide-span palm relaxation');
  const octavePalmWidth = dist(
    poseChain(right, 2, REST_CURLS[2], octave.spread[2], octave.palmRelax).bones[1].position,
    poseChain(right, 5, octave.curls[5], octave.spread[5], octave.palmRelax).bones[1].position,
  );
  near(octavePalmWidth, basePalmWidth, 1e-12, 'octave palm width is unchanged');

  // 9th and 10th across both hands: bounded palm relaxation reduces residual vs unrelaxed tips.
  const wideCases = [
    ['RH 9th', right, [{ finger: 1, midi: 60 }, { finger: 5, midi: 74 }]],
    ['RH 10th', right, [{ finger: 1, midi: 60 }, { finger: 5, midi: 76 }]],
    ['LH 9th', left, [{ finger: 5, midi: 48 }, { finger: 1, midi: 62 }]],
    ['LH 10th', left, [{ finger: 5, midi: 48 }, { finger: 1, midi: 64 }]],
  ];
  const tipBuf = new Float32Array(3);
  for (const [label, rig, chord] of wideCases) {
    const solved = solveContact(rig, chord);
    assert.ok(solved.palmRelax > 0 && solved.palmRelax <= MAX_PALM_RELAX,
      `${label}: palmRelax ${solved.palmRelax} must stay in (0, ${MAX_PALM_RELAX}]`);

    // Compare against unrelaxed span at full +/-MAX_ABDUCTION.
    const unrelaxedSpan = Math.abs(
      fingerTip(rig, 5, solved.curls[5], -rig.thumbSign * MAX_ABDUCTION, solved.roll, 0)[0]
      - fingerTip(rig, 1, solved.curls[1], rig.thumbSign * MAX_ABDUCTION, solved.roll, 0)[0],
    );
    const relaxedSpan = Math.abs(
      fingerTip(rig, 5, solved.curls[5], -rig.thumbSign * MAX_ABDUCTION, solved.roll, solved.palmRelax)[0]
      - fingerTip(rig, 1, solved.curls[1], rig.thumbSign * MAX_ABDUCTION, solved.roll, solved.palmRelax)[0],
    );
    assert.ok(relaxedSpan > unrelaxedSpan + 0.25,
      `${label}: relaxed span (${relaxedSpan.toFixed(2)} u) gains reach over unrelaxed (${unrelaxedSpan.toFixed(2)} u)`);

    // Verify poseChain and fingerTipInto match solveContact tips with palmRelax.
    const wristModel = rig.worldPos.get('wrist');
    chord.forEach((note, i) => {
      const { tip } = poseChain(rig, note.finger, solved.curls[note.finger], solved.abductions[i], solved.palmRelax);
      const cal = applyCalibration(rig, [
        tip[0] - wristModel[0], tip[1] - wristModel[1], tip[2] - wristModel[2],
      ]).map((v) => v * SCALE);
      const direct = fingerTipInto(
        rig, note.finger, solved.curls[note.finger], solved.abductions[i], 0, tipBuf, solved.palmRelax,
      );
      const errMm = Math.hypot(direct[0] - cal[0], direct[1] - cal[1], direct[2] - cal[2]) * 23.5;
      assert.ok(errMm < 0.05, `${label} finger ${note.finger} poseChain/fingerTipInto parity (${errMm.toFixed(4)} mm)`);
    });
  }
});


test('Issue #204 Phase 3: abductionCurlFlattening scales PIP/DIP smoothly without hyperextension and reuses out', () => {
  const out2 = new Float32Array(2);
  const out3 = new Float32Array(3);

  for (const finger of [1, 2, 3, 4, 5]) {
    const curls = REST_CURLS[finger];
    const out = curls.length === 2 ? out2 : out3;

    // Neutral abduction returns exact input values and reuses caller-owned `out`.
    const ret0 = abductionCurlFlattening(finger, 0, curls, out);
    assert.strictEqual(ret0, out, `finger ${finger} reuses caller-owned out buffer`);
    for (let i = 0; i < curls.length; i++) {
      near(out[i], curls[i], 1e-6, `finger ${finger} neutral joint ${i}`);
    }

    // Smooth monotonic flattening from 0 -> mid -> MAX_ABDUCTION.
    const mid = abductionCurlFlattening(finger, MAX_ABDUCTION * 0.5, curls);
    const full = abductionCurlFlattening(finger, MAX_ABDUCTION, curls);
    const negFull = abductionCurlFlattening(finger, -MAX_ABDUCTION, curls);
    const over = abductionCurlFlattening(finger, MAX_ABDUCTION * 2, curls);

    near(full[0], curls[0], 1e-6, `finger ${finger} MCP stays unchanged`);
    for (let i = 1; i < curls.length; i++) {
      assert.ok(full[i] < mid[i] && mid[i] < curls[i],
        `finger ${finger} joint ${i} flattens monotonically (${curls[i]} -> ${mid[i]} -> ${full[i]})`);
      near(full[i], negFull[i], 1e-6, `finger ${finger} joint ${i} is symmetric in +/-abduction`);
      near(full[i], over[i], 1e-6, `finger ${finger} joint ${i} clamps beyond MAX_ABDUCTION`);
      assert.ok(full[i] >= 0, `finger ${finger} joint ${i} never hyperextends (${full[i]})`);
    }

    // Fingers 1, 2, and 5 flatten PIP/DIP (or thumb IP) by 18-28% at MAX_ABDUCTION.
    if (finger === 1 || finger === 2 || finger === 5) {
      const frac = 1 - full[1] / curls[1];
      assert.ok(frac >= 0.18 && frac <= 0.28,
        `finger ${finger} flattening fraction ${frac.toFixed(3)} sits inside [0.18, 0.28]`);
      near(frac, ABDUCTION_FLATTEN_MAX[finger], 1e-6, `finger ${finger} matches ABDUCTION_FLATTEN_MAX`);
    }

    // Zero or negative curl inputs never hyperextend below 0.
    const negIn = curls.map(() => -0.2);
    abductionCurlFlattening(finger, MAX_ABDUCTION, negIn, out);
    for (let i = 1; i < curls.length; i++) {
      assert.ok(out[i] >= 0, `finger ${finger} joint ${i} clamped >= 0 on negative input`);
    }
  }
});

test('Issue #204 Phase 3: solveContact integrates abductionCurlFlattening without contact residual regression', () => {
  const cases = [
    ['RH single C4', right, [{ finger: 3, midi: 60 }], 0.5],
    ['RH octave C4-C5', right, [{ finger: 1, midi: 60 }, { finger: 5, midi: 72 }], 5.0],
    ['RH 9th C4-D5', right, [{ finger: 1, midi: 60 }, { finger: 5, midi: 74 }], 11.0],
    ['RH 10th C4-E5', right, [{ finger: 1, midi: 60 }, { finger: 5, midi: 76 }], 21.0],
    ['LH octave C3-C4', left, [{ finger: 5, midi: 48 }, { finger: 1, midi: 60 }], 8.5],
    ['LH 9th C3-D4', left, [{ finger: 5, midi: 48 }, { finger: 1, midi: 62 }], 12.0],
  ];
  for (const [label, rig, chord, maxMm] of cases) {
    const solved = solveContact(rig, chord);
    assert.ok(solved.maxResidual <= maxMm,
      `${label}: maxResidual ${solved.maxResidual.toFixed(2)} mm exceeds ${maxMm} mm`);

    // Every solved phalanx joint stays non-negative (no hyperextension) and poseChain matches tip.
    const wristModel = rig.worldPos.get('wrist');
    chord.forEach((note, i) => {
      const c = solved.curls[note.finger];
      for (let j = 0; j < c.length; j++) {
        assert.ok(c[j] >= 0, `${label} finger ${note.finger} joint ${j} >= 0 (${c[j]})`);
      }
      const { tip } = poseChain(rig, note.finger, c, solved.abductions[i], solved.palmRelax);
      const offset = applyCalibration(rig, [
        tip[0] - wristModel[0], tip[1] - wristModel[1], tip[2] - wristModel[2],
      ]).map((v) => v * SCALE);
      const expected = solved.tips[i];
      // Verify parity when roll === 0 (solved.tips includes roll when roll > 0).
      if (solved.roll === 0) {
        const gapMm = Math.hypot(
          solved.wrist[0] + offset[0] - expected[0],
          solved.wrist[1] + offset[1] - expected[1],
          solved.wrist[2] + offset[2] - expected[2],
        ) * 23.5;
        assert.ok(gapMm < 0.05, `${label} finger ${note.finger} poseChain parity (${gapMm.toFixed(3)} mm)`);
      }
    });
  }
});

test('Issue #204 Phase 3: REST_CURLS cascade is differentiated and idle fingers keep >= IDLE_HOVER across all spans', () => {
  // Fingers 2-5 form an anatomical cascade rather than identical triplets.
  const sum = (a) => a.reduce((s, v) => s + v, 0);
  assert.ok(sum(REST_CURLS[2]) < sum(REST_CURLS[3]), 'index is more open than middle');
  assert.ok(sum(REST_CURLS[3]) < sum(REST_CURLS[4]), 'ring deepens the progressive arch past middle');
  assert.ok(sum(REST_CURLS[5]) < sum(REST_CURLS[2]), 'pinky is softer and more relaxed');
  for (const f of [1, 2, 3, 4, 5]) {
    for (const v of REST_CURLS[f]) {
      assert.ok(v >= 0 && v <= 1.2, `REST_CURLS[${f}] joint ${v} stays within anatomical limits`);
    }
  }

  // Outer-finger sympathetic splay stays <= OUTER_SPLAY_MAX_RAD and preserves tip/shaft gaps.
  assert.ok(OUTER_SPLAY_MAX_RAD <= 0.08 + 1e-12);
  const wideItems = [{ finger: 1, midi: 60, curls: REST_CURLS[1] }, { finger: 4, midi: 71, curls: REST_CURLS[4] }];
  const spread = placeFingers(right, wideItems, 0, keyContact(65)[0], 0);
  for (let f = 1; f <= 5; f++) {
    assert.ok(Math.abs(spread.abduction[f]) <= MAX_ABDUCTION + 1e-9, `finger ${f} stays in abduction bounds`);
  }
  for (let f = 1; f < 5; f++) {
    assert.ok(spread.lateral[f + 1] - spread.lateral[f] >= MIN_TIP_GAP - 0.05,
      `fingers ${f}-${f + 1} keep tip gap (${(spread.lateral[f + 1] - spread.lateral[f]).toFixed(3)})`);
    const pa = fingerSamples(right, f, REST_CURLS[f], spread.abduction[f], 0, 0);
    const pb = fingerSamples(right, f + 1, REST_CURLS[f + 1], spread.abduction[f + 1], 0, 0);
    let minD = Infinity;
    for (const p of pa) for (const q of pb) {
      const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
      if (d < minD) minD = d;
    }
    if (f === 4) {
      assert.ok(minD >= MIN_SHAFT_GAP - 1e-3, `outer splayed fingers 4-5 keep MIN_SHAFT_GAP (${minD.toFixed(3)})`);
    } else {
      assert.ok(minD > 0.45, `fingers ${f}-${f + 1} keep positive shaft clearance (${minD.toFixed(3)})`);
    }
  }

  // Idle fingers keep >= IDLE_HOVER above both white and black keys across all spans.
  const spanCases = [
    ['RH single white', right, [{ finger: 3, midi: 60 }]],
    ['RH single black', right, [{ finger: 3, midi: 66 }]],
    ['RH white triad', right, [{ finger: 1, midi: 60 }, { finger: 3, midi: 64 }, { finger: 5, midi: 67 }]],
    ['RH black triad', right, [{ finger: 2, midi: 66 }, { finger: 3, midi: 70 }, { finger: 5, midi: 73 }]],
    ['RH octave', right, [{ finger: 1, midi: 60 }, { finger: 5, midi: 72 }]],
    ['RH 9th', right, [{ finger: 1, midi: 60 }, { finger: 5, midi: 74 }]],
    ['RH 10th', right, [{ finger: 1, midi: 60 }, { finger: 5, midi: 76 }]],
    ['LH octave', left, [{ finger: 5, midi: 48 }, { finger: 1, midi: 60 }]],
    ['LH 9th', left, [{ finger: 5, midi: 48 }, { finger: 1, midi: 62 }]],
    ['LH 10th', left, [{ finger: 5, midi: 48 }, { finger: 1, midi: 64 }]],
  ];
  for (const [label, rig, chord] of spanCases) {
    const solved = solveContact(rig, chord);
    for (const f of [1, 2, 3, 4, 5]) {
      if (chord.some((n) => n.finger === f)) continue;
      const tip = fingerTip(rig, f, solved.idleCurls[f], solved.spread[f], solved.roll, solved.palmRelax);
      const wx = solved.wrist[0] + tip[0];
      const wy = solved.wrist[1] + tip[1];
      const wz = solved.wrist[2] + tip[2];
      const clear = wy - keyTopAtX(wx, wz);
      assert.ok(clear >= IDLE_HOVER - 1e-3,
        `${label} idle finger ${f} clearance ${clear.toFixed(4)} < IDLE_HOVER (${IDLE_HOVER})`);
    }
  }
});

test('Issue #204 Phase 3 Gate 1 (Blocker 1): RH 64/f2 + 70/f4 recomputes feasible wrist height with flattened curls', () => {
  const solved = solveContact(right, [{ finger: 2, midi: 64 }, { finger: 4, midi: 70 }]);
  assert.ok(
    solved.maxResidual <= 0.2,
    `expected maxResidual <= 0.2 mm (base 0.167 mm), got ${solved.maxResidual.toFixed(4)} mm`,
  );
  for (const f of [2, 4]) {
    for (const c of solved.curls[f]) {
      assert.ok(c >= 0, `finger ${f} curl ${c} stays non-negative`);
    }
  }
});

test('Issue #204 Phase 3 Gate 1 (Blocker 2): LH 60/f5 + 68/f2 keeps idle thumb >= IDLE_HOVER without contact regression', () => {
  const solved = solveContact(left, [{ finger: 5, midi: 60 }, { finger: 2, midi: 68 }]);
  const tip = fingerTip(left, 1, solved.idleCurls[1], solved.spread[1], solved.roll, solved.palmRelax);
  const wx = solved.wrist[0] + tip[0];
  const wy = solved.wrist[1] + tip[1];
  const wz = solved.wrist[2] + tip[2];
  const clear = wy - keyTopAtX(wx, wz);
  assert.ok(
    clear >= IDLE_HOVER - 1e-4,
    `expected idle thumb clearance >= ${IDLE_HOVER}, got ${clear.toFixed(5)}`,
  );
  assert.ok(
    solved.maxResidual <= 5.22,
    `expected maxResidual <= 5.22 mm (base 5.22 mm), got ${solved.maxResidual.toFixed(4)} mm`,
  );
});

test('Issue #204 Phase 3 Gate 1 (Blocker 4): RH 65/f2 + 73/f5 enforces MIN_TIP_GAP and MIN_SHAFT_GAP after final idle curls', () => {
  const solved = solveContact(right, [{ finger: 2, midi: 65 }, { finger: 5, midi: 73 }]);
  const curlsOf = (f) => solved.curls[f] || solved.idleCurls[f];
  const t3 = fingerTip(right, 3, curlsOf(3), solved.spread[3], solved.roll, solved.palmRelax);
  const t4 = fingerTip(right, 4, curlsOf(4), solved.spread[4], solved.roll, solved.palmRelax);
  const latGap34 = (-right.thumbSign) * (t4[0] - t3[0]);
  assert.ok(
    latGap34 >= MIN_TIP_GAP - 1e-4,
    `expected fingers 3-4 tip gap >= ${MIN_TIP_GAP}, got ${latGap34.toFixed(4)}`,
  );
  const p3 = fingerSamples(right, 3, curlsOf(3), solved.spread[3], solved.roll, solved.palmRelax);
  const p4 = fingerSamples(right, 4, curlsOf(4), solved.spread[4], solved.roll, solved.palmRelax);
  let shaftGap34 = Infinity;
  for (const a of p3) {
    for (const b of p4) {
      const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      if (d < shaftGap34) shaftGap34 = d;
    }
  }
  assert.ok(
    shaftGap34 >= MIN_SHAFT_GAP - 1e-4,
    `expected fingers 3-4 shaft gap >= ${MIN_SHAFT_GAP}, got ${shaftGap34.toFixed(4)}`,
  );
});

test('Issue #204 Phase 3 Gate 1 (Blocker 5): placeFingers and solveContact reuse scratch buffers deterministically', () => {
  const items = [{ finger: 2, midi: 65, curls: REST_CURLS[2] }, { finger: 5, midi: 73, curls: REST_CURLS[5] }];
  const a = placeFingers(right, items, 0, keyContact(69)[0], 0);
  const b = placeFingers(right, items, 0, keyContact(69)[0], 0);
  for (let f = 1; f <= 5; f++) {
    assert.equal(a.abduction[f], b.abduction[f], `deterministic abduction for finger ${f}`);
  }
  const sA = solveContact(left, [{ finger: 5, midi: 60 }, { finger: 2, midi: 68 }]);
  const sB = solveContact(left, [{ finger: 5, midi: 60 }, { finger: 2, midi: 68 }]);
  assert.deepEqual(sA.wrist, sB.wrist, 'deterministic wrist across repeated solveContact calls');
  assert.deepEqual(sA.spread, sB.spread, 'deterministic spread across repeated solveContact calls');
});
