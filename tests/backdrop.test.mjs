import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BACKDROPS, BACKDROP_ORDER, TIERS, TIER_UP_S, TIER_DOWN_S,
  nextBackdrop, initialTier, nextTier, targetSize, dueThisFrame, timeScale, meanMs,
  FOG_FAR, FOG_REFERENCE, MAX_DISTANCE, PLATE_Y, PLATE_DROP, cameraFar, plateSize,
  WIND, CLOUD_DRIFT, CLOUD_SCALE, cloudDrift, STARS_PERIOD_S, starsSpinRate, SKY_HORIZON, skyShare,
  MAX_BUDGET, WORLD_BUDGETS, budgetFor, fitsBudget,
} from '../src/backdroppolicy.js';
import { worldFor } from '../src/backdrops/index.js';
import { Backdrop } from '../src/backdrop.js';

function worldCost(id) {
  const W = worldFor(id);
  const w = new W({ id, scene: null, camera: null, renderer: null, uniforms: null, policy: null });
  const c = w.cost();
  w.dispose();
  return c;
}

const SCENES = ['clouds', 'ocean', 'beach', 'stars', 'dunes', 'impasto', 'blackhole', 'stage'];

test('the backdrop cycle runs off, clouds, ocean, beach, stars, dunes, impasto, blackhole, stage and back to off', () => {
  assert.deepEqual(BACKDROP_ORDER, ['off', 'clouds', 'ocean', 'beach', 'stars', 'dunes', 'impasto', 'blackhole', 'stage']);
  let id = 'off';
  const walk = [];
  for (let i = 0; i < BACKDROP_ORDER.length; i++) { id = nextBackdrop(id); walk.push(id); }
  assert.deepEqual(walk, ['clouds', 'ocean', 'beach', 'stars', 'dunes', 'impasto', 'blackhole', 'stage', 'off']);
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

test('the plate sits at realistic piano floor height below the keys', () => {
  assert.equal(PLATE_DROP, 5);
  assert.equal(PLATE_Y, -31);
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

test('the cloud deck drifts with the wind and its shapes evolve as it moves', () => {
  // One scene unit a second downwind, so the deck crosses the 52-unit keyboard in under a minute.
  assert.equal(CLOUD_DRIFT, 1.0);
  assert.equal(CLOUD_SCALE, 0.12);
  assert.ok(Math.abs(cloudDrift() - 0.12) < 1e-12, 'the drift in the shader units');
  const tenSeconds = cloudDrift() * 10 / CLOUD_SCALE;
  assert.ok(Math.abs(tenSeconds - 10) < 1e-9, `the deck moves ${tenSeconds} scene units in ten seconds`);
  assert.ok(Math.abs(Math.hypot(...WIND) - 1) < 1e-3, 'the wind is a unit vector');
  assert.ok(WIND[0] > 0 && WIND[1] > 0, 'the wind blows toward the far keys');
  // The cloud deck drifts along uWind at uDrift within the shader cost ceiling.
  const cloudsSrc = readFileSync(new URL('../src/backdrops/clouds.js', import.meta.url), 'utf8');
  assert.ok(cloudsSrc.includes('uWind') && cloudsSrc.includes('uDrift'), 'clouds.js reads uWind and uDrift');
  assert.ok(worldCost('clouds').fbm <= 6, 'clouds fbm stays within the six-call ceiling');
});

test('the night sky turns once in STARS_PERIOD_S seconds', () => {
  assert.equal(STARS_PERIOD_S, 360);
  assert.ok(Math.abs(starsSpinRate() - (2 * Math.PI) / 360) < 1e-15);
  // One degree a second: a full turn in six minutes.
  assert.ok(Math.abs(starsSpinRate() * 180 / Math.PI - 1) < 1e-12);
  const starsSrc = readFileSync(new URL('../src/backdrops/stars.js', import.meta.url), 'utf8');
  assert.ok(starsSrc.includes('uSpin'), 'stars.js reads uSpin');
});

test('the dunes blow sand along the wind and fade their ripples with distance', () => {
  const dunesSrc = readFileSync(new URL('../src/backdrops/dunes.js', import.meta.url), 'utf8');
  assert.ok(dunesSrc.includes('uWind'), 'the dunes read the wind');
  assert.ok(dunesSrc.includes('fwidth('), 'the ripples fade with the pixel footprint');
  const cost = worldCost('dunes');
  assert.ok(cost.fbm <= 6, 'dunes fbm within ceiling');
  assert.ok(cost.vnoise <= 4, 'dunes vnoise within ceiling');
});

test('3D world budgets sit under MAX_BUDGET and reject over-budget or unknown worlds', () => {
  assert.deepEqual(MAX_BUDGET, { objects: 40, triangles: 120000, particles: 4096 });
  for (const id of BACKDROP_ORDER) {
    const b = budgetFor(id);
    assert.ok(b, `budgetFor(${id}) returns a budget`);
    assert.ok(b.objects <= MAX_BUDGET.objects);
    assert.ok(b.triangles <= MAX_BUDGET.triangles);
    assert.ok(b.particles <= MAX_BUDGET.particles);
    assert.equal(fitsBudget(id, b), true);
    assert.equal(fitsBudget(id, { objects: b.objects + 1, triangles: b.triangles, particles: b.particles }), false);
  }
  assert.equal(budgetFor('unknown'), null);
  assert.equal(fitsBudget('unknown', { objects: 1, triangles: 2, particles: 0 }), false);
  assert.equal(fitsBudget('clouds', { objects: -1, triangles: 0, particles: 0 }), false);
  assert.equal(Object.keys(WORLD_BUDGETS).length, BACKDROP_ORDER.length);
});

test('backdrop.js is a world orchestrator using node materials, uThemeMix, async compile(), and renderer-agnostic programs()', () => {
  const source = readFileSync(new URL('../src/backdrop.js', import.meta.url), 'utf8');
  assert.ok(source.includes('uThemeMix'), 'backdrop.js drives uThemeMix');
  assert.ok(!source.includes('uFade'), 'backdrop.js no longer references uFade');
  assert.ok(!source.includes('ShaderMaterial'), 'backdrop.js no longer builds GLSL ShaderMaterials');
  assert.ok(!source.includes('backdropglsl'), 'backdrop.js no longer imports backdropglsl.js');
  assert.ok(!source.includes('WebGLRenderTarget'), 'backdrop.js uses THREE.RenderTarget instead of WebGLRenderTarget');
  assert.ok(source.includes('new RenderTarget('), 'backdrop.js allocates RenderTarget from three/webgpu');
  assert.ok(source.includes('worldRegistry'), 'backdrop.js builds worlds from the world registry');
  assert.ok(source.includes('createCompositeMaterial('), 'backdrop.js builds the composite quad via createCompositeMaterial');
  assert.ok(source.includes('async compile()'), 'backdrop.js compiles asynchronously via compile()');
  assert.ok(source.includes('this.renderer.compileAsync('), 'backdrop.js compiles materials via renderer.compileAsync');
  assert.ok(!source.includes('renderer.info.programs'), 'WebGPURenderer does not expose renderer.info.programs');
  assert.match(
    source,
    /programs\(\)\s*\{\s*return\s*\{\s*count:\s*this\._registry\.ids\.length,\s*compiled:\s*this\._compiled\s*\};/,
    'programs() returns registered world count and compiled flag',
  );
});

test('dispose releases what the backdrop created, and is safe twice', () => {
  const source = readFileSync(new URL('../src/backdrop.js', import.meta.url), 'utf8');
  const start = source.indexOf('dispose() {');
  assert.ok(start >= 0, 'the class has a dispose');
  const end = source.indexOf('\n  }', start);
  const body = source.slice(start, end);
  assert.ok(body.includes('this._disposed'), 'a guard makes the second call a no-op');
  assert.ok(body.includes('this._outgoing'), 'dispose unmounts and frees the outgoing world');
  assert.ok(body.includes('this._current'), 'dispose unmounts and frees the current world');
  assert.ok(body.includes('this._unmountWorld('), 'each live world is unmounted and disposed');
  assert.ok(body.includes('this.quad.geometry.dispose()'), 'the quad geometry is released');
  assert.ok(body.includes('this.quad.material.dispose()'), 'the quad material is released');
  assert.ok(body.includes('this.shadow.geometry.dispose()'), 'the shadow geometry is released');
  assert.ok(body.includes('this.shadow.material.dispose()'), 'the shadow material is released');
  assert.ok(body.includes('this.targets'), 'dispose walks the offscreen targets');
  assert.ok(body.includes('target.dispose()'), 'each target is released');
  assert.ok(body.includes('this.pmrem.dispose()'), 'the pmrem generator is released');
  assert.ok(body.includes('this._fallbackKeys'), 'the fallback key texture is released');
  // The stage's own lights, floor, scene and background textures are not
  // the backdrop's to release.
  assert.ok(!body.includes('this.lights'), 'dispose does not touch the stage lights');
  assert.ok(!body.includes('this.floor'), 'dispose does not touch the stage floor');
  assert.ok(!body.includes('this.scene.'), 'dispose does not touch the stage scene');
});

test('Backdrop catches world build/update/render throws, logs once, and keeps the previous world and loop alive', () => {
  const floor = { visible: true };
  const backdrop = new Backdrop(null, null, null, null, floor, null);
  backdrop.set('clouds');
  backdrop.prepare(0.7);
  assert.deepEqual(backdrop.live(), ['clouds']);
  assert.equal(backdrop.state().fade, 1);

  const logged = [];
  const origErr = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    // 1. World throwing during update() during cross-fade rolls back to 'clouds' and logs once.
    backdrop.set('ocean');
    backdrop._current.update = () => { throw new Error('boom-update'); };
    assert.doesNotThrow(() => backdrop.prepare(0.1));
    assert.deepEqual(backdrop.live(), ['clouds']);
    assert.equal(backdrop.id, 'clouds');
    assert.equal(backdrop.state().fade, 1);
    assert.equal(logged.length, 1);

    // Repeating a throw for the same world id does not spam console.error.
    backdrop.set('ocean');
    backdrop._current.update = () => { throw new Error('boom-update-2'); };
    assert.doesNotThrow(() => backdrop.prepare(0.1));
    assert.equal(logged.length, 1);
    assert.deepEqual(backdrop.live(), ['clouds']);

    // 2. NaN / undefined dt never poisons fade or time.
    backdrop.set('stars');
    assert.doesNotThrow(() => backdrop.prepare(undefined));
    assert.equal(backdrop.state().fade, 0);
    backdrop.prepare(0.7);
    assert.equal(backdrop.state().fade, 1);
    assert.deepEqual(backdrop.live(), ['stars']);
  } finally {
    console.error = origErr;
    backdrop.dispose();
  }
});

test('Backdrop runtime budget guard warns once on an oversized world and keeps fading and rendering alive', () => {
  let renderCalls = 0;
  const fakeRenderer = {
    toneMappingExposure: 1,
    getDrawingBufferSize: (v) => v.set(800, 600),
    getClearColor: (c) => c.setHex(0x000000),
    getClearAlpha: () => 1,
    setClearColor: () => {},
    setClearAlpha: () => {},
    setRenderTarget: () => {},
    clear: () => {},
    render: () => { renderCalls += 1; },
  };
  const backdrop = new Backdrop(null, null, null, null, { visible: true }, null);
  backdrop.renderer = fakeRenderer;
  const origRegistry = backdrop._registry;
  const origCreate = origRegistry.create.bind(origRegistry);
  const fakeRegistry = {
    ids: origRegistry.ids,
    has: (id) => origRegistry.has(id),
    create: (id, opts) => {
      const w = origCreate(id, opts);
      if (id === 'stage') w.budget = () => ({ objects: 7, triangles: 999999, particles: 128 });
      return w;
    },
  };
  backdrop._registry = fakeRegistry;

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    backdrop.set('stage');
    assert.equal(warnings.length, 1, 'logs one console.warn for oversized world');
    assert.match(warnings[0], /stage.*triangles.*999999.*60000/);
    assert.deepEqual(backdrop.budgetWarnings(), [{ id: 'stage', field: 'triangles', value: 999999, ceiling: 60000 }]);

    // Fade still completes and rendering still runs cleanly.
    backdrop.prepare(0.3);
    backdrop.prepare(0.4);
    assert.equal(backdrop.state().fade, 1);
    assert.deepEqual(backdrop.live(), ['stage']);
    assert.ok(renderCalls > 0, 'rendering continued after budget warning');

    // Re-mounting the same world does not duplicate the first-build warning.
    backdrop.set('off');
    backdrop.prepare(0.7);
    backdrop.set('stage');
    assert.equal(warnings.length, 1, 'warning is logged only once on first build');
    assert.equal(backdrop.budgetWarnings().length, 1);
  } finally {
    console.warn = origWarn;
    backdrop.dispose();
  }
});

test('Backdrop._renderWorld raises camera.far for worlds declaring renderFar and always restores it', () => {
  const projFars = [];
  const camera = {
    far: 800,
    updateProjectionMatrix() { projFars.push(this.far); },
  };
  const renderFars = [];
  let shouldThrow = false;
  const renderer = {
    setRenderTarget: () => {},
    render: (_scene, cam) => {
      renderFars.push(cam.far);
      if (shouldThrow) throw new Error('render-boom');
    },
  };
  const backdrop = new Backdrop(null, null, camera, null, { visible: true }, null);
  backdrop.renderer = renderer;
  const target = {};
  try {
    // World with renderFar > camera.far raises far for the pass and restores it after.
    backdrop._renderWorld({ id: 'blackhole', renderFar: 25000 }, target);
    assert.deepEqual(renderFars, [25000]);
    assert.equal(camera.far, 800);
    assert.deepEqual(projFars, [25000, 800]);

    // Worlds without renderFar, or with renderFar <= camera.far, do not touch camera.far.
    renderFars.length = 0;
    projFars.length = 0;
    backdrop._renderWorld({ id: 'clouds' }, target);
    backdrop._renderWorld({ id: 'clouds', renderFar: 800 }, target);
    backdrop._renderWorld({ id: 'clouds', renderFar: 400 }, target);
    assert.deepEqual(renderFars, [800, 800, 800]);
    assert.equal(camera.far, 800);
    assert.deepEqual(projFars, []);

    // Even if renderer.render throws, camera.far is restored to 800.
    renderFars.length = 0;
    projFars.length = 0;
    shouldThrow = true;
    assert.throws(() => backdrop._renderWorld({ id: 'blackhole', renderFar: 25000 }, target), /render-boom/);
    assert.deepEqual(renderFars, [25000]);
    assert.equal(camera.far, 800);
    assert.deepEqual(projFars, [25000, 800]);
  } finally {
    backdrop.dispose();
  }
});
