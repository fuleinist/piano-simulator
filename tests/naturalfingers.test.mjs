// Phase 1 natural finger movement tests: phalanx phase lag & RiggedHand sympathetic coupling.
// Run: node --test tests/naturalfingers.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import MidiPkg from '@tonejs/midi';
const { Midi } = MidiPkg;

import { phalanxStrikeWeights, fingerTouchProfile } from '../src/motion.js';
import { assignFingering } from '../src/fingering.js';
import {
  SYMPATHETIC_MIN_CLEARANCE,
  MAX_WRIST_YAW,
  CHORD_YAW_MAX_RAD,
  shoulderWristYaw,
  chordGeometryWristYaw,
  rotateWristOffset,
  wristRotationCompensation,
} from '../src/handpolicy.js';
import { CHAINS, REST_CURLS, fingerTip, fingerTipInto, reachRange } from '../src/handrig.js';
import { keyX, keyTopAtX } from '../src/layout.js';
import { RiggedHand } from '../src/hands.js';

function buildFixtureGltf(file) {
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
}

function loadBundledNotes(relPath) {
  const buf = fs.readFileSync(new URL(relPath, import.meta.url));
  const midi = new Midi(buf);
  const raw = [];
  midi.tracks.forEach((tr, trackIndex) => {
    for (const n of tr.notes) {
      raw.push({
        midi: n.midi,
        time: n.time,
        duration: n.duration,
        end: n.time + n.duration,
        velocity: n.velocity,
        track: trackIndex,
      });
    }
  });
  raw.sort((a, b) => a.time - b.time || a.midi - b.midi);
  return { notes: assignFingering(raw), duration: midi.duration };
}

test('Phase 1: phalanxStrikeWeights leads with MCP on attack, peels MCP first on release, and rebounds on 75 ms repeats', () => {
  const w = new Float32Array(3);
  const meta = { preLift: 0, baseWeight: 0 };

  // Exact impact at noteTime: all three phalanges hit 1.0 simultaneously.
  const ret = phalanxStrikeWeights(1.0, 1.15, Infinity, 1.0, false, w, meta);
  assert.strictEqual(ret, w, 'reuses caller-owned scratch array');
  assert.equal(w[0], 1);
  assert.equal(w[1], 1);
  assert.equal(w[2], 1);
  assert.equal(meta.preLift, 0);

  // Mid-downstroke: MCP leads PIP which leads DIP into the keybed.
  phalanxStrikeWeights(1.0, 1.15, Infinity, 1.0 - 0.016, false, w, meta);
  assert.ok(w[0] > w[1] && w[1] > w[2],
    `MCP leads downstroke: MCP(${w[0].toFixed(3)}) > PIP(${w[1].toFixed(3)}) > DIP(${w[2].toFixed(3)})`);

  // Release peel-off: MCP lifts ahead of PIP and DIP.
  // holdEnd = 1.15 - 0.012 = 1.138; sample 12 ms into release.
  phalanxStrikeWeights(1.0, 1.15, Infinity, 1.150, false, w, meta);
  assert.ok(w[0] < w[1] && w[1] < w[2],
    `MCP peels off first on release: MCP(${w[0].toFixed(3)}) < PIP(${w[1].toFixed(3)}) < DIP(${w[2].toFixed(3)})`);

  // Rapid 75 ms repeat: all three phalanges fully rebound to 0 before next strike.
  let minSum = Infinity;
  for (let i = 1; i < 20; i++) {
    const t = 1.0 + (0.075 * i) / 20;
    phalanxStrikeWeights(1.0, 1.12, 1.075, t, false, w, meta);
    const s = w[0] + w[1] + w[2];
    if (s < minSum) minSum = s;
  }
  assert.equal(minSum, 0, `all 3 phalanges rebound to 0 on 75 ms repeat (minSum=${minSum})`);
});

test('Phase 1: RiggedHand applies sympathetic idle-finger curl with strict positive keyTopAtX clearance', () => {
  const rh = new RiggedHand('R', buildFixtureGltf('./fixtures/hand-right.json'));
  rh.load([
    { midi: 64, time: 0.5, duration: 0.35, end: 0.85, velocity: 0.9, hand: 'R', finger: 3 },
  ], 'R');
  rh.seek(0.5);
  rh.update(0.5, 0);

  // Idle ring finger (4) sympathetically flexes slightly above its pure rest MCP curl.
  const chord = rh.chords[0];
  const rest4 = (chord.idleCurls && chord.idleCurls[4]) || REST_CURLS[4];
  assert.ok(rh.curls[4][0] > rest4[0] + 0.01,
    `idle ring finger flexes sympathetically (${rh.curls[4][0].toFixed(4)} > rest ${rest4[0].toFixed(4)})`);

  // Struck middle finger (3) still lands squarely on E4 (midi 64).
  const tipWorld = new THREE.Vector3();
  const tip3 = CHAINS[3][CHAINS[3].length - 1];
  rh.bones[tip3].getWorldPosition(tipWorld);
  assert.ok(Math.abs(tipWorld.x - keyX(64)) < 0.15,
    `struck finger 3 stays aligned on E4 (|dx|=${Math.abs(tipWorld.x - keyX(64)).toFixed(3)})`);

  // Idle ring finger (4) stays strictly above keyTopAtX with a positive clearance margin.
  const tip4 = CHAINS[4][CHAINS[4].length - 1];
  rh.bones[tip4].getWorldPosition(tipWorld);
  const surfaceY = keyTopAtX(tipWorld.x, tipWorld.z);
  assert.ok(tipWorld.y > surfaceY + SYMPATHETIC_MIN_CLEARANCE - 1e-4,
    `idle ring finger stays strictly above keyTopAtX (y=${tipWorld.y.toFixed(4)}, surface=${surfaceY.toFixed(4)}, minClear=${SYMPATHETIC_MIN_CLEARANCE})`);
});

test('Phase 1: 60 fps bundled corpus replay keeps all sympathetically coupled idle tips above keyTopAtX', () => {
  const pieces = [
    '../public/midi/elise.mid',
    '../public/midi/mz_331_3.mid',
    '../public/midi/mond_1.mid',
  ];
  const dt = 1 / 60;
  const tipWorld = new THREE.Vector3();

  for (const relPath of pieces) {
    const { notes, duration } = loadBundledNotes(relPath);
    const rh = new RiggedHand('R', buildFixtureGltf('./fixtures/hand-right.json'));
    const lh = new RiggedHand('L', buildFixtureGltf('./fixtures/hand-left.json'));
    rh.load(notes, 'R');
    lh.load(notes, 'L');
    rh.seek(0);
    lh.seek(0);

    let coupledIdleFrames = 0;
    let violations = 0;
    let worstMargin = Infinity;
    const replayEnd = Math.min(duration, 60);

    for (let t = 0; t <= replayEnd; t += dt) {
      for (const h of [rh, lh]) {
        h.update(t, dt);
        h.root.updateMatrixWorld(true);
        for (let fIdx = 0; fIdx < 5; fIdx++) {
          if (h._fingerMode[fIdx] !== 0 || !(h._sympApplied[fIdx] > 0)) continue;
          coupledIdleFrames++;
          const f = fIdx + 1;
          const tipName = CHAINS[f][CHAINS[f].length - 1];
          h.bones[tipName].getWorldPosition(tipWorld);
          const surfaceY = keyTopAtX(tipWorld.x, tipWorld.z);
          const margin = tipWorld.y - surfaceY;
          if (margin < worstMargin) worstMargin = margin;
          if (margin < SYMPATHETIC_MIN_CLEARANCE - 1e-3) {
            violations++;
          }
        }
      }
    }

    assert.ok(coupledIdleFrames > 100,
      `${relPath}: expected active sympathetic coupling frames, got ${coupledIdleFrames}`);
    assert.equal(violations, 0,
      `${relPath}: expected 0 sympathetically coupled idle frames below keyTopAtX + ${SYMPATHETIC_MIN_CLEARANCE}, got ${violations} (worstMargin=${worstMargin.toFixed(4)})`);
  }
});

test('Phase 1: fingerTipInto matches fingerTip across REST_CURLS and randomized poses with scratch buffer reuse', () => {
  const rh = new RiggedHand('R', buildFixtureGltf('./fixtures/hand-right.json'));
  const lh = new RiggedHand('L', buildFixtureGltf('./fixtures/hand-left.json'));
  const buf = new Float32Array(3);

  // Deterministic LCG so test runs are reproducible.
  let seed = 0x12345678;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  for (const hand of [rh, lh]) {
    for (const finger of [1, 2, 3, 4, 5]) {
      const base = REST_CURLS[finger];
      for (const [abd, roll] of [[0, 0], [0.18, 0], [-0.14, 0.22]]) {
        const expected = fingerTip(hand.rig, finger, base, abd, roll);
        const ret = fingerTipInto(hand.rig, finger, base, abd, roll, buf);
        assert.strictEqual(ret, buf, 'reuses caller-owned scratch buffer');
        for (let k = 0; k < 3; k++) {
          assert.ok(Math.abs(buf[k] - expected[k]) < 1e-6,
            `${hand.rig.name} finger ${finger} abd=${abd} roll=${roll} axis ${k}: ${buf[k]} vs ${expected[k]}`);
        }
      }
      for (let sample = 0; sample < 20; sample++) {
        const curls = base.map(() => -0.15 + rand() * 1.45);
        const abd = -0.55 + rand() * 1.1;
        const roll = -0.5 + rand() * 1.0;
        const expected = fingerTip(hand.rig, finger, curls, abd, roll);
        const ret = fingerTipInto(hand.rig, finger, curls, abd, roll, buf);
        assert.strictEqual(ret, buf, 'reuses caller-owned scratch buffer');
        for (let k = 0; k < 3; k++) {
          assert.ok(Math.abs(buf[k] - expected[k]) < 1e-6,
            `${hand.rig.name} finger ${finger} sample ${sample} axis ${k}: ${buf[k]} vs ${expected[k]}`);
        }
      }
    }
  }
});

test('Phase 2: RiggedHand C-major scale run triggers thumb-under prep arch and lands accurately on F4', () => {
  const rh = new RiggedHand('R', buildFixtureGltf('./fixtures/hand-right.json'));
  const scale = [
    { midi: 60, time: 0.0, duration: 0.14, end: 0.14, velocity: 0.85, hand: 'R', finger: 1 },
    { midi: 62, time: 0.15, duration: 0.14, end: 0.29, velocity: 0.85, hand: 'R', finger: 2 },
    { midi: 64, time: 0.30, duration: 0.14, end: 0.44, velocity: 0.85, hand: 'R', finger: 3 },
    { midi: 65, time: 0.45, duration: 0.18, end: 0.63, velocity: 0.85, hand: 'R', finger: 1 },
    { midi: 67, time: 0.65, duration: 0.18, end: 0.83, velocity: 0.85, hand: 'R', finger: 2 },
  ];
  rh.load(scale, 'R');

  // Chord 2 (E4, finger 3) -> chord 3 (F4, finger 1) must be tagged thumb-under.
  assert.equal(rh.chords[2].crossingPrep?.kind, 'thumb-under');
  assert.ok(Number.isFinite(rh.chords[1].nextFingerSpread[1]));

  // Mid-crossing (between 0.30 and 0.45): wrist arch clearance and thumb tuck are active.
  rh.seek(0.30);
  rh.update(0.375, 1 / 60);
  assert.ok(rh._crossingArchY > 0.25, `expected thumb-under wrist arch clearance > 0.25, got ${rh._crossingArchY}`);
  assert.ok(rh._crossingThumbTuck > 0.1, `expected early thumb-under tuck > 0.1, got ${rh._crossingThumbTuck}`);

  // At F4 onset (0.45): crossing offsets return to 0 and thumb lands squarely on F4.
  rh.update(0.45, 1 / 60);
  assert.equal(rh._crossingArchY, 0);
  assert.equal(rh._crossingThumbTuck, 0);
  rh.root.updateMatrixWorld(true);
  const tipWorld = new THREE.Vector3();
  const thumbTip = CHAINS[1][CHAINS[1].length - 1];
  rh.bones[thumbTip].getWorldPosition(tipWorld);
  assert.ok(Math.abs(tipWorld.x - keyX(65)) < 0.25,
    `thumb lands accurately on F4 after crossing (|dx|=${Math.abs(tipWorld.x - keyX(65)).toFixed(3)})`);
});

test('Phase 3: phalanxStrikeWeights applies articulation touch profiles and still rebounds on 75 ms repeats', () => {
  const w = new Float32Array(3);
  const metaLegato = { preLift: 0, baseWeight: 0 };
  const metaForte = { preLift: 0, baseWeight: 0 };
  const legatoProfile = fingerTouchProfile(0.28, 0.65, 0.55);
  const forteProfile = fingerTouchProfile(0.95, 0.40, 0.55);
  const staccatoProfile = fingerTouchProfile(0.65, 0.05, 0.25);

  // Sample mid-prelift window (~40 ms before onset): soft legato pre-lift is visibly lower than forte.
  phalanxStrikeWeights(1.0, 1.65, 1.55, 1.0 - 0.042, false, w, metaLegato, legatoProfile);
  phalanxStrikeWeights(1.0, 1.40, 1.55, 1.0 - 0.042, false, w, metaForte, forteProfile);
  assert.ok(metaLegato.preLift > 0 && metaForte.preLift > metaLegato.preLift * 1.5,
    `soft legato preLift (${metaLegato.preLift.toFixed(3)}) < forte preLift (${metaForte.preLift.toFixed(3)})`);

  // Staccato releases faster than soft legato after holdEnd.
  const wStac = new Float32Array(3);
  const wLeg = new Float32Array(3);
  phalanxStrikeWeights(1.0, 1.15, Infinity, 1.158, false, wStac, metaForte, staccatoProfile);
  phalanxStrikeWeights(1.0, 1.15, Infinity, 1.158, false, wLeg, metaLegato, legatoProfile);
  assert.ok(wStac[1] < wLeg[1],
    `staccato releases faster than soft legato (wStac=${wStac[1].toFixed(3)} < wLeg=${wLeg[1].toFixed(3)})`);

  // Rapid 75 ms repeat with legato/staccato profiles still rebounds cleanly to 0.
  for (const prof of [legatoProfile, staccatoProfile, forteProfile]) {
    let minSum = Infinity;
    for (let i = 1; i < 20; i++) {
      const t = 1.0 + (0.075 * i) / 20;
      phalanxStrikeWeights(1.0, 1.12, 1.075, t, false, w, metaForte, prof);
      const s = w[0] + w[1] + w[2];
      if (s < minSum) minSum = s;
    }
    assert.equal(minSum, 0, `rapid 75 ms repeat rebounds to 0 under profile (minSum=${minSum})`);
  }
});

test('Issue #204 Phase 1: RiggedHand combines shoulder + chord-geometry yaw with < 1e-4 compensation error', () => {
  const lh = new RiggedHand('L', buildFixtureGltf('./fixtures/hand-left.json'));
  const rh = new RiggedHand('R', buildFixtureGltf('./fixtures/hand-right.json'));

  // Neutral single note: chord-geometry yaw adds 0.
  lh.load([{ time: 0.0, duration: 0.4, end: 0.4, midi: 60, velocity: 0.7, hand: 'L', finger: 1 }], 'L');
  const singleChord = lh.chords[0];
  assert.equal(chordGeometryWristYaw(singleChord.entries, -1), 0);

  // Mirror chords across D4 (62): LH F3-Ab3-C4 vs RH E4-G#4-B4.
  const lhNotes = [
    { time: 0.0, duration: 0.5, end: 0.5, midi: 53, velocity: 0.75, hand: 'L', finger: 5 },
    { time: 0.0, duration: 0.5, end: 0.5, midi: 56, velocity: 0.75, hand: 'L', finger: 3 },
    { time: 0.0, duration: 0.5, end: 0.5, midi: 60, velocity: 0.75, hand: 'L', finger: 1 },
  ];
  const rhNotes = [
    { time: 0.0, duration: 0.5, end: 0.5, midi: 64, velocity: 0.75, hand: 'R', finger: 1 },
    { time: 0.0, duration: 0.5, end: 0.5, midi: 68, velocity: 0.75, hand: 'R', finger: 3 },
    { time: 0.0, duration: 0.5, end: 0.5, midi: 71, velocity: 0.75, hand: 'R', finger: 5 },
  ];
  lh.load(lhNotes, 'L');
  rh.load(rhNotes, 'R');

  const cL = lh.chords[0];
  const cR = rh.chords[0];
  const yawLimit = MAX_WRIST_YAW + 0.08;
  assert.ok(Math.abs(cL.wristYaw) <= yawLimit + 1e-9, `LH yaw within clamp (${cL.wristYaw})`);
  assert.ok(Math.abs(cR.wristYaw) <= yawLimit + 1e-9, `RH yaw within clamp (${cR.wristYaw})`);

  const geoL = chordGeometryWristYaw(cL.entries, -1);
  const geoR = chordGeometryWristYaw(cR.entries, 1);
  assert.ok(Math.abs(geoL) > 0.01 && Math.abs(geoL) <= CHORD_YAW_MAX_RAD + 1e-9);
  assert.ok(Math.abs(geoL + geoR) < 1e-12, `L/R chord-geometry yaw symmetry (${geoL} vs ${geoR})`);

  // Verify wristRotationCompensation cancels mean fingertip drift to < 1e-4 under combined yaw.
  const unrolled = cL.entries.map((e) => {
    const curls = (cL.strikeCurls && cL.strikeCurls[e.finger]) || e.curls;
    return fingerTip(lh.rig, e.finger, curls, cL.solve.spread[e.finger] || 0, 0);
  });
  const solved = cL.entries.map((e) => {
    const curls = (cL.strikeCurls && cL.strikeCurls[e.finger]) || e.curls;
    return fingerTip(lh.rig, e.finger, curls, cL.solve.spread[e.finger] || 0, cL.solve.roll || 0);
  });
  const rotated = unrolled.map((off) =>
    rotateWristOffset(off, cL.wristYaw, cL.wristPitch, (cL.totalRoll || 0) * lh.rig.rollSign),
  );
  const comp = wristRotationCompensation(solved, rotated);
  let dx = 0;
  let dy = 0;
  let dz = 0;
  for (let i = 0; i < solved.length; i++) {
    dx += (rotated[i][0] + comp[0]) - solved[i][0];
    dy += (rotated[i][1] + comp[1]) - solved[i][1];
    dz += (rotated[i][2] + comp[2]) - solved[i][2];
  }
  const meanErr = Math.hypot(dx / solved.length, dy / solved.length, dz / solved.length);
  assert.ok(meanErr < 1e-4, `mean fingertip compensation error (${meanErr}) < 1e-4`);
});

test('Issue #204 Phase 1: RiggedHand arpeggio framing reduces wristX jitter on F-Ab-C and C-Eb-G while staying in reach', () => {
  const lhArp = new RiggedHand('L', buildFixtureGltf('./fixtures/hand-left.json'));
  const lhIsolated = new RiggedHand('L', buildFixtureGltf('./fixtures/hand-left.json'));

  // F3-Ab3-C4 followed by C4-Eb4-G4 at 0.30 s arpeggio spacing vs 1.0 s isolated spacing.
  const arpNotes = [
    { time: 0.0, duration: 0.28, end: 0.28, midi: 53, velocity: 0.72, hand: 'L', finger: 5 },
    { time: 0.3, duration: 0.28, end: 0.58, midi: 56, velocity: 0.72, hand: 'L', finger: 3 },
    { time: 0.6, duration: 0.28, end: 0.88, midi: 60, velocity: 0.72, hand: 'L', finger: 1 },
    { time: 1.5, duration: 0.28, end: 1.78, midi: 60, velocity: 0.72, hand: 'L', finger: 5 },
    { time: 1.8, duration: 0.28, end: 2.08, midi: 63, velocity: 0.72, hand: 'L', finger: 3 },
    { time: 2.1, duration: 0.28, end: 2.38, midi: 67, velocity: 0.72, hand: 'L', finger: 1 },
  ];
  const isolatedNotes = arpNotes.map((n, idx) => ({
    ...n,
    time: idx * 1.0,
    end: idx * 1.0 + 0.28,
  }));

  lhArp.load(arpNotes, 'L');
  lhIsolated.load(isolatedNotes, 'L');

  for (const [start, end, label] of [[0, 2, 'F-Ab-C'], [3, 5, 'C-Eb-G']]) {
    const arpXs = lhArp.chords.slice(start, end + 1).map((c) => c.wrist.x);
    const isoXs = lhIsolated.chords.slice(start, end + 1).map((c) => c.wrist.x);
    const arpSpan = Math.max(...arpXs) - Math.min(...arpXs);
    const isoSpan = Math.max(...isoXs) - Math.min(...isoXs);
    assert.ok(
      arpSpan < isoSpan,
      `${label}: arpeggio wristX peak-to-peak (${arpSpan.toFixed(3)}) < isolated (${isoSpan.toFixed(3)})`,
    );
  }

  // Every note in the arpeggio stays in reach and its fingertip lands on the key.
  const tipWorld = new THREE.Vector3();
  for (const c of lhArp.chords) {
    const midis = c.entries.map((e) => e.midi);
    const fingers = c.entries.map((e) => e.finger);
    const r = reachRange(lhArp.rig, midis, fingers);
    assert.ok(r.lo <= r.hi, 'valid reachRange');
    lhArp.seek(c.time);
    lhArp.update(c.time, 0);
    lhArp.root.updateMatrixWorld(true);
    for (const e of c.entries) {
      const tipName = CHAINS[e.finger][CHAINS[e.finger].length - 1];
      lhArp.bones[tipName].getWorldPosition(tipWorld);
      assert.ok(
        Math.abs(tipWorld.x - keyX(e.midi)) < 0.25,
        `midi ${e.midi} fingertip stays on key (|dx|=${Math.abs(tipWorld.x - keyX(e.midi)).toFixed(3)})`,
      );
    }
  }
});


test('Issue #204 Phase 3: RiggedHand keeps idle fingers >= SYMPATHETIC_MIN_CLEARANCE above white and black keys across all spans', () => {
  const rh = new RiggedHand('R', buildFixtureGltf('./fixtures/hand-right.json'));
  const lh = new RiggedHand('L', buildFixtureGltf('./fixtures/hand-left.json'));
  const rhNotes = [
    // Narrow white + black chords, then wide octave / 9th / 10th spans.
    { midi: 60, time: 0.2, duration: 0.35, end: 0.55, velocity: 0.85, hand: 'R', finger: 1 },
    { midi: 64, time: 0.2, duration: 0.35, end: 0.55, velocity: 0.85, hand: 'R', finger: 3 },
    { midi: 66, time: 0.7, duration: 0.35, end: 1.05, velocity: 0.85, hand: 'R', finger: 2 },
    { midi: 70, time: 0.7, duration: 0.35, end: 1.05, velocity: 0.85, hand: 'R', finger: 4 },
    { midi: 60, time: 1.2, duration: 0.4, end: 1.6, velocity: 0.9, hand: 'R', finger: 1 },
    { midi: 72, time: 1.2, duration: 0.4, end: 1.6, velocity: 0.9, hand: 'R', finger: 5 },
    { midi: 60, time: 1.8, duration: 0.4, end: 2.2, velocity: 0.9, hand: 'R', finger: 1 },
    { midi: 74, time: 1.8, duration: 0.4, end: 2.2, velocity: 0.9, hand: 'R', finger: 5 },
    { midi: 60, time: 2.4, duration: 0.4, end: 2.8, velocity: 0.9, hand: 'R', finger: 1 },
    { midi: 76, time: 2.4, duration: 0.4, end: 2.8, velocity: 0.9, hand: 'R', finger: 5 },
  ];
  const lhNotes = [
    { midi: 48, time: 0.2, duration: 0.35, end: 0.55, velocity: 0.85, hand: 'L', finger: 5 },
    { midi: 55, time: 0.2, duration: 0.35, end: 0.55, velocity: 0.85, hand: 'L', finger: 1 },
    { midi: 48, time: 0.8, duration: 0.4, end: 1.2, velocity: 0.9, hand: 'L', finger: 5 },
    { midi: 60, time: 0.8, duration: 0.4, end: 1.2, velocity: 0.9, hand: 'L', finger: 1 },
    { midi: 48, time: 1.4, duration: 0.4, end: 1.8, velocity: 0.9, hand: 'L', finger: 5 },
    { midi: 62, time: 1.4, duration: 0.4, end: 1.8, velocity: 0.9, hand: 'L', finger: 1 },
    { midi: 48, time: 2.0, duration: 0.4, end: 2.4, velocity: 0.9, hand: 'L', finger: 5 },
    { midi: 64, time: 2.0, duration: 0.4, end: 2.4, velocity: 0.9, hand: 'L', finger: 1 },
  ];
  rh.load(rhNotes, 'R');
  lh.load(lhNotes, 'L');
  rh.seek(0);
  lh.seek(0);

  const dt = 1 / 60;
  const tipWorld = new THREE.Vector3();
  let checkedIdle = 0;
  let worstMargin = Infinity;

  for (let t = 0.2; t <= 2.75; t += dt) {
    for (const h of [rh, lh]) {
      h.update(t, dt);
      h.root.updateMatrixWorld(true);
      for (let fIdx = 0; fIdx < 5; fIdx++) {
        if (h._fingerMode[fIdx] !== 0) continue;
        checkedIdle++;
        const f = fIdx + 1;
        const tipName = CHAINS[f][CHAINS[f].length - 1];
        h.bones[tipName].getWorldPosition(tipWorld);
        const margin = tipWorld.y - keyTopAtX(tipWorld.x, tipWorld.z);
        if (margin < worstMargin) worstMargin = margin;
        assert.ok(margin >= SYMPATHETIC_MIN_CLEARANCE - 1e-3,
          `hand ${h.side} t=${t.toFixed(3)} idle finger ${f} margin ${margin.toFixed(4)} < ${SYMPATHETIC_MIN_CLEARANCE}`);
      }
    }
  }
  assert.ok(checkedIdle > 200, `checked ${checkedIdle} idle finger frames across narrow and wide spans`);
});

test('Issue #204 Phase 3 Gate 1 (Blocker 3): RiggedHand lifts straight idle thumb >= SYMPATHETIC_MIN_CLEARANCE on LH 60/f5 + 68/f2 at 0.55 s', () => {
  const lh = new RiggedHand('L', buildFixtureGltf('./fixtures/hand-left.json'));
  lh.load([
    { midi: 60, time: 0.5, duration: 0.5, end: 1.0, velocity: 0.8, hand: 'L', finger: 5 },
    { midi: 68, time: 0.5, duration: 0.5, end: 1.0, velocity: 0.8, hand: 'L', finger: 2 },
  ], 'L');

  // Direct seek + update at 0.55 s (full key-dip active pose)
  lh.seek(0.55);
  lh.update(0.55, 0);
  lh.root.updateMatrixWorld(true);
  const tipWorld = new THREE.Vector3();
  lh.bones[CHAINS[1][CHAINS[1].length - 1]].getWorldPosition(tipWorld);
  const clearSeek = tipWorld.y - keyTopAtX(tipWorld.x, tipWorld.z);
  assert.ok(
    clearSeek >= SYMPATHETIC_MIN_CLEARANCE - 1e-3,
    `expected idle thumb clearance >= ${SYMPATHETIC_MIN_CLEARANCE} at 0.55 s (seek), got ${clearSeek.toFixed(5)}`,
  );
  assert.ok(lh.curls[1][1] >= 0, `thumb distal IP stays non-negative (${lh.curls[1][1]})`);

  // Stepped 60 fps playback through 0.55 s
  lh.seek(0.4);
  const dt = 1 / 60;
  let worst = Infinity;
  for (let t = 0.4; t <= 0.75; t += dt) {
    lh.update(t, dt);
    lh.root.updateMatrixWorld(true);
    lh.bones[CHAINS[1][CHAINS[1].length - 1]].getWorldPosition(tipWorld);
    const clear = tipWorld.y - keyTopAtX(tipWorld.x, tipWorld.z);
    if (clear < worst) worst = clear;
  }
  assert.ok(
    worst >= SYMPATHETIC_MIN_CLEARANCE - 1e-3,
    `expected stepped idle thumb clearance >= ${SYMPATHETIC_MIN_CLEARANCE}, got ${worst.toFixed(5)}`,
  );
});
