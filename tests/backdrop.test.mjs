import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BACKDROPS, BACKDROP_ORDER, TIERS, TIER_UP_S, TIER_DOWN_S,
  nextBackdrop, initialTier, nextTier, targetSize, dueThisFrame, timeScale, meanMs,
  FOG_FAR, FOG_REFERENCE, MAX_DISTANCE, PLATE_Y, PLATE_DROP, cameraFar, plateSize,
  WIND, CLOUD_DRIFT, CLOUD_SCALE, cloudDrift, STARS_PERIOD_S, starsSpinRate, SKY_HORIZON, skyShare,
} from '../src/backdroppolicy.js';
import * as GLSL from '../src/backdropglsl.js';

const SCENES = ['clouds', 'ocean', 'stars', 'dunes', 'impasto', 'swirl', 'stage'];
const SHADERS = {
  off: GLSL.OFF_FRAG,
  clouds: GLSL.CLOUDS_FRAG,
  ocean: GLSL.OCEAN_FRAG,
  stars: GLSL.STARS_FRAG,
  dunes: GLSL.DUNES_FRAG,
  impasto: GLSL.IMPASTO_FRAG,
  swirl: GLSL.SWIRL_FRAG,
  stage: GLSL.STAGE_FRAG,
};

test('the backdrop cycle runs off, clouds, ocean, stars, dunes, impasto, swirl, stage and back to off', () => {
  assert.deepEqual(BACKDROP_ORDER, ['off', 'clouds', 'ocean', 'stars', 'dunes', 'impasto', 'swirl', 'stage']);
  let id = 'off';
  const walk = [];
  for (let i = 0; i < 8; i++) { id = nextBackdrop(id); walk.push(id); }
  assert.deepEqual(walk, ['clouds', 'ocean', 'stars', 'dunes', 'impasto', 'swirl', 'stage', 'off']);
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
  for (const id of SCENES) {
    assert.equal(BACKDROPS[id].fog, BACKDROPS[id].background.bottom, id);
  }
});

test('a scene without a sun takes the key light as its sun', () => {
  for (const id of SCENES) {
    assert.deepEqual(BACKDROPS[id].sun, BACKDROPS[id].key.pos, id);
  }
});

test('the plate hangs five times deeper than the old floor', () => {
  assert.equal(PLATE_DROP, 5);
  assert.equal(PLATE_Y, -8.5);
});

test('the sky holds the fog colour up to its horizon, then fades to the top colour', () => {
  assert.equal(skyShare(0), 0, 'the bottom of the screen is the fog colour');
  assert.equal(skyShare(SKY_HORIZON), 0, 'the horizon line is the fog colour, where the plate ends');
  assert.equal(skyShare(1), 1, 'the top of the screen is the top colour');
  assert.ok(Math.abs(skyShare(1 - (1 - SKY_HORIZON) / 2) - 0.5) < 1e-12, 'the gradient is even above the horizon');
  // The front preset puts the horizon at 0.69 of the screen: the fog meets the plate there.
  assert.ok(SKY_HORIZON > 0.65 && SKY_HORIZON < 0.75);
});

test('the far plane clears the fog at the farthest pull-back, and the plate runs past the far clip', () => {
  // The fog stretches with the pull-back: FOG_FAR times MAX_DISTANCE over FOG_REFERENCE.
  const fogAtMaxPull = FOG_FAR * (MAX_DISTANCE / FOG_REFERENCE);
  assert.ok(fogAtMaxPull > 520 && fogAtMaxPull < 522, `the fog ends at ${fogAtMaxPull.toFixed(1)} units at the farthest pull-back`);
  assert.equal(cameraFar(), 800);
  assert.ok(cameraFar() >= fogAtMaxPull * 1.5, 'the far plane sits half again past the fog');
  // From the farthest camera position, the plate reaches past the far clip in every direction.
  assert.equal(plateSize(cameraFar()), 2000);
  assert.ok(plateSize(cameraFar()) / 2 >= cameraFar() + MAX_DISTANCE);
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
  for (const [name, src] of Object.entries(SHADERS)) {
    assert.ok(src.includes('uniform int uOctaves;'), `${name} reads the octave count`);
    assert.ok(src.includes('uFogNear') && src.includes('vFogDepth'), `${name} fogs`);
    assert.ok(src.includes('/ 255.0'), `${name} dithers`);
    assert.ok(src.includes('varying vec3 vWorld'), `${name} is placed in the world`);
  }
  assert.ok(GLSL.CLOUDS_FRAG.includes('if (uMarch > 0)'), 'the clouds march toward the sun');
  for (const name of ['ocean', 'stars', 'dunes', 'impasto', 'swirl', 'stage']) {
    assert.ok(!SHADERS[name].includes('if (uMarch'), `only the clouds march, not the ${name}`);
  }
  // The stage applies its tone fit in the shader, because the offscreen pass has none.
  assert.ok(GLSL.COMMON.includes('0.59719'), 'the ACES input matrix');
  // The quad cross-fades, and keeps the target's alpha so the sky shows above the plate.
  assert.ok(GLSL.QUAD_FRAG.includes('uPrev') && GLSL.QUAD_FRAG.includes('uThemeMix'), 'the quad cross-fades');
  assert.ok(GLSL.QUAD_FRAG.includes('mix(prev.a, cur.a, uThemeMix)'), 'the quad keeps the target alpha');
  assert.ok(!GLSL.QUAD_FRAG.includes('uFade'), 'uFade is replaced by uThemeMix');
  // No shader samples a texture except the one MIDI key strip the bus feeds:
  // the scenes are procedural, nothing else is loaded.
  for (const src of Object.values(SHADERS)) {
    const withoutBus = src
      .replace(/uniform sampler2D uKeyTexture;/g, '')
      .replace(/texture2D\(uKeyTexture[^)]*\)/g, '');
    assert.ok(!/texture2D|sampler/.test(withoutBus), 'no texture reads');
  }
});

test('the cloud deck drifts with the wind and its shapes evolve as it moves', () => {
  // One scene unit a second downwind, so the deck crosses the 52-unit keyboard in under a minute.
  assert.equal(CLOUD_DRIFT, 1.0);
  assert.equal(CLOUD_SCALE, 0.12);
  assert.ok(Math.abs(cloudDrift() - 0.12) < 1e-12, 'the drift in the shader units');
  const tenSeconds = cloudDrift() * 10 / CLOUD_SCALE;
  assert.ok(Math.abs(tenSeconds - 10) < 1e-9, `the deck moves ${tenSeconds} scene units in ten seconds`);
  assert.ok(Math.abs(Math.hypot(...WIND) - 1) < 1e-3, 'the wind is a unit vector');
  assert.ok(WIND[0] > 0 && WIND[1] > 0, 'the wind blows toward the far keys');
  // Every cloud field is read at the moved position, so the drift costs no extra samples.
  assert.ok(GLSL.CLOUDS_FRAG.includes('uniform vec2 uWind;') && GLSL.CLOUDS_FRAG.includes('uniform float uDrift;'));
  assert.match(GLSL.CLOUDS_FRAG, /vec2 pc = p \+ uWind \* uDrift \* t;/);
  const samples = GLSL.CLOUDS_FRAG.match(/fbm\(/g).length - 1; // less the definition
  assert.equal(samples, 6, 'the same six fbm calls as before the drift: two warps, the cover, the billows, two march paths');
  assert.ok(GLSL.CLOUDS_FRAG.includes('uDrift * t * 0.08') && GLSL.CLOUDS_FRAG.includes('uDrift * t * 0.06'), 'the warp follows at a different rate');
  assert.ok(!GLSL.CLOUDS_FRAG.includes('uTime * 0.03'), 'the old near-static clock is gone');
});

test('the night sky turns once in STARS_PERIOD_S seconds', () => {
  assert.equal(STARS_PERIOD_S, 360);
  assert.ok(Math.abs(starsSpinRate() - (2 * Math.PI) / 360) < 1e-15);
  // One degree a second: a full turn in six minutes.
  assert.ok(Math.abs(starsSpinRate() * 180 / Math.PI - 1) < 1e-12);
  assert.ok(GLSL.STARS_FRAG.includes('uniform float uSpin;'));
  assert.ok(GLSL.STARS_FRAG.includes('float a = uTime * uSpin;'), 'the turn follows the clock');
});

test('the dunes blow sand along the wind and fade their ripples with distance', () => {
  assert.ok(GLSL.DUNES_FRAG.includes('uniform vec2 uWind;'), 'the dunes read the wind');
  assert.ok(GLSL.DUNES_FRAG.includes('- t * 2.0'), 'the grain runs downwind');
  assert.ok(GLSL.DUNES_FRAG.includes('fwidth(rp)'), 'the ripples fade with the pixel footprint');
  // One fbm and three value noises in the scene's own body: cheaper than the clouds' march.
  const body = GLSL.DUNES_FRAG.slice(GLSL.DUNES_FRAG.indexOf('void main()'));
  assert.equal(body.match(/fbm\(/g).length, 1);
  assert.equal(body.match(/vnoise\(/g).length, 3);
});

test('the MIDI terms add no noise: every scene keeps its sample budget', () => {
  // Counts are over the whole shader string, less the one definition COMMON
  // carries. The clouds keep their six fbm calls and the one vnoise call
  // inside fbm; the dunes keep their one fbm and three value noises in the
  // body. Nothing else samples noise, so the shader cost does not grow.
  const calls = (src, fn) => (src.match(new RegExp(`${fn}\\(`, 'g')) || []).length;
  assert.equal(calls(GLSL.CLOUDS_FRAG, 'fbm') - 1, 6, 'the six fbm calls, as before');
  assert.equal(calls(GLSL.CLOUDS_FRAG, 'vnoise') - 1, 1, 'the one vnoise call, inside fbm');
  const duneBody = GLSL.DUNES_FRAG.slice(GLSL.DUNES_FRAG.indexOf('void main()'));
  assert.equal(duneBody.match(/fbm\(/g).length, 1, 'the dunes keep their one fbm');
  assert.equal(duneBody.match(/vnoise\(/g).length, 3, 'the dunes keep their three value noises');
  // The ocean and the stars keep their own budgets too.
  const oceanBody = GLSL.OCEAN_FRAG.slice(GLSL.OCEAN_FRAG.indexOf('void main()'));
  assert.equal(oceanBody.match(/fbm\(/g).length, 2, 'the ocean keeps its two fbm');
  assert.equal(oceanBody.match(/vnoise\(/g).length, 1, 'the ocean keeps its one vnoise');
  const starsBody = GLSL.STARS_FRAG.slice(GLSL.STARS_FRAG.indexOf('void main()'));
  assert.equal(starsBody.match(/fbm\(/g).length, 2, 'the stars keep their two fbm');
  assert.equal((starsBody.match(/vnoise\(/g) || []).length, 0, 'the stars sample no value noise');
});

test('every scene answers the MIDI bus, and only the key strip is sampled', () => {
  for (const name of ['clouds', 'ocean', 'stars', 'dunes']) {
    assert.ok(SHADERS[name].includes('uEnergy'), `${name} reads the energy`);
  }
  const keyed = ['clouds', 'ocean', 'stars', 'dunes'].filter((name) =>
    SHADERS[name].includes('texture2D(uKeyTexture'));
  assert.ok(keyed.length >= 1, 'at least one scene samples the key strip');
  // keyGlow stays defined once, in COMMON, which every shader carries, and
  // no scene adds a second definition or a second sampler.
  assert.equal((GLSL.COMMON.match(/float keyGlow\(/g) || []).length, 1, 'keyGlow is defined once');
  for (const [name, src] of Object.entries(SHADERS)) {
    assert.equal((src.match(/float keyGlow\(/g) || []).length, 1, `${name} carries the one keyGlow`);
    assert.equal((src.match(/sampler2D/g) || []).length, 1, `${name} declares one sampler`);
  }
});

test('the three fable presets read their MIDI uniforms and stay within the fbm and loop budget', () => {
  const midiExpected = {
    impasto: ['uEnergy', 'uPitchBalance'],
    swirl: ['uSustain', 'uKeyTexture'],
    stage: ['uKeyTexture'],
  };
  for (const [name, uniforms] of Object.entries(midiExpected)) {
    const src = SHADERS[name];
    const body = src.slice(src.indexOf('void main()'));
    for (const u of uniforms) {
      assert.ok(body.includes(u), `${name} reads ${u}`);
    }
    const fbmCount = (body.match(/fbm\(/g) || []).length;
    const loopCount = (body.match(/\b(?:for|while)\s*\(/g) || []).length;
    assert.ok(fbmCount <= 6, `${name} uses ${fbmCount} fbm calls (max 6)`);
    assert.ok(loopCount <= 1, `${name} uses ${loopCount} loops (max 1)`);
  }
});

test('backdrop.js uses uThemeMix, precompiles every shader once, and exposes programs()', () => {
  const source = readFileSync(new URL('../src/backdrop.js', import.meta.url), 'utf8');
  assert.ok(source.includes('uThemeMix'), 'backdrop.js drives uThemeMix');
  assert.ok(!source.includes('uFade'), 'backdrop.js no longer references uFade');
  assert.ok(source.includes('_precompile()'), 'backdrop.js precompiles at construction');
  assert.ok(source.includes('this.renderer.compile('), 'backdrop.js compiles materials via renderer.compile');
  assert.match(source, /programs\(\)\s*\{\s*return this\.renderer\.info\.programs\.length;/, 'programs() returns renderer.info.programs.length');
});

test('dispose releases what the backdrop created, and is safe twice', () => {
  // The constructor needs the DOM (window.matchMedia) and a live WebGL
  // renderer, so it cannot run headlessly here. The dispose body is asserted
  // as source instead: it must release the materials, the geometries, the
  // targets, the pmrem and the fallback key texture, behind a guard that
  // makes a second call a no-op, and it must not touch what the stage owns.
  const source = readFileSync(new URL('../src/backdrop.js', import.meta.url), 'utf8');
  const start = source.indexOf('dispose() {');
  assert.ok(start >= 0, 'the class has a dispose');
  const end = source.indexOf('\n  }', start);
  const body = source.slice(start, end);
  assert.ok(body.includes('this._disposed'), 'a guard makes the second call a no-op');
  assert.ok(body.includes('this.materials'), 'dispose walks the scene materials');
  assert.ok(body.includes('material.dispose()'), 'each material is released');
  assert.ok(body.includes('this.plane.geometry.dispose()'), 'the plane geometry is released');
  assert.ok(body.includes('this.quad.geometry.dispose()'), 'the quad geometry is released');
  assert.ok(body.includes('this.quad.material.dispose()'), 'the quad material is released');
  assert.ok(body.includes('this.shadow.geometry.dispose()'), 'the shadow geometry is released');
  assert.ok(body.includes('this.shadow.material.dispose()'), 'the shadow material is released');
  assert.ok(body.includes('this.targets'), 'the offscreen targets are released');
  assert.ok(body.includes('target.dispose()'), 'each target is released');
  assert.ok(body.includes('this.pmrem.dispose()'), 'the pmrem generator is released');
  assert.ok(body.includes('this._fallbackKeys'), 'the fallback key texture is released');
  // The stage's own lights, floor, scene and background textures are not
  // the backdrop's to release.
  assert.ok(!body.includes('this.lights'), 'dispose does not touch the stage lights');
  assert.ok(!body.includes('this.floor'), 'dispose does not touch the stage floor');
  assert.ok(!body.includes('this.scene.'), 'dispose does not touch the stage scene');
});
