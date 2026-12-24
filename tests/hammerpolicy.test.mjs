// Hammer action kinematics and escapement policy tests.
// Run: node --test tests/hammerpolicy.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  HAMMER_COUNT,
  HAMMER_PHASE,
  HAMMER_PHYSICS,
  createHammerBank,
  triggerHammer,
  releaseHammer,
  stepHammerBank,
  unaCordaOffset,
} from '../src/piano/hammerpolicy.js';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('hammerpolicy is pure (no three.js or DOM imports)', () => {
  const src = read('src/piano/hammerpolicy.js');
  assert.doesNotMatch(src, /from\s+['"]three/, 'hammerpolicy.js must not import three.js');
  assert.doesNotMatch(src, /\b(document|window|localStorage)\b/, 'hammerpolicy.js must not reference DOM globals');
});

test('hammer throw scales with velocity, rebounds immediately off string, checks while held, and returns on release', () => {
  const bank = createHammerBank();
  assert.equal(bank.count, HAMMER_COUNT);
  assert.equal(stepHammerBank(bank, 1 / 60), false, 'idle bank reports clean');

  // Compare soft vs forte throw speed.
  triggerHammer(bank, 20, 0.15);
  triggerHammer(bank, 40, 0.95);
  stepHammerBank(bank, 0.012);
  assert.ok(bank.slots[40].angle > bank.slots[20].angle, 'forte strike throws faster than pianissimo');

  // Advance until both strike and rebound into backcheck while keys remain held.
  let forteHitPeak = false;
  for (let i = 0; i < 40; i++) {
    stepHammerBank(bank, 0.008);
    if (bank.slots[40].phase === HAMMER_PHASE.REBOUND) forteHitPeak = true;
  }
  assert.equal(forteHitPeak, true, 'hammer must rebound immediately off the string');
  assert.equal(bank.slots[40].phase, HAMMER_PHASE.CHECK, 'held key settles hammer onto backcheck');
  assert.ok(
    Math.abs(bank.slots[40].angle - HAMMER_PHYSICS.backcheckRatio) < 0.02,
    `expected backcheck angle near ${HAMMER_PHYSICS.backcheckRatio}, got ${bank.slots[40].angle}`,
  );

  // Release key and verify smooth return to rest.
  releaseHammer(bank, 40);
  releaseHammer(bank, 20);
  for (let i = 0; i < 60; i++) stepHammerBank(bank, 1 / 60);
  assert.equal(bank.slots[40].phase, HAMMER_PHASE.REST);
  assert.equal(bank.slots[40].angle, 0);
  assert.equal(bank.slots[20].phase, HAMMER_PHASE.REST);
  assert.equal(bank.slots[20].angle, 0);
});

test('rapid re-triggering (trills) and non-finite dt stay bounded', () => {
  const bank = createHammerBank();
  triggerHammer(bank, 39, 0.8);
  stepHammerBank(bank, 0.01);
  // Re-strike mid-flight
  triggerHammer(bank, 39, 1.0);
  assert.equal(bank.slots[39].phase, HAMMER_PHASE.THROW);

  // Non-finite or zero dt is a safe no-op.
  assert.equal(stepHammerBank(bank, NaN), false);
  assert.equal(stepHammerBank(bank, 0), false);
  assert.equal(stepHammerBank(bank, -0.1), false);

  // Large dt clamps safely without NaN.
  stepHammerBank(bank, 5.0);
  assert.ok(Number.isFinite(bank.slots[39].angle));
  assert.ok(bank.slots[39].angle >= 0 && bank.slots[39].angle <= 1);
});

test('unaCordaOffset maps CC67 differently for grand lateral shift and upright rest-rail tilt', () => {
  const g0 = unaCordaOffset('grand', 0);
  const g1 = unaCordaOffset('grand', 1);
  assert.equal(g0.shiftX, 0);
  assert.ok(g1.shiftX > 0 && g1.restRatio === 0);

  const u0 = unaCordaOffset('upright', 0);
  const u1 = unaCordaOffset('upright', 1);
  assert.equal(u0.restRatio, 0);
  assert.ok(u1.restRatio > 0 && u1.shiftX === 0);
});
