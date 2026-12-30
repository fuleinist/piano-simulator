import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PerspectiveCamera, Scene, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu';
import {
  OCEAN_CLOUD_DEFAULTS,
  OCEAN_RENDER_PARAMS,
  OCEAN_SPECTRUM,
  buildOceanMicroTexture,
  buildOceanSpectralMaps,
  oceanCloudTierConfig,
  oceanDispersionOmega,
  oceanFresnelSchlick,
  oceanJacobian,
  oceanSeaStateEnvelope,
  oceanSmithLambda,
  stepOceanFoamField,
  stepOceanMotion,
} from '../src/oceanpolicy.js';
import { BACKDROPS } from '../src/backdroppolicy.js';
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

test('OCEAN_SPECTRUM and midday lighting defaults are properly configured', () => {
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

  // Midday Cloud Lab presets (valid library keys, not golden-hour fallback).
  assert.equal(OCEAN_CLOUD_DEFAULTS.cloud, 'cumulus');
  assert.equal(OCEAN_CLOUD_DEFAULTS.lighting, 'alpine');
  assert.ok(OCEAN_CLOUD_DEFAULTS.elevation >= 30, 'midday cloud sun elevation >= 30 deg');
  assert.ok(oceanCloudTierConfig(0).width > oceanCloudTierConfig(2).width);

  // Midday sun vector in BACKDROPS.ocean is well above sunset horizon (> 30 deg).
  const [sx, sy, sz] = BACKDROPS.ocean.sun;
  const sunElevDeg = (Math.atan2(sy, Math.hypot(sx, sz)) * 180) / Math.PI;
  assert.ok(sunElevDeg >= 30 && sunElevDeg <= 60, `midday sun elevation expected 30..60 deg, got ${sunElevDeg.toFixed(1)}`);
});

test('ocean physics helpers match web-ocean dispersion, Jacobian, Fresnel, and Smith masking invariants', () => {
  assert.equal(oceanDispersionOmega(0), 0);
  assert.ok(oceanDispersionOmega(0.5) > oceanDispersionOmega(0.1));
  assert.ok(oceanDispersionOmega(400) > Math.sqrt(9.81 * 400), 'capillary term boosts short-wave omega');

  assert.equal(oceanJacobian(0, 0, 0), 1);
  assert.ok(oceanJacobian(-0.35, -0.25, 0.12) < OCEAN_RENDER_PARAMS.foamJacobianThreshold);

  assert.ok(Math.abs(oceanFresnelSchlick(1) - 0.02) < 1e-6);
  assert.ok(Math.abs(oceanFresnelSchlick(0) - 1.0) < 1e-6);
  assert.ok(oceanFresnelSchlick(0.2) > oceanFresnelSchlick(0.8));

  assert.equal(oceanSmithLambda(2.5, 0.01), 0);
  assert.ok(oceanSmithLambda(0.08, 0.04) > 0.2);
});

test('buildOceanSpectralMaps synthesizes deterministic 2D JONSWAP slopes and valid LEAN second moments', () => {
  const a = buildOceanSpectralMaps(32);
  const b = buildOceanSpectralMaps(32);
  assert.equal(a.size, 32);
  assert.equal(a.derivData.length, 32 * 32 * 4);
  assert.equal(a.momentData.length, 32 * 32 * 4);
  assert.deepEqual(a.derivData, b.derivData, 'spectral derivative map is deterministic');
  assert.deepEqual(a.momentData, b.momentData, 'spectral moment map is deterministic');

  const n = 32 * 32;
  let sumX = 0;
  let sumZ = 0;
  let sumX2 = 0;
  let sumZ2 = 0;
  let sumXZ = 0;
  let sumMomX = 0;
  let sumMomZ = 0;
  for (let i = 0; i < n; i++) {
    const p4 = i * 4;
    const sx = (a.derivData[p4] / 255) * 2 - 1;
    const sz = (a.derivData[p4 + 1] / 255) * 2 - 1;
    const mx = a.momentData[p4] / 255;
    const mz = a.momentData[p4 + 1] / 255;
    assert.ok(Math.abs(mx - sx * sx) < 0.02, `moment R matches sx^2 (${mx} vs ${sx * sx})`);
    assert.ok(Math.abs(mz - sz * sz) < 0.02, `moment G matches sz^2 (${mz} vs ${sz * sz})`);
    sumX += sx;
    sumZ += sz;
    sumX2 += sx * sx;
    sumZ2 += sz * sz;
    sumXZ += sx * sz;
    sumMomX += mx;
    sumMomZ += mz;
  }
  const meanX = sumX / n;
  const meanZ = sumZ / n;
  const varX = sumX2 / n - meanX * meanX;
  const varZ = sumZ2 / n - meanZ * meanZ;
  const corr = (sumXZ / n - meanX * meanZ) / Math.sqrt(Math.max(varX * varZ, 1e-9));

  assert.ok(varX > 0.02 && varZ > 0.02, `both X and Z slopes have strong variance (${varX.toFixed(4)}, ${varZ.toFixed(4)})`);
  assert.ok(Math.abs(corr) < 0.6, `2D wave slopes are not locked to a 45-deg diagonal (corr=${corr.toFixed(3)})`);
  assert.ok(sumMomX / n >= meanX * meanX, 'global LEAN variance X is non-negative');
  assert.ok(sumMomZ / n >= meanZ * meanZ, 'global LEAN variance Z is non-negative');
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

test('OceanWorld scales 10/6/3 cascades across tiers, compiles spectral LEAN WGSL shaders, and disposes cleanly', async () => {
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
  const texBindings = (compiled.fragment.match(/texture_2d<f32>/g) || []).length;
  assert.ok(texBindings >= 6, `fragment stage binds deriv, moment, micro, foam, cloud, and key textures (found ${texBindings})`);
  assert.equal(world._derivTex.generateMipmaps, true, '2D spectral derivative map enables hardware mipmaps');
  assert.equal(world._momentTex.generateMipmaps, true, '2D spectral LEAN moment map enables hardware mipmaps');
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
