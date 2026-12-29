import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  LAKE_CLOUD_DEFAULTS,
  lakeBreezeEnvelope,
  lakeCloudTierConfig,
  lakeRidgeHeight,
  stepLakeMotion,
} from '../src/lakepolicy.js';
import { LakeWorld } from '../src/backdrops/lake.js';
import { createUniforms } from '../src/backdropcommon.js';

test('src/lakepolicy.js is pure (no Three.js or DOM imports)', () => {
  const src = fs.readFileSync(new URL('../src/lakepolicy.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /from\s+['"]three/);
  assert.doesNotMatch(src, /\b(window|document|HTMLElement)\b/);
});

test('lakeCloudTierConfig scales down resolution and quality cleanly across tiers 0, 1, 2', () => {
  const t0 = lakeCloudTierConfig(0);
  const t1 = lakeCloudTierConfig(1);
  const t2 = lakeCloudTierConfig(2);
  assert.ok(t0.width > t1.width && t1.width > t2.width);
  assert.ok(t0.height > t1.height && t1.height > t2.height);
  assert.ok(t0.quality > t1.quality && t1.quality > t2.quality);
  assert.equal(LAKE_CLOUD_DEFAULTS.preset, 'gold');
});

test('lakeRidgeHeight produces bounded dual-layer mountain profiles with sun saddle', () => {
  for (const layer of [0, 1]) {
    for (let i = -30; i <= 30; i++) {
      const h = lakeRidgeHeight((i / 30) * Math.PI, layer);
      assert.ok(Number.isFinite(h) && h >= 0.04 && h <= 1.0, `layer ${layer} h=${h} bounded`);
    }
    const sunSaddle = lakeRidgeHeight(-0.13, layer);
    const rightPeak = lakeRidgeHeight(0.28, layer);
    assert.ok(rightPeak > sunSaddle, `layer ${layer} dips behind sun (${sunSaddle}) vs right peaks (${rightPeak})`);
  }
});

test('stepLakeMotion integrates monotonic C1 flow, ripple, breeze, and mist phases without allocating', () => {
  const state = { clock: 0, flowPhase: 0, ripplePhase: 0, breezePhase: 0, mistPhase: 0, breezeStrength: 0 };
  let prevFlow = 0;
  let prevRipple = 0;
  let prevBreeze = 0;
  let prevMist = 0;
  let minBreeze = Infinity;
  let maxBreeze = -Infinity;

  for (let i = 0; i < 300; i++) {
    const out = stepLakeMotion(state, 1 / 30, { flowSpeed: 0.38, rippleSpeed: 0.62, windScale: 1.0 });
    assert.equal(out, state, 'mutates state in place');
    assert.ok(state.flowPhase > prevFlow, 'flowPhase strictly increases');
    assert.ok(state.ripplePhase > prevRipple, 'ripplePhase strictly increases');
    assert.ok(state.breezePhase > prevBreeze, 'breezePhase strictly increases');
    assert.ok(state.mistPhase > prevMist, 'mistPhase strictly increases');
    prevFlow = state.flowPhase;
    prevRipple = state.ripplePhase;
    prevBreeze = state.breezePhase;
    prevMist = state.mistPhase;
    minBreeze = Math.min(minBreeze, state.breezeStrength);
    maxBreeze = Math.max(maxBreeze, state.breezeStrength);
  }
  assert.ok(minBreeze >= 0.17 && maxBreeze <= 1.05 && maxBreeze - minBreeze > 0.4, 'breeze varies smoothly');
  assert.ok(lakeBreezeEnvelope(0) >= 0.18 && lakeBreezeEnvelope(0) <= 1.0);
});

test('LakeWorld mounts dual mountain layers, integrates cat-paw breeze uniforms, and handles Cloud Lab sky cleanly', async () => {
  let drawCalls = 0;
  let disposed = 0;
  const mockCanvas = { width: 0, height: 0 };
  const world = new LakeWorld({
    id: 'lake',
    uniforms: createUniforms(),
    createCanvas: () => mockCanvas,
    createCloudRenderer: async () => ({
      draw() { drawCalls += 1; },
      dispose() { disposed += 1; },
    }),
  });
  world.build();
  await world.ready;
  await new Promise((r) => setTimeout(r, 10));

  assert.ok(world.group.getObjectByName('lake:mountains'), 'far alpine mountain ring mounted');
  assert.ok(world.group.getObjectByName('lake:foothills'), 'closer foothill ring mounted');
  assert.ok(world.group.getObjectByName('lake:surface'), 'mirror lake surface mounted');

  world.update(1 / 60);
  world.update(1 / 60);
  assert.equal(drawCalls, 2, 'Cloud Lab volumetric sky updates each frame');
  assert.ok(world.lakeUniforms.uFlowPhase.value > 0, 'flow phase advances');
  assert.ok(world.lakeUniforms.uBreezePhase.value > 0, 'cat-paw breeze phase advances');
  assert.equal(world._uCloudReady.value, 1, 'volumetric sky ready flag set after draw');

  world.dispose();
  assert.equal(disposed, 1, 'Cloud Lab renderer disposed cleanly');
});
