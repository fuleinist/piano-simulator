import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PerspectiveCamera, Scene, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu';
import {
  OCEAN_CLOUD_DEFAULTS,
  OCEAN_RENDER_PARAMS,
  OCEAN_SPECTRUM,
  buildOceanMicroTexture,
  oceanCloudTierConfig,
  oceanDispersionOmega,
  oceanFresnelSchlick,
  oceanJacobian,
  oceanSeaStateEnvelope,
  oceanSmithLambda,
  stepOceanFoamField,
  stepOceanMotion,
} from '../src/oceanpolicy.js';
import { OceanWorld } from '../src/backdrops/ocean.js';
import { createUniforms } from '../src/backdropcommon.js';

function compileOceanWGSL(mesh) {
  const renderer = new WebGPURenderer({
    canvas: { width: 1, height: 1, style: {}, addEventListener() {}, removeEventListener() {} },
  });
  renderer._bindings = { getSharedBindGroup: (g) => g };
  renderer.hasFeature = () => true;
  renderer.backend.capabilities.getUniformBufferLimit = () => 65536;
  const builder = new WGSLNodeBuilder(mesh, renderer);
  builder.camera = new PerspectiveCamera();
  builder.scene = new Scene();
  builder.build();
  return { vertex: builder.vertexShader, fragment: builder.fragmentShader };
}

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

test('ocean physics helpers match web-ocean dispersion, Jacobian, Fresnel, and Smith masking invariants', () => {
  // Gravity + capillary dispersion increases monotonically with wavenumber k.
  assert.equal(oceanDispersionOmega(0), 0);
  assert.ok(oceanDispersionOmega(0.5) > oceanDispersionOmega(0.1));
  assert.ok(oceanDispersionOmega(400) > Math.sqrt(9.81 * 400), 'capillary term boosts short-wave omega');

  // Jacobian determinant equals 1 on flat water and drops under crest compression/shear.
  assert.equal(oceanJacobian(0, 0, 0), 1);
  assert.ok(oceanJacobian(-0.35, -0.25, 0.12) < OCEAN_RENDER_PARAMS.foamJacobianThreshold);

  // Schlick Fresnel for water (n = 1.333): 0.02 at normal incidence, 1.0 at grazing.
  assert.ok(Math.abs(oceanFresnelSchlick(1) - 0.02) < 1e-6);
  assert.ok(Math.abs(oceanFresnelSchlick(0) - 1.0) < 1e-6);
  assert.ok(oceanFresnelSchlick(0.2) > oceanFresnelSchlick(0.8));

  // Smith masking Lambda vanishes at steep angles (a >= 1.6) and rises at grazing angles.
  assert.equal(oceanSmithLambda(2.5, 0.01), 0);
  assert.ok(oceanSmithLambda(0.08, 0.04) > 0.2);
});

test('buildOceanMicroTexture deterministically bakes tileable 4-channel bubble-lace, gust, and streak maps', () => {
  const size = 32;
  const a = buildOceanMicroTexture(size);
  const b = buildOceanMicroTexture(size);
  assert.equal(a.length, size * size * 4);
  assert.deepEqual(a, b, 'micro-texture generation is deterministic');

  for (let ch = 0; ch < 4; ch++) {
    let minV = 255;
    let maxV = 0;
    for (let i = ch; i < a.length; i += 4) {
      if (a[i] < minV) minV = a[i];
      if (a[i] > maxV) maxV = a[i];
    }
    assert.ok(maxV - minV > 40, `channel ${ch} has meaningful dynamic range (${minV}..${maxV})`);
  }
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

test('stepOceanFoamField advects and decays persistent foam cover and crest freshness cleanly without NaN', () => {
  const size = 16;
  let a = new Float32Array(size * size);
  let b = new Float32Array(size * size);
  let fa = new Float32Array(size * size);
  let fb = new Float32Array(size * size);
  const rgba = new Uint8Array(size * size * 4);
  for (let i = 0; i < 30; i++) {
    stepOceanFoamField(a, b, rgba, size, 1 / 30, i * 0.25, 1.15, fa, fb);
    [a, b] = [b, a];
    [fa, fb] = [fb, fa];
  }
  let maxCover = 0;
  let maxFresh = 0;
  for (let i = 0; i < a.length; i++) {
    assert.ok(Number.isFinite(a[i]) && a[i] >= 0 && a[i] <= 1);
    assert.ok(Number.isFinite(fa[i]) && fa[i] >= 0 && fa[i] <= 1);
    if (a[i] > maxCover) maxCover = a[i];
    if (fa[i] > maxFresh) maxFresh = fa[i];
  }
  assert.ok(maxCover > 0.05, `persistent foam accumulates visible trails (max=${maxCover})`);
  assert.ok(maxFresh > 0.05, `fresh crest foam injects cleanly (max=${maxFresh})`);
});

test('OceanWorld scales 10/6/3 cascades across tiers, compiles web-ocean WGSL shaders, and disposes cleanly', async () => {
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

  const water = world.group.getObjectByName('ocean:water');
  assert.ok(water, 'ocean:water mesh exists');
  const compiled = compileOceanWGSL(water);
  assert.ok(compiled.vertex.includes('vJacobian'), 'vertex stage emits full Jacobian varying');
  assert.ok(compiled.vertex.includes('vWaveHeight'), 'vertex stage emits wave height varying for SSS');
  assert.ok(compiled.fragment.includes('vJacobian'), 'fragment stage consumes Jacobian varying for whitecaps');
  assert.ok(compiled.fragment.includes('dpdx') && compiled.fragment.includes('dpdy'), 'fragment stage compiles LEAN slope-derivative specular AA');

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
