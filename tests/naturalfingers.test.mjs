// Phase 1 natural finger movement tests: phalanx phase lag & RiggedHand sympathetic coupling.
// Run: node --test tests/naturalfingers.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';

import { phalanxStrikeWeights } from '../src/motion.js';
import { CHAINS, REST_CURLS } from '../src/handrig.js';
import { keyX, keyTopY } from '../src/layout.js';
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

test('Phase 1: RiggedHand applies sympathetic idle-finger curl without disturbing struck key contact or idle clearance', () => {
  const rh = new RiggedHand('R', buildFixtureGltf('./fixtures/hand-right.json'));
  rh.load([
    { midi: 64, time: 0.5, duration: 0.35, end: 0.85, velocity: 0.9, hand: 'R', finger: 3 },
  ], 'R');
  rh.seek(0.5);
  rh.update(0.5, 0);

  // Idle ring finger (4) should sympathetically flex slightly above its pure rest MCP curl.
  const chord = rh.chords[0];
  const rest4 = (chord.idleCurls && chord.idleCurls[4]) || REST_CURLS[4];
  assert.ok(rh.curls[4][0] > rest4[0] + 0.02,
    `idle ring finger flexes sympathetically (${rh.curls[4][0].toFixed(4)} > rest ${rest4[0].toFixed(4)})`);

  // Struck middle finger (3) still lands squarely on E4 (midi 64).
  const tipWorld = new THREE.Vector3();
  const tip3 = CHAINS[3][CHAINS[3].length - 1];
  rh.bones[tip3].getWorldPosition(tipWorld);
  assert.ok(Math.abs(tipWorld.x - keyX(64)) < 0.15,
    `struck finger 3 stays aligned on E4 (|dx|=${Math.abs(tipWorld.x - keyX(64)).toFixed(3)})`);

  // Idle ring finger (4) remains strictly above white-key top surface (no false strike).
  const tip4 = CHAINS[4][CHAINS[4].length - 1];
  rh.bones[tip4].getWorldPosition(tipWorld);
  assert.ok(tipWorld.y > keyTopY(65) - 0.05,
    `idle ring finger stays clear of adjacent key top (y=${tipWorld.y.toFixed(3)}, keyTop=${keyTopY(65).toFixed(3)})`);
});
