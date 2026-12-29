import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  OCEAN_CLOUD_DEFAULTS,
  OCEAN_SPECTRUM,
  oceanCloudTierConfig,
  oceanSeaStateEnvelope,
  stepOceanFoamField,
  stepOceanMotion,
} from '../src/oceanpolicy.js';
import { OceanWorld } from '../src/backdrops/ocean.js';
import { createUniforms } from '../src/backdropcommon.js';

test('src/oceanpolicy.js is pure (no Three.js or DOM imports)', () => {
  const src = fs.readFileSync(new URL('../src/oceanpolicy.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /from\s+['"]three/);
  assert.doesNotMatch(src, /\b(window|document|HTMLElement)\b/);
});

test('OCEAN_SPECTRUM defines 10 JONSWAP-ordered unit-direction cascades with monotonic frequency & dispersion', () => {
  assert.equal(OCEAN_SPECTRUM.length, 10);
  let prevFreq = 0;
  let prevSpeed = 0;
  let weightSum = 0;
  for (const w of OCEAN_SPECTRUM) {
    const len = Math.hypot(w.dir[0], w.dir[1]);
    assert.ok(Math.abs(len - 1) < 0.01, `wave direction unit length (${len})`);
    assert.ok(w.freq > prevFreq, 'frequency increases across cascades');
    assert.ok(w.speed > prevSpeed, 'phase speed follows deep-water dispersion');
    prevFreq = w.freq;
    prevSpeed = w.speed;
    weightSum += w.weight;
  }
  assert.ok(Math.abs(weightSum - 1.0) < 0.02, `spectral weights sum near 1 (${weightSum})`);
  assert.equal(OCEAN_CLOUD_DEFAULTS.preset, 'dusk');
  assert.ok(oceanCloudTierConfig(0).width > oceanCloudTierConfig(2).width);
});

test('stepOceanMotion integrates monotonic C1 swell, chop, and foam phases with smooth sea-state breathing', () => {
  const state = { clock: 0, swellPhase: 0, chopPhase: 0, foamPhase: 0, seaState: 1.0 };
  let prevSwell = 0;
  let prevChop = 0;
  let prevFoam = 0;
  for (let i = 0; i < 200; i++) {
    const out = stepOceanMotion(state, 1 / 30, { energy: i % 40 < 20 ? 0.8 : 0.1 });
    assert.equal(out, state);
    assert.ok(state.swellPhase > prevSwell, 'swellPhase strictly increases');
    assert.ok(state.chopPhase > prevChop, 'chopPhase strictly increases');
    assert.ok(state.foamPhase > prevFoam, 'foamPhase strictly increases');
    prevSwell = state.swellPhase;
    prevChop = state.chopPhase;
    prevFoam = state.foamPhase;
  }
  const env = oceanSeaStateEnvelope(4.0);
  assert.ok(env >= 0.72 && env <= 1.32);
});

test('stepOceanFoamField advects and decays persistent foam trails cleanly without NaN', () => {
  const size = 16;
  let a = new Float32Array(size * size);
  let b = new Float32Array(size * size);
  const rgba = new Uint8Array(size * size * 4);
  for (let i = 0; i < 30; i++) {
    stepOceanFoamField(a, b, rgba, size, 1 / 30, i * 0.25, 1.15);
    const tmp = a; a = b; b = tmp;
  }
  let maxVal = 0;
  for (let i = 0; i < a.length; i++) {
    assert.ok(Number.isFinite(a[i]) && a[i] >= 0 && a[i] <= 1);
    if (a[i] > maxVal) maxVal = a[i];
  }
  assert.ok(maxVal > 0.05, `persistent foam accumulates visible trails (max=${maxVal})`);
});

test('OceanWorld scales 10/6/3 cascades across tiers, updates persistent foam, and disposes Cloud Lab cleanly', async () => {
  let draws = 0;
  let disposed = 0;
  const world = new OceanWorld({
    id: 'ocean',
    uniforms: createUniforms(),
    createCanvas: () => ({ width: 0, height: 0 }),
    createCloudRenderer: async () => ({
      draw() { draws += 1; },
      dispose() { disposed += 1; },
    }),
  });
  world.build();
  await world.ready;
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(world.waveCount, 10);
  world.setTier(1);
  assert.equal(world.waveCount, 6);
  world.setTier(2);
  assert.equal(world.waveCount, 3);

  world.update(1 / 60);
  assert.equal(draws, 1);
  assert.ok(world.oceanUniforms.uSwellPhase.value > 0);
  world.dispose();
  assert.equal(disposed, 1);
});
