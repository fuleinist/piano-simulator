// Run: node --test tests/fx.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu';
import {
  FX_ORDER, FX_NAMES, FX_COLOURS, FX_PARAMS, MAX_POINTS, MAX_GLOWS, MAX_LINKS,
  LIGHT_COUNT, LIGHT_HEIGHT, nextFx, normaliseHex, strikePoint, fxPoint,
  lightPeak, isHarmonicInterval, emitBurst, burstFor, emitLink, linkFor, FxSettings,
} from '../src/fxpolicy.js';
import { KeyFx } from '../src/fx.js';
import { keyX, keyTopY, keyStrikeZ, keyFxZ } from '../src/layout.js';

const EFFECTS = FX_ORDER.filter((id) => id !== 'off');

test('the effect cycle removes smoke and runs off, fire, sparkle, lighting, oil, quantum', () => {
  assert.deepEqual(FX_ORDER, ['off', 'fire', 'sparkle', 'lighting', 'oil', 'quantum']);
  assert.equal(FX_ORDER.includes('smoke'), false, 'smoke must be removed');
  let id = 'off';
  const walk = [];
  for (let i = 0; i < FX_ORDER.length; i++) { id = nextFx(id); walk.push(id); }
  assert.deepEqual(walk, ['fire', 'sparkle', 'lighting', 'oil', 'quantum', 'off']);
  for (const fxId of FX_ORDER) {
    assert.match(FX_NAMES[fxId], /\S/);
    if (fxId === 'off') continue;
    assert.match(FX_COLOURS[fxId], /^#[0-9a-f]{6}$/);
    assert.ok(FX_PARAMS[fxId], `${fxId} has no parameters`);
    assert.ok(FX_PARAMS[fxId].geometry, `${fxId} must declare a 3D geometry kind`);
    assert.equal(FX_PARAMS[fxId].texture, undefined, `${fxId} must be procedural 3D, not a PNG sprite`);
  }
});

test('the settings keep one colour per effect', () => {
  const s = new FxSettings();
  assert.equal(s.effect, 'off', 'the page opens with no effect');
  assert.equal(s.colour, FX_COLOURS.fire, 'the picker shows the default colour while off');
  assert.equal(s.setColour('#123456'), false, 'the colour of off cannot change');
  assert.equal(s.setEffect('quantum'), 'quantum');
  assert.equal(s.colour, FX_COLOURS.quantum, 'an effect opens on its own default colour');
  assert.equal(s.setColour('#00ff00'), true);
  assert.equal(s.setColour('nope'), false, 'a bad colour changes nothing');
  assert.equal(s.colour, '#00ff00');
  s.setEffect('oil');
  assert.equal(s.colour, FX_COLOURS.oil, 'another effect keeps its own colour');
  s.setEffect('quantum');
  assert.equal(s.colour, '#00ff00', 'a return brings the chosen colour back');
  assert.equal(s.setEffect('smoke'), 'off', 'removed smoke effect falls back to off');
  assert.equal(s.cycle(), 'fire');
});

test('normaliseHex validates and normalises hex strings', () => {
  assert.equal(normaliseHex('#FF7A1A'), '#ff7a1a');
  assert.equal(normaliseHex('00aa99'), '#00aa99');
  assert.equal(normaliseHex('bad'), null);
  assert.equal(normaliseHex(null), null);
});

test('every effect pools at the top of the keyboard and breaks into bounded finite particles', () => {
  for (const effect of EFFECTS) {
    const { points, glows } = burstFor(effect, 60, 0.9, 3);
    assert.ok(points.length >= FX_PARAMS[effect].points[0] * 0.7, `${effect} draws no points`);
    assert.ok(points.length <= FX_PARAMS[effect].points[1], `${effect} draws too many points`);
    assert.ok(points.length <= MAX_POINTS && glows.length <= MAX_GLOWS);
    assert.equal(glows.length, 1, `${effect} draws one glow on the key top`);
    for (const p of [...points, ...glows]) {
      for (const k of ['x', 'y', 'z', 'life']) assert.ok(Number.isFinite(p[k]), `${effect} ${k} is not finite`);
      assert.ok(p.life > 0, `${effect} life must be positive`);
      assert.ok(Math.abs(p.z - keyFxZ()) <= 0.2, `${effect} starts away from top edge`);
    }
    for (const s of points) {
      assert.ok(s.vy > 0, `${effect} points must rise from the key`);
      assert.ok(s.size > 0 && s.grow > 0);
      assert.ok(s.alpha > 0 && s.alpha <= 1 && s.alphaRise > 0 && s.alphaRise < 1);
      assert.ok(Math.abs(s.x - keyX(60)) <= 0.2, `${effect} point starts off its key`);
    }
  }
  assert.equal(burstFor('off', 60).points.length, 0);
  assert.equal(burstFor('off', 60).glows.length, 0);
});

test('harmonic interval detection and linkFor build valid 3D bridge descriptors', () => {
  assert.equal(isHarmonicInterval(60, 72), true, 'octave is harmonic');
  assert.equal(isHarmonicInterval(60, 67), true, 'perfect fifth is harmonic');
  assert.equal(isHarmonicInterval(60, 64), true, 'major third is harmonic');
  assert.equal(isHarmonicInterval(60, 61), false, 'minor second is not harmonic');
  assert.equal(isHarmonicInterval(60, 60), false, 'unison is not a pair');

  for (const fxId of ['lighting', 'quantum']) {
    const l = linkFor(fxId, 60, 67, 0.9, 4);
    assert.ok(l, `${fxId} must produce a 3D link`);
    assert.equal(l.x0, keyX(60));
    assert.equal(l.x1, keyX(67));
    assert.ok(l.arch > 0 && l.radius > 0 && l.life > 0);
  }
  assert.equal(linkFor('fire', 60, 67, 0.9, 4), null, 'fire does not emit bridge links');
  assert.equal(linkFor('oil', 60, 67, 0.9, 4), null, 'oil does not emit bridge links');
});

test('emitBurst and emitLink reuse scratch objects with zero allocations', () => {
  for (const effect of EFFECTS) {
    const expected = burstFor(effect, 60, 0.85, 7);
    const points = [];
    const glows = [];
    const pointRefs = new Set();
    const glowRefs = new Set();
    emitBurst(
      effect, 60, 0.85, 7,
      (p) => { pointRefs.add(p); points.push({ ...p }); },
      (g) => { glowRefs.add(g); glows.push({ ...g }); },
    );
    assert.deepEqual({ points, glows }, expected, `${effect} emitBurst disagrees with burstFor`);
    assert.equal(pointRefs.size, 1);
    assert.equal(glowRefs.size, 1);
  }
  const linkRefs = new Set();
  emitLink('quantum', 60, 67, 0.9, 1, (l) => linkRefs.add(l));
  emitLink('lighting', 60, 64, 0.9, 2, (l) => linkRefs.add(l));
  assert.equal(linkRefs.size, 1, 'emitLink must reuse a single scratch object');
});

test('the strike light follows the effect and the velocity', () => {
  assert.equal(lightPeak('off', 1), 0);
  for (const effect of EFFECTS) {
    assert.ok(lightPeak(effect, 1) > lightPeak(effect, 0));
  }
  assert.equal(strikePoint(60).z, keyStrikeZ(60));
  assert.equal(fxPoint(60).z, keyFxZ());
});

// --- True 3D draw pools & WGSL compilation ----------------------------------

const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
camera.updateProjectionMatrix();
const step = (fx, seconds) => {
  for (let t = 0; t < seconds; t += 1 / 60) fx.update(1 / 60, camera);
};

test('every effect builds true 3D instanced geometry (> 4 vertices) and compiles cleanly to WGSL', () => {
  const scene = new THREE.Scene();
  const fx = new KeyFx(scene);
  assert.equal(scene.children.filter((o) => o.isPointLight).length, LIGHT_COUNT);

  const wgslRenderer = new WebGPURenderer({
    canvas: { width: 1, height: 1, style: {}, addEventListener() {}, removeEventListener() {} },
  });
  wgslRenderer._bindings = { getSharedBindGroup: (g) => g };
  wgslRenderer.hasFeature = () => true;

  const compile = (mesh) => {
    const builder = new WGSLNodeBuilder(mesh, wgslRenderer);
    builder.camera = camera;
    builder.scene = new THREE.Scene();
    builder.build();
    return { vertex: builder.vertexShader, fragment: builder.fragmentShader };
  };

  for (const effect of EFFECTS) {
    fx.setEffect(effect);
    const mesh = fx.points;
    const geo = mesh.geometry;
    assert.equal(geo.instanceCount, MAX_POINTS);
    assert.ok(geo.attributes.position.count > 4, `${effect} must use true 3D geometry, not a 4-vertex 2D quad`);
    if (effect === 'oil') {
      assert.ok(mesh.material instanceof MeshPhysicalNodeMaterial, 'oil uses MeshPhysicalNodeMaterial for impasto clearcoat');
    } else {
      assert.ok(mesh.material instanceof MeshStandardNodeMaterial, `${effect} uses MeshStandardNodeMaterial`);
    }
    const wgsl = compile(mesh);
    assert.ok(wgsl.vertex.includes('aPosition'), `${effect} WGSL reads aPosition`);
    assert.ok(wgsl.vertex.includes('uTime'), `${effect} WGSL reads uTime`);
    assert.ok(wgsl.fragment.includes('fn main'), `${effect} WGSL emits fragment main`);
  }

  const linkWgsl = compile(fx.linkSys.mesh);
  assert.ok(linkWgsl.vertex.includes('aStart') && linkWgsl.vertex.includes('aEnd'), 'link WGSL reads aStart and aEnd');
  assert.ok(linkWgsl.fragment.includes('fn main'), 'link WGSL emits fragment main');

  assert.ok(fx.glows.material instanceof MeshBasicNodeMaterial);
  const glowWgsl = compile(fx.glows);
  assert.ok(glowWgsl.vertex.includes('instanceTint') && glowWgsl.fragment.includes('uSoft'));

  fx.dispose();
});

test('lighting and quantum spawn 3D key-to-key bridge links on chords/harmonics and expire cleanly', () => {
  const fx = new KeyFx(new THREE.Scene());
  for (const effect of ['lighting', 'quantum']) {
    fx.setEffect(effect);
    fx.burst(60, 0.9);
    step(fx, 0.02);
    fx.burst(67, 0.9); // perfect fifth within chord window
    assert.ok(fx.state().links >= 1, `${effect} must spawn a 3D bridge link between struck keys`);
    assert.ok(fx.state().links <= MAX_LINKS);
    step(fx, 2.0);
    assert.equal(fx.state().links, 0, `${effect} links must expire cleanly`);
    assert.equal(fx.linkSys.ring.freeCount, MAX_LINKS);
  }
});

test('every 3D particle dies on time, ring buffer wraps cleanly, and switches clear prior pools', () => {
  const fx = new KeyFx(new THREE.Scene());
  for (const effect of EFFECTS) {
    fx.setEffect(effect);
    for (let k = 0; k < 10; k++) fx.burst(48 + k, 1);
    assert.ok(fx.state().points > 0 && fx.state().points <= MAX_POINTS);
    step(fx, 3.0);
    const s = fx.state();
    assert.equal(s.points, 0, `${effect} points outlived their lifetime`);
    assert.equal(s.links, 0, `${effect} links outlived their lifetime`);
    assert.equal(s.glows, 0, `${effect} glows outlived their lifetime`);
    assert.equal(fx.systems[effect].ring.freeCount, MAX_POINTS);
    assert.equal(fx._glow.freeCount, MAX_GLOWS);
  }

  // Switching effects clears the previous pool.
  fx.setEffect('fire');
  fx.burst(60, 1);
  assert.ok(fx.state().points > 0);
  fx.setEffect('oil');
  assert.equal(fx.state().points, 0);
  assert.equal(fx.systems.fire.ring.freeCount, MAX_POINTS);
});

test('burst(), setEffect() and update() avoid hot-path object/array helper allocations', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('lighting');

  const counts = {
    assign: 0, values: 0, keys: 0, entries: 0,
    from: 0, map: 0, filter: 0, slice: 0,
  };
  const orig = {
    assign: Object.assign,
    values: Object.values,
    keys: Object.keys,
    entries: Object.entries,
    from: Array.from,
    map: Array.prototype.map,
    filter: Array.prototype.filter,
    slice: Array.prototype.slice,
  };

  Object.assign = (...a) => { counts.assign++; return orig.assign(...a); };
  Object.values = (...a) => { counts.values++; return orig.values(...a); };
  Object.keys = (...a) => { counts.keys++; return orig.keys(...a); };
  Object.entries = (...a) => { counts.entries++; return orig.entries(...a); };
  Array.from = (...a) => { counts.from++; return orig.from(...a); };
  Array.prototype.map = function map(...a) { counts.map++; return orig.map.apply(this, a); };
  Array.prototype.filter = function filter(...a) { counts.filter++; return orig.filter.apply(this, a); };
  Array.prototype.slice = function slice(...a) { counts.slice++; return orig.slice.apply(this, a); };

  try {
    for (let i = 0; i < 20; i++) fx.burst(48 + (i % 24), 0.85);
    for (let i = 0; i < 10; i++) fx.update(1 / 60, camera);
    fx.setEffect('quantum');
    for (let i = 0; i < 12; i++) fx.burst(60 + (i % 12), 0.9);
    fx.setEffect('oil');
    fx.burst(64, 0.8);
    fx.setEffect('off');
  } finally {
    Object.assign = orig.assign;
    Object.values = orig.values;
    Object.keys = orig.keys;
    Object.entries = orig.entries;
    Array.from = orig.from;
    Array.prototype.map = orig.map;
    Array.prototype.filter = orig.filter;
    Array.prototype.slice = orig.slice;
  }

  assert.deepEqual(counts, {
    assign: 0, values: 0, keys: 0, entries: 0,
    from: 0, map: 0, filter: 0, slice: 0,
  }, `unexpected hot-path helper allocations: ${JSON.stringify(counts)}`);
});
