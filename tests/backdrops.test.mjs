import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  DataTexture, Mesh, MeshBasicNodeMaterial, PerspectiveCamera, PlaneGeometry,
  RedFormat, RGBAFormat, Scene, UnsignedByteType, WebGPURenderer, WGSLNodeBuilder,
} from 'three/webgpu';
import {
  BACKDROPS, BACKDROP_ORDER, MAX_BUDGET, PLATE_Y, WORLD_BUDGETS,
  budgetFor, cameraFar, fitsBudget, plateSize,
} from '../src/backdroppolicy.js';
import { createUniforms, createCompositeMaterial } from '../src/backdropcommon.js';
import { WORLD_IDS, World, worldFor, createWorld } from '../src/backdrops/index.js';
import { measureGroupBudget } from '../src/backdrops/base.js';
import { Backdrop } from '../src/backdrop.js';
import { GENTLE_WAVES as BEACH_WAVES, SHORE_Y_OFFSET as BEACH_SHORE_Y } from '../src/backdrops/beach.js';
import { LAMP_SPECS as STAGE_LAMPS, STAGE_RIG } from '../src/backdrops/stage.js';
import { PIANO_DIMS } from '../src/pianopolicy.js';
import { presetView } from '../src/scene.js';
import {
  LAKE_FLOW_DIR, LAKE_FLOW_SPEED, LAKE_RIPPLE_SPEED,
} from '../src/backdrops/lake.js';
import {
  FLY_SPEED as FOREST_FLY_SPEED, GUST_BEAT_HZ, GUST_FREQ_HZ, SNOW_FALL_SPEED,
  SNOW_FLY_SPEED, STORM_CROSSWIND, STORM_SPEED_BOOST, STREAK_LENGTH_MAX,
  createPineTreeGeometry, evaluateGustEnvelope,
} from '../src/backdrops/forest.js';

const THREE_D_WORLDS = new Set(['clouds', 'ocean', 'beach', 'lake', 'forest', 'stars', 'dunes', 'impasto', 'blackhole', 'stage']);

function compileWGSL(material, targetMesh = null) {
  const renderer = new WebGPURenderer({
    canvas: { width: 1, height: 1, style: {}, addEventListener() {}, removeEventListener() {} },
  });
  renderer._bindings = { getSharedBindGroup: (g) => g };
  renderer.hasFeature = () => true;
  // No WebGPU device exists headless, so the instanced-matrix path would read
  // capabilities.getUniformBufferLimit() off a null device. Stub the real limit.
  renderer.backend.capabilities.getUniformBufferLimit = () => 65536;
  const mesh = targetMesh || new Mesh(new PlaneGeometry(2, 2), material);
  const builder = new WGSLNodeBuilder(mesh, renderer);
  builder.camera = new PerspectiveCamera();
  builder.scene = new Scene();
  builder.build();
  return { vertex: builder.vertexShader, fragment: builder.fragmentShader };
}

function buildHeadlessWorld(id, uniforms = createUniforms()) {
  const WorldClass = worldFor(id);
  const world = new WorldClass({ id, scene: null, camera: null, renderer: null, uniforms, policy: null });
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

test('every id in the registry builds headless with a non-empty group and valid materials', async () => {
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

    const renderables = [];
    world.group.traverse((obj) => {
      if (obj.isMesh || obj.isInstancedMesh) renderables.push(obj);
    });
    assert.ok(renderables.length > 0, `${id} mounts at least one renderable mesh`);
    for (const obj of renderables) {
      const mat = obj.material;
      assert.ok(mat instanceof MeshBasicNodeMaterial, `${id}:${obj.name || 'mesh'} uses MeshBasicNodeMaterial`);
      assert.ok(mat.colorNode && mat.colorNode.isNode, `${id}:${obj.name || 'mesh'} has colorNode`);
      assert.equal(mat.lights, false, `${id}:${obj.name || 'mesh'} is unlit`);
      assert.equal(mat.fog, false, `${id}:${obj.name || 'mesh'} does not apply stage fog twice`);
      assert.equal(mat.toneMapped, false, `${id}:${obj.name || 'mesh'} does not tone-map twice`);
    }

    if (THREE_D_WORLDS.has(id)) {
      const frame = world.plateFrame();
      assert.equal(world.group.children[0], frame, `${id} mounts its plateFrame group`);
      assert.equal(frame.rotation.x, -Math.PI / 2, `${id} plateFrame uses -PI/2 X rotation`);
      assert.equal(frame.position.y, PLATE_Y, `${id} plateFrame sits at PLATE_Y`);
      assert.equal(frame.userData.plateSize, plateSize(cameraFar()), `${id} plateFrame records plateSize`);
      const hiTriangles = world.budget().triangles;
      world.setTier(2);
      assert.ok(world.budget().triangles < hiTriangles, `${id} setTier(2) reduces geometry work`);
    } else {
      const mesh = world.group.children[0];
      assert.ok(mesh.isMesh, `${id} mounts a plate mesh`);
      assert.equal(mesh.material.depthWrite, true, `${id} writes depth`);
      world.setTier(2);
      assert.equal(world.group.children[0], mesh, `${id} setTier does not rebuild`);
    }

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
  assert.deepEqual(costOf('clouds'), { fbm: 2, vnoise: 0, loops: 0, textures: 2 });
  assert.deepEqual(costOf('ocean'), { fbm: 1, vnoise: 1, loops: 0, textures: 1 });
  assert.deepEqual(costOf('beach'), { fbm: 1, vnoise: 1, loops: 0, textures: 1 });
  assert.deepEqual(costOf('lake'), { fbm: 3, vnoise: 2, loops: 0, textures: 0 });
  assert.deepEqual(costOf('forest'), { fbm: 2, vnoise: 2, loops: 0, textures: 0 });
  assert.deepEqual(costOf('stars'), { fbm: 2, vnoise: 0, loops: 0, textures: 2 });
  assert.deepEqual(costOf('dunes'), { fbm: 1, vnoise: 1, loops: 0, textures: 1 });
  assert.deepEqual(costOf('impasto'), { fbm: 3, vnoise: 0, loops: 0, textures: 1 });
  assert.deepEqual(costOf('blackhole'), { fbm: 3, vnoise: 3, loops: 0, textures: 0 });
  assert.deepEqual(costOf('stage'), { fbm: 2, vnoise: 0, loops: 0, textures: 2 });

  // Calling twice on the same world instance must not accumulate counts.
  const clouds = createWorld('clouds', { uniforms: u });
  assert.deepEqual(clouds.cost(), { fbm: 2, vnoise: 0, loops: 0, textures: 2 });
  assert.deepEqual(clouds.cost(), { fbm: 2, vnoise: 0, loops: 0, textures: 2 });
  clouds.dispose();

  for (const id of WORLD_IDS) {
    const c = costOf(id);
    assert.ok(c.fbm <= 6, `${id} fbm ${c.fbm} <= 6`);
    assert.ok(c.vnoise <= 4, `${id} vnoise ${c.vnoise} <= 4`);
    assert.ok(c.textures <= 2, `${id} textures ${c.textures} <= 2`);
    assert.ok(c.loops <= 2, `${id} loops ${c.loops} <= 2`);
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
    if (THREE_D_WORLDS.has(id)) {
      for (const tier of [0, 1, 2]) {
        world.setTier(tier);
        const measured = world.budget();
        assert.ok(measured.objects > 1, `${id} tier ${tier} has multiple 3D objects`);
        assert.ok(measured.triangles > 2, `${id} tier ${tier} has 3D geometry triangles`);
        if (id === 'dunes' || id === 'forest') assert.ok(measured.particles > 0 && measured.particles <= 1024, `${id} tier ${tier} particles in range`);
        else if (id === 'stage') assert.ok(measured.particles > 0 && measured.particles <= 512, `${id} tier ${tier} particles in range`);
        else assert.equal(measured.particles, 0, `${id} tier ${tier} has 0 particles`);
        assert.equal(fitsBudget(id, measured), true, `${id} tier ${tier} measured budget fits policy`);
      }
    } else {
      const measured = world.budget();
      assert.deepEqual(measured, { objects: 1, triangles: 2, particles: 0 }, `${id} plate budget`);
      assert.equal(fitsBudget(id, measured), true, `${id} measured budget fits policy`);
    }
    world.dispose();
  }
});

test('3D worlds setTier() change real geometry work and dispose swapped resources', () => {
  const u = createUniforms();
  const clouds = buildHeadlessWorld('clouds', u);
  const c0 = clouds.budget();
  const c0LayerGeos = [];
  let c0ManualTris = 0;
  clouds.group.traverse((o) => {
    if (o.isInstancedMesh) { c0LayerGeos.push(o.geometry); c0ManualTris += (o.geometry.index.count / 3) * o.count; }
    else if (o.isMesh) { c0ManualTris += o.geometry.index.count / 3; }
  });
  assert.equal(c0.triangles, c0ManualTris, 'clouds budget multiplies each InstancedMesh by its instance count');

  const grp = new THREE.Group();
  const instGeo = new THREE.InstancedBufferGeometry().copy(new THREE.PlaneGeometry(1, 1));
  instGeo.instanceCount = 25;
  grp.add(new THREE.Mesh(instGeo, new MeshBasicNodeMaterial()));
  const hidden = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new MeshBasicNodeMaterial());
  hidden.visible = false;
  grp.add(hidden);
  assert.deepEqual(measureGroupBudget(grp), { objects: 1, triangles: 50, particles: 0 });
  // DoubleSide materials rasterize both faces (2 passes), so budget accounting must double their triangles.
  const dsMat = new MeshBasicNodeMaterial({ side: THREE.DoubleSide });
  const dsMesh = new THREE.Mesh(instGeo, dsMat);
  const dsGrp = new THREE.Group();
  dsGrp.add(dsMesh);
  assert.deepEqual(measureGroupBudget(dsGrp), { objects: 1, triangles: 100, particles: 0 });
  assert.equal(fitsBudget('impasto', { objects: 9, triangles: 165322, particles: 0 }), false, 'double-sided triangle overrun fails fitsBudget');
  dsMat.dispose();
  instGeo.dispose(); hidden.geometry.dispose();
  let cDisposed = 0;
  for (const g of c0LayerGeos) {
    const orig = g.dispose.bind(g);
    g.dispose = () => { cDisposed += 1; orig(); };
  }
  clouds.setTier(1);
  const c1 = clouds.budget();
  assert.equal(cDisposed, c0LayerGeos.length, 'clouds disposes every replaced layer geometry on tier change');
  clouds.setTier(2);
  const c2 = clouds.budget();
  assert.ok(c0.objects > c1.objects && c1.objects > c2.objects, 'clouds layer count decreases across tiers');
  assert.ok(c0.triangles > c1.triangles && c1.triangles > c2.triangles, 'clouds triangles decrease across tiers');
  clouds.dispose();

  // Ocean: wave count and water plane segment count drop across tiers without leaking old resources.
  const ocean = buildHeadlessWorld('ocean', u);
  const o0 = ocean.budget();
  const w0 = ocean.waveCount;
  let waterMesh = null;
  ocean.group.traverse((o) => { if (o.name === 'ocean:water') waterMesh = o; });
  assert.ok(waterMesh, 'ocean mounts named water mesh');
  let waterGeoDisposed = 0;
  let waterMatDisposed = 0;
  const origGeoDispose = waterMesh.geometry.dispose.bind(waterMesh.geometry);
  waterMesh.geometry.dispose = () => { waterGeoDisposed += 1; origGeoDispose(); };
  const origMatDispose = waterMesh.material.dispose.bind(waterMesh.material);
  waterMesh.material.dispose = () => { waterMatDisposed += 1; origMatDispose(); };
  ocean.setTier(1);
  const o1 = ocean.budget();
  const w1 = ocean.waveCount;
  assert.equal(waterGeoDisposed, 1, 'ocean disposes replaced water geometry on tier change');
  assert.equal(waterMatDisposed, 1, 'ocean disposes replaced water material on tier change');
  ocean.setTier(2);
  const o2 = ocean.budget();
  const w2 = ocean.waveCount;
  assert.ok(w0 > w1 && w1 > w2, 'ocean wave count decreases across tiers');
  assert.ok(o0.triangles > o1.triangles && o1.triangles > o2.triangles, 'ocean water triangles decrease across tiers');
  ocean.dispose();

  // Beach: wave count and coastal mesh segments drop across tiers without leaking old resources.
  const beach = buildHeadlessWorld('beach', u);
  const b0 = beach.budget();
  const bw0 = beach.waveCount;
  let coastMesh = null;
  beach.group.traverse((o) => { if (o.name === 'beach:coast') coastMesh = o; });
  assert.ok(coastMesh, 'beach mounts named coast mesh');
  let coastGeoDisposed = 0;
  let coastMatDisposed = 0;
  const origCoastGeo = coastMesh.geometry.dispose.bind(coastMesh.geometry);
  coastMesh.geometry.dispose = () => { coastGeoDisposed += 1; origCoastGeo(); };
  const origCoastMat = coastMesh.material.dispose.bind(coastMesh.material);
  coastMesh.material.dispose = () => { coastMatDisposed += 1; origCoastMat(); };
  beach.setTier(1);
  const b1 = beach.budget();
  const bw1 = beach.waveCount;
  assert.equal(coastGeoDisposed, 1, 'beach disposes replaced coast geometry on tier change');
  assert.equal(coastMatDisposed, 1, 'beach disposes replaced coast material on tier change');
  beach.setTier(2);
  const b2 = beach.budget();
  const bw2 = beach.waveCount;
  assert.ok(bw0 > bw1 && bw1 > bw2, 'beach wave count decreases across tiers');
  assert.ok(b0.triangles > b1.triangles && b1.triangles > b2.triangles, 'beach coast triangles decrease across tiers');
  beach.dispose();

  // Lake: mirror surface and panoramic mountain ring scale down across tiers and dispose replaced geometries.
  const lake = buildHeadlessWorld('lake', u);
  const lk0 = lake.budget();
  const lk0Geos = [];
  lake.group.traverse((o) => {
    if (o.isMesh && (o.name === 'lake:surface' || o.name === 'lake:mountains')) lk0Geos.push(o.geometry);
  });
  assert.equal(lk0Geos.length, 2, 'lake mounts named surface and mountains meshes');
  let lkDisposed = 0;
  for (const g of lk0Geos) {
    const orig = g.dispose.bind(g);
    g.dispose = () => { lkDisposed += 1; orig(); };
  }
  lake.setTier(1);
  const lk1 = lake.budget();
  assert.equal(lkDisposed, 2, 'lake disposes replaced surface and mountain geometries on tier change');
  lake.setTier(2);
  const lk2 = lake.budget();
  assert.ok(lk0.triangles > lk1.triangles && lk1.triangles > lk2.triangles, 'lake triangles decrease across tiers');
  lake.dispose();

  // Forest: snowing 3D pine forest scales ground, instanced 3D pine layers, and snow particles across tiers without leaks.
  const forest = buildHeadlessWorld('forest', u);
  const f0 = forest.budget();
  const f0Geos = [];
  forest.group.traverse((o) => {
    if ((o.isMesh || o.isInstancedMesh) && (
      o.name === 'forest:ground' || o.name.startsWith('forest:trees:') || o.name === 'forest:snow'
    )) {
      f0Geos.push(o.geometry);
    }
  });
  assert.equal(f0Geos.length, 4, 'forest mounts ground, near/far 3D tree layers, and snow meshes');
  let fDisposed = 0;
  for (const g of f0Geos) {
    const orig = g.dispose.bind(g);
    g.dispose = () => { fDisposed += 1; orig(); };
  }
  forest.setTier(1);
  const f1 = forest.budget();
  assert.equal(fDisposed, 4, 'forest disposes replaced ground, tree, and snow geometries on tier change');
  forest.setTier(2);
  const f2 = forest.budget();
  assert.equal(f2.particles * 2, f0.particles, 'forest tier 2 halves snow particle count');
  assert.ok(f0.triangles > f1.triangles && f1.triangles > f2.triangles, 'forest triangles decrease across tiers');
  forest.dispose();

  // Stars: tier 2 drops far star shell and nebula; budget matches instanced triangle arithmetic.
  const stars = buildHeadlessWorld('stars', u);
  const s0 = stars.budget();
  let s0Manual = 0;
  stars.group.traverse((o) => {
    if (o.isInstancedMesh) s0Manual += (o.geometry.index.count / 3) * o.count;
    else if (o.isMesh) s0Manual += o.geometry.index.count / 3;
  });
  assert.equal(s0.triangles, s0Manual, 'stars budget multiplies InstancedMesh by count');
  stars.setTier(2);
  const s2 = stars.budget();
  const s2Names = [];
  stars.group.traverse((o) => { if (o.name) s2Names.push(o.name); });
  assert.ok(!s2Names.some((n) => n.includes(':far') || n.includes(':nebula:')), 'stars tier 2 drops far shell and nebula');
  assert.ok(s2.triangles < s0.triangles && s2.objects < s0.objects, 'stars tier 2 drops geometry work');
  stars.dispose();

  // Dunes: tier 2 halves terrain segments (quarter tris) and dust mote count; budget matches instanced arithmetic.
  const dunes = buildHeadlessWorld('dunes', u);
  const d0 = dunes.budget();
  let d0Manual = 0;
  dunes.group.traverse((o) => {
    if (o.isInstancedMesh) d0Manual += (o.geometry.index.count / 3) * o.count;
    else if (o.isMesh) d0Manual += o.geometry.index.count / 3;
  });
  assert.equal(d0.triangles, d0Manual, 'dunes budget multiplies InstancedMesh by count');
  dunes.setTier(2);
  const d2 = dunes.budget();
  assert.equal(d2.particles * 2, d0.particles, 'dunes tier 2 halves dust mote count');
  assert.ok(d2.triangles < d0.triangles / 3, 'dunes tier 2 halves terrain segment count');
  dunes.dispose();

  // Impasto: Starry Night 3D slabs & instanced brushstroke ribbons scale down and dispose cleanly across tiers.
  const impasto = buildHeadlessWorld('impasto', u);
  const i0 = impasto.budget();
  const i0Geos = [];
  const i0StrokeGeos = [];
  impasto.group.traverse((o) => {
    if (o.isMesh && o.name.startsWith('impasto:slab:')) i0Geos.push(o.geometry);
    if (o.isInstancedMesh && o.name.startsWith('impasto:strokes:')) i0StrokeGeos.push(o.geometry);
  });
  assert.ok(i0StrokeGeos.length >= 3, 'impasto mounts instanced 3D Starry Night brushstroke ribbons');
  let iDisposed = 0;
  let iStrokeDisposed = 0;
  for (const g of i0Geos) { const orig = g.dispose.bind(g); g.dispose = () => { iDisposed += 1; orig(); }; }
  for (const g of i0StrokeGeos) { const orig = g.dispose.bind(g); g.dispose = () => { iStrokeDisposed += 1; orig(); }; }
  impasto.setTier(2);
  const i2 = impasto.budget();
  assert.equal(iDisposed, i0Geos.length, 'impasto disposes replaced slab geometries on tier change');
  assert.equal(iStrokeDisposed, i0StrokeGeos.length, 'impasto disposes replaced brushstroke geometries on tier change');
  assert.ok(i2.objects < i0.objects && i2.triangles < i0.triangles / 3, 'impasto tier 2 reduces slabs and triangles');
  impasto.dispose();

  // Blackhole: tier 2 drops polar jets & far star shell and lowers shadow/disc resolution, disposing replaced geometries.
  const blackhole = buildHeadlessWorld('blackhole', u);
  const bh0 = blackhole.budget();
  const bh0Geos = new Set();
  blackhole.group.traverse((o) => {
    if ((o.isMesh || o.isInstancedMesh) && (
      o.name === 'blackhole:shadow' || o.name === 'blackhole:disc' ||
      o.name.startsWith('blackhole:jet:') || o.name.startsWith('blackhole:stars:')
    )) {
      bh0Geos.add(o.geometry);
    }
  });
  let bhDisposed = 0;
  for (const g of bh0Geos) { const orig = g.dispose.bind(g); g.dispose = () => { bhDisposed += 1; orig(); }; }
  blackhole.setTier(2);
  const bh2 = blackhole.budget();
  const bh2Names = [];
  blackhole.group.traverse((o) => { if (o.name) bh2Names.push(o.name); });
  assert.equal(bhDisposed, bh0Geos.size, 'blackhole disposes replaced tier geometries on tier change');
  assert.ok(!bh2Names.some((n) => n.startsWith('blackhole:jet:') || n === 'blackhole:stars:far'), 'blackhole tier 2 drops jets and far star shell');
  assert.ok(bh2.objects < bh0.objects && bh2.triangles < bh0.triangles / 3, 'blackhole tier 2 reduces objects and triangles');
  blackhole.dispose();

  // Stage: tier 2 halves floor segments & haze puffs and drops outer beams, disposing replaced geometries.
  const stage = buildHeadlessWorld('stage', u);
  const st0 = stage.budget();
  let st0Manual = 0;
  stage.group.traverse((o) => {
    if (o.isInstancedMesh) st0Manual += (o.geometry.index.count / 3) * o.count;
    else if (o.isMesh) st0Manual += o.geometry.index.count / 3;
  });
  assert.equal(st0.triangles, st0Manual, 'stage budget multiplies InstancedMesh by count');
  stage.setTier(2);
  const st2 = stage.budget();
  assert.equal(st2.particles * 2, st0.particles, 'stage tier 2 halves floor haze puff count');
  assert.ok(st2.triangles < st0.triangles / 2, 'stage tier 2 drops floor segments and outer spotlights');
  stage.dispose();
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
    beach: ['uEnergy', 'uKeyTexture'],
    lake: [],
    forest: [],
    stars: ['uEnergy', 'uSustain', 'uKeyTexture'],
    dunes: ['uEnergy', 'uKeyTexture'],
    impasto: ['uEnergy', 'uPitchBalance', 'uKeyTexture'],
    blackhole: [],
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
    const seen = new Set();
    let hasRot = false;
    let hasOctaves = false;
    let hasWaveNormal = false;

    world.group.traverse((obj) => {
      if (!(obj.isMesh || obj.isInstancedMesh) || seen.has(obj.material)) return;
      seen.add(obj.material);
      const { vertex, fragment } = compileWGSL(obj.material, obj);
      const label = `${id}:${obj.name || 'plate'}`;
      assert.ok(fragment.includes('fn main'), `${label} emits a WGSL fragment entry point`);
      if (id !== 'off') {
        assert.ok(
          fragment.includes('mat3x3<f32>( 0.59719, 0.076, 0.0284, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777 )'),
          `${label} emits exact ACES input matrix`,
        );
        assert.ok(
          fragment.includes('mat3x3<f32>( 1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602 )'),
          `${label} emits exact ACES output matrix`,
        );
      }
      if (fragment.includes('mat2x2<f32>( 0.8, 0.6, -0.6, 0.8 )')) hasRot = true;
      if (fragment.includes('uOctaves')) hasOctaves = true;
      if (vertex.includes('vWaveNormal') && fragment.includes('vWaveNormal')) hasWaveNormal = true;
      assert.ok(!fragment.includes('uMarch'), `${label} does not use uMarch`);
    });

    assert.ok(seen.size > 0, `${id} compiled at least one material`);
    if (id !== 'off') {
      assert.ok(hasRot, `${id} emits column-major ROT so ROT * vec2(1,0) = vec2(0.8,0.6)`);
      assert.ok(hasOctaves, `${id} uses uOctaves`);
    }
    if (id === 'ocean') {
      assert.ok(hasWaveNormal, 'ocean passes derived vertex wave normal to fragment stage');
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

test('beach waves align horizontally with the keyboard and sit visibly in top view', () => {
  assert.ok(BEACH_WAVES.length >= 4, 'beach defines 4 swell trains');
  for (const w of BEACH_WAVES) {
    const [dx, dy] = w.dir;
    const len = Math.hypot(dx, dy);
    assert.ok(Math.abs(len - 1) < 0.01, `wave direction [${dx}, ${dy}] is unit length`);
    assert.ok(dy < -0.95, `wave rolls shoreward along -Y (got dy=${dy})`);
    assert.ok(Math.abs(dx) <= 0.2, `wave crest stays aligned horizontally with keyboard +X (got dx=${dx})`);
  }
  assert.equal(BEACH_WAVES[0].dir[0], 0, 'primary swell is strictly horizontal with the keyboard');
  // In PRESETS.top (y=60, fov=45, VIEW_LIFT=0.11, PLATE_Y=-31), visible plate Y is
  // [-32.2, +43.2] and the keyboard projects to [-7.7, +2.0], so placing the resting
  // shoreline just in front of -7.7 keeps swash & breaking surf unobstructed in top view.
  assert.ok(BEACH_SHORE_Y < -7.7 && BEACH_SHORE_Y > -20, `shoreline Y=${BEACH_SHORE_Y} sits in unobstructed top-view foreground`);
});

test('forest builds procedural 3D multi-tier pines and drives a flight-coupled directional snowstorm', () => {
  assert.ok(FOREST_FLY_SPEED > 0, 'forest scrolls backward along plate -Y (world +Z)');
  assert.ok(SNOW_FALL_SPEED > 0 && SNOW_FLY_SPEED > FOREST_FLY_SPEED, 'snow falls and rushes past faster than trees for parallax');
  assert.ok(GUST_FREQ_HZ >= 0.15 && GUST_FREQ_HZ <= 0.30, 'primary gust frequency stays within 0.15–0.30 Hz');
  assert.ok(GUST_BEAT_HZ >= 0.15 && GUST_BEAT_HZ <= 0.30, 'secondary gust harmonic stays within 0.15–0.30 Hz');
  assert.ok(STORM_SPEED_BOOST > 0 && STORM_CROSSWIND > 0 && STREAK_LENGTH_MAX > 2, 'storm surges boost speed, crosswind, and streak length');

  // Gust envelope settles to calm when stationary and cycles between calm lulls and surges during forward flight.
  assert.equal(evaluateGustEnvelope(2.0, 0), 0, 'gust envelope drops to 0 when stationary');
  let minGust = Infinity;
  let maxGust = -Infinity;
  for (let i = 0; i < 120; i++) {
    const g = evaluateGustEnvelope(i * 0.25, 1.0);
    assert.ok(g >= 0 && g <= 1, `gust ${g} stays in [0, 1]`);
    if (g < minGust) minGust = g;
    if (g > maxGust) maxGust = g;
  }
  assert.ok(minGust < 0.05 && maxGust > 0.8, `gust envelope spans calm lulls (${minGust.toFixed(2)}) to storm surges (${maxGust.toFixed(2)})`);

  // ForestWorld.update() drives flight-coupled storm uniforms smoothly and supports varying flight vectors.
  const world = buildHeadlessWorld('forest');
  world.update(0.05);
  const forwardVel = world.stormUniforms.uSnowVel.value.clone();
  assert.ok(forwardVel.y < -SNOW_FLY_SPEED * 0.9, 'forward flight pushes snow backward along plate -Y');
  assert.ok(forwardVel.z <= -SNOW_FALL_SPEED, 'snow falls downward along plate -Z');
  assert.ok(world.stormUniforms.uSnowTravel.value.y < 0, 'update integrates backward snow travel');

  // Lateral flight vector rotates snow velocity accordingly; zero speed relaxes back to calm vertical fall.
  world.setFlight(1, 0, 0, FOREST_FLY_SPEED);
  world.update(0.05);
  assert.ok(world.stormUniforms.uSnowVel.value.x < -SNOW_FLY_SPEED * 0.9, 'lateral flight vector redirects snow headwind');
  world.setFlight(0, 1, 0, 0);
  world.update(0.05);
  assert.equal(world.stormUniforms.uGust.value, 0, 'zero flight speed disables storm gusts');
  assert.equal(world.stormUniforms.uSnowVel.value.y, 0, 'zero flight speed stops horizontal snow rush');
  assert.equal(world.stormUniforms.uSnowVel.value.z, -SNOW_FALL_SPEED, 'zero flight speed preserves calm vertical snowfall');
  world.dispose();

  const treeGeo = createPineTreeGeometry(4, 8, true);
  const pos = treeGeo.attributes.position;
  const part = treeGeo.attributes.aTreePart;
  assert.ok(pos && pos.count > 40, '3D pine tree has multi-tier sculpted vertices');
  assert.ok(part && part.itemSize === 2, '3D pine tree encodes trunk/foliage and snow profile');
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const z = pos.getZ(i);
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  assert.ok(minZ < 0 && maxZ === 1, `3D pine spans anchored trunk base (${minZ}) to unit spire tip (${maxZ})`);
  treeGeo.dispose();
});

test('stage overhead truss and lamps are scaled to realistic concert proportions above the grand lid', () => {
  // Rig sits well above the open grand piano lid (~46.7 u world Y) and frames the full case width (63.4 u).
  const lampWorldY = PLATE_Y + STAGE_RIG.lampZ;
  const trussTopWorldY = PLATE_Y + STAGE_RIG.trussUpperZ;
  assert.ok(lampWorldY >= 46.7, `stage lamps (worldY=${lampWorldY}) clear the open grand lid`);
  assert.ok(trussTopWorldY > lampWorldY + 4, `overhead truss top (worldY=${trussTopWorldY}) sits cleanly above lamp housings`);
  assert.ok(STAGE_RIG.trussSpan >= PIANO_DIMS.caseW * 1.5, `truss span (${STAGE_RIG.trussSpan}) frames past both sides of the grand piano case (${PIANO_DIMS.caseW})`);

  // Fixtures, truss bars, and volumetric cones are at least 2x (100%+) larger than the original miniature rig.
  assert.ok(STAGE_RIG.trussSpan >= 42 * 2, 'truss span is at least 2x original 42 u');
  assert.ok(STAGE_RIG.trussChordSize >= 0.24 * 2, 'truss chord thickness is at least 2x original 0.24 u');
  assert.ok(STAGE_RIG.housingTopR >= 0.56 * 2 && STAGE_RIG.housingBotR >= 0.72 * 2, 'lamp housing radius is at least 2x original');
  assert.ok(STAGE_RIG.housingHeight >= 1.85 * 2, 'lamp housing height is at least 2x original');
  assert.ok(STAGE_RIG.lensRadius >= 0.48 * 2, 'lens radius is at least 2x original');
  assert.ok(STAGE_RIG.beamTopR >= 0.62 * 2 && STAGE_RIG.beamBotR >= 2.65 * 2, 'beam cone radii are at least 2x original');

  // All 6 spotlights remain symmetrically spaced with distinct, non-overlapping floor pools.
  assert.equal(STAGE_LAMPS.length, 6, 'stage defines 6 overhead spotlights');
  const lampSpan = STAGE_LAMPS[STAGE_LAMPS.length - 1].lx - STAGE_LAMPS[0].lx;
  assert.ok(lampSpan >= 33 * 2, `lamp spread (${lampSpan}) is at least 2x original 33 u`);
  for (let i = 1; i < STAGE_LAMPS.length; i++) {
    const aimGap = STAGE_LAMPS[i].ax - STAGE_LAMPS[i - 1].ax;
    assert.ok(aimGap > STAGE_RIG.beamBotR * 2, `floor pool spacing (${aimGap}) leaves clear dark gaps around rBot=${STAGE_RIG.beamBotR}`);
  }

  // Front-view screen-order guard: perspective foreshortening must not drop the
  // rear truss below the closer open grand piano lid tip in NDC Y.
  const view = presetView('front', 16 / 9, 0);
  const cam = new PerspectiveCamera(view.fov, 16 / 9, 0.5, 2000);
  cam.position.set(...view.pos);
  cam.lookAt(...view.target);
  cam.updateMatrixWorld();
  cam.updateProjectionMatrix();

  const d = PIANO_DIMS.grand;
  const lidSpanX = (PIANO_DIMS.caseW / 2 + d.lidOverhang - d.lidHingeX) * d.lidSpanScale;
  const lidTipX = d.lidHingeX + lidSpanX * Math.cos(d.lidOpenAngle) - d.lidThickness * Math.sin(d.lidOpenAngle);
  const lidTipY = d.lidHingeY + lidSpanX * Math.sin(d.lidOpenAngle) + d.lidThickness * Math.cos(d.lidOpenAngle);
  const lidTipNdc = new THREE.Vector3(lidTipX, lidTipY, d.lidFrontZ).project(cam);

  const trussTopNdc = new THREE.Vector3(
    0,
    PLATE_Y + STAGE_RIG.trussUpperZ + STAGE_RIG.trussChordSize * 0.5,
    -STAGE_RIG.lampY,
  ).project(cam);

  assert.ok(
    trussTopNdc.y > lidTipNdc.y,
    `front-view truss top NDC y (${trussTopNdc.y.toFixed(3)}) must project strictly above grand lid tip (${lidTipNdc.y.toFixed(3)})`,
  );
  assert.ok(
    trussTopNdc.y < 1.0,
    `front-view truss top NDC y (${trussTopNdc.y.toFixed(3)}) stays visible inside the frame`,
  );

  // Perform-view in-frame guard: raising the truss for front clearance must not
  // push the overhead box truss above the top edge of the perform camera frame.
  const perfView = presetView('perform', 16 / 9, 0);
  const perfCam = new PerspectiveCamera(perfView.fov, 16 / 9, 0.5, 2000);
  perfCam.position.set(...perfView.pos);
  perfCam.lookAt(...perfView.target);
  perfCam.updateMatrixWorld();
  perfCam.updateProjectionMatrix();

  const perfTrussTopNdc = new THREE.Vector3(
    0,
    PLATE_Y + STAGE_RIG.trussUpperZ + STAGE_RIG.trussChordSize * 0.5,
    -STAGE_RIG.lampY,
  ).project(perfCam);
  const perfLidTipNdc = new THREE.Vector3(lidTipX, lidTipY, d.lidFrontZ).project(perfCam);

  assert.ok(
    perfTrussTopNdc.y > perfLidTipNdc.y,
    `perform-view truss top NDC y (${perfTrussTopNdc.y.toFixed(3)}) stays above grand lid tip (${perfLidTipNdc.y.toFixed(3)})`,
  );
  assert.ok(
    perfTrussTopNdc.y < 1.0,
    `perform-view truss top NDC y (${perfTrussTopNdc.y.toFixed(3)}) stays strictly inside the top frame edge`,
  );
});

test('lake mirror surface animates slow coherent directional water flow without extra noise cost', () => {
  const dirLen = Math.hypot(LAKE_FLOW_DIR.x, LAKE_FLOW_DIR.y);
  assert.ok(Math.abs(dirLen - 1) < 0.02, `LAKE_FLOW_DIR should be near unit length (got ${dirLen})`);
  assert.ok(LAKE_FLOW_SPEED > 0.1 && LAKE_FLOW_SPEED <= 0.8, `LAKE_FLOW_SPEED should be slow and positive (${LAKE_FLOW_SPEED})`);
  assert.ok(LAKE_RIPPLE_SPEED > LAKE_FLOW_SPEED && LAKE_RIPPLE_SPEED <= 1.2, `LAKE_RIPPLE_SPEED should gently lead swell (${LAKE_RIPPLE_SPEED})`);

  const u = createUniforms();
  const lake = buildHeadlessWorld('lake', u);
  assert.deepEqual(lake.cost(), { fbm: 3, vnoise: 2, loops: 0, textures: 0 });
  const surface = lake.group.getObjectByName('lake:surface');
  assert.ok(surface, 'lake:surface mesh exists');
  const compiled = compileWGSL(surface.material, surface);
  assert.ok(compiled.vertex.includes('sin(') && compiled.vertex.includes('cos('), 'vertex shader compiles flowing harmonic waves');
  assert.ok(compiled.fragment.includes('sin(') && compiled.fragment.includes('cos('), 'fragment shader compiles flowing capillary ripples');
  assert.match(compiled.vertex, /object\.uTime/, 'vertex shader binds time uniform buffer');
  assert.match(compiled.fragment, /object\.uTime/, 'fragment shader binds time uniform buffer');
  lake.dispose();
});
