// Speed knob tests. Run: node --test tests/speed.test.mjs
//
// The knob is the only control that changes the tempo. Its centre must select
// 1.00x, its ends must select 0.10x and 2.00x, and the label must show the
// speed the knob selects. The mapping had no test, so the label stayed at
// 1.00x and the track could not reach the slow end.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SPEED_MIN, SPEED_MAX, KNOB_MIN, KNOB_MAX,
  clampSpeed, knobToSpeed, speedToKnob, formatSpeed,
} from '../src/speed.js';

const close = (a, b) => Math.abs(a - b) < 1e-9;

test('the ends of the knob are 0.10x and 2.00x', () => {
  assert.ok(close(knobToSpeed(KNOB_MIN), SPEED_MIN), `knob ${KNOB_MIN} is not 0.10x`);
  assert.ok(close(knobToSpeed(KNOB_MAX), SPEED_MAX), `knob ${KNOB_MAX} is not 2.00x`);
  assert.equal(SPEED_MIN, 0.1);
  assert.equal(SPEED_MAX, 2);
});

test('1.00x sits at the exact centre of the travel', () => {
  assert.equal(knobToSpeed(0), 1);
  assert.equal(speedToKnob(1), 0);
  // A symmetric track is what puts the centre of the travel at 1.00x.
  assert.equal(KNOB_MIN + KNOB_MAX, 0);
});

test('the knob rises with the value and does not jump at the centre', () => {
  let last = 0;
  for (let v = KNOB_MIN; v <= KNOB_MAX; v++) {
    const speed = knobToSpeed(v);
    assert.ok(speed > last, `knob ${v} does not raise the speed`);
    last = speed;
  }
  // Each half of the knob is a geometric curve, so one step is a fixed
  // percentage of the tempo and a drag never lurches. The left half spans a
  // decade of speed and the right half an octave, so the two steps differ.
  const slow = knobToSpeed(KNOB_MIN + 1) / knobToSpeed(KNOB_MIN);
  const fast = knobToSpeed(KNOB_MAX) / knobToSpeed(KNOB_MAX - 1);
  assert.ok(slow > 1 && slow < 1.03, 'the slow half is not a steady curve');
  assert.ok(fast > 1 && fast < 1.01, 'the fast half is not a steady curve');
  for (let v = KNOB_MIN; v < 0; v++) {
    assert.ok(Math.abs(knobToSpeed(v + 1) / knobToSpeed(v) - slow) < 1e-9, `the slow half jumps at ${v}`);
  }
  for (let v = 0; v < KNOB_MAX; v++) {
    assert.ok(Math.abs(knobToSpeed(v + 1) / knobToSpeed(v) - fast) < 1e-9, `the fast half jumps at ${v}`);
  }
});

test('the knob and the speed convert both ways', () => {
  for (let v = KNOB_MIN; v <= KNOB_MAX; v++) {
    assert.ok(Math.abs(speedToKnob(knobToSpeed(v)) - v) < 1e-9, `knob ${v} does not round trip`);
  }
});

test('a speed outside the track is clamped', () => {
  assert.equal(clampSpeed(0), 1);
  assert.equal(clampSpeed(-2), 1);
  assert.equal(clampSpeed(0.05), SPEED_MIN);
  assert.equal(clampSpeed(5), SPEED_MAX);
  assert.equal(clampSpeed(0.5), 0.5);
});

test('the label shows two places and the times sign', () => {
  assert.equal(formatSpeed(1), '1.00×');
  assert.equal(formatSpeed(0.1), '0.10×');
  assert.equal(formatSpeed(2), '2.00×');
  assert.equal(formatSpeed(knobToSpeed(-50)), '0.32×');
  assert.equal(formatSpeed(0), '1.00×');
});