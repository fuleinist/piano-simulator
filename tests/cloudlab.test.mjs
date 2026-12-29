import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import {
  CLOUD_LAB_DEFAULTS,
  CLOUD_LAB_TIERS,
  cloudLabCanvasSize,
  cloudLabGustMultiplier,
  cloudLabSimParams,
  cloudLabTierConfig,
  cloudLabWindDirection,
  stageCameraToCloudLabCamera,
  stepCloudLabMotion,
} from '../src/cloudlabpolicy.js';
import { clouds as CLOUD_FAMILIES, lighting as CLOUD_LIGHTING, scene as cloudScene, frame as cloudFrame } from '../src/cloudlab/library.mjs';
import { buildForm, grid as FORM_GRID } from '../src/cloudlab/forms.mjs';
import { VOLUME_GLSL, BAKE_GLSL, TRACE_GLSL, NOISE_GLSL } from '../src/cloudlab/shaders.js';
import { CloudsWorld } from '../src/backdrops/clouds.js';
import { createUniforms } from '../src/backdropcommon.js';
import { presetView } from '../src/scene.js';

test('src/cloudlabpolicy.js is pure (no Three.js or DOM imports)', () => {
  const src = readFileSync(new URL('../src/cloudlabpolicy.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\b(?:document|window|navigator)\b|from ['"]three/);
  assert.equal(CLOUD_LAB_DEFAULTS.cloud, 'sea');
  assert.equal(CLOUD_LAB_DEFAULTS.lighting, 'gold');
});

test('cloudLabTierConfig and cloudLabCanvasSize step down resolution and quality across tiers with motion-safe history', () => {
  const t0 = cloudLabTierConfig(0);
  const t1 = cloudLabTierConfig(1);
  const t2 = cloudLabTierConfig(2);
  assert.equal(t0.quality, 1);
  assert.equal(t1.quality, 0);
  assert.equal(t2.quality, 0);
  assert.ok(t0.scale > t1.scale && t1.scale > t2.scale);
  for (const cfg of [t0, t1, t2]) {
    assert.ok(cfg.history > 0 && cfg.history <= 0.5, 'motion-safe temporal history avoids ghosting trails');
    assert.ok(cfg.filtering > 0 && cfg.filtering <= 0.8, 'bilateral denoising suppresses single-sample dither');
  }
  assert.deepEqual(cloudLabTierConfig(-5), t0);
  assert.deepEqual(cloudLabTierConfig(99), CLOUD_LAB_TIERS[2]);

  const [w0, h0] = cloudLabCanvasSize(1920, 1080, 0);
  const [w1, h1] = cloudLabCanvasSize(1920, 1080, 1);
  const [w2, h2] = cloudLabCanvasSize(1920, 1080, 2);
  assert.ok(w0 > w1 && w1 > w2, 'canvas width decreases across tiers');
  assert.ok(h0 > h1 && h1 > h2, 'canvas height decreases across tiers');
  assert.ok(w0 <= t0.maxWidth && h0 <= t0.maxHeight);
  assert.ok(Math.abs((w0 / h0) - (16 / 9)) < 0.02, 'landscape aspect ratio preserved');

  // Portrait recording frames stay within bounds and never produce zero dimensions.
  const [pw, ph] = cloudLabCanvasSize(1080, 1920, 0);
  assert.ok(pw >= 160 && ph >= 90 && pw <= t0.maxWidth && ph <= t0.maxHeight);
  const [fallbackW, fallbackH] = cloudLabCanvasSize(NaN, -1, 0);
  assert.ok(fallbackW >= 160 && fallbackH >= 90);
});

test('cloudLabWindDirection normalizes stage 2D wind into Cloud Lab XZ and reuses out array', () => {
  const out = [0, 0];
  const dir = cloudLabWindDirection(0.923, 0.385, out);
  assert.equal(dir, out, 'reuses pre-allocated out array');
  assert.ok(Math.abs(Math.hypot(dir[0], dir[1]) - 1) < 1e-6, 'normalized to unit length');
  assert.ok(dir[0] > 0 && dir[1] < 0, 'maps stage +X,+Z wind to Cloud Lab +X,-Z');

  const fallback = cloudLabWindDirection(0, 0, out);
  assert.ok(Math.abs(Math.hypot(fallback[0], fallback[1]) - 1) < 1e-3, 'zero wind falls back to default unit vector');
});

test('cloudLabGustMultiplier and stepCloudLabMotion advance phase smoothly without backward jumps', () => {
  let minGust = Infinity;
  let maxGust = -Infinity;
  for (let i = 0; i < 400; i++) {
    const g = cloudLabGustMultiplier(i * 0.5, 0);
    if (g < minGust) minGust = g;
    if (g > maxGust) maxGust = g;
  }
  assert.ok(minGust > 0.65 && maxGust < 1.35, `idle gust swell stays gently positive (${minGust.toFixed(2)}..${maxGust.toFixed(2)})`);
  assert.ok(cloudLabGustMultiplier(10, 0.9) > cloudLabGustMultiplier(10, 0), 'MIDI energy lifts gust breeze');

  // Stepping across sudden energy or wind drops must remain strictly monotonic (zero time teleport).
  const state = { clock: 120, phase: 200, speed: 0 };
  stepCloudLabMotion(state, 1 / 60, { baseWind: 1.4, drift: 0.12, energy: 1.0 });
  const phaseHigh = state.phase;
  assert.ok(phaseHigh > 200);
  stepCloudLabMotion(state, 1 / 60, { baseWind: 0.6, drift: 0.12, energy: 0.0 });
  assert.ok(state.phase > phaseHigh, 'lowering wind or energy never jumps cloud phase backward');
});

test('stageCameraToCloudLabCamera maps all 5 piano camera presets cleanly without NaNs or gimbal poles', () => {
  const out = { position: [0, 0, 0], yaw: 0, pitch: 0, roll: 0, fov: 45 };
  for (const name of ['top', 'perform', 'front', 'side', 'close']) {
    const view = presetView(name);
    const forward = [
      view.target[0] - view.pos[0],
      view.target[1] - view.pos[1],
      view.target[2] - view.pos[2],
    ];
    const cam = stageCameraToCloudLabCamera({ position: view.pos, forward, fov: view.fov }, out);
    assert.equal(cam, out, 'reuses pre-allocated out object');
    for (const v of [...cam.position, cam.yaw, cam.pitch, cam.roll, cam.fov]) {
      assert.ok(Number.isFinite(v), `${name} produces finite Cloud Lab camera values`);
    }
    assert.ok(cam.position[1] >= 2.3, `${name} keeps camera above the cloud deck base`);
    assert.ok(Math.abs(cam.pitch) <= 1.55, `${name} clamps pitch away from +/-PI/2 pole`);
  }

  // Straight-down top view looks downward over the sea of clouds; front looks near the horizon.
  const topView = presetView('top');
  const topCam = stageCameraToCloudLabCamera({
    position: topView.pos,
    forward: topView.target.map((t, i) => t - topView.pos[i]),
    fov: topView.fov,
  });
  const frontView = presetView('front');
  const frontCam = stageCameraToCloudLabCamera({
    position: frontView.pos,
    forward: frontView.target.map((t, i) => t - frontView.pos[i]),
    fov: frontView.fov,
  });
  assert.ok(topCam.pitch < -1.4, 'top preset looks sharply down onto the volumetric cloud sea');
  assert.ok(Math.abs(frontCam.pitch) < 0.25, 'front preset looks near the golden-hour horizon');
  assert.ok(Math.abs(frontCam.yaw) < 1e-4, 'front preset centers yaw at 0');
});

test('cloudLabSimParams modulates lift, scattering, and rays with MIDI energy and reuses out object', () => {
  const out = { windDir: [0, 0] };
  const idle = cloudLabSimParams({ time: 5, energy: 0, pitchBalance: 0.5 }, out);
  assert.equal(idle, out);
  const idleRays = idle.rays;
  const idleLift = idle.lift;
  const idleScattering = idle.scattering;

  const active = cloudLabSimParams({ time: 5, phase: 12.5, energy: 0.8, pitchBalance: 0.9 }, out);
  assert.equal(active, out);
  assert.ok(active.rays > idleRays, 'MIDI energy brightens volumetric light shafts');
  assert.ok(active.lift > idleLift, 'MIDI energy boosts convective lift');
  assert.ok(active.scattering > idleScattering, 'MIDI energy and treble balance warm multiple scattering');
  assert.equal(active.seconds, 12.5, 'uses integrated phase when provided');
  assert.equal(active.wind, 1.0, 'keeps wind multiplier at 1.0 when phase is pre-integrated');
  assert.ok(Math.abs(Math.hypot(active.windDir[0], active.windDir[1]) - 1) < 1e-6, 'provides normalized windDir');
});

test('vendored Cloud Lab library, SDF builder, and bundled shaders support wind-aligned natural motion', () => {
  assert.equal(Object.keys(CLOUD_FAMILIES).length, 8);
  assert.equal(Object.keys(CLOUD_LIGHTING).length, 7);
  const s = cloudScene({ cloud: 'sea', lighting: 'gold', seed: 18 });
  assert.equal(s.cloud, 'sea');
  assert.equal(s.lighting, 'gold');
  const f = cloudFrame('sea', 16 / 9);
  assert.equal(f.position.length, 3);

  const formA = buildForm('sea', 18);
  const formB = buildForm('sea', 18);
  assert.equal(formA.data.length, FORM_GRID[0] * FORM_GRID[1] * FORM_GRID[2]);
  assert.deepEqual(formA.offset, formB.offset, 'same seed produces identical cloud scaffold');
  assert.equal(formA.data[0], formB.data[0]);

  for (const [name, src] of [
    ['VOLUME_GLSL', VOLUME_GLSL],
    ['BAKE_GLSL', BAKE_GLSL],
    ['TRACE_GLSL', TRACE_GLSL],
    ['NOISE_GLSL', NOISE_GLSL],
  ]) {
    assert.ok(typeof src === 'string' && src.length > 200, `${name} is bundled`);
  }
  assert.ok(TRACE_GLSL.includes('uniform vec2 windDir;'), 'TRACE_GLSL declares windDir uniform');
  assert.ok(TRACE_GLSL.includes('q.xz-=wDir*(seconds*.22);'), 'infinite cloud decks translate steadily downwind');
});

test('CloudsWorld initializes Cloud Lab offscreen canvas, integrates smooth drift, tracks camera & tiers, and disposes cleanly', async () => {
  const u = createUniforms();
  const draws = [];
  let disposedCount = 0;
  const fakeCanvas = { width: 0, height: 0 };
  const fakeRenderer = {
    getDrawingBufferSize(vec) { vec.set(1920, 1080); return vec; },
  };
  const fakeCamera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 1000);
  fakeCamera.position.set(0, 36, 103);
  fakeCamera.lookAt(0, -9, -21);
  fakeCamera.updateMatrixWorld();

  const world = new CloudsWorld({
    id: 'clouds',
    camera: fakeCamera,
    renderer: fakeRenderer,
    uniforms: u,
    createCanvas: () => fakeCanvas,
    createCloudRenderer: async () => ({
      draw(state, cam, time, opts) {
        draws.push({
          cloud: state.cloud,
          lighting: state.lighting,
          wind: state.wind,
          windDir: [...state.windDir],
          cam: { ...cam, position: [...cam.position] },
          time,
          opts: { ...opts },
          w: fakeCanvas.width,
          h: fakeCanvas.height,
        });
        return fakeCanvas;
      },
      dispose() { disposedCount += 1; },
    }),
  });

  world.build();
  await world.ready;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(world.cloudLabState().ready, false, 'ready flips true once first frame draws');
  u.uTime.value = 2.5;
  u.uEnergy.value = 0.4;
  world.update(1 / 60, { tier: 0, uniforms: u });

  assert.equal(draws.length, 1);
  assert.equal(world.cloudLabState().ready, true);
  assert.equal(draws[0].cloud, 'sea');
  assert.equal(draws[0].lighting, 'gold');
  assert.equal(draws[0].wind, 1.0);
  assert.equal(draws[0].opts.quality, 1);
  assert.equal(draws[0].opts.filtering, 0.36);
  assert.equal(draws[0].w, 960);
  assert.equal(draws[0].h, 540);
  assert.ok(draws[0].time > 0, 'integrated cloud phase advances on first frame');

  // Switching to tier 2 lowers Cloud Lab quality and resizes the offscreen canvas without rebuilding Three.js meshes.
  const quadBefore = world.group.children[0];
  world.setTier(2);
  world.setCloudOptions({ cloud: 'cumulus', lighting: 'dawn' });
  u.uEnergy.value = 0.0;
  world.update(1 / 60, { tier: 2, uniforms: u });

  assert.equal(world.group.children[0], quadBefore, 'setTier does not rebuild Three.js quad');
  assert.equal(draws.length, 2);
  assert.ok(draws[1].time > draws[0].time, 'cloud phase increases monotonically across frames');
  assert.equal(draws[1].opts.quality, 0);
  assert.equal(draws[1].opts.filtering, 0.74);
  assert.equal(draws[1].w, 480);
  assert.equal(draws[1].h, 270);
  assert.equal(draws[1].cloud, 'cumulus');
  assert.equal(draws[1].lighting, 'dawn');

  // Dispose releases the Cloud Lab WebGL 2 renderer exactly once and clears canvas backing store.
  world.dispose();
  world.dispose();
  assert.equal(disposedCount, 1);
  assert.equal(fakeCanvas.width, 0);
  assert.equal(fakeCanvas.height, 0);
});

test('CloudsWorld degrades gracefully to fallback golden-hour sky when WebGL 2 is unavailable', async () => {
  const u = createUniforms();
  const origWarn = console.warn;
  let warnCount = 0;
  console.warn = () => { warnCount += 1; };
  try {
    const world = new CloudsWorld({
      id: 'clouds',
      uniforms: u,
      createCanvas: () => ({ width: 0, height: 0 }),
      createCloudRenderer: async () => { throw new Error('WebGL 2 unavailable'); },
    });
    world.build();
    await world.ready;
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(world.cloudLabState().failed, true);
    assert.equal(world.cloudLabState().ready, false);
    assert.equal(warnCount, 1);
    assert.doesNotThrow(() => world.update(1 / 60, { tier: 0, uniforms: u }));
    world.dispose();
  } finally {
    console.warn = origWarn;
  }
});
