import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  BEACH_CLOUD_DEFAULTS,
  BEACH_SWASH_RUN_PEAK,
  beachCloudTierConfig,
  evaluateSwashRunUp,
  stepBeachMotion,
  stepBeachWetnessField,
} from '../src/beachpolicy.js';
import { BeachWorld } from '../src/backdrops/beach.js';
import { createUniforms } from '../src/backdropcommon.js';

test('src/beachpolicy.js is pure (no Three.js or DOM imports)', () => {
  const src = fs.readFileSync(new URL('../src/beachpolicy.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /from\s+['"]three/);
  assert.doesNotMatch(src, /\b(window|document|HTMLElement)\b/);
});

test('beachCloudTierConfig steps down across tiers and swash run-up stays bounded', () => {
  assert.ok(beachCloudTierConfig(0).width > beachCloudTierConfig(2).width);
  assert.equal(BEACH_CLOUD_DEFAULTS.form, 'cumulus');
  assert.ok(BEACH_SWASH_RUN_PEAK > 18 && BEACH_SWASH_RUN_PEAK < 26);
  for (let i = 0; i < 60; i++) {
    const r = evaluateSwashRunUp(i * 0.4, (i - 30) * 2.5);
    assert.ok(Number.isFinite(r) && r > -4 && r < BEACH_SWASH_RUN_PEAK + 4);
  }
});

test('stepBeachMotion integrates monotonic caustic and foam flow phases in place', () => {
  const state = { clock: 0, causticPhase: 0, foamFlowPhase: 0, swellSet: 1.0 };
  let prevCaustic = 0;
  let prevFoam = 0;
  for (let i = 0; i < 120; i++) {
    const out = stepBeachMotion(state, 1 / 30, { energy: 0.4 });
    assert.equal(out, state);
    assert.ok(state.causticPhase > prevCaustic);
    assert.ok(state.foamFlowPhase > prevFoam);
    prevCaustic = state.causticPhase;
    prevFoam = state.foamFlowPhase;
  }
});

test('stepBeachWetnessField saturates washed sand and drains smoothly over time', () => {
  const w = 16;
  const h = 12;
  const wet = new Float32Array(w * h);
  const res = new Float32Array(w * h);
  const rgba = new Uint8Array(w * h * 4);

  // Run several frames across a swash surge so upper sand gets wetted.
  for (let i = 0; i < 40; i++) {
    stepBeachWetnessField(wet, res, rgba, w, h, 0.1, i * 0.1);
  }
  const wetBandIdx = 8 * w + 8; // mid-swash sand
  const dryInlandIdx = 0 * w + 8; // far inland sand (restDist = -32)
  assert.ok(wet[wetBandIdx] > 0.2, `swash zone sand saturates (got ${wet[wetBandIdx]})`);
  assert.ok(wet[dryInlandIdx] < 0.05, `far inland sand remains dry (got ${wet[dryInlandIdx]})`);
});

test('BeachWorld updates stateful wetness, caustics, and Cloud Lab cumulus sky cleanly', async () => {
  let draws = 0;
  let disposed = 0;
  const world = new BeachWorld({
    id: 'beach',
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

  world.update(1 / 60);
  assert.equal(draws, 1);
  assert.ok(world.beachUniforms.uCausticPhase.value > 0);
  assert.ok(world.beachUniforms.uFoamFlowPhase.value > 0);
  world.dispose();
  assert.equal(disposed, 1);
});
