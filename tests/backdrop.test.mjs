import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKDROPS, BACKDROP_ORDER, TIERS, TIER_UP_S, TIER_DOWN_S,
  nextBackdrop, initialTier, nextTier, targetSize, dueThisFrame, timeScale, meanMs,
} from '../src/backdroppolicy.js';
import * as GLSL from '../src/backdropglsl.js';

test('the backdrop cycle runs off, clouds, ocean, stars and back to off', () => {
  assert.deepEqual(BACKDROP_ORDER, ['off', 'clouds', 'ocean', 'stars']);
  let id = 'off';
  const walk = [];
  for (let i = 0; i < 4; i++) { id = nextBackdrop(id); walk.push(id); }
  assert.deepEqual(walk, ['clouds', 'ocean', 'stars', 'off']);
});

test('every scene carries the colours the stage takes on', () => {
  for (const [id, b] of Object.entries(BACKDROPS)) {
    assert.ok(BACKDROP_ORDER.includes(id), `${id} is in the order`);
    assert.match(b.label, /\S/);
    for (const hex of [b.fog, b.key.color, b.hemi.sky, b.hemi.ground, b.rim.color, b.warm.color]) {
      assert.ok(Number.isInteger(hex) && hex >= 0 && hex <= 0xffffff, `${id} colour ${hex}`);
    }
    assert.equal(b.key.pos.length, 3);
    assert.ok(b.environmentIntensity > 0 && b.environmentIntensity <= 1);
    assert.ok(b.shadow >= 0 && b.shadow <= 1);
    for (const c of [b.background.top, b.background.bottom]) assert.ok(Number.isInteger(c));
  }
  // The off scene is the stage as it was: the numbers scene.js had.
  assert.equal(BACKDROPS.off.fog, 0x07090f);
  assert.equal(BACKDROPS.off.key.color, 0xfff0da);
  assert.equal(BACKDROPS.off.key.intensity, 2.4);
  assert.deepEqual(BACKDROPS.off.key.pos, [20, 44, 26]);
  assert.equal(BACKDROPS.off.hemi.sky, 0x93a7cc);
  assert.equal(BACKDROPS.off.environmentIntensity, 0.55);
  assert.equal(BACKDROPS.off.shadow, 0, 'the lit floor takes its own shadow');
});

test("a scene's horizon meets its fog, so the plane fades into the background", () => {
  for (const id of ['clouds', 'ocean', 'stars']) {
    assert.equal(BACKDROPS[id].fog, BACKDROPS[id].background.bottom, id);
  }
});

test('a scene without a sun takes the key light as its sun', () => {
  for (const id of ['clouds', 'ocean', 'stars']) {
    assert.deepEqual(BACKDROPS[id].sun, BACKDROPS[id].key.pos, id);
  }
});

test('the tiers step down in octaves, light samples, size and cadence', () => {
  assert.equal(TIERS.length, 3);
  for (let i = 1; i < TIERS.length; i++) {
    assert.ok(TIERS[i].octaves <= TIERS[i - 1].octaves);
    assert.ok(TIERS[i].march <= TIERS[i - 1].march);
    assert.ok(TIERS[i].scale <= TIERS[i - 1].scale);
    assert.ok(TIERS[i].cadence >= TIERS[i - 1].cadence);
    assert.ok(TIERS[i].octaves >= 3 && TIERS[i].octaves <= 6, 'the shader loops over six octaves');
  }
  // A phone halves the size and halves the draw rate.
  assert.ok(TIERS[1].scale <= 0.6);
  assert.equal(TIERS[TIERS.length - 1].cadence, 2);
});

test('a desktop starts at the top tier, a phone one down, a weak device at the bottom', () => {
  assert.equal(initialTier({ cores: 8, memory: 8, coarse: false }), 0);
  assert.equal(initialTier({ cores: 8, memory: 8, coarse: true }), 1);
  assert.equal(initialTier({ cores: 4, memory: 8, coarse: false }), 2);
  assert.equal(initialTier({ cores: 8, memory: 4, coarse: true }), 2);
  // A browser that reports nothing gets the benefit of the doubt.
  assert.equal(initialTier({}), 0);
});

test('two slow seconds step the tier down, capped at the last tier', () => {
  assert.equal(nextTier(0, { meanMs: 22, slowFor: TIER_UP_S - 0.1 }), 0, 'not yet');
  assert.equal(nextTier(0, { meanMs: 22, slowFor: TIER_UP_S }), 1);
  assert.equal(nextTier(2, { meanMs: 22, slowFor: TIER_UP_S }), 2, 'no tier below the last');
});

test('five fast seconds climb back, but never above the tier the device started on', () => {
  assert.equal(nextTier(2, { meanMs: 10, fastFor: TIER_DOWN_S - 0.1 }), 2, 'not yet');
  assert.equal(nextTier(2, { meanMs: 10, fastFor: TIER_DOWN_S }, 0), 1);
  assert.equal(nextTier(2, { meanMs: 10, fastFor: TIER_DOWN_S }, 2), 2, 'the floor holds');
  assert.equal(nextTier(1, { meanMs: 16, slowFor: 0, fastFor: 0 }), 1, 'inside the band');
});

test('the target is a share of the buffer, never empty and never above the cap', () => {
  assert.deepEqual(targetSize(1920, 1080, 0.75), [1440, 810]);
  // A phone at 3x reports 390x844 CSS pixels at 2x device ratio.
  assert.deepEqual(targetSize(780, 1688, 0.5), [390, 844]);
  assert.deepEqual(targetSize(3, 2, 0.5), [2, 1]);
  assert.deepEqual(targetSize(1, 1, 0.5), [1, 1]);
  assert.deepEqual(targetSize(4000, 3000, 0.75, 2048), [2048, 2048]);
});

test('the phone cadence draws every other frame, and a recording draws every frame', () => {
  assert.equal(dueThisFrame(1, 1), true);
  assert.equal(dueThisFrame(1, 2), false);
  assert.equal(dueThisFrame(2, 2), true);
  assert.equal(dueThisFrame(3, 2), false);
  assert.equal(dueThisFrame(1, 2, true), true);
  assert.equal(dueThisFrame(0, 0), true, 'a zero cadence never divides by zero');
});

test('reduced motion nearly holds the scene still', () => {
  assert.equal(timeScale(false), 1);
  assert.equal(timeScale(true), 0.1);
});

test('the mean frame time over a window', () => {
  assert.equal(meanMs([]), 0);
  assert.equal(meanMs([10, 20, 30]), 20);
});

test('every scene shader ends in the same fog and dither, and reads the tier uniforms', () => {
  for (const [name, src] of Object.entries({
    off: GLSL.OFF_FRAG, clouds: GLSL.CLOUDS_FRAG, ocean: GLSL.OCEAN_FRAG, stars: GLSL.STARS_FRAG,
  })) {
    assert.ok(src.includes('uniform int uOctaves;'), `${name} reads the octave count`);
    assert.ok(src.includes('uFogNear') && src.includes('vFogDepth'), `${name} fogs`);
    assert.ok(src.includes('/ 255.0'), `${name} dithers`);
    assert.ok(src.includes('varying vec3 vWorld'), `${name} is placed in the world`);
  }
  assert.ok(GLSL.CLOUDS_FRAG.includes('if (uMarch > 0)'), 'the clouds march toward the sun');
  assert.ok(!GLSL.OCEAN_FRAG.includes('if (uMarch') && !GLSL.STARS_FRAG.includes('if (uMarch'), 'only the clouds march');
  // The stage applies its tone fit in the shader, because the offscreen pass has none.
  assert.ok(GLSL.COMMON.includes('0.59719'), 'the ACES input matrix');
  assert.ok(GLSL.QUAD_FRAG.includes('uPrev') && GLSL.QUAD_FRAG.includes('uFade'), 'the quad cross-fades');
  // No shader samples a texture: the scenes are procedural, nothing is loaded.
  for (const src of [GLSL.OFF_FRAG, GLSL.CLOUDS_FRAG, GLSL.OCEAN_FRAG, GLSL.STARS_FRAG]) {
    assert.ok(!/texture2D|sampler/.test(src), 'no texture reads');
  }
});
