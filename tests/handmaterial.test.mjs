// Hand skin material & keyboard contact-shadow policy tests.
// Run: node --test tests/handmaterial.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SKIN_PALETTE,
  KEYBOARD_SHADOW_FRUSTUM,
  shadowTexelsPerKey,
  computeSkinToneWeights,
} from '../src/handmaterialpolicy.js';

test('keyboard shadow frustum achieves high texel density for fingertip contact shadows', () => {
  const { texelsPerKeyX, texelsPerKeyZ } = shadowTexelsPerKey(KEYBOARD_SHADOW_FRUSTUM);
  // Covers all 52 white keys (~52 units) with margin while raising density well above the old ±85 frustum (~12 texels/key).
  assert.ok(KEYBOARD_SHADOW_FRUSTUM.right - KEYBOARD_SHADOW_FRUSTUM.left >= 80, 'spans full 88-key keyboard with margin');
  assert.ok(texelsPerKeyX >= 20, `expected >= 20 texels/key in X, got ${texelsPerKeyX}`);
  assert.ok(texelsPerKeyZ >= 40, `expected >= 40 texels/key in Z, got ${texelsPerKeyZ}`);
  assert.ok(KEYBOARD_SHADOW_FRUSTUM.top >= 26, 'extends +Y coverage for upright hammer bank');
  assert.ok(KEYBOARD_SHADOW_FRUSTUM.radius > 0 && KEYBOARD_SHADOW_FRUSTUM.radius <= 4);
});

test('computeSkinToneWeights masks fingernails only to distal dorsal tips', () => {
  const wrist = computeSkinToneWeights(0.05, 1.0);
  assert.equal(wrist.nailWeight, 0);

  const palmarTip = computeSkinToneWeights(0.98, 0.0);
  assert.equal(palmarTip.nailWeight, 0, 'underside fingertip pad should not have fingernail gloss');

  const dorsalTip = computeSkinToneWeights(0.98, 0.95);
  assert.ok(dorsalTip.nailWeight > 0.9, `expected strong nail mask at dorsal tip, got ${dorsalTip.nailWeight}`);
  assert.ok(dorsalTip.roughness < SKIN_PALETTE.baseRoughness, 'nail should be glossier than skin');
  assert.ok(dorsalTip.clearcoat > 0.6, 'nail should have high clearcoat');
});

test('computeSkinToneWeights keeps roughness and clearcoat in physical bounds for all inputs', () => {
  for (const d of [-1, 0, 0.5, 0.9, 1, 2, Number.NaN]) {
    for (const n of [-1, 0, 0.5, 1, 2, Number.NaN]) {
      const w = computeSkinToneWeights(d, n);
      assert.ok(w.roughness >= 0.18 && w.roughness <= 0.72, `roughness out of bounds: ${w.roughness}`);
      assert.ok(w.clearcoat >= 0 && w.clearcoat <= 1, `clearcoat out of bounds: ${w.clearcoat}`);
    }
  }
});
