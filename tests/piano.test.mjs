// Piano policy, realistic geometry, materials, live switching, and budgets.
// Run: node --test tests/piano.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import { PerspectiveCamera, Scene as WebGPUScene, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu';
import {
  MIDI_MIN, MIDI_MAX, WHITE_LEN, WHITE_H, BLACK_W, BLACK_LEN, BLACK_TOP,
  KEY_BACK_Z, KEY_FRONT_Z, BOARD_W, isBlack, keyX,
} from '../src/layout.js';
import {
  PIANO_MODELS, PIANO_MODEL_LABELS, PIANO_FINISHES, PIANO_FINISH_BY_ID,
  DEFAULT_PIANO_MODEL, DEFAULT_PIANO_FINISH, PIANO_DIMS, PIANO_BUDGETS,
  normalisePianoColor, findPianoFinish, isValidPianoModel, cyclePianoModel,
} from '../src/pianopolicy.js';
import { Piano } from '../src/piano.js';
import { createWhiteKeyGeometry, createBlackKeyGeometry } from '../src/piano/keys.js';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('pianopolicy is pure (no three.js or DOM imports) and defines models and finishes', () => {
  const src = read('src/pianopolicy.js');
  assert.doesNotMatch(src, /from\s+['"]three/, 'pianopolicy.js must not import three.js');
  assert.doesNotMatch(src, /\b(document|window|localStorage)\b/, 'pianopolicy.js must not reference DOM globals');

  assert.deepEqual(PIANO_MODELS, ['grand', 'upright']);
  assert.equal(DEFAULT_PIANO_MODEL, 'grand');
  assert.equal(DEFAULT_PIANO_FINISH, 'ebony');
  assert.equal(PIANO_MODEL_LABELS.grand, 'Grand');
  assert.equal(PIANO_MODEL_LABELS.upright, 'Upright');

  assert.equal(isValidPianoModel('grand'), true);
  assert.equal(isValidPianoModel('upright'), true);
  assert.equal(isValidPianoModel('harpsichord'), false);

  assert.equal(cyclePianoModel('grand'), 'upright');
  assert.equal(cyclePianoModel('upright'), 'grand');
  assert.equal(cyclePianoModel('unknown'), 'grand');

  assert.equal(PIANO_FINISHES.length, 6);
  for (const f of PIANO_FINISHES) {
    assert.equal(PIANO_FINISH_BY_ID[f.id], f);
    assert.equal(findPianoFinish(f.id), f);
    assert.match(f.hex, /^#[0-9a-f]{6}$/);
    assert.match(f.label, /\S/);
    assert.ok(f.roughness >= 0 && f.roughness <= 1);
    assert.ok(f.clearcoat >= 0 && f.clearcoat <= 1);
    assert.ok(f.woodGrain >= 0 && f.woodGrain <= 1);
  }
  assert.equal(findPianoFinish('nonexistent'), null);

  // Wood finishes carry procedural grain; gloss finishes stay smooth.
  assert.ok(PIANO_FINISH_BY_ID.walnut.woodGrain > 0.5);
  assert.ok(PIANO_FINISH_BY_ID.mahogany.woodGrain > 0.5);
  assert.ok(PIANO_FINISH_BY_ID.oak.woodGrain > 0.5);
  assert.equal(PIANO_FINISH_BY_ID.ebony.woodGrain, 0);
  assert.equal(PIANO_FINISH_BY_ID.white.woodGrain, 0);
  assert.equal(PIANO_FINISH_BY_ID.midnight.woodGrain, 0);
});

test('normalisePianoColor validates and normalises 6-digit hex colours', () => {
  assert.equal(normalisePianoColor('#0C0C10'), '#0c0c10');
  assert.equal(normalisePianoColor('  FFaa22 '), '#ffaa22');
  assert.equal(normalisePianoColor('#142038'), '#142038');
  assert.equal(normalisePianoColor('#fff'), null);
  assert.equal(normalisePianoColor('nope'), null);
  assert.equal(normalisePianoColor('#12345g'), null);
  assert.equal(normalisePianoColor(''), null);
  assert.equal(normalisePianoColor(null), null);
  assert.equal(normalisePianoColor(123456), null);
});

test('pure geometry proportions align with src/layout.js and bar/pedal clearance', () => {
  assert.equal(PIANO_DIMS.boardW, BOARD_W);
  assert.equal(PIANO_DIMS.keyBackZ, KEY_BACK_Z);
  assert.equal(PIANO_DIMS.keyFrontZ, KEY_FRONT_Z);
  // Falling note bars glide at y = 1.1 +/- 0.25 -> bottom at 0.85.
  assert.ok(PIANO_DIMS.barClearanceY < 0.85, 'bar clearance ceiling must stay below note bars');
  // Pedal lane sits at X_MIN - 2.2 = -28.2.
  assert.ok(-PIANO_DIMS.caseHalfW > -28.0, 'case must stay clear of pedal lane');
});

test('white key lip and tapered black key preserve exact layout.js contact planes', () => {
  const whiteGeo = createWhiteKeyGeometry();
  whiteGeo.computeBoundingBox();
  const wb = whiteGeo.boundingBox;
  assert.ok(Math.abs(wb.max.y - 0) < 1e-4, `white key top y=${wb.max.y} must sit at 0`);
  assert.ok(Math.abs(wb.min.y - (-WHITE_H)) < 0.02, `white key bottom y=${wb.min.y} matches -WHITE_H`);
  assert.ok(Math.abs(wb.min.z - 0) < 1e-4, `white key back z=${wb.min.z} must sit at 0`);
  assert.ok(Math.abs(wb.max.z - WHITE_LEN) < 0.02, `white key front z=${wb.max.z} matches WHITE_LEN`);

  // Verify the front overhang lip: vertices in the lower half stay recessed behind the upper lip.
  const wPos = whiteGeo.attributes.position;
  let upperMaxZ = -Infinity;
  let lowerMaxZ = -Infinity;
  for (let i = 0; i < wPos.count; i++) {
    const y = wPos.getY(i);
    const z = wPos.getZ(i);
    if (y > -0.10) upperMaxZ = Math.max(upperMaxZ, z);
    if (y < -0.25) lowerMaxZ = Math.max(lowerMaxZ, z);
  }
  assert.ok(upperMaxZ - lowerMaxZ >= 0.10, `white key must have a front lip overhang (diff=${upperMaxZ - lowerMaxZ})`);
  whiteGeo.dispose();

  const blackGeo = createBlackKeyGeometry();
  blackGeo.computeBoundingBox();
  const bb = blackGeo.boundingBox;
  assert.ok(Math.abs(bb.max.y - BLACK_TOP) < 1e-4, `black key top y=${bb.max.y} must sit at BLACK_TOP`);
  assert.ok(Math.abs(bb.min.y - 0) < 1e-4, `black key base y=${bb.min.y} must sit at 0`);
  assert.ok(Math.abs(bb.min.z - 0) < 1e-4);
  assert.ok(Math.abs(bb.max.z - BLACK_LEN) < 1e-4);

  // Verify trapezoidal taper: top face is narrower and shorter than base.
  const bPos = blackGeo.attributes.position;
  let baseMaxX = 0;
  let topMaxX = 0;
  let topMaxZ = 0;
  for (let i = 0; i < bPos.count; i++) {
    const x = Math.abs(bPos.getX(i));
    const y = bPos.getY(i);
    const z = bPos.getZ(i);
    if (y < 0.02) baseMaxX = Math.max(baseMaxX, x);
    if (y > BLACK_TOP - 0.02) {
      topMaxX = Math.max(topMaxX, x);
      topMaxZ = Math.max(topMaxZ, z);
    }
  }
  assert.ok(Math.abs(baseMaxX * 2 - BLACK_W) < 1e-4);
  assert.ok(topMaxX < baseMaxX * 0.85, 'black key must taper inward toward the top face');
  assert.ok(topMaxZ < BLACK_LEN - 0.25, 'black key front must slope backward');
  blackGeo.dispose();
});

test('headless Grand and Upright builds satisfy triangle/draw-call budgets, MRT contract, and bar clearance', () => {
  const scene = new THREE.Scene();
  const piano = new Piano(scene);
  assert.equal(piano.keys.size, 88);
  assert.equal(scene.children.includes(piano.group), true);

  for (let m = MIDI_MIN; m <= MIDI_MAX; m++) {
    const k = piano.keys.get(m);
    assert.ok(k, `missing key ${m}`);
    assert.equal(k.black, isBlack(m));
    assert.equal(k.pivot.position.x, keyX(m));
    assert.equal(k.pivot.position.z, KEY_BACK_Z);
    assert.equal(k.mat.mrtNode, null);
  }

  for (const model of PIANO_MODELS) {
    assert.equal(piano.setModel(model), model);
    const stats = piano.metrics();
    const budget = PIANO_BUDGETS[model];

    assert.equal(stats.model, model);
    assert.ok(stats.bodyDrawCalls <= budget.maxBodyDrawCalls,
      `${model} bodyDrawCalls ${stats.bodyDrawCalls} > ${budget.maxBodyDrawCalls}`);
    assert.ok(stats.drawCalls <= budget.maxTotalDrawCalls,
      `${model} drawCalls ${stats.drawCalls} > ${budget.maxTotalDrawCalls}`);
    assert.ok(stats.triangles <= budget.maxTriangles,
      `${model} triangles ${stats.triangles} > ${budget.maxTriangles}`);
    assert.ok(stats.bodyTriangles >= budget.minBodyTriangles,
      `${model} bodyTriangles ${stats.bodyTriangles} < ${budget.minBodyTriangles}`);

    // Verify no ShaderMaterial, MRT null, floor contact, and strict -Z bar-highway clearance.
    piano.group.updateMatrixWorld(true);
    let minY = Infinity;
    const box = new THREE.Box3();
    const instMat = new THREE.Matrix4();
    const instBox = new THREE.Box3();

    piano.group.traverse((obj) => {
      if (!(obj.isMesh || obj.isInstancedMesh)) return;
      assert.notEqual(obj.material.type, 'ShaderMaterial', `${model}:${obj.name} uses banned ShaderMaterial`);
      assert.equal(obj.material.mrtNode, null, `${model}:${obj.name} must keep mrtNode = null`);

      const checkBox = (b, label) => {
        minY = Math.min(minY, b.min.y);
        // Does this mesh enter the -Z falling-bar highway corridor (x in [-26, 26], z in [-23, -3.5])?
        const inBarX = b.max.x > -BOARD_W / 2 && b.min.x < BOARD_W / 2;
        const inBarZ = b.max.z > -23.0 && b.min.z < -3.5;
        if (inBarX && inBarZ) {
          assert.ok(b.max.y <= PIANO_DIMS.barClearanceY + 1e-3,
            `${model}:${label} rises to y=${b.max.y.toFixed(3)} inside -Z bar highway (max ${PIANO_DIMS.barClearanceY})`);
        }
      };

      if (obj.isInstancedMesh) {
        if (!obj.geometry.boundingBox) obj.geometry.computeBoundingBox();
        for (let i = 0; i < obj.count; i++) {
          obj.getMatrixAt(i, instMat);
          instMat.premultiply(obj.matrixWorld);
          instBox.copy(obj.geometry.boundingBox).applyMatrix4(instMat);
          checkBox(instBox, `${obj.name}[${i}]`);
        }
      } else {
        box.setFromObject(obj);
        checkBox(box, obj.name || 'mesh');
      }
    });

    assert.ok(minY >= PIANO_DIMS.floorY - 0.05 && minY <= PIANO_DIMS.floorY + 0.15,
      `${model} lowest point y=${minY.toFixed(3)} should rest on floorY=${PIANO_DIMS.floorY}`);
  }

  piano.dispose();
});

test('setModel disposes replaced body geometries and keeps state consistent', () => {
  const piano = new Piano(new THREE.Scene());
  assert.deepEqual(piano.state(), { model: 'grand', finish: 'ebony', color: '#0c0c10' });

  const grandGeos = [...piano._body.geometries];
  assert.ok(grandGeos.length > 5);
  let grandDisposed = 0;
  for (const g of grandGeos) {
    const orig = g.dispose.bind(g);
    g.dispose = () => { grandDisposed += 1; orig(); };
  }

  assert.equal(piano.setModel('upright'), 'upright');
  assert.equal(grandDisposed, grandGeos.length, 'switching to upright must dispose every grand body geometry');
  assert.equal(piano.state().model, 'upright');

  const uprightGeos = [...piano._body.geometries];
  let uprightDisposed = 0;
  for (const g of uprightGeos) {
    const orig = g.dispose.bind(g);
    g.dispose = () => { uprightDisposed += 1; orig(); };
  }

  assert.equal(piano.setModel('grand'), 'grand');
  assert.equal(uprightDisposed, uprightGeos.length, 'switching back to grand must dispose every upright body geometry');
  assert.equal(piano.setModel('bogus'), 'grand');
  piano.dispose();
});

test('setFinish and setBodyColor update the body material in place without rebuilding geometry', () => {
  const piano = new Piano(new THREE.Scene());
  const bodyRef = piano._body.group;
  const matRef = piano._materials.body;

  for (const preset of PIANO_FINISHES) {
    assert.equal(piano.setFinish(preset.id), true);
    assert.deepEqual(piano.state(), { model: 'grand', finish: preset.id, color: preset.hex });
    assert.equal(piano._body.group, bodyRef, 'setFinish must not rebuild body geometry');
    assert.equal(piano._materials.body, matRef, 'setFinish must update body material in place');
    assert.equal(matRef.roughness, preset.roughness);
    assert.equal(matRef.clearcoat, preset.clearcoat);
    assert.ok(matRef.map !== null && matRef.bumpMap !== null, 'body material keeps non-null textures to avoid shader stalls');
    if (preset.woodGrain > 0) assert.ok(matRef.bumpScale > 0);
    else assert.equal(matRef.bumpScale, 0);
  }

  assert.equal(piano.setFinish('unknown'), false);
  assert.equal(piano.state().finish, 'midnight');

  assert.equal(piano.setBodyColor('#2A6F97'), true);
  assert.deepEqual(piano.state(), { model: 'grand', finish: 'custom', color: '#2a6f97' });
  assert.equal(piano._body.group, bodyRef, 'setBodyColor must not rebuild body geometry');
  assert.equal(matRef.bumpScale, 0);

  assert.equal(piano.setBodyColor('invalid'), false);
  assert.equal(piano.state().color, '#2a6f97');
  piano.dispose();
});

test('press/release, onPress callback, and live 3-pedal animation work across models with zero hot-path helper allocations', () => {
  const piano = new Piano(new THREE.Scene());
  const pressed = [];
  piano.onPress = (midi, velocity) => pressed.push([midi, velocity]);

  piano.press(60, '#ffab2e', 0.9);
  assert.deepEqual(pressed, [[60, 0.9]]);

  piano.setPedals({ unaCorda: true, sostenuto: false, damper: true });
  for (let i = 0; i < 30; i++) piano.update(1 / 60);

  const key60 = piano.keys.get(60);
  assert.ok(key60.pivot.rotation.x > 0.04, 'pressed key rotates downward');
  assert.ok(key60.glow > 0.8, 'pressed key glows');

  const gp = piano._body.pedals;
  assert.ok(gp.unaCorda.rotation.x > 0.18, 'grand unaCorda pedal depresses');
  assert.equal(gp.sostenuto.rotation.x, 0, 'grand sostenuto pedal stays up');
  assert.ok(gp.damper.rotation.x > 0.18, 'grand damper pedal depresses');

  // Switching to upright carries current pedal depression immediately.
  piano.setModel('upright');
  const up = piano._body.pedals;
  assert.ok(up.unaCorda.rotation.x > 0.18, 'upright unaCorda matches current pedal state');
  assert.ok(up.damper.rotation.x > 0.18, 'upright damper matches current pedal state');

  piano.release(60);
  piano.setPedals({ unaCorda: false, sostenuto: true, damper: false });

  // Verify zero hot-path helper allocations in update() and setPedals().
  const counts = { assign: 0, values: 0, keys: 0, entries: 0, from: 0, map: 0, filter: 0, slice: 0 };
  const orig = {
    assign: Object.assign, values: Object.values, keys: Object.keys, entries: Object.entries,
    from: Array.from, map: Array.prototype.map, filter: Array.prototype.filter, slice: Array.prototype.slice,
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
    const scratch = { unaCorda: false, sostenuto: true, damper: false };
    for (let i = 0; i < 30; i++) {
      piano.setPedals(scratch);
      piano.update(1 / 60);
    }
  } finally {
    Object.assign = orig.assign; Object.values = orig.values; Object.keys = orig.keys; Object.entries = orig.entries;
    Array.from = orig.from; Array.prototype.map = orig.map; Array.prototype.filter = orig.filter; Array.prototype.slice = orig.slice;
  }

  assert.deepEqual(counts, { assign: 0, values: 0, keys: 0, entries: 0, from: 0, map: 0, filter: 0, slice: 0 });
  assert.ok(up.sostenuto.rotation.x > 0.18, 'upright sostenuto pedal depresses');
  assert.ok(up.damper.rotation.x < 0.03, 'upright damper pedal lifts');
  assert.ok(key60.pivot.rotation.x < 0.01, 'released key returns to rest');

  piano.dispose();
});

test('dispose() frees resources, empties group, and is safe to call twice', () => {
  const scene = new THREE.Scene();
  const piano = new Piano(scene);
  assert.ok(piano.group.children.length > 0);
  assert.equal(scene.children.includes(piano.group), true);

  piano.dispose();
  assert.equal(piano.group.children.length, 0);
  assert.equal(piano.keys.size, 0);
  assert.equal(scene.children.includes(piano.group), false);

  // Double dispose and post-dispose calls must not throw.
  assert.doesNotThrow(() => piano.dispose());
  assert.doesNotThrow(() => piano.update(1 / 60));
  assert.doesNotThrow(() => piano.setModel('upright'));
  assert.doesNotThrow(() => piano.setFinish('walnut'));
  assert.doesNotThrow(() => piano.setBodyColor('#112233'));
  assert.doesNotThrow(() => piano.setPedals({ unaCorda: true, sostenuto: true, damper: true }));
});

test('all piano PBR materials compile cleanly to WGSL for both Grand and Upright', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 1, height: 1, style: {}, addEventListener() {}, removeEventListener() {} },
  });
  renderer._bindings = { getSharedBindGroup: (g) => g };
  renderer.hasFeature = () => true;
  const camera = new PerspectiveCamera();
  const wgslScene = new WebGPUScene();

  const piano = new Piano(new THREE.Scene());
  const compiled = new Set();
  const compileObj = (obj) => {
    const builder = new WGSLNodeBuilder(obj, renderer);
    builder.camera = camera;
    builder.scene = wgslScene;
    builder.build();
    assert.ok(builder.fragmentShader.includes('fn main'), `${obj.name || 'mesh'} emits WGSL fragment main`);
  };

  // Compile one white key, one black key, and every shared body/keybed material.
  compileObj(piano.keys.get(60).pivot.children[0]);
  compileObj(piano.keys.get(61).pivot.children[0]);
  for (const model of PIANO_MODELS) {
    piano.setModel(model);
    piano.group.traverse((obj) => {
      if (!(obj.isMesh || obj.isInstancedMesh)) return;
      if (obj.parent && obj.parent.parent === piano._keyGroup) return;
      if (compiled.has(obj.material)) return;
      compiled.add(obj.material);
      compileObj(obj);
    });
  }
  assert.ok(compiled.size >= 10, `expected >= 10 shared piano PBR materials, compiled ${compiled.size}`);
  piano.dispose();
});
