import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  NEBULA_DEFAULTS,
  NEBULA_TIERS,
  nebulaBakeFrames,
  nebulaFlythroughPose,
  nebulaNoiseShift,
  nebulaSimParams,
  nebulaTierConfig,
  nebulaVramBytes,
  stageCameraToNebulaPose,
  stepNebulaMotion,
} from '../src/nebulapolicy.js';
import { createUniforms } from '../src/backdropcommon.js';
import { NebulaWorld } from '../src/backdrops/nebula.js';

test('src/nebulapolicy.js is pure (no Three.js, Tone.js, or DOM imports)', () => {
  const src = fs.readFileSync(new URL('../src/nebulapolicy.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /from\s+['"]three/);
  assert.doesNotMatch(src, /from\s+['"]tone/);
  assert.doesNotMatch(src, /\b(window|document)\b/);
});

test('nebulaTierConfig and nebulaVramBytes step down cleanly and stay under 16 MB on all tiers', () => {
  const t0 = nebulaTierConfig(0);
  const t1 = nebulaTierConfig(1);
  const t2 = nebulaTierConfig(2);

  assert.equal(NEBULA_TIERS.length, 3);
  assert.ok(t0.useVolume && t1.useVolume && !t2.useVolume);
  assert.deepEqual(t0.grid, [192, 96, 96]);
  assert.deepEqual(t1.grid, [128, 64, 64]);
  assert.ok(t0.steps >= 96 && t0.steps <= 128, `Tier 0 steps (${t0.steps}) in 96..128`);
  assert.ok(t0.steps > t1.steps && t1.steps > t2.steps && t2.steps === 0);
  assert.ok(t0.starDensity > t1.starDensity && t1.starDensity > t2.starDensity);

  const v0 = nebulaVramBytes(0);
  const v1 = nebulaVramBytes(1);
  const v2 = nebulaVramBytes(2);
  assert.ok(v0 > v1 && v1 > 0 && v2 === 0);
  assert.ok(v0 <= 16 * 1024 * 1024, `Tier 0 VRAM (${v0} B) stays <= 16 MB`);
  assert.equal(nebulaBakeFrames(0), 16, '192x96x96 with 12 slabs/frame finishes density+illum in 16 frames');
  assert.equal(nebulaBakeFrames(1), 16, '128x64x64 with 8 slabs/frame finishes density+illum in 16 frames');
  assert.equal(nebulaBakeFrames(2), 0, 'Tier 2 analytical fallback requires 0 compute bake frames');

  // Out-of-range and non-finite tier clamping.
  assert.equal(nebulaTierConfig(-5).tier, 0);
  assert.equal(nebulaTierConfig(99).tier, 2);
  assert.equal(nebulaTierConfig(NaN).tier, 0);
});

test('nebulaNoiseShift produces decorrelated R2 temporal offsets in [0, 1) and reuses out', () => {
  const out = {};
  const s0 = nebulaNoiseShift(0, out);
  assert.equal(s0, out);
  assert.deepEqual(s0, { x: 0, y: 0 });
  const s1 = nebulaNoiseShift(1, out);
  const x1 = s1.x;
  const y1 = s1.y;
  const s2 = nebulaNoiseShift(2, out);
  assert.ok(x1 > 0 && x1 < 1 && y1 > 0 && y1 < 1);
  assert.ok(s2.x > 0 && s2.x < 1 && s2.y > 0 && s2.y < 1);
  assert.notEqual(x1, s2.x);
  assert.notEqual(y1, s2.y);
});

test('stageCameraToNebulaPose maps all 5 piano camera presets cleanly without NaN and reuses out', () => {
  const presets = [
    { name: 'top', position: [0, 44, 0.2], forward: [0, -1, -0.005], fov: 46 },
    { name: 'perform', position: [0, 22, 34], forward: [0, -0.45, -0.89], fov: 48 },
    { name: 'front', position: [0, 14, -36], forward: [0, -0.22, 0.97], fov: 48 },
    { name: 'side', position: [38, 16, 12], forward: [-0.88, -0.26, -0.39], fov: 48 },
    { name: 'close', position: [0, 12, 16], forward: [0, -0.55, -0.83], fov: 44 },
  ];
  const out = {};
  for (const cam of presets) {
    const res = stageCameraToNebulaPose(cam, out);
    assert.equal(res, out, `${cam.name} reuses out object`);
    for (const k of ['yaw', 'pitch', 'fov', 'parallaxX', 'parallaxY', 'coreOffsetY']) {
      assert.ok(Number.isFinite(res[k]), `${cam.name}.${k} is finite`);
    }
    assert.ok(res.coreOffsetY >= 0.06 && res.coreOffsetY <= 0.22);
  }
  const fallback = stageCameraToNebulaPose(null, out);
  assert.equal(fallback, out);
  assert.equal(fallback.fov, 50);
});

test('nebulaFlythroughPose advances smoothly forward along -Z with bounded S-curve sway and reuses out', () => {
  const stagePose = stageCameraToNebulaPose({ position: [0, 22, 34], forward: [0, -0.45, -0.89], fov: 48 });
  const out = {};
  const p0 = nebulaFlythroughPose(0, stagePose, out);
  assert.equal(p0, out);
  const z0 = p0.eyeZ;

  const p1 = nebulaFlythroughPose(2.0, stagePose, out);
  assert.equal(p1, out);
  assert.ok(p1.eyeZ < z0, 'slow flythrough glides monotonically forward along -Z');
  assert.ok(Math.abs(p1.roll) <= 0.06, 'cinema bank roll stays subtle');
  for (const k of ['eyeX', 'eyeY', 'eyeZ', 'yaw', 'pitch', 'roll', 'fov']) {
    assert.ok(Number.isFinite(p1[k]), `flythrough.${k} is finite`);
  }
});

test('stepNebulaMotion and nebulaSimParams advance monotonically, clamp bad dt, and reuse out objects', () => {
  const state = { clock: 0, phase: 0, rotation: 0, pulse: 0 };
  const simOut = {};

  stepNebulaMotion(state, 1 / 60, { energy: 0.8 });
  assert.ok(state.phase > 0 && state.rotation > 0 && state.pulse > 0);
  const p1 = state.phase;

  // Huge dt and NaN energy stay bounded and monotonic.
  stepNebulaMotion(state, 10, { energy: NaN });
  assert.ok(state.phase > p1 && Number.isFinite(state.phase));
  assert.ok(state.clock <= 0.1 + 1 / 60 + 1e-9, 'oversized dt is clamped to 0.1s');

  // Reduced motion slows phase progression without going backward.
  const prevPhase = state.phase;
  stepNebulaMotion(state, 0.05, { energy: 0.5, reducedMotion: true });
  assert.ok(state.phase >= prevPhase && state.phase - prevPhase < 0.005);

  const quiet = nebulaSimParams({ base: NEBULA_DEFAULTS, phase: state.phase, pulse: 0, pitchBalance: 0.2 }, simOut);
  assert.equal(quiet, simOut);
  const quietExcitation = quiet.excitation;
  const loud = nebulaSimParams({ base: NEBULA_DEFAULTS, phase: state.phase, pulse: 1.0, pitchBalance: 0.9 }, simOut);
  assert.equal(loud, simOut);
  assert.ok(loud.excitation > quietExcitation, 'MIDI pulse boosts nebula excitation');
  assert.ok(loud.warmth > 0.7, 'treble pitch balance warms nebula tint');
});

test('a second mount on the same renderer adopts the baked volume without re-running compute', () => {
  const u = createUniforms();
  let computeCalls = 0;
  const renderer = {
    backend: { isWebGPUBackend: true },
    compute() { computeCalls++; },
  };

  assert.equal(NebulaWorld.prewarm, false, 'NebulaWorld opts out of boot precompile');
  assert.equal(NebulaWorld.temporalAccum, true, 'NebulaWorld opts into 2-frame temporal accumulation');

  const first = new NebulaWorld({ id: 'nebula', renderer, uniforms: u });
  first.build();
  first.warmUp();
  assert.equal(first.nebulaState().stage, 'ready', 'warmUp finishes the incremental bake');
  assert.equal(first.nebulaState().volumeReady, 1);
  const baked = computeCalls;
  assert.ok(baked > 0, 'the first mount runs the bake compute passes');
  first.dispose();

  const second = new NebulaWorld({ id: 'nebula', renderer, uniforms: u });
  second.build();
  assert.equal(second.nebulaState().stage, 'ready', 'a later mount adopts the cached volume');
  assert.equal(second.nebulaState().volumeReady, 1);
  second.update(1 / 60, { reducedMotion: false });
  assert.equal(computeCalls, baked, 'adopting a baked volume dispatches no compute');
  second.dispose();
});

test('NebulaWorld binds native Storage3DTextures on WebGPU, bakes incrementally, and degrades cleanly on WebGL 2', () => {
  const u = createUniforms();
  let computeCalls = 0;
  const mockWebGPURenderer = {
    backend: { isWebGPUBackend: true },
    compute(_kernel, groups) {
      assert.equal(groups.length, 3);
      computeCalls++;
    },
  };

  const world = new NebulaWorld({ id: 'nebula', renderer: mockWebGPURenderer, uniforms: u });
  world.build();
  assert.equal(world.nebulaState().stage, 'density');
  assert.deepEqual(world.nebulaState().grid, [192, 96, 96]);
  assert.equal(world._densityTexNode.value, world._densityTex, 'binds native Storage3DTexture directly at build()');
  assert.equal(world._illumTexNode.value, world._illumTex, 'binds native illum Storage3DTexture directly at build()');

  // 16 frames of incremental baking complete density + illumination passes.
  for (let i = 0; i < nebulaBakeFrames(0); i++) {
    world.update(1 / 60, { reducedMotion: false });
  }
  assert.equal(computeCalls, 16);
  assert.equal(world.nebulaState().stage, 'ready');
  assert.equal(world.nebulaState().ready, true);

  // Subsequent frames ramp uVolumeReady smoothly toward 1, advance flythrough eyeZ, and rotate noiseShift.
  const zBefore = world._uNeb.uEye.value.z;
  const shiftBefore = world._uNeb.uNoiseShift.value.x;
  for (let i = 0; i < 30; i++) world.update(1 / 60, { reducedMotion: false });
  assert.equal(computeCalls, 16, 'no redundant compute dispatches after bake completes');
  assert.equal(world.nebulaState().volumeReady, 1);
  assert.ok(world._uNeb.uEye.value.z < zBefore, 'flythrough camera advances smoothly forward along -Z');
  assert.notEqual(world._uNeb.uNoiseShift.value.x, shiftBefore, 'R2 temporal noiseShift advances per frame');

  // Switching to Tier 2 switches to zero-VRAM analytical flythrough mode.
  world.setTier(2);
  assert.equal(world.nebulaState().stage, 'analytical');
  assert.deepEqual(world.nebulaState().grid, [0, 0, 0]);
  assert.equal(world.nebulaState().steps, 0);

  // Safe double dispose.
  world.dispose();
  world.dispose();

  // Headless / WebGL 2 renderer degrades directly to analytical flythrough mode with zero throws.
  const glWorld = new NebulaWorld({ id: 'nebula', renderer: { backend: { isWebGLBackend: true } }, uniforms: u });
  glWorld.build();
  assert.equal(glWorld.nebulaState().stage, 'analytical');
  glWorld.update(1 / 60, {});
  glWorld.dispose();
});
