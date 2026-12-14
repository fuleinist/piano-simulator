import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DataTexture,
  Mesh,
  MeshBasicNodeMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  RedFormat,
  RGBAFormat,
  Scene,
  UnsignedByteType,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu';
import { BACKDROP_ORDER } from '../src/backdroppolicy.js';
import {
  SCENE_IDS,
  createUniforms,
  createSceneMaterial,
  createCompositeMaterial,
  sceneCost,
  sceneUsage,
} from '../src/backdropnodes.js';

function compileWGSL(material) {
  const renderer = new WebGPURenderer({
    canvas: { width: 1, height: 1, style: {}, addEventListener() {}, removeEventListener() {} },
  });
  renderer._bindings = { getSharedBindGroup: (g) => g };
  renderer.hasFeature = () => true;
  const mesh = new Mesh(new PlaneGeometry(2, 2), material);
  const builder = new WGSLNodeBuilder(mesh, renderer);
  builder.camera = new PerspectiveCamera();
  builder.scene = new Scene();
  builder.build();
  return {
    vertex: builder.vertexShader,
    fragment: builder.fragmentShader,
  };
}

test('SCENE_IDS matches BACKDROP_ORDER', () => {
  assert.deepEqual(SCENE_IDS, BACKDROP_ORDER);
});

test('createUniforms exposes all shared uniform nodes with writable .value', () => {
  const u = createUniforms();
  const expectedKeys = [
    'uTime', 'uOctaves', 'uMarch', 'uSunDir', 'uSunColor', 'uFogColor',
    'uFogNear', 'uFogFar', 'uExposure', 'uOffColor', 'uWind', 'uDrift',
    'uSpin', 'uEnergy', 'uPitchBalance', 'uSustain', 'uKeyTexture', 'uThemeMix',
  ];
  for (const key of expectedKeys) {
    assert.ok(u[key] && u[key].isNode, `${key} is a TSL node`);
    assert.ok('value' in u[key], `${key} has a .value property`);
  }
  assert.equal(u.uOctaves.value, 5);
  assert.equal(u.uOctaves.nodeType, 'int');
  assert.equal(u.uMarch.value, 8);
  assert.equal(u.uMarch.nodeType, 'int');
  assert.ok(u.uKeyTexture.isTextureNode, 'uKeyTexture is a TextureNode');
  assert.equal(u.uKeyTexture.value.image.width, 1);
  assert.equal(u.uKeyTexture.value.image.height, 1);

  // Writable .value contract matching src/backdrop.js per-frame updates.
  u.uTime.value = 12.5;
  u.uOctaves.value = 3;
  u.uMarch.value = 0;
  u.uSunDir.value.set(1, 2, 3).normalize();
  u.uSunColor.value.setHex(0xffb36b);
  u.uFogColor.value.setHex(0xe8a978);
  u.uFogNear.value = 40;
  u.uFogFar.value = 200;
  u.uExposure.value = 1.25;
  u.uWind.value.set(0.5, 0.5);
  u.uDrift.value = 0.2;
  u.uSpin.value = 0.01;
  u.uEnergy.value = 0.7;
  u.uPitchBalance.value = 0.3;
  u.uSustain.value = 1.0;
  u.uThemeMix.value = 0.5;
  assert.equal(u.uTime.value, 12.5);
  assert.equal(u.uOctaves.value, 3);
  assert.equal(u.uMarch.value, 0);
  assert.equal(u.uThemeMix.value, 0.5);

  // Passing an explicit key texture binds it straight to the texture node.
  const strip = new DataTexture(new Uint8Array(88), 88, 1, RedFormat, UnsignedByteType);
  const withKey = createUniforms({ keyTexture: strip });
  assert.equal(withKey.uKeyTexture.value, strip);
});

test('every id in SCENE_IDS builds an unlit, unfogged, untonemapped MeshBasicNodeMaterial with a colorNode', () => {
  const u = createUniforms();
  for (const id of SCENE_IDS) {
    const mat = createSceneMaterial(id, u);
    assert.ok(mat instanceof MeshBasicNodeMaterial, `${id} is MeshBasicNodeMaterial`);
    assert.ok(mat.colorNode && mat.colorNode.isNode, `${id} has colorNode`);
    assert.equal(mat.lights, false, `${id} is unlit`);
    assert.equal(mat.fog, false, `${id} does not apply stage fog twice`);
    assert.equal(mat.toneMapped, false, `${id} does not tone-map twice`);
    assert.equal(mat.depthWrite, true, `${id} writes depth`);
  }
  assert.throws(() => createSceneMaterial('nonexistent', u), /Unknown backdrop scene id/);
});

test('sceneCost matches GLSL-era budgets and resets cleanly between calls', () => {
  const u = createUniforms();
  assert.deepEqual(sceneCost('off', u), { fbm: 0, vnoise: 0, loops: 0, textures: 0 });
  assert.deepEqual(sceneCost('clouds', u), { fbm: 6, vnoise: 0, loops: 1, textures: 1 });
  assert.deepEqual(sceneCost('ocean', u), { fbm: 2, vnoise: 1, loops: 0, textures: 1 });
  assert.deepEqual(sceneCost('stars', u), { fbm: 2, vnoise: 0, loops: 0, textures: 1 });
  assert.deepEqual(sceneCost('dunes', u), { fbm: 1, vnoise: 3, loops: 0, textures: 0 });

  // Calling twice must not accumulate counts.
  assert.deepEqual(sceneCost('clouds', u), { fbm: 6, vnoise: 0, loops: 1, textures: 1 });

  // Fable presets stay within fbm <= 6 and loops <= 1.
  for (const id of ['impasto', 'swirl', 'stage']) {
    const cost = sceneCost(id, u);
    assert.ok(cost.fbm <= 6, `${id} fbm ${cost.fbm} <= 6`);
    assert.ok(cost.loops <= 1, `${id} loops ${cost.loops} <= 1`);
  }
  assert.deepEqual(sceneCost('impasto', u), { fbm: 5, vnoise: 0, loops: 0, textures: 0 });
  assert.deepEqual(sceneCost('swirl', u), { fbm: 2, vnoise: 0, loops: 0, textures: 1 });
  assert.deepEqual(sceneCost('stage', u), { fbm: 2, vnoise: 0, loops: 1, textures: 2 });
});

test('composite material uses uThemeMix, keeps both alphas, and divides colour by max(alpha, 1e-4)', () => {
  const u = createUniforms();
  const curTex = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  const prevTex = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  const mat = createCompositeMaterial(u, { current: curTex, previous: prevTex });

  assert.ok(mat instanceof MeshBasicNodeMaterial);
  assert.ok(mat.colorNode && mat.colorNode.isNode);
  assert.ok(mat.vertexNode && mat.vertexNode.isNode);
  assert.equal(mat.transparent, true);
  assert.equal(mat.depthWrite, false);
  assert.equal(mat.depthTest, true);
  assert.equal(mat.fog, false);
  assert.equal(mat.toneMapped, false);
  assert.equal(mat.lights, false);
  assert.equal(mat.userData.uniforms.uThemeMix, u.uThemeMix);
  assert.equal(mat.userData.uniforms.uCur.value, curTex);
  assert.equal(mat.userData.uniforms.uPrev.value, prevTex);

  const wgsl = compileWGSL(mat);
  assert.ok(wgsl.fragment.includes('uThemeMix'), 'composite WGSL uses uThemeMix');
  assert.ok(!wgsl.fragment.includes('uFade'), 'uFade is not used');
  assert.match(wgsl.fragment, /max\(\s*\w+\.w,\s*0\.0001\s*\)/, 'divides by max(alpha, 1e-4)');
  assert.match(
    wgsl.fragment,
    /mix\(\s*\w+\.w,\s*\w+\.w,\s*\w+\.uThemeMix\s*\)/,
    'mixes both target alphas with uThemeMix',
  );
  assert.ok(wgsl.vertex.includes('vec4<f32>( positionLocal.xy, 1.0, 1.0 )'), 'places quad on far plane');
});

test('each scene reads the MIDI uniforms the GLSL version read (via instrumented build)', () => {
  const u = createUniforms();
  const expectedMidi = {
    off: [],
    clouds: ['uEnergy', 'uKeyTexture'],
    ocean: ['uEnergy', 'uKeyTexture'],
    stars: ['uSustain', 'uEnergy', 'uKeyTexture'],
    dunes: ['uEnergy', 'uSustain'],
    impasto: ['uEnergy', 'uPitchBalance'],
    swirl: ['uSustain', 'uKeyTexture'],
    stage: ['uKeyTexture'],
  };

  for (const [id, required] of Object.entries(expectedMidi)) {
    const usage = sceneUsage(id, u);
    for (const name of required) {
      assert.ok(usage.midiUniforms.includes(name), `${id} reads ${name}`);
    }
  }
  assert.deepEqual(sceneUsage('off', u).midiUniforms, []);
});

test('only uKeyTexture is sampled and texture count matches key-strip reads', () => {
  const u = createUniforms();
  for (const id of SCENE_IDS) {
    const usage = sceneUsage(id, u);
    assert.ok(usage.samplers.length <= 1, `${id} uses at most one sampler`);
    if (usage.samplers.length === 1) {
      assert.equal(usage.samplers[0], 'uKeyTexture', `${id} only samples uKeyTexture`);
    }
    assert.equal(
      usage.cost.textures,
      usage.keyReads,
      `${id} texture count (${usage.cost.textures}) equals key-strip reads (${usage.keyReads})`,
    );
  }
});

test('every scene compiles cleanly to WGSL with exact column-major ROT and ACES matrices', () => {
  const u = createUniforms();
  for (const id of SCENE_IDS) {
    const mat = createSceneMaterial(id, u);
    const { fragment } = compileWGSL(mat);
    assert.ok(fragment.includes('fn main'), `${id} emits a WGSL fragment entry point`);
    if (id !== 'off') {
      assert.ok(
        fragment.includes('mat2x2<f32>( 0.8, 0.6, -0.6, 0.8 )'),
        `${id} emits column-major ROT so ROT * vec2(1,0) = vec2(0.8,0.6)`,
      );
      assert.ok(
        fragment.includes('mat3x3<f32>( 0.59719, 0.076, 0.0284, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777 )'),
        `${id} emits exact ACES input matrix`,
      );
      assert.ok(
        fragment.includes('mat3x3<f32>( 1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602 )'),
        `${id} emits exact ACES output matrix`,
      );
      assert.ok(fragment.includes('uOctaves'), `${id} uses uOctaves`);
    }
    if (id === 'clouds') {
      assert.ok(fragment.includes('uMarch'), 'clouds uses uMarch');
    } else {
      assert.ok(!fragment.includes('uMarch'), `${id} does not use uMarch`);
    }
  }
});
