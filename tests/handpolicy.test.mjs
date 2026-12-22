// Hand ergonomics, suit sleeve, & forearm fade policy tests.
// Run: node --test tests/handpolicy.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SHOULDER_X_OFFSET,
  MAX_WRIST_YAW,
  BLACK_KEY_WRIST_PITCH,
  FOREARM_FADE_START,
  FOREARM_FADE_END,
  SUIT_SLEEVE_PALETTE,
  SUIT_BUTTON_COUNT,
  shoulderWristYaw,
  blackKeyWristPitch,
  forearmFadeAlpha,
  suitButtonTransforms,
} from '../src/handpolicy.js';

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
