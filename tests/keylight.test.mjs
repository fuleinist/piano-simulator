// Press-highlight curve tests. Run: node --test tests/keylight.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  keyHighlight, WHITE_TINT, WHITE_EMISSIVE, BLACK_EMISSIVE,
  KEY_CONTACT_CONFIG, keyContactResponse,
  FINGER_SHADOW_CONFIG, fingertipShadowWeight, accumulateFingertipShadows,
} from '../src/keylight.js';
import { MIDI_MIN, keyX, keyTopY, STRIKE_Z, BLACK_STRIKE_Z, KEY_FRONT_Z } from '../src/layout.js';

test('a held white key shifts its body colour, not just its emissive', () => {
  const held = keyHighlight(1, false);
  // The regression this guards: emissive alone washed out on ivory keys, so the
  // tint has to be the dominant cue at full glow.
  assert.equal(held.tint, WHITE_TINT);
  assert.ok(held.tint >= 0.5, `white tint ${held.tint} too weak to see`);
  assert.ok(held.tint > held.emissive, 'white highlight must lean on albedo, not emissive');
  assert.equal(held.emissive, WHITE_EMISSIVE);
});

test('a held black key keeps the emissive-only look', () => {
  const held = keyHighlight(1, true);
  assert.equal(held.tint, 0, 'black keys must not be colour-shifted');
  assert.equal(held.emissive, BLACK_EMISSIVE);
});

test('released keys are untouched', () => {
  for (const black of [true, false]) {
    const off = keyHighlight(0, black);
    assert.equal(off.tint, 0);
    assert.equal(off.emissive, 0);
  }
});

test('the highlight rises with glow and stays in range', () => {
  let prev = -1;
  for (const g of [0, 0.25, 0.5, 0.75, 1]) {
    const { tint, emissive } = keyHighlight(g, false);
    assert.ok(tint > prev, 'white tint must grow with glow');
    prev = tint;
    assert.ok(tint >= 0 && tint <= 1, `tint ${tint} out of range`);
    assert.ok(emissive >= 0 && emissive <= 1, `emissive ${emissive} out of range`);
  }
});

test('a release fade never overshoots or goes negative', () => {
  for (const g of [-1, -0.2, 1.5, Number.NaN]) {
    const { tint, emissive } = keyHighlight(g, false);
    assert.ok(Number.isFinite(tint) && Number.isFinite(emissive), `non-finite at glow ${g}`);
    assert.ok(tint >= 0 && tint <= 1, `tint ${tint} at glow ${g}`);
    assert.ok(emissive >= 0 && emissive <= 1, `emissive ${emissive} at glow ${g}`);
  }
});
test('keyContactResponse is zero at rest and rises monotonically with press depth and velocity', () => {
  assert.deepEqual(keyContactResponse({ depth: 0, velocity: 1, black: false }), {
    creviceAo: 0,
    gapGlow: 0,
    feltBounce: 0,
  });

  const soft = keyContactResponse({ depth: 0.8, velocity: 0.2, black: false });
  const forte = keyContactResponse({ depth: 0.8, velocity: 1.0, black: false });
  assert.ok(soft.creviceAo > 0 && soft.creviceAo <= KEY_CONTACT_CONFIG.maxCreviceAo);
  assert.ok(forte.gapGlow > soft.gapGlow, 'harder strike produces stronger key-gap light bleed');
  assert.ok(forte.feltBounce > 0 && forte.feltBounce <= KEY_CONTACT_CONFIG.maxFeltBounce);
});

test('keyContactResponse restrains black-key gap glow to preserve satin ebony contrast and clamps invalid inputs', () => {
  const white = keyContactResponse({ depth: 1, velocity: 1, black: false });
  const black = keyContactResponse({ depth: 1, velocity: 1, black: true });
  assert.ok(black.gapGlow < white.gapGlow, 'black keys restrain gap glow to keep top-view contrast crisp');
  assert.ok(black.feltBounce < white.feltBounce);

  for (const depth of [-1, Number.NaN, 2.5]) {
    const res = keyContactResponse({ depth, velocity: Number.NaN, black: false });
    assert.ok(Number.isFinite(res.creviceAo) && res.creviceAo >= 0 && res.creviceAo <= 1);
    assert.ok(Number.isFinite(res.gapGlow) && res.gapGlow >= 0 && res.gapGlow <= 1);
    assert.ok(Number.isFinite(res.feltBounce) && res.feltBounce >= 0 && res.feltBounce <= 1);
  }
});

test('keyContactResponse supports zero-allocation out-object reuse and resets cleanly at rest', () => {
  const scratch = { creviceAo: 99, gapGlow: 99, feltBounce: 99 };
  const active = keyContactResponse({ depth: 0.75, velocity: 0.9, black: false }, scratch);
  assert.equal(active, scratch, 'must return the caller-supplied scratch object');
  assert.ok(scratch.creviceAo > 0 && scratch.gapGlow > 0 && scratch.feltBounce > 0);

  const rest = keyContactResponse({ depth: 0, velocity: 0.9, black: false }, scratch);
  assert.equal(rest, scratch);
  assert.deepEqual(scratch, { creviceAo: 0, gapGlow: 0, feltBounce: 0 });
});

test('src/piano.js wires keyContactResponse into the live key update loop', async () => {
  const fs = await import('node:fs');
  const pianoSrc = fs.readFileSync(new URL('../src/piano.js', import.meta.url), 'utf8');
  assert.match(pianoSrc, /keyContactResponse\s*\(/, 'Piano.update must invoke keyContactResponse');
  assert.match(pianoSrc, /KEY_CONTACT_CONFIG/, 'Piano.update must apply KEY_CONTACT_CONFIG multipliers');
});

test('Phase 4: fingertipShadowWeight decays monotonically across 0-15 mm hover and lateral offset', () => {
  const maxU = FINGER_SHADOW_CONFIG.maxClearanceU;
  const atContact = fingertipShadowWeight(0, 0, false);
  const at5mm = fingertipShadowWeight(5 / 23.5, 0, false);
  const at10mm = fingertipShadowWeight(10 / 23.5, 0, false);
  const at15mm = fingertipShadowWeight(maxU, 0, false);
  const at20mm = fingertipShadowWeight(20 / 23.5, 0, false);

  assert.equal(atContact, 1);
  assert.ok(at5mm > at10mm && at10mm > 0, `expected smooth decay: 5mm=${at5mm}, 10mm=${at10mm}`);
  assert.equal(at15mm, 0);
  assert.equal(at20mm, 0);

  const offCenter = fingertipShadowWeight(0, 0.25, false);
  const farSide = fingertipShadowWeight(0, FINGER_SHADOW_CONFIG.lateralRadiusWhite, false);
  assert.ok(offCenter > 0 && offCenter < atContact, 'lateral offset softens shadow');
  assert.equal(farSide, 0, 'shadow vanishes past lateral radius');
  assert.equal(fingertipShadowWeight(Number.NaN, 0, false), 0);
});

test('Phase 4: accumulateFingertipShadows writes height-modulated per-key shadows without allocating', () => {
  const out = new Float32Array(88);
  const tips = new Float32Array(30);
  const c4 = 60;
  const cs4 = 61;
  const c4Idx = c4 - MIDI_MIN;
  const cs4Idx = cs4 - MIDI_MIN;

  // Hovering 3 mm above C4 (white key) near front apron: shadows C4, not distant keys or C#4.
  tips[0] = keyX(c4);
  tips[1] = keyTopY(c4) + FINGER_SHADOW_CONFIG.tipPadU + 3 / 23.5;
  tips[2] = KEY_FRONT_Z - 0.5;
  const ret = accumulateFingertipShadows(tips, 1, out);
  assert.equal(ret, out, 'must reuse caller-owned Float32Array');
  assert.ok(out[c4Idx] > 0.5 && out[c4Idx] < 1, `expected moderate shadow on C4, got ${out[c4Idx]}`);
  assert.equal(out[cs4Idx], 0, 'fingertip over front white apron must not shadow black key behind it');
  assert.equal(out[0], 0, 'distant A0 stays unshaded');

  // Hovering directly over C#4 black key at BLACK_STRIKE_Z shadows C#4.
  tips[0] = keyX(cs4);
  tips[1] = keyTopY(cs4) + FINGER_SHADOW_CONFIG.tipPadU + 2 / 23.5;
  tips[2] = BLACK_STRIKE_Z;
  accumulateFingertipShadows(tips, 1, out);
  assert.ok(out[cs4Idx] > 0.5, `expected shadow on C#4 black key, got ${out[cs4Idx]}`);

  // Zero tips clears previous frame shadows cleanly.
  accumulateFingertipShadows(tips, 0, out);
  assert.equal(out[cs4Idx], 0);
});

test('Phase 4: src/piano.js and src/main.js wire overhead fingertip contact shading', async () => {
  const fs = await import('node:fs');
  const pianoSrc = fs.readFileSync(new URL('../src/piano.js', import.meta.url), 'utf8');
  const mainSrc = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.match(pianoSrc, /setFingertipPositions\s*\(/, 'Piano must expose setFingertipPositions');
  assert.match(pianoSrc, /accumulateFingertipShadows\s*\(/, 'Piano must call accumulateFingertipShadows');
  assert.match(mainSrc, /fillTipPositions\s*\(/, 'main.js must read fingertip positions each frame');
  assert.match(mainSrc, /setFingertipPositions\s*\(/, 'main.js must feed fingertip positions into piano');
});
