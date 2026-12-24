// Piano policy, realistic geometry, materials, opacity, hammer kinematics, lighting, live switching, and budgets.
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
  DEFAULT_PIANO_MODEL, DEFAULT_PIANO_FINISH, DEFAULT_MODEL_OPACITY,
  MIN_MODEL_OPACITY, MAX_MODEL_OPACITY, PIANO_DIMS, PIANO_BUDGETS,
  clampOpacity, formatOpacityPercent,
  normalisePianoColor, findPianoFinish, isValidPianoModel, cyclePianoModel,
} from '../src/pianopolicy.js';
import { Piano } from '../src/piano.js';
import { Hands } from '../src/hands.js';
import { createWhiteKeyGeometry, createBlackKeyGeometry } from '../src/piano/keys.js';
import {
  HAMMER_PHASE, HAMMER_PHYSICS, createHammerBank, triggerHammer, releaseHammer,
  stepHammerBank, unaCordaOffset,
} from '../src/piano/hammerpolicy.js';
import { PIANO_ACCENT_LIGHTS } from '../src/piano/lighting.js';
import { Bars, BAR_RENDER_ORDER, PEDAL_X0 } from '../src/bars.js';
import { PLATE_Y, MAX_DISTANCE, cameraFar } from '../src/backdroppolicy.js';
import { PRESETS, FOLLOW_LIMIT, presetView } from '../src/scene.js';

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

  assert.ok(PIANO_FINISH_BY_ID.walnut.woodGrain > 0.5);
  assert.ok(PIANO_FINISH_BY_ID.mahogany.woodGrain > 0.5);
  assert.ok(PIANO_FINISH_BY_ID.oak.woodGrain > 0.5);
  assert.equal(PIANO_FINISH_BY_ID.ebony.woodGrain, 0);
  assert.equal(PIANO_FINISH_BY_ID.white.woodGrain, 0);
  assert.equal(PIANO_FINISH_BY_ID.midnight.woodGrain, 0);
});

test('clampOpacity and formatOpacityPercent bound and format model opacity values', () => {
  assert.equal(DEFAULT_MODEL_OPACITY, 1);
  assert.equal(MIN_MODEL_OPACITY, 0);
  assert.equal(MAX_MODEL_OPACITY, 1);

  assert.equal(clampOpacity(0.5), 0.5);
  assert.equal(clampOpacity('0.25'), 0.25);
  assert.equal(clampOpacity(-0.4), 0);
  assert.equal(clampOpacity(1.8), 1);
  assert.equal(clampOpacity(NaN, 0.7), 0.7);
  assert.equal(clampOpacity(null, 0.6), 0.6);
  assert.equal(clampOpacity('', 0.8), 0.8);

  assert.equal(formatOpacityPercent(1), '100%');
  assert.equal(formatOpacityPercent(0.456), '46%');
  assert.equal(formatOpacityPercent(0), '0%');
  assert.equal(formatOpacityPercent(2), '100%');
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

test('pure geometry proportions align with src/layout.js and realistic piano dimensions', () => {
  assert.equal(PIANO_DIMS.boardW, BOARD_W);
  assert.equal(PIANO_DIMS.keyBackZ, KEY_BACK_Z);
  assert.equal(PIANO_DIMS.keyFrontZ, KEY_FRONT_Z);

  assert.equal(PIANO_DIMS.floorY, PLATE_Y, 'piano floorY must match backdrop PLATE_Y');
  const keyHeightU = -PIANO_DIMS.floorY;
  assert.ok(keyHeightU >= 29.5 && keyHeightU <= 32.5,
    `key top height above floor=${keyHeightU} u must match real ~730 mm (~31 u)`);

  assert.ok(-PIANO_DIMS.caseHalfW > PIANO_DIMS.pedalLaneClearX,
    'grand case left edge stays right of pedalLaneClearX');
  assert.ok(PIANO_DIMS.pedalLaneClearX > PEDAL_X0,
    `pedalLaneClearX=${PIANO_DIMS.pedalLaneClearX} stays right of PEDAL_X0=${PEDAL_X0}`);
  assert.ok(-(PIANO_DIMS.upright.cabinetHalfW + PIANO_DIMS.upright.lidOverhang) > PEDAL_X0,
    'upright lid overhang clears pedal lane');

  const g = PIANO_DIMS.grand;
  assert.ok(g.rimRightX - g.rimLeftX >= 60 && g.rimRightX - g.rimLeftX <= 66);
  assert.ok(PIANO_DIMS.keybedFrontZ - g.rimTailZ >= 76 && PIANO_DIMS.keybedFrontZ - g.rimTailZ <= 82);
  assert.ok(g.lidHingeY >= g.rimTopY);
  assert.ok(g.lidOpenAngle > 0.45 && g.lidOpenAngle < 0.9);
  assert.ok(g.lidMaxY >= 44.0 && g.lidMaxY <= 50.0);
  assert.ok(g.musicDeskW >= 28 && g.musicDeskW <= 36);
  assert.ok(g.musicDeskH >= 8 && g.musicDeskH <= 13);
  assert.ok(g.musicDeskFrontZ < PIANO_DIMS.nameboardZ);

  const u = PIANO_DIMS.upright;
  assert.ok(u.cabinetTopY >= 18.0 && u.cabinetTopY <= 23.0);
  assert.ok(u.lidTopY > u.cabinetTopY);
  const uprightH = u.lidTopY - PIANO_DIMS.floorY;
  assert.ok(uprightH >= 50.5 && uprightH <= 54.5);
  const uprightD = PIANO_DIMS.keybedFrontZ - u.cabinetBackZ;
  assert.ok(uprightD >= 24.5 && uprightD <= 28.0);
  assert.ok(u.upperFrontZ < KEY_BACK_Z);
  assert.ok(u.musicDeskFrontZ < KEY_BACK_Z);
  assert.equal(u.openFront, true);
});

test('white key lip and tapered black key preserve exact layout.js contact planes', () => {
  const whiteGeo = createWhiteKeyGeometry();
  whiteGeo.computeBoundingBox();
  const wb = whiteGeo.boundingBox;
  assert.ok(Math.abs(wb.max.y - 0) < 1e-4);
  assert.ok(Math.abs(wb.min.y - (-WHITE_H)) < 0.02);
  assert.ok(Math.abs(wb.min.z - 0) < 1e-4);
  assert.ok(Math.abs(wb.max.z - WHITE_LEN) < 0.02);

  const wPos = whiteGeo.attributes.position;
  let upperMaxZ = -Infinity;
  let lowerMaxZ = -Infinity;
  for (let i = 0; i < wPos.count; i++) {
    const y = wPos.getY(i);
    const z = wPos.getZ(i);
    if (y > -0.10) upperMaxZ = Math.max(upperMaxZ, z);
    if (y < -0.25) lowerMaxZ = Math.max(lowerMaxZ, z);
  }
  assert.ok(upperMaxZ - lowerMaxZ >= 0.10);
  whiteGeo.dispose();

  const blackGeo = createBlackKeyGeometry();
  blackGeo.computeBoundingBox();
  const bb = blackGeo.boundingBox;
  assert.ok(Math.abs(bb.max.y - BLACK_TOP) < 1e-4);
  assert.ok(Math.abs(bb.min.y - 0) < 1e-4);
  assert.ok(Math.abs(bb.min.z - 0) < 1e-4);
  assert.ok(Math.abs(bb.max.z - BLACK_LEN) < 1e-4);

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
  assert.ok(topMaxX < baseMaxX * 0.85);
  assert.ok(topMaxZ < BLACK_LEN - 0.25);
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

function projectBoxNDC(box, view, aspect) {
  const cam = new THREE.PerspectiveCamera(view.fov ?? 45, aspect, 0.1, cameraFar());
  cam.position.set(view.pos[0], view.pos[1], view.pos[2]);
  cam.lookAt(view.target[0], view.target[1], view.target[2]);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const xs = [box.min.x, box.max.x];
  const ys = [box.min.y, box.max.y];
  const zs = [box.min.z, box.max.z];
  const corner = new THREE.Vector3();
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        corner.set(x, y, z).project(cam);
        minX = Math.min(minX, corner.x);
        maxX = Math.max(maxX, corner.x);
        minY = Math.min(minY, corner.y);
        maxY = Math.max(maxY, corner.y);
      }
    }
  }
  return { minX, maxX, minY, maxY };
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

    piano.group.updateMatrixWorld(true);
    const totalBox = new THREE.Box3();
    const byName = new Map();
    const box = new THREE.Box3();
    const instMat = new THREE.Matrix4();
    const instBox = new THREE.Box3();

    piano.group.traverse((obj) => {
      if (!(obj.isMesh || obj.isInstancedMesh)) return;
      assert.notEqual(obj.material.type, 'ShaderMaterial', `${model}:${obj.name} uses banned ShaderMaterial`);
      assert.equal(obj.material.mrtNode, null, `${model}:${obj.name} must keep mrtNode = null`);
      if (obj.name) byName.set(obj.name, obj);

      if (obj.isInstancedMesh) {
        if (!obj.geometry.boundingBox) obj.geometry.computeBoundingBox();
        for (let i = 0; i < obj.count; i++) {
          obj.getMatrixAt(i, instMat);
          instMat.premultiply(obj.matrixWorld);
          instBox.copy(obj.geometry.boundingBox).applyMatrix4(instMat);
          totalBox.union(instBox);
        }
      } else {
        box.setFromObject(obj);
        totalBox.union(box);
      }
    });

    const minY = totalBox.min.y;
    const totalW = totalBox.max.x - totalBox.min.x;
    const totalD = totalBox.max.z - totalBox.min.z;
    const totalH = totalBox.max.y - totalBox.min.y;

    assert.ok(minY >= PIANO_DIMS.floorY - 0.05 && minY <= PIANO_DIMS.floorY + 0.15);
    assert.ok(totalBox.min.x > PEDAL_X0 + 0.5);

    if (model === 'grand') {
      assert.ok(totalW >= 62 && totalW <= 67);
      assert.ok(totalD >= 77 && totalD <= 82);
      assert.ok(totalH >= 75 && totalH <= 81);

      const lidPivot = piano._body.group.getObjectByName('grand:lidPivot');
      const lid = byName.get('grand:lid');
      const lidUnderside = byName.get('grand:lidUnderside');
      const propStick = byName.get('grand:propStick');
      const musicDesk = byName.get('grand:musicDesk');
      const fallboard = byName.get('grand:fallboard');
      const lidHinges = byName.get('grand:lidHinges');
      const rim = byName.get('grand:outerRim');
      assert.ok(lidPivot && lid && lidUnderside && propStick && musicDesk && fallboard);
      assert.notEqual(lidUnderside.material, lid.material);
      assert.ok(lidHinges && lidHinges.count === 3);

      for (const part of [
        'grand:soundboard', 'grand:harpFrame', 'grand:wrestplank',
        'grand:harpLighteningPlate', 'grand:harpStruts',
        'grand:trebleStrings', 'grand:bassStrings', 'grand:tuningPins', 'grand:hammers',
      ]) {
        const obj = byName.get(part);
        assert.ok(obj && obj.visible, `grand interior ${part} must stay visible`);
      }

      const hammersBox = meshWorldBox(byName.get('grand:hammers'));
      assert.ok(hammersBox.max.y < PIANO_DIMS.grand.harpY);
      assert.ok(hammersBox.max.y < PIANO_DIMS.grand.trebleStringY - 1.0);
      assert.ok(rim);
    } else {
      assert.ok(totalW >= 63.5 && totalW <= 66.5);
      assert.ok(totalD >= 25.0 && totalD <= 28.0);
      assert.ok(totalH >= 51.0 && totalH <= 54.5);

      assert.ok(byName.get('upright:upperCabinet'));
      assert.equal(byName.has('upright:upperFrontPanels'), false);
      assert.ok(byName.get('upright:upperSidePanels')?.count === 2);
      assert.ok(byName.get('upright:frontMoldings')?.count >= 12);
      assert.ok(byName.get('upright:topLid'));
      assert.ok(byName.get('upright:lidHinges')?.count >= 3);
      assert.ok(byName.get('upright:musicDesk'));
      assert.ok(byName.get('upright:cheekStrips'));

      for (const part of [
        'upright:soundboard', 'upright:soundboardRibs', 'upright:harpFrame',
        'upright:wrestplank', 'upright:harpStruts', 'upright:trebleStrings',
        'upright:bassStrings', 'upright:tuningPins', 'upright:hammers',
        'upright:hammerRail', 'upright:actionRods',
      ]) {
        const obj = byName.get(part);
        assert.ok(obj && obj.visible, `upright interior ${part} must stay visible`);
      }
      assert.equal(byName.get('upright:hammers').count, 88);

      const uHammersBox = meshWorldBox(byName.get('upright:hammers'));
      assert.ok(uHammersBox.min.y >= PIANO_DIMS.upright.bayBottomY && uHammersBox.max.y <= PIANO_DIMS.upright.bayTopY);
    }

    for (const presetName of Object.keys(PRESETS)) {
      const live = presetView(presetName, 16 / 9, 0);
      assert.equal(totalBox.containsPoint(new THREE.Vector3(...live.pos)), false);
    }

    const keysBox = new THREE.Box3(
      new THREE.Vector3(-26, -0.6, -3.4),
      new THREE.Vector3(26, 0.6, 4.2),
    );
    for (const presetName of ['front', 'side', 'perform']) {
      const preset = PRESETS[presetName];
      const baseLive = presetView(presetName, 16 / 9, 0);
      const dist = Math.hypot(
        baseLive.pos[0] - baseLive.target[0],
        baseLive.pos[1] - baseLive.target[1],
        baseLive.pos[2] - baseLive.target[2],
      );
      assert.ok(dist <= MAX_DISTANCE);
      const polar = Math.acos((baseLive.pos[1] - baseLive.target[1]) / dist);
      assert.ok(polar <= 1.48);

      const shifts = preset.follow ? [0, -FOLLOW_LIMIT, FOLLOW_LIMIT] : [0];
      for (const fx of shifts) {
        for (const [aspect, limit] of [[16 / 9, 0.90], [4 / 3, 0.94]]) {
          const live = presetView(presetName, aspect, fx);
          const ndc = projectBoxNDC(totalBox, live, aspect);
          const maxCoord = Math.max(Math.abs(ndc.minX), Math.abs(ndc.maxX), Math.abs(ndc.minY), Math.abs(ndc.maxY));
          assert.ok(maxCoord <= limit);
        }
      }
    }

    const topLive = presetView('top', 16 / 9, 0);
    assert.ok(topLive.pos[1] - totalBox.max.y >= 12);
    const topKeys = projectBoxNDC(keysBox, topLive, 16 / 9);
    assert.ok(topKeys.maxX - topKeys.minX >= 1.10);

    for (const presetName of ['front', 'perform']) {
      const k16 = projectBoxNDC(keysBox, presetView(presetName, 16 / 9, 0), 16 / 9);
      const k4 = projectBoxNDC(keysBox, presetView(presetName, 4 / 3, 0), 4 / 3);
      assert.ok(k16.maxX - k16.minX >= 0.62);
      assert.ok(k4.maxX - k4.minX >= 0.80);
    }
  }

  piano.dispose();
});

test('TSL wool felt shading and warm-cool practical accent lights scale with opacity', () => {
  const piano = new Piano(new THREE.Scene());
  assert.ok(piano._materials.hammerFelt.sheen >= 0.4, 'hammer felt carries warm wool sheen');
  assert.equal(piano._materials.hammerFelt.mrtNode, null);
  assert.ok(piano._accentLights, 'piano mounts localized warm-cool accent lights');
  assert.equal(piano._accentLights.trebleWarm.intensity, PIANO_ACCENT_LIGHTS.trebleWarm.intensity);
  assert.equal(piano._accentLights.bassCoolRim.intensity, PIANO_ACCENT_LIGHTS.bassCoolRim.intensity);

  piano.setOpacity(0.5);
  assert.ok(Math.abs(piano._accentLights.trebleWarm.intensity - PIANO_ACCENT_LIGHTS.trebleWarm.intensity * 0.5) < 1e-6);
  assert.ok(Math.abs(piano._accentLights.bassCoolRim.intensity - PIANO_ACCENT_LIGHTS.bassCoolRim.intensity * 0.5) < 1e-6);

  piano.setOpacity(1);
  assert.equal(piano._accentLights.trebleWarm.intensity, PIANO_ACCENT_LIGHTS.trebleWarm.intensity);
  piano.dispose();
  assert.equal(piano._accentLights, null);
});

test('note bars and pedal bars render as a foreground overlay above both piano bodies', () => {
  const scene = new THREE.Scene();
  const bars = new Bars(scene);
  bars.load(
    [{ midi: 60, time: 1.0, duration: 0.6, velocity: 0.8, hand: 'R' }],
    { damper: [[0.5, 2.0]] },
  );
  bars.update(0.8);

  assert.ok(bars.mesh);
  assert.equal(bars.mesh.material.depthTest, false);
  assert.equal(bars.mesh.material.depthWrite, false);
  assert.ok(bars.mesh.renderOrder >= BAR_RENDER_ORDER && bars.mesh.renderOrder < 15);
  assert.ok(bars.pedalMesh);
  assert.equal(bars.pedalMesh.material.depthTest, false);
  assert.equal(bars.pedalMesh.material.depthWrite, false);
});

test('setModel disposes replaced body geometries and keeps state consistent', () => {
  const piano = new Piano(new THREE.Scene());
  assert.deepEqual(piano.state(), { model: 'grand', finish: 'ebony', color: '#0c0c10' });

  const grandGeos = [...piano._body.geometries];
  let grandDisposed = 0;
  for (const g of grandGeos) {
    const orig = g.dispose.bind(g);
    g.dispose = () => { grandDisposed += 1; orig(); };
  }
  assert.equal(piano.setModel('upright'), 'upright');
  assert.equal(grandDisposed, grandGeos.length);

  const uprightGeos = [...piano._body.geometries];
  let uprightDisposed = 0;
  for (const g of uprightGeos) {
    const orig = g.dispose.bind(g);
    g.dispose = () => { uprightDisposed += 1; orig(); };
  }
  assert.equal(piano.setModel('grand'), 'grand');
  assert.equal(uprightDisposed, uprightGeos.length);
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
    assert.equal(piano._body.group, bodyRef);
    assert.equal(piano._materials.body, matRef);
    assert.equal(matRef.roughness, preset.roughness);
    assert.equal(matRef.clearcoat, preset.clearcoat);
    assert.ok(matRef.map !== null && matRef.bumpMap !== null);
    if (preset.woodGrain > 0) assert.ok(matRef.bumpScale > 0);
    else assert.equal(matRef.bumpScale, 0);
  }

  assert.equal(piano.setFinish('unknown'), false);
  assert.equal(piano.setBodyColor('#2A6F97'), true);
  assert.deepEqual(piano.state(), { model: 'grand', finish: 'custom', color: '#2a6f97' });
  assert.equal(matRef.bumpScale, 0);
  assert.equal(piano.setBodyColor('invalid'), false);
  piano.dispose();
});

test('Piano.setOpacity and Hands.setOpacity update materials, shadow casting, and visibility', () => {
  const piano = new Piano(new THREE.Scene());
  assert.equal(piano.setOpacity(0.45), 0.45);
  assert.equal(piano._materials.body.transparent, true);
  assert.equal(piano._materials.body.opacity, 0.45);
  piano.setOpacity(0.15);
  let anyShadow = false;
  piano.group.traverse((obj) => {
    if ((obj.isMesh || obj.isInstancedMesh) && obj.castShadow) anyShadow = true;
  });
  assert.equal(anyShadow, false);
  assert.equal(piano.setOpacity(0), 0);
  assert.equal(piano.group.visible, false);
  assert.equal(piano.setOpacity(1.5), 1);
  assert.equal(piano.group.visible, true);
  piano.dispose();

  const hands = new Hands(new THREE.Scene());
  assert.equal(hands.setOpacity(0.35), 0.35);
  assert.equal(hands.setOpacity(0), 0);
  assert.equal(hands.L.root.visible, false);
  assert.equal(hands.setOpacity(1), 1);
  hands.dispose();
});

test('hammer kinematics throw, rebound, check, and animate hammers on both Grand and Upright', () => {
  const bank = createHammerBank();
  triggerHammer(bank, 39, 0.9);
  let rebounded = false;
  for (let i = 0; i < 40; i++) {
    stepHammerBank(bank, 0.008);
    if (bank.slots[39].phase === HAMMER_PHASE.REBOUND) rebounded = true;
  }
  assert.equal(rebounded, true);
  assert.equal(bank.slots[39].phase, HAMMER_PHASE.CHECK);
  assert.ok(Math.abs(bank.slots[39].angle - HAMMER_PHYSICS.backcheckRatio) < 0.02);
  releaseHammer(bank, 39);
  for (let i = 0; i < 60; i++) stepHammerBank(bank, 1 / 60);
  assert.equal(bank.slots[39].phase, HAMMER_PHASE.REST);
  assert.ok(unaCordaOffset('grand', 1).shiftX > 0);
  assert.ok(unaCordaOffset('upright', 1).restRatio > 0);

  const piano = new Piano(new THREE.Scene());
  for (const model of PIANO_MODELS) {
    piano.setModel(model);
    const mesh = piano._body.hammers.mesh;
    const idx = 60 - MIDI_MIN;
    const before = new THREE.Matrix4();
    const after = new THREE.Matrix4();
    mesh.getMatrixAt(idx, before);
    piano.press(60, '#ffab2e', 0.9);
    piano.update(0.015);
    mesh.getMatrixAt(idx, after);
    assert.notDeepEqual(after.elements, before.elements);
    piano.release(60);
    for (let i = 0; i < 60; i++) piano.update(1 / 60);
  }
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

  piano.setModel('upright');
  piano.release(60);
  piano.setPedals({ unaCorda: false, sostenuto: true, damper: false });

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
  piano.dispose();
});

test('dispose() frees resources, empties group, and is safe to call twice', () => {
  const scene = new THREE.Scene();
  const piano = new Piano(scene);
  piano.dispose();
  assert.equal(piano.group.children.length, 0);
  assert.equal(piano.keys.size, 0);
  assert.equal(scene.children.includes(piano.group), false);
  assert.doesNotThrow(() => piano.dispose());
  assert.doesNotThrow(() => piano.update(1 / 60));
});

test('all piano PBR/TSL materials compile cleanly to WGSL for both Grand and Upright (opaque and translucent)', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 1, height: 1, style: {}, addEventListener() {}, removeEventListener() {} },
  });
  renderer._bindings = { getSharedBindGroup: (g) => g };
  renderer.hasFeature = () => true;
  const camera = new PerspectiveCamera();
  const wgslScene = new WebGPUScene();

  const piano = new Piano(new THREE.Scene());
  const compileObj = (obj) => {
    const builder = new WGSLNodeBuilder(obj, renderer);
    builder.camera = camera;
    builder.scene = wgslScene;
    builder.build();
    assert.ok(builder.fragmentShader.includes('fn main'), `${obj.name || 'mesh'} emits WGSL fragment main`);
  };

  for (const opacity of [1, 0.5]) {
    piano.setOpacity(opacity);
    const compiled = new Set();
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
    assert.ok(compiled.size >= 10, `expected >= 10 shared piano PBR/TSL materials at opacity=${opacity}, compiled ${compiled.size}`);
  }
  piano.dispose();
});
