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
import { Bars, BAR_RENDER_ORDER } from '../src/bars.js';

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

test('pure geometry proportions align with src/layout.js and model clearances', () => {
  assert.equal(PIANO_DIMS.boardW, BOARD_W);
  assert.equal(PIANO_DIMS.keyBackZ, KEY_BACK_Z);
  assert.equal(PIANO_DIMS.keyFrontZ, KEY_FRONT_Z);
  // Falling note bars glide at y = 1.1 +/- 0.25 -> bottom at 0.85.
  assert.ok(PIANO_DIMS.barClearanceY < 0.85, 'bar clearance ceiling must stay below note bars');
  // Pedal lane sits at X_MIN - 2.2 = -28.2.
  assert.ok(-PIANO_DIMS.caseHalfW > -28.0, 'case must stay clear of pedal lane');

  // Grand closed lid stack fits below barClearanceY.
  assert.ok(PIANO_DIMS.grand.rimTopY < PIANO_DIMS.grand.lidTopY);
  assert.ok(PIANO_DIMS.grand.lidTopY <= PIANO_DIMS.barClearanceY);
  assert.ok(PIANO_DIMS.grand.lidPanelTopY <= PIANO_DIMS.barClearanceY);

  // Upright upper case rises to full studio upright height behind the keys.
  assert.ok(PIANO_DIMS.upright.cabinetTopY >= 4.5 && PIANO_DIMS.upright.cabinetTopY <= 6.5,
    `upright cabinetTopY=${PIANO_DIMS.upright.cabinetTopY} must read as a full studio upright`);
  assert.ok(PIANO_DIMS.upright.lidTopY > PIANO_DIMS.upright.cabinetTopY);
  assert.ok(PIANO_DIMS.upright.upperFrontZ < KEY_BACK_Z, 'upright upper cabinet stays behind key backs');
  assert.ok(PIANO_DIMS.upright.musicDeskFrontZ < KEY_BACK_Z, 'upright music desk stays behind key backs');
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

function meshWorldBox(obj) {
  const box = new THREE.Box3();
  if (obj.isInstancedMesh) {
    if (!obj.geometry.boundingBox) obj.geometry.computeBoundingBox();
    const instMat = new THREE.Matrix4();
    const instBox = new THREE.Box3();
    for (let i = 0; i < obj.count; i++) {
      obj.getMatrixAt(i, instMat);
      instMat.premultiply(obj.matrixWorld);
      instBox.copy(obj.geometry.boundingBox).applyMatrix4(instMat);
      box.union(instBox);
    }
  } else {
    box.setFromObject(obj);
  }
  return box;
}

test('headless Grand and Upright builds satisfy triangle/draw-call budgets, MRT contract, and model clearances', () => {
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

    // Verify no ShaderMaterial, MRT null, floor contact, and model-specific clearances.
    piano.group.updateMatrixWorld(true);
    let minY = Infinity;
    const byName = new Map();
    const box = new THREE.Box3();
    const instMat = new THREE.Matrix4();
    const instBox = new THREE.Box3();

    piano.group.traverse((obj) => {
      if (!(obj.isMesh || obj.isInstancedMesh)) return;
      assert.notEqual(obj.material.type, 'ShaderMaterial', `${model}:${obj.name} uses banned ShaderMaterial`);
      assert.equal(obj.material.mrtNode, null, `${model}:${obj.name} must keep mrtNode = null`);
      if (obj.name) byName.set(obj.name, obj);

      const checkBox = (b, label) => {
        minY = Math.min(minY, b.min.y);
        if (model === 'grand') {
          // Grand body and closed lid remain strictly at or below barClearanceY in the -Z corridor.
          const inBarX = b.max.x > -BOARD_W / 2 && b.min.x < BOARD_W / 2;
          const inBarZ = b.max.z > -23.0 && b.min.z < -3.5;
          if (inBarX && inBarZ) {
            assert.ok(b.max.y <= PIANO_DIMS.barClearanceY + 1e-3,
              `${model}:${label} rises to y=${b.max.y.toFixed(3)} inside -Z bar highway (max ${PIANO_DIMS.barClearanceY})`);
          }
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

    if (model === 'grand') {
      const lid = byName.get('grand:lid');
      const lidLip = byName.get('grand:lidLip');
      const lidPanel = byName.get('grand:lidPanel');
      const lidHinges = byName.get('grand:lidHinges');
      const rim = byName.get('grand:outerRim');
      assert.ok(lid, 'grand must include closed top lid');
      assert.ok(lidLip, 'grand must include thin lid lip');
      assert.ok(lidPanel, 'grand must include raised inner lid panel');
      assert.ok(lidHinges && lidHinges.count === 3, 'grand must have 3 bass-spine brass lid hinges and no prop stick');
      assert.equal(byName.has('grand:brassHardware'), false, 'grand must not retain folded prop stick hardware');

      // Interior hardware remains present beneath the closed lid.
      for (const part of ['grand:soundboard', 'grand:harpFrame', 'grand:trebleStrings', 'grand:bassStrings']) {
        assert.ok(byName.has(part), `grand interior missing ${part}`);
      }

      const lidBox = meshWorldBox(lid);
      const panelBox = meshWorldBox(lidPanel);
      const rimBox = meshWorldBox(rim);
      assert.ok(lidBox.min.y >= rimBox.max.y - 0.02, 'grand lid rests on top of outer rim');
      assert.ok(lidBox.max.y <= PIANO_DIMS.barClearanceY + 1e-3, `grand lid top ${lidBox.max.y} > barClearanceY`);
      assert.ok(panelBox.max.y <= PIANO_DIMS.barClearanceY + 1e-3, `grand lidPanel top ${panelBox.max.y} > barClearanceY`);
      assert.ok(lidBox.max.x > rimBox.max.x + 0.05 && lidBox.min.x < rimBox.min.x - 0.05,
        'grand lid overhangs rim horizontally');
      assert.ok(lidBox.max.z < PIANO_DIMS.feltZ, 'grand lid clears crimson backrail felt and keys');

      // Verify the lid follows the S-curved grand silhouette rather than a flat rectangle:
      // bass tail extends far into -Z, while treble side (x > 18) stops much closer to the keyboard.
      const pos = lid.geometry.attributes.position;
      let bassMinZ = Infinity;
      let trebleMinZ = Infinity;
      const v = new THREE.Vector3();
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(lid.matrixWorld);
        if (v.x < -12) bassMinZ = Math.min(bassMinZ, v.z);
        if (v.x > 18) trebleMinZ = Math.min(trebleMinZ, v.z);
      }
      assert.ok(bassMinZ < -23.5, `grand lid bass tail z=${bassMinZ.toFixed(2)} must cover curved tail`);
      assert.ok(trebleMinZ > -14.5 && trebleMinZ - bassMinZ > 9.0,
        `grand lid must follow S-curve (trebleMinZ=${trebleMinZ.toFixed(2)}, bassMinZ=${bassMinZ.toFixed(2)})`);
    } else {
      const upperCab = byName.get('upright:upperCabinet');
      const upperPanels = byName.get('upright:upperFrontPanels');
      const upperSides = byName.get('upright:upperSidePanels');
      const moldings = byName.get('upright:frontMoldings');
      const topLid = byName.get('upright:topLid');
      const lidHinges = byName.get('upright:lidHinges');
      const musicDesk = byName.get('upright:musicDesk');
      const cheekStrips = byName.get('upright:cheekStrips');
      assert.ok(upperCab, 'upright must include upper cabinet');
      assert.ok(upperPanels && upperPanels.count === 3, 'upright must include 3 upper recessed front panels');
      assert.ok(upperSides && upperSides.count === 2, 'upright must include upper side panels');
      assert.ok(moldings && moldings.count >= 12, 'upright front moldings must frame both lower and upper panels');
      assert.ok(topLid, 'upright must include beveled top lid');
      assert.ok(lidHinges && lidHinges.count >= 3, 'upright must include brass lid hinges');
      assert.ok(musicDesk, 'upright must include narrow music desk ledge');
      assert.ok(cheekStrips, 'upright must include cheek/arm transition strips');

      // Lower architectural parts and hardware remain intact.
      for (const part of [
        'upright:cabinet', 'upright:frontPanels', 'upright:sidePanels',
        'upright:consoleLegs', 'upright:toeBlocks', 'upright:casters',
        'upright:pedalAlcove', 'upright:pedalEscutcheon',
      ]) {
        assert.ok(byName.has(part), `upright lower case missing ${part}`);
      }

      const upperBox = meshWorldBox(upperCab);
      const lidBox = meshWorldBox(topLid);
      const deskBox = meshWorldBox(musicDesk);
      const stripBox = meshWorldBox(cheekStrips);
      assert.ok(upperBox.max.y >= 4.5 && upperBox.max.y <= 6.5,
        `upright upper cabinet top y=${upperBox.max.y.toFixed(2)} must reach realistic studio height`);
      assert.ok(lidBox.max.y > upperBox.max.y + 0.15, 'upright top lid sits cleanly above upper cabinet');
      assert.ok(lidBox.max.x > upperBox.max.x + 0.15 && lidBox.min.x < upperBox.min.x - 0.15,
        'upright top lid overhangs upper cabinet');
      assert.ok(upperBox.max.z < KEY_BACK_Z, 'upright upper cabinet stays behind keys');
      assert.ok(lidBox.max.z < KEY_BACK_Z, 'upright top lid stays behind keys');
      assert.ok(deskBox.max.z < KEY_BACK_Z, 'upright music desk stays behind keys');
      assert.ok(stripBox.max.z < KEY_BACK_Z, 'upright cheek strips stay behind keys');
    }
  }

  piano.dispose();
});

test('note bars and pedal bars render as a foreground overlay above both piano bodies', () => {
  const scene = new THREE.Scene();
  const bars = new Bars(scene);
  bars.load(
    [{ midi: 60, time: 1.0, duration: 0.6, velocity: 0.8, hand: 'R' }],
    { damper: [[0.5, 2.0]] },
  );
  bars.update(0.8);

  assert.ok(bars.mesh, 'note bar InstancedMesh created');
  assert.equal(bars.mesh.material.depthTest, false, 'note bars must disable depthTest so upright cabinet never hides them');
  assert.equal(bars.mesh.material.depthWrite, false, 'note bars must disable depthWrite');
  assert.ok(bars.mesh.renderOrder >= BAR_RENDER_ORDER && bars.mesh.renderOrder > 0,
    `note bars renderOrder=${bars.mesh.renderOrder} must render above piano body (0)`);
  assert.ok(bars.mesh.renderOrder < 15, 'note bars must render below key labels (15..16)');

  assert.ok(bars.pedalMesh, 'pedal bar InstancedMesh created');
  assert.equal(bars.pedalMesh.material.depthTest, false, 'pedal bars must disable depthTest');
  assert.equal(bars.pedalMesh.material.depthWrite, false, 'pedal bars must disable depthWrite');
  assert.ok(bars.pedalMesh.renderOrder >= BAR_RENDER_ORDER);

  // Landing strip and pedal rail guides also overlay the piano body beneath the bars.
  const guides = [...bars.group.children, ...bars.pedalGroup.children]
    .filter((obj) => obj !== bars.mesh && obj !== bars.pedalMesh && obj.isMesh);
  assert.ok(guides.length >= 2, 'landing strip and pedal rail guides exist');
  for (const g of guides) {
    assert.equal(g.material.depthTest, false, 'bar guide must disable depthTest');
    assert.equal(g.material.depthWrite, false, 'bar guide must disable depthWrite');
    assert.ok(g.renderOrder > 0 && g.renderOrder < bars.mesh.renderOrder,
      'bar guide must render above piano body and below bar meshes');
  }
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
