import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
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
import {
  BACKDROPS,
  BACKDROP_ORDER,
  MAX_BUDGET,
  WORLD_BUDGETS,
  budgetFor,
  fitsBudget,
} from '../src/backdroppolicy.js';
import {
  createUniforms,
  createCompositeMaterial,
} from '../src/backdropcommon.js';
import {
  WORLD_IDS,
  World,
  worldFor,
  createWorld,
} from '../src/backdrops/index.js';
import { Backdrop } from '../src/backdrop.js';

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

function buildHeadlessWorld(id, uniforms = createUniforms()) {
  const WorldClass = worldFor(id);
  const world = new WorldClass({
    id,
    scene: null,
    camera: null,
    renderer: null,
    uniforms,
    policy: null,
  });
  world.build();
  return world;
}

test('WORLD_IDS matches BACKDROP_ORDER and worldFor rejects unknown ids', () => {
  assert.deepEqual(WORLD_IDS, BACKDROP_ORDER);
  assert.throws(() => worldFor('nonexistent'), /Unknown backdrop world id/);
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

test('every id in the registry builds headless with a non-empty group and valid plate material', async () => {
  const u = createUniforms();
  for (const id of WORLD_IDS) {
    const WorldClass = worldFor(id);
    const world = new WorldClass({ id, scene: null, camera: null, renderer: null, uniforms: u, policy: null });
    assert.ok(world instanceof World, `${id} extends World`);
    assert.equal(world.id, id);
    assert.ok(world.group instanceof THREE.Group, `${id} exposes a THREE.Group`);

    world.build();
    await world.ready;

    assert.ok(world.group.children.length > 0, `${id} group is non-empty after build()`);
    const mesh = world.group.children[0];
    assert.ok(mesh.isMesh, `${id} mounts a plate mesh`);
    const mat = mesh.material;
    assert.ok(mat instanceof MeshBasicNodeMaterial, `${id} uses MeshBasicNodeMaterial`);
    assert.ok(mat.colorNode && mat.colorNode.isNode, `${id} has colorNode`);
    assert.equal(mat.lights, false, `${id} is unlit`);
    assert.equal(mat.fog, false, `${id} does not apply stage fog twice`);
    assert.equal(mat.toneMapped, false, `${id} does not tone-map twice`);
    assert.equal(mat.depthWrite, true, `${id} writes depth`);

    // setTier and update must work without rebuilding or throwing.
    world.setTier(2);
    assert.equal(world.group.children[0], mesh, `${id} setTier does not rebuild`);
    world.update(1 / 60, { tier: 2, uniforms: u });

    world.dispose();
  }
});

test('cost() keeps the per-scene budgets and resets cleanly between calls', () => {
  const u = createUniforms();
  const costOf = (id) => {
    const w = createWorld(id, { uniforms: u });
    const c = w.cost();
    w.dispose();
    return c;
  };

  assert.deepEqual(costOf('off'), { fbm: 0, vnoise: 0, loops: 0, textures: 0 });
  assert.deepEqual(costOf('clouds'), { fbm: 6, vnoise: 0, loops: 1, textures: 1 });
  assert.deepEqual(costOf('ocean'), { fbm: 2, vnoise: 1, loops: 0, textures: 1 });
  assert.deepEqual(costOf('stars'), { fbm: 2, vnoise: 0, loops: 0, textures: 1 });
  assert.deepEqual(costOf('dunes'), { fbm: 1, vnoise: 3, loops: 0, textures: 0 });
  assert.deepEqual(costOf('impasto'), { fbm: 5, vnoise: 0, loops: 0, textures: 0 });
  assert.deepEqual(costOf('swirl'), { fbm: 2, vnoise: 0, loops: 0, textures: 1 });
  assert.deepEqual(costOf('stage'), { fbm: 2, vnoise: 0, loops: 1, textures: 2 });

  // Calling twice on the same world instance must not accumulate counts.
  const clouds = createWorld('clouds', { uniforms: u });
  assert.deepEqual(clouds.cost(), { fbm: 6, vnoise: 0, loops: 1, textures: 1 });
  assert.deepEqual(clouds.cost(), { fbm: 6, vnoise: 0, loops: 1, textures: 1 });
  clouds.dispose();

  for (const id of ['impasto', 'swirl', 'stage']) {
    const c = costOf(id);
    assert.ok(c.fbm <= 6, `${id} fbm ${c.fbm} <= 6`);
    assert.ok(c.loops <= 1, `${id} loops ${c.loops} <= 1`);
  }
});

test('budget() for every world fits fitsBudget, and WORLD_BUDGETS sits under MAX_BUDGET', () => {
  for (const id of WORLD_IDS) {
    const declared = WORLD_BUDGETS[id];
    assert.ok(declared, `WORLD_BUDGETS has an entry for ${id}`);
    assert.ok(declared.objects <= MAX_BUDGET.objects, `${id} objects ceiling <= MAX_BUDGET`);
    assert.ok(declared.triangles <= MAX_BUDGET.triangles, `${id} triangles ceiling <= MAX_BUDGET`);
    assert.ok(declared.particles <= MAX_BUDGET.particles, `${id} particles ceiling <= MAX_BUDGET`);
    assert.deepEqual(worldFor(id).budget, budgetFor(id), `${id} static budget matches policy`);

    const world = buildHeadlessWorld(id);
    const measured = world.budget();
    assert.deepEqual(measured, { objects: 1, triangles: 2, particles: 0 }, `${id} plate budget`);
    assert.equal(fitsBudget(id, measured), true, `${id} measured budget fits policy`);
    world.dispose();
  }
});

test('dispose() empties the group and is safe to call twice without freeing shared textures', () => {
  const sharedKey = new DataTexture(new Uint8Array(88), 88, 1, RedFormat, UnsignedByteType);
  let keyDisposed = false;
  sharedKey.dispose = () => { keyDisposed = true; };
  const u = createUniforms({ keyTexture: sharedKey });

  for (const id of WORLD_IDS) {
    const world = buildHeadlessWorld(id, u);
    assert.ok(world.group.children.length > 0, `${id} built before dispose`);
    world.dispose();
    assert.equal(world.group.children.length, 0, `${id} group emptied on dispose`);
    assert.deepEqual(world.budget(), { objects: 0, triangles: 0, particles: 0 });
    assert.doesNotThrow(() => world.dispose(), `${id} second dispose is a no-op`);
    assert.equal(world.group.children.length, 0);
  }
  assert.equal(keyDisposed, false, 'world dispose must not free the shared MIDI key texture');
});

test('each world declares and reads the exact MIDI uniforms and only samples uKeyTexture', () => {
  const u = createUniforms();
  const expectedMidi = {
    off: [],
    clouds: ['uEnergy', 'uPitchBalance', 'uKeyTexture'],
    ocean: ['uEnergy', 'uKeyTexture'],
    stars: ['uEnergy', 'uSustain', 'uKeyTexture'],
    dunes: ['uEnergy', 'uSustain'],
    impasto: ['uEnergy', 'uPitchBalance'],
    swirl: ['uSustain', 'uKeyTexture'],
    stage: ['uEnergy', 'uKeyTexture'],
  };

  for (const id of WORLD_IDS) {
    const WorldClass = worldFor(id);
    assert.equal(WorldClass.label, BACKDROPS[id].label, `${id} static label matches policy`);
    assert.deepEqual([...WorldClass.midiUniforms].sort(), [...expectedMidi[id]].sort(), `${id} declared MIDI uniforms`);

    const world = createWorld(id, { uniforms: u });
    const usage = world.usage();
    assert.deepEqual([...usage.midiUniforms].sort(), [...expectedMidi[id]].sort(), `${id} measured MIDI uniforms`);
    assert.ok(usage.samplers.length <= 1, `${id} uses at most one sampler`);
    if (usage.samplers.length === 1) {
      assert.equal(usage.samplers[0], 'uKeyTexture', `${id} only samples uKeyTexture`);
    }
    assert.equal(usage.cost.textures, usage.keyReads, `${id} texture count equals key-strip reads`);
    world.dispose();
  }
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

test('every world compiles cleanly to WGSL with exact column-major ROT and ACES matrices', () => {
  const u = createUniforms();
  for (const id of WORLD_IDS) {
    const world = buildHeadlessWorld(id, u);
    const mat = world.group.children[0].material;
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
    world.dispose();
  }
});

test('Backdrop orchestrator degrades without renderer, mounts incoming on set(), and unmounts/disposes outgoing after fade', () => {
  const stageScene = new THREE.Scene();
  stageScene.fog = new THREE.Fog(0x07090f, 70, 160);
  const floor = { visible: true };

  // Headless construction with renderer === null must not throw.
  const backdrop = new Backdrop(null, stageScene, null, null, floor, null);
  assert.deepEqual(backdrop.worlds(), [...WORLD_IDS]);
  assert.deepEqual(backdrop.live(), ['off']);
  assert.equal(backdrop.planeScene.children.length, 1);
  assert.deepEqual(backdrop.programs(), { count: WORLD_IDS.length, compiled: false });

  // set('clouds') mounts incoming world alongside outgoing 'off'.
  backdrop.set('clouds');
  assert.equal(backdrop.id, 'clouds');
  assert.equal(backdrop.fade, 0);
  assert.deepEqual(backdrop.live(), ['off', 'clouds']);
  assert.equal(backdrop.planeScene.children.length, 2);
  assert.equal(floor.visible, false);
  assert.equal(backdrop.quad.visible, true);
  assert.equal(backdrop.shadow.visible, true);

  // Halfway through the 0.6s fade: both worlds remain mounted.
  backdrop.prepare(0.3);
  assert.ok(backdrop.fade > 0 && backdrop.fade < 1);
  assert.deepEqual(backdrop.live(), ['off', 'clouds']);
  assert.equal(backdrop.planeScene.children.length, 2);
  const outgoingRef = backdrop._outgoing;
  assert.ok(outgoingRef && outgoingRef.group.children.length > 0);

  // Completing the fade unmounts and disposes the outgoing world.
  backdrop.prepare(0.3);
  assert.equal(backdrop.fade, 1);
  assert.deepEqual(backdrop.live(), ['clouds']);
  assert.equal(backdrop.planeScene.children.length, 1);
  assert.equal(outgoingRef.group.children.length, 0, 'outgoing world was disposed');

  // Interrupting a fade mid-flight never leaves more than two live worlds.
  backdrop.set('ocean');
  assert.deepEqual(backdrop.live(), ['clouds', 'ocean']);
  backdrop.prepare(0.2);
  backdrop.set('stars');
  assert.deepEqual(backdrop.live(), ['ocean', 'stars']);
  assert.equal(backdrop.planeScene.children.length, 2);

  // Finishing the second fade leaves only 'stars'.
  backdrop.prepare(0.6);
  assert.deepEqual(backdrop.live(), ['stars']);
  assert.equal(backdrop.planeScene.children.length, 1);

  // Fading back to 'off' restores floor and hides quad once complete.
  backdrop.set('off');
  assert.deepEqual(backdrop.live(), ['stars', 'off']);
  backdrop.prepare(0.6);
  assert.deepEqual(backdrop.live(), ['off']);
  assert.equal(floor.visible, true);
  assert.equal(backdrop.quad.visible, false);

  // Dispose empties live worlds and is safe to call twice.
  backdrop.dispose();
  assert.deepEqual(backdrop.live(), []);
  assert.equal(backdrop.planeScene.children.length, 0);
  assert.doesNotThrow(() => backdrop.dispose());
});
