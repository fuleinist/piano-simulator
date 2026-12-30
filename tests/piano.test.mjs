// Piano policy, realistic geometry, materials, opacity, hammer kinematics, live switching, and budgets.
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
import { Bars, BAR_RENDER_ORDER, PEDAL_X0 } from '../src/bars.js';
import { PLATE_Y, MAX_DISTANCE, cameraFar } from '../src/backdroppolicy.js';
import { PRESETS, FOLLOW_LIMIT, presetView } from '../src/scene.js';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('pianopolicy is pure (no three.js or DOM imports) and defines models and finishes', () => {
  const src = read('src/pianopolicy.js');
  assert.doesNotMatch(src, /from\s+['"]three/, 'pianopolicy.js must not import three.js');
  assert.doesNotMatch(src, /\b(document|window|localStorage)\b/, 'pianopolicy.js must not reference DOM globals');

  assert.deepEqual(PIANO_MODELS, ['grand', 'upright', 'keys']);
  assert.equal(DEFAULT_PIANO_MODEL, 'grand');
  assert.equal(DEFAULT_PIANO_FINISH, 'ebony');
  assert.equal(PIANO_MODEL_LABELS.grand, 'Grand');
  assert.equal(PIANO_MODEL_LABELS.upright, 'Upright');
  assert.equal(PIANO_MODEL_LABELS.keys, 'Keys');

  assert.equal(isValidPianoModel('grand'), true);
  assert.equal(isValidPianoModel('upright'), true);
  assert.equal(isValidPianoModel('keys'), true);
  assert.equal(isValidPianoModel('harpsichord'), false);

  assert.equal(cyclePianoModel('grand'), 'upright');
  assert.equal(cyclePianoModel('upright'), 'keys');
  assert.equal(cyclePianoModel('keys'), 'grand');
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

  // Key tops sit ~730 mm (~31 u) above floorY, matching the stage/backdrop floor plate.
  assert.equal(PIANO_DIMS.floorY, PLATE_Y, 'piano floorY must match backdrop PLATE_Y');
  const keyHeightU = -PIANO_DIMS.floorY;
  assert.ok(keyHeightU >= 29.5 && keyHeightU <= 32.5,
    `key top height above floor=${keyHeightU} u must match real ~730 mm (~31 u)`);

  // Widened case and upright lid overhang must stay strictly clear of the pedal lane.
  assert.ok(-PIANO_DIMS.caseHalfW > PIANO_DIMS.pedalLaneClearX,
    'grand case left edge stays right of pedalLaneClearX');
  assert.ok(PIANO_DIMS.pedalLaneClearX > PEDAL_X0,
    `pedalLaneClearX=${PIANO_DIMS.pedalLaneClearX} stays right of PEDAL_X0=${PEDAL_X0}`);
  assert.ok(-(PIANO_DIMS.upright.cabinetHalfW + PIANO_DIMS.upright.lidOverhang) > PEDAL_X0,
    'upright lid overhang clears pedal lane');

  // Grand realistic C3X-class proportions (~1490 W x 1860 D x 1830 open H mm).
  const g = PIANO_DIMS.grand;
  assert.ok(g.rimRightX - g.rimLeftX >= 60 && g.rimRightX - g.rimLeftX <= 66,
    `grand rim width=${g.rimRightX - g.rimLeftX} u matches ~1490 mm`);
  assert.ok(PIANO_DIMS.keybedFrontZ - g.rimTailZ >= 76 && PIANO_DIMS.keybedFrontZ - g.rimTailZ <= 82,
    `grand depth=${PIANO_DIMS.keybedFrontZ - g.rimTailZ} u matches ~1860 mm`);
  assert.ok(g.lidHingeY >= g.rimTopY);
  assert.ok(g.lidOpenAngle > 0.45 && g.lidOpenAngle < 0.9,
    `grand lidOpenAngle=${g.lidOpenAngle} must raise the lid to a concert-open pose`);
  assert.ok(g.lidMaxY >= 44.0 && g.lidMaxY <= 50.0,
    `grand lidMaxY=${g.lidMaxY} matches ~1830 mm open height above floor`);

  // Upright realistic U1-class proportions (~1530 W x 620 D x 1235 H mm).
  const u = PIANO_DIMS.upright;
  assert.ok(u.cabinetTopY >= 18.0 && u.cabinetTopY <= 23.0,
    `upright cabinetTopY=${u.cabinetTopY} must reach full U1-class studio height`);
  assert.ok(u.lidTopY > u.cabinetTopY);
  const uprightH = u.lidTopY - PIANO_DIMS.floorY;
  assert.ok(uprightH >= 50.5 && uprightH <= 54.5,
    `upright total height=${uprightH} u matches ~1210-1250 mm`);
  const uprightD = PIANO_DIMS.keybedFrontZ - u.cabinetBackZ;
  assert.ok(uprightD >= 24.5 && uprightD <= 28.0,
    `upright depth=${uprightD} u matches ~620 mm`);
  assert.ok(u.upperFrontZ < KEY_BACK_Z, 'upright upper cabinet stays behind key backs');
  assert.ok(u.musicDeskFrontZ < KEY_BACK_Z, 'upright music desk stays behind key backs');
  assert.equal(u.openFront, true, 'upright exposes its internal hammer action by default');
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

    // Verify no ShaderMaterial, MRT null, floor contact, and realistic model bounds.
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
      if (!obj.visible) return;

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

    if (model !== 'keys') {
      assert.ok(minY >= PIANO_DIMS.floorY - 0.05 && minY <= PIANO_DIMS.floorY + 0.15,
        `${model} lowest point y=${minY.toFixed(3)} should rest on floorY=${PIANO_DIMS.floorY}`);
    }
    assert.ok(totalBox.min.x > PEDAL_X0 + 0.5,
      `${model} left edge x=${totalBox.min.x.toFixed(2)} must stay clear of pedal lane at ${PEDAL_X0}`);

    if (model === 'grand') {
      assert.ok(totalW >= 62 && totalW <= 67, `grand width=${totalW.toFixed(2)} u matches ~1490 mm`);
      assert.ok(totalD >= 77 && totalD <= 82, `grand depth=${totalD.toFixed(2)} u matches ~1860 mm`);
      assert.ok(totalH >= 75 && totalH <= 81, `grand open height=${totalH.toFixed(2)} u matches ~1830 mm`);

      const lidPivot = piano._body.group.getObjectByName('grand:lidPivot');
      const lid = byName.get('grand:lid');
      const lidUnderside = byName.get('grand:lidUnderside');
      const propStick = byName.get('grand:propStick');
      const fallboard = byName.get('grand:fallboard');
      const lidHinges = byName.get('grand:lidHinges');
      const rim = byName.get('grand:outerRim');
      assert.ok(lidPivot, 'grand must hinge its open lid on grand:lidPivot');
      assert.ok(lid, 'grand must include open S-curved top lid');
      assert.ok(lidUnderside, 'grand must include visible underside panel on the open lid');
      assert.notEqual(lidUnderside.material, lid.material, 'grand open lid underside uses a distinct material');
      assert.ok(propStick, 'grand must include treble-side prop stick supporting the open lid');
      assert.equal(byName.has('grand:musicDesk'), false, 'grand omits music desk so strings and hammers stay unobstructed');
      assert.ok(fallboard, 'grand must include curved open fallboard behind the keys');
      assert.ok(lidHinges && lidHinges.count === 3, 'grand must have 3 bass-spine brass lid hinges');
      assert.equal(byName.has('grand:lidLip'), false, 'no flat closed lid lip may seal the rim');
      assert.equal(byName.has('grand:lidPanel'), false, 'no flat closed lid panel may cover the rim');

      // Exposed interior hardware remains present and visible inside the open case.
      for (const part of [
        'grand:soundboard', 'grand:harpFrame', 'grand:wrestplank',
        'grand:harpLighteningPlate', 'grand:harpStruts',
        'grand:trebleStrings', 'grand:bassStrings', 'grand:tuningPins',
        'grand:stringFelt', 'grand:agraffes', 'grand:hammers',
      ]) {
        const obj = byName.get(part);
        assert.ok(obj, `grand interior missing ${part}`);
        assert.equal(obj.visible, true, `grand interior ${part} must stay visible`);
      }
      assert.ok(byName.get('grand:trebleStrings').count >= 150, 'grand treble strings use dense trichord courses');
      assert.ok(byName.get('grand:bassStrings').count >= 40, 'grand bass strings include bichord copper courses');
      assert.ok(byName.get('grand:tuningPins').count >= 180, 'grand includes dense staggered tuning & hitch pins');

      // Verify bass-spine hinge location and concert-open angle.
      assert.ok(Math.abs(lidPivot.position.x - PIANO_DIMS.grand.rimLeftX) < 0.05,
        `grand lid hinge x=${lidPivot.position.x} must sit on bass spine ${PIANO_DIMS.grand.rimLeftX}`);
      assert.ok(Math.abs(lidPivot.position.y - PIANO_DIMS.grand.lidHingeY) < 0.05,
        `grand lid hinge y=${lidPivot.position.y} must sit near rim top`);
      assert.ok(lidPivot.rotation.z > 0.45 && lidPivot.rotation.z < 0.9,
        `grand lid open angle=${lidPivot.rotation.z} must lift the wing to realistic open pose`);

      const lidBox = meshWorldBox(lid);
      const undersideBox = meshWorldBox(lidUnderside);
      const propBox = meshWorldBox(propStick);
      const rimBox = meshWorldBox(rim);

      const closedRimH = rimBox.max.y - PIANO_DIMS.floorY;
      assert.ok(closedRimH >= 39.5 && closedRimH <= 44.0,
        `grand rim height above floor=${closedRimH.toFixed(2)} u matches ~950-1010 mm closed profile`);
      assert.ok(lidBox.min.y >= rimBox.max.y - 0.15 && lidBox.min.y <= rimBox.max.y + 0.25,
        `grand open lid hinge base y=${lidBox.min.y.toFixed(2)} sits along rim top`);
      assert.ok(lidBox.max.y >= 44.0 && lidBox.max.y <= PIANO_DIMS.grand.lidMaxY,
        `grand open lid tip y=${lidBox.max.y.toFixed(2)} reaches ~1830 mm above floor`);
      assert.ok(undersideBox.max.y >= 41.0 && undersideBox.max.y <= PIANO_DIMS.grand.lidMaxY,
        `grand lid underside y=${undersideBox.max.y.toFixed(2)} stays aligned with lid`);
      assert.ok(lidBox.max.z <= -10.0 && undersideBox.max.z <= -10.0,
        `grand open lid max.z=${lidBox.max.z.toFixed(2)} stays folded back behind action cavity`);
      assert.ok(lidBox.max.z < PIANO_DIMS.feltZ, 'grand open lid clears crimson backrail felt and keys');

      const pos = lid.geometry.attributes.position;
      let bassMinZ = Infinity;
      let trebleMinZ = Infinity;
      let trebleMaxY = -Infinity;
      const v = new THREE.Vector3();
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(lid.matrixWorld);
        if (v.x < -12) bassMinZ = Math.min(bassMinZ, v.z);
        if (v.x > lidBox.max.x - 6) {
          trebleMinZ = Math.min(trebleMinZ, v.z);
          trebleMaxY = Math.max(trebleMaxY, v.y);
        }
      }
      assert.ok(bassMinZ < -72.0, `grand lid bass tail z=${bassMinZ.toFixed(2)} must cover full-length tail`);
      assert.ok(trebleMinZ > -42.0 && trebleMinZ - bassMinZ > 35.0,
        `grand lid must follow S-curve (trebleMinZ=${trebleMinZ.toFixed(2)}, bassMinZ=${bassMinZ.toFixed(2)})`);
      assert.ok(trebleMaxY >= 44.0 && trebleMaxY <= PIANO_DIMS.grand.lidMaxY,
        `grand lid treble tip y=${trebleMaxY.toFixed(2)} must be raised to realistic open height`);

      assert.ok(propBox.min.x > 12 && propBox.max.x > 24,
        `grand prop stick x=[${propBox.min.x.toFixed(2)}, ${propBox.max.x.toFixed(2)}] must sit on treble side`);
      assert.ok(propBox.min.y <= rimBox.max.y + 0.1 && propBox.min.y >= PIANO_DIMS.grand.soundboardY,
        `grand prop stick base y=${propBox.min.y.toFixed(2)} must rest on treble inner rim`);
      assert.ok(propBox.max.y > 36.0 && propBox.max.y <= lidBox.max.y + 0.1,
        `grand prop stick top y=${propBox.max.y.toFixed(2)} must reach raised lid underside`);
      assert.ok(propBox.max.z < KEY_BACK_Z, `grand prop stick stays behind keys (max.z=${propBox.max.z.toFixed(2)})`);

      // Verify hammers touch the speaking strings in their default resting pose
      // (behind the wrestplank) with light natural wood colour.
      const grandHammers = byName.get('grand:hammers');
      const hammersBox = meshWorldBox(grandHammers);
      assert.ok(Math.abs(hammersBox.max.y - PIANO_DIMS.grand.bassStringY) <= 0.05,
        `grand bass hammers rest top y=${hammersBox.max.y.toFixed(2)} must touch bassStringY=${PIANO_DIMS.grand.bassStringY}`);
      const c4Mat = new THREE.Matrix4();
      grandHammers.getMatrixAt(60 - MIDI_MIN, c4Mat);
      c4Mat.premultiply(grandHammers.matrixWorld);
      if (!grandHammers.geometry.boundingBox) grandHammers.geometry.computeBoundingBox();
      const c4RestBox = grandHammers.geometry.boundingBox.clone().applyMatrix4(c4Mat);
      assert.ok(Math.abs(c4RestBox.max.y - PIANO_DIMS.grand.trebleStringY) <= 0.05,
        `grand treble C4 hammer rest crown y=${c4RestBox.max.y.toFixed(2)} must touch trebleStringY=${PIANO_DIMS.grand.trebleStringY}`);
      assert.ok(hammersBox.max.z <= -13.4,
        `grand hammers z max=${hammersBox.max.z.toFixed(2)} must sit behind wrestplank under the strings`);
      const hc = grandHammers.material.color;
      assert.ok(hc.r > 0.65 && hc.g > 0.45 && hc.b > 0.25 && hc.r > hc.g && hc.g > hc.b && grandHammers.material.map !== null,
        'grand hammers must use a light natural wood material with grain texture');
    } else if (model === 'keys') {
      assert.equal(piano._body, null, 'keys-only mode must not mount a piano body');
      assert.equal(stats.bodyDrawCalls, 0, 'keys-only mode has 0 body draw calls');
      assert.equal(stats.bodyTriangles, 0, 'keys-only mode has 0 body triangles');
      assert.equal(byName.get('piano:keybedWell').visible, true, 'keys-only mode keeps flush dark under-key backing');
      for (const hiddenPart of [
        'piano:keybedSlab', 'piano:backrailFelt', 'piano:keyslip',
        'piano:keyblocks', 'piano:nameboard', 'piano:fallboardHinges',
      ]) {
        assert.equal(byName.get(hiddenPart).visible, false, `keys-only mode hides case framing ${hiddenPart}`);
      }
      assert.ok(totalW >= BOARD_W - 0.1 && totalW <= BOARD_W + 0.3,
        `keys-only width=${totalW.toFixed(2)} u must match 88-key footprint (${BOARD_W} u)`);
      assert.ok(totalD >= WHITE_LEN - 0.1 && totalD <= WHITE_LEN + 0.2,
        `keys-only depth=${totalD.toFixed(2)} u must match key length (${WHITE_LEN} u)`);
      assert.ok(totalH >= 0.9 && totalH <= 1.25,
        `keys-only height=${totalH.toFixed(2)} u must span only the keys and backing well`);
      assert.ok(minY >= -0.7 && minY <= -0.45,
        `keys-only minY=${minY.toFixed(3)} stays right beneath the white keys`);
    } else {
      assert.ok(totalW >= 63.5 && totalW <= 66.5, `upright width=${totalW.toFixed(2)} u matches ~1520-1540 mm`);
      assert.ok(totalD >= 25.0 && totalD <= 28.0, `upright depth=${totalD.toFixed(2)} u matches ~620 mm`);
      assert.ok(totalH >= 51.0 && totalH <= 54.5, `upright height=${totalH.toFixed(2)} u matches ~1210-1250 mm`);

      const upperCab = byName.get('upright:upperCabinet');
      const upperSides = byName.get('upright:upperSidePanels');
      const moldings = byName.get('upright:frontMoldings');
      const topLid = byName.get('upright:topLid');
      const lidHinges = byName.get('upright:lidHinges');
      const musicDesk = byName.get('upright:musicDesk');
      const cheekStrips = byName.get('upright:cheekStrips');
      assert.ok(upperCab, 'upright must include hollow framed upper cabinet');
      assert.equal(byName.has('upright:upperFrontPanels'), false, 'open-front upright exposes internal hammers without opaque front panels');
      assert.ok(upperSides && upperSides.count === 2, 'upright must include upper side panels');
      assert.ok(moldings && moldings.count >= 12, 'upright front moldings must frame lower panels and open upper bay');
      assert.ok(topLid, 'upright must include beveled top lid');
      assert.ok(lidHinges && lidHinges.count >= 3, 'upright must include brass lid hinges');
      assert.ok(musicDesk, 'upright must include studio music desk ledge');
      assert.ok(cheekStrips, 'upright must include open fallboard and cheek transition strips');

      // Exposed internal upright action & strings must be present and visible.
      for (const part of [
        'upright:soundboard', 'upright:soundboardRibs', 'upright:harpFrame',
        'upright:wrestplank', 'upright:harpStruts', 'upright:trebleStrings',
        'upright:bassStrings', 'upright:tuningPins', 'upright:pressureBar',
        'upright:stringFelt', 'upright:hammers',
        'upright:hammerRail', 'upright:actionRods',
      ]) {
        const obj = byName.get(part);
        assert.ok(obj, `upright interior missing ${part}`);
        assert.equal(obj.visible, true, `upright interior ${part} must stay visible`);
      }
      assert.ok(byName.get('upright:trebleStrings').count >= 150, 'upright treble strings use dense trichord courses');
      assert.ok(byName.get('upright:bassStrings').count >= 40, 'upright bass strings include overstrung bichord courses');
      assert.ok(byName.get('upright:tuningPins').count >= 160, 'upright includes dense 4-row blued-steel tuning pins');
      assert.equal(byName.get('upright:hammers').count, 88, 'upright must have 88 animated hammers');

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
      const uHammersBox = meshWorldBox(byName.get('upright:hammers'));
      assert.ok(upperBox.max.y >= 18.5 && upperBox.max.y <= 22.0,
        `upright upper cabinet top y=${upperBox.max.y.toFixed(2)} must reach realistic U1 studio height`);
      assert.ok(lidBox.max.y > upperBox.max.y + 1.0, 'upright top lid sits cleanly above upper cabinet');
      assert.ok(lidBox.max.x > upperBox.max.x + 0.5 && lidBox.min.x < upperBox.min.x - 0.5,
        'upright top lid overhangs upper cabinet');
      assert.ok(upperBox.max.z < KEY_BACK_Z, 'upright upper cabinet stays behind keys');
      assert.ok(lidBox.max.z < KEY_BACK_Z, 'upright top lid stays behind keys');
      assert.ok(deskBox.max.z < KEY_BACK_Z, 'upright music desk stays behind keys');
      assert.ok(stripBox.max.z < KEY_BACK_Z, 'upright cheek strips stay behind keys');
      assert.ok(uHammersBox.min.y >= PIANO_DIMS.upright.bayBottomY && uHammersBox.max.y <= PIANO_DIMS.upright.bayTopY,
        `upright hammers y=[${uHammersBox.min.y.toFixed(2)}, ${uHammersBox.max.y.toFixed(2)}] must sit inside open action bay`);
      assert.ok(uHammersBox.min.z > PIANO_DIMS.upright.trebleStringZ && uHammersBox.min.z < -13.5,
        `upright hammers rest crown z=${uHammersBox.min.z.toFixed(2)} must sit snug in front of the strings`);
      const uhc = byName.get('upright:hammers').material.color;
      assert.ok(uhc.r > 0.65 && uhc.g > 0.45 && uhc.b > 0.25 && uhc.r > uhc.g && uhc.g > uhc.b && byName.get('upright:hammers').material.map !== null,
        'upright hammers must use a light natural wood material with grain texture');
    }

    // Verify no camera preset's effective live camera sits inside the piano bounding box.
    for (const presetName of Object.keys(PRESETS)) {
      const live = presetView(presetName, 16 / 9, 0);
      const p = new THREE.Vector3(...live.pos);
      assert.equal(totalBox.containsPoint(p), false,
        `live camera preset "${presetName}" [${live.pos.map((n) => n.toFixed(1))}] must stay outside ${model} body`);
    }

    // Live projection guard (including VIEW_LIFT and followX).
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
      assert.ok(dist <= MAX_DISTANCE,
        `${presetName} distance=${dist.toFixed(1)} must fit within MAX_DISTANCE=${MAX_DISTANCE}`);
      const polar = Math.acos((baseLive.pos[1] - baseLive.target[1]) / dist);
      assert.ok(polar <= 1.48,
        `${presetName} polarAngle=${polar.toFixed(3)} must stay within OrbitControls maxPolarAngle (1.48)`);

      const shifts = preset.follow ? [0, -FOLLOW_LIMIT, FOLLOW_LIMIT] : [0];
      for (const fx of shifts) {
        for (const [aspect, limit, label] of [[16 / 9, 0.90, '16:9'], [4 / 3, 0.94, '4:3']]) {
          const live = presetView(presetName, aspect, fx);
          const ndc = projectBoxNDC(totalBox, live, aspect);
          const maxCoord = Math.max(Math.abs(ndc.minX), Math.abs(ndc.maxX), Math.abs(ndc.minY), Math.abs(ndc.maxY));
          assert.ok(maxCoord <= limit,
            `${model} live ${presetName} (fx=${fx}, ${label}) projects outside +/-${limit}: ` +
            `x[${ndc.minX.toFixed(2)}, ${ndc.maxX.toFixed(2)}] y[${ndc.minY.toFixed(2)}, ${ndc.maxY.toFixed(2)}]`);
        }
      }
    }

    const topLive = presetView('top', 16 / 9, 0);
    assert.ok(topLive.pos[1] - totalBox.max.y >= 12,
      `top preset y=${topLive.pos[1]} must sit >= 12 u above ${model} max.y=${totalBox.max.y.toFixed(2)}`);
    const topKeys = projectBoxNDC(keysBox, topLive, 16 / 9);
    const topKeysSpan = topKeys.maxX - topKeys.minX;
    assert.ok(topKeysSpan >= 1.10,
      `top keys NDC x span=${topKeysSpan.toFixed(3)} must stay >= 1.10 (half-width >= 0.55) at 16:9`);

    for (const presetName of ['front', 'perform']) {
      const k16 = projectBoxNDC(keysBox, presetView(presetName, 16 / 9, 0), 16 / 9);
      const k4 = projectBoxNDC(keysBox, presetView(presetName, 4 / 3, 0), 4 / 3);
      assert.ok(k16.maxX - k16.minX >= 0.62,
        `${presetName} keys 16:9 NDC x span=${(k16.maxX - k16.minX).toFixed(3)} must stay >= 0.62`);
      assert.ok(k4.maxX - k4.minX >= 0.80,
        `${presetName} keys 4:3 NDC x span=${(k4.maxX - k4.minX).toFixed(3)} must stay >= 0.80`);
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

  assert.equal(piano.setModel('keys'), 'keys');
  assert.equal(uprightDisposed, uprightGeos.length, 'switching to keys-only must dispose every upright body geometry');
  assert.equal(piano._body, null, 'keys-only leaves _body null');
  assert.equal(piano.state().model, 'keys');
  assert.equal(piano.setModel('keys'), 'keys');

  assert.equal(piano.setModel('grand'), 'grand');
  assert.ok(piano._body && piano._body.group, 'switching from keys-only back to grand remounts the body');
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

test('Piano.setOpacity updates body and key materials, persists across model/finish switches, and hides at 0%', () => {
  const piano = new Piano(new THREE.Scene());
  assert.equal(piano.getOpacity(), 1);
  assert.equal(piano._materials.body.transparent, false);
  assert.equal(piano.keys.get(60).mat.transparent, false);

  assert.equal(piano.setOpacity(0.45), 0.45);
  assert.equal(piano.getOpacity(), 0.45);
  assert.equal(piano.group.visible, true);
  assert.equal(piano._materials.body.transparent, true);
  assert.equal(piano._materials.body.opacity, 0.45);
  assert.equal(piano.keys.get(60).mat.transparent, true);
  assert.equal(piano.keys.get(60).mat.opacity, 0.45);

  piano.setModel('upright');
  piano.setFinish('walnut');
  assert.equal(piano.getOpacity(), 0.45);
  assert.equal(piano._materials.body.opacity, 0.45);
  assert.equal(piano._materials.body.transparent, true);

  piano.setOpacity(0.15);
  let anyShadow = false;
  piano.group.traverse((obj) => {
    if ((obj.isMesh || obj.isInstancedMesh) && obj.castShadow) anyShadow = true;
  });
  assert.equal(anyShadow, false, 'translucent piano below 25% opacity should not cast solid shadows');

  assert.equal(piano.setOpacity(0), 0);
  assert.equal(piano.group.visible, false);

  assert.equal(piano.setOpacity(1.5), 1);
  assert.equal(piano.group.visible, true);
  assert.equal(piano._materials.body.transparent, false);
  assert.equal(piano._materials.body.opacity, 1);
  assert.equal(piano.keys.get(60).mat.transparent, false);
  assert.equal(piano.keys.get(60).mat.opacity, 1);

  let restoredShadow = false;
  piano.group.traverse((obj) => {
    if ((obj.isMesh || obj.isInstancedMesh) && obj.castShadow) restoredShadow = true;
  });
  assert.equal(restoredShadow, true, 'restoring full opacity must restore mesh shadow casting');

  piano.dispose();
  assert.doesNotThrow(() => piano.setOpacity(0.5));
});

test('Hands.setOpacity updates hand materials, shadow casting, and visibility independently', () => {
  const scene = new THREE.Scene();
  const hands = new Hands(scene);
  assert.equal(hands.getOpacity(), 1);
  assert.equal(hands._skinMat.transparent, false);
  assert.equal(hands._nailMat.transparent, false);
  assert.equal(hands.L.root.visible, true);

  assert.equal(hands.setOpacity(0.35), 0.35);
  assert.equal(hands.getOpacity(), 0.35);
  assert.equal(hands._skinMat.transparent, true);
  assert.equal(hands._skinMat.opacity, 0.35);
  assert.equal(hands._nailMat.transparent, true);
  assert.equal(hands._nailMat.opacity, 0.35);
  assert.equal(hands.L.root.visible, true);

  hands.setOpacity(0.1);
  let handShadow = false;
  hands.L.root.traverse((o) => { if (o.isMesh && o.castShadow) handShadow = true; });
  assert.equal(handShadow, false, 'very translucent hands should not cast dark shadows');

  assert.equal(hands.setOpacity(0), 0);
  assert.equal(hands.L.root.visible, false);
  assert.equal(hands.R.root.visible, false);

  hands.setVisible(false);
  hands.setOpacity(0.8);
  assert.equal(hands.L.root.visible, false);
  assert.equal(hands.R.root.visible, false);

  hands.setVisible(true);
  assert.equal(hands.L.root.visible, true);
  assert.equal(hands.R.root.visible, true);

  assert.equal(hands.setOpacity(1), 1);
  assert.equal(hands._skinMat.transparent, false);
  assert.equal(hands._skinMat.opacity, 1);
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
  assert.equal(rebounded, true, 'hammer must rebound immediately off the string');
  assert.equal(bank.slots[39].phase, HAMMER_PHASE.CHECK);
  assert.ok(Math.abs(bank.slots[39].angle - HAMMER_PHYSICS.backcheckRatio) < 0.02);
  releaseHammer(bank, 39);
  for (let i = 0; i < 60; i++) stepHammerBank(bank, 1 / 60);
  assert.equal(bank.slots[39].phase, HAMMER_PHASE.REST);
  assert.equal(bank.slots[39].angle, 0);
  assert.ok(unaCordaOffset('grand', 1).shiftX > 0);
  assert.ok(unaCordaOffset('upright', 1).restRatio > 0);

  const piano = new Piano(new THREE.Scene());
  for (const model of ['grand', 'upright']) {
    piano.setModel(model);
    const mesh = piano._body.hammers.mesh;
    const idx = 60 - MIDI_MIN;
    const before = new THREE.Matrix4();
    const after = new THREE.Matrix4();
    mesh.getMatrixAt(idx, before);
    piano.press(60, '#ffab2e', 0.9);
    piano.update(0.015);
    mesh.getMatrixAt(idx, after);
    assert.notDeepEqual(after.elements, before.elements, `pressing C4 must swing ${model} hammer instance`);
    // Verify full strike (angle = 1) contacts the string plane cleanly.
    piano._hammerBank.slots[idx].angle = 1;
    piano._syncHammers();
    const strikeMat = new THREE.Matrix4();
    mesh.getMatrixAt(idx, strikeMat);
    const strikeBox = new THREE.Box3();
    const posAttr = mesh.geometry.attributes.position;
    const pt = new THREE.Vector3();
    for (let vi = 0; vi < posAttr.count; vi++) {
      pt.fromBufferAttribute(posAttr, vi).applyMatrix4(strikeMat);
      strikeBox.expandByPoint(pt);
    }
    if (model === 'grand') {
      assert.ok(Math.abs(strikeBox.max.y - PIANO_DIMS.grand.trebleStringY) <= 0.12,
        `grand C4 strike crown y=${strikeBox.max.y.toFixed(3)} must touch trebleStringY=${PIANO_DIMS.grand.trebleStringY}`);
    } else {
      assert.ok(Math.abs(strikeBox.min.z - PIANO_DIMS.upright.trebleStringZ) <= 0.12,
        `upright C4 strike crown z=${strikeBox.min.z.toFixed(3)} must touch trebleStringZ=${PIANO_DIMS.upright.trebleStringZ}`);
    }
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

  const key60 = piano.keys.get(60);
  assert.ok(key60.pivot.rotation.x > 0.04, 'pressed key rotates downward');
  assert.ok(key60.glow > 0.8, 'pressed key glows');

  const gp = piano._body.pedals;
  assert.ok(gp.unaCorda.rotation.x > 0.18, 'grand unaCorda pedal depresses');
  assert.equal(gp.sostenuto.rotation.x, 0, 'grand sostenuto pedal stays up');
  assert.ok(gp.damper.rotation.x > 0.18, 'grand damper pedal depresses');

  piano.setModel('upright');
  const up = piano._body.pedals;
  assert.ok(up.unaCorda.rotation.x > 0.18, 'upright unaCorda matches current pedal state');
  assert.ok(up.damper.rotation.x > 0.18, 'upright damper matches current pedal state');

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
  assert.ok(up.sostenuto.rotation.x > 0.18, 'upright sostenuto pedal depresses');
  assert.ok(up.damper.rotation.x < 0.03, 'upright damper pedal lifts');
  assert.ok(key60.pivot.rotation.x < 0.01, 'released key returns to rest');

  // Verify keys-only mode still animates keys, fires onPress, and updates safely with no body.
  assert.equal(piano.setModel('keys'), 'keys');
  piano.press(64, '#2f9dff', 0.85);
  assert.deepEqual(pressed[pressed.length - 1], [64, 0.85]);
  for (let i = 0; i < 30; i++) piano.update(1 / 60);
  assert.ok(piano.keys.get(64).pivot.rotation.x > 0.04, 'pressed key rotates in keys-only mode');
  assert.ok(piano.keys.get(64).glow > 0.8, 'pressed key glows in keys-only mode');
  piano.release(64);
  for (let i = 0; i < 30; i++) piano.update(1 / 60);
  assert.ok(piano.keys.get(64).pivot.rotation.x < 0.01, 'released key returns to rest in keys-only mode');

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

  assert.doesNotThrow(() => piano.dispose());
  assert.doesNotThrow(() => piano.update(1 / 60));
  assert.doesNotThrow(() => piano.setModel('upright'));
  assert.doesNotThrow(() => piano.setFinish('walnut'));
  assert.doesNotThrow(() => piano.setBodyColor('#112233'));
  assert.doesNotThrow(() => piano.setOpacity(0.4));
  assert.doesNotThrow(() => piano.setPedals({ unaCorda: true, sostenuto: true, damper: true }));
});

test('all piano PBR materials compile cleanly to WGSL for both Grand and Upright (opaque and translucent)', () => {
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
    assert.ok(compiled.size >= 10, `expected >= 10 shared piano PBR materials at opacity=${opacity}, compiled ${compiled.size}`);
  }
  piano.dispose();
});

test('Phase 3 procedural TSL piano materials update live uniforms, preserve key highlights, and enable upright string shadows', () => {
  const piano = new Piano(new THREE.Scene(), { model: 'upright', finish: 'walnut' });
  const mats = piano._materials;

  // Key visible materials use MeshPhysicalNodeMaterial with mrtNode = null.
  for (const key of ['body', 'hammerFelt', 'darkWood', 'spruce', 'whiteKeyBase', 'blackKeyBase']) {
    const mat = mats[key];
    assert.equal(mat.isMeshPhysicalNodeMaterial, true, `${key} should be a MeshPhysicalNodeMaterial`);
    assert.equal(mat.mrtNode, null, `${key} keeps mrtNode = null`);
  }

  // Body TSL uniforms update in place on setFinish / setBodyColor without recreating material.
  const bodyRef = mats.body;
  const u = bodyRef.userData._tslUniforms;
  assert.ok(u && u.uBodyColor && u.uWoodGrain && u.uBaseRoughness, 'body exposes live TSL uniforms');
  assert.ok(u.uWoodGrain.value > 0.5, 'walnut enables procedural TSL wood grain');
  assert.equal(u.uBaseRoughness.value, PIANO_FINISH_BY_ID.walnut.roughness);

  piano.setFinish('oak');
  assert.equal(mats.body, bodyRef);
  assert.equal(u.uWoodGrain.value, PIANO_FINISH_BY_ID.oak.woodGrain);
  assert.equal(mats.body.clearcoat, 0.25);

  piano.setFinish('ebony');
  assert.equal(u.uWoodGrain.value, 0);
  assert.equal(mats.body.clearcoat, 1.0);

  piano.setBodyColor('#224466');
  assert.equal(u.uBodyColor.value.getHex(), 0x224466);
  assert.equal(u.uWoodGrain.value, 0);

  // Hammer material uses light natural wood albedo + grain map with TSL height/depth AO.
  assert.equal(mats.hammerFelt.color.getHex(), 0xdcc29a);
  assert.ok(mats.hammerFelt.map !== null && mats.hammerFelt.bumpMap !== null, 'hammerFelt keeps wood grain textures');
  assert.ok(mats.hammerFelt.colorNode && mats.hammerFelt.roughnessNode);

  // Keys keep colorNode unset so per-key press highlight (mat.color lerp + mat.emissive) stays intact.
  assert.equal(mats.whiteKeyBase.clearcoat, 0.35);
  assert.equal(mats.whiteKeyBase.colorNode, null);
  assert.ok(mats.whiteKeyBase.roughnessNode);
  assert.ok(mats.blackKeyBase.color.getHex() <= 0x121216, 'black keys use deep ebony albedo');
  assert.equal(mats.blackKeyBase.metalness, 0, 'black keys are strictly dielectric');
  assert.equal(mats.blackKeyBase.clearcoat, 0, 'black keys omit clearcoat to avoid top-down grey glare');
  assert.ok(mats.blackKeyBase.roughness >= 0.44 && mats.blackKeyBase.roughness <= 0.52);
  assert.ok(mats.blackKeyBase.specularIntensity > 0 && mats.blackKeyBase.specularIntensity <= 0.4,
    'black keys restrain direct specular glare at high viewing angles');
  assert.ok(mats.blackKeyBase.envMapIntensity > 0 && mats.blackKeyBase.envMapIntensity <= 0.3,
    'black keys restrain IBL reflection so top-down views stay deep ebony');
  assert.equal(mats.blackKeyBase.colorNode, null);
  assert.ok(mats.blackKeyBase.roughnessNode);
  const cSharp4 = piano.keys.get(61).mat;
  assert.equal(cSharp4.clearcoat, 0);
  assert.equal(cSharp4.specularIntensity, mats.blackKeyBase.specularIntensity);
  assert.equal(cSharp4.envMapIntensity, mats.blackKeyBase.envMapIntensity);

  // Upright hammers, rail, top lid, and strings have shadow flags enabled.
  const byName = new Map();
  piano.group.traverse((obj) => { if (obj.name) byName.set(obj.name, obj); });
  assert.equal(byName.get('upright:hammers').castShadow, true);
  assert.equal(byName.get('upright:hammers').receiveShadow, true);
  assert.equal(byName.get('upright:hammerRail').castShadow, true);
  assert.equal(byName.get('upright:hammerRail').receiveShadow, true);
  assert.equal(byName.get('upright:topLid').castShadow, true);
  assert.equal(byName.get('upright:trebleStrings').receiveShadow, true);
  assert.equal(byName.get('upright:bassStrings').receiveShadow, true);

  piano.dispose();
});

test('Grand rim, inner rim, and harp holes face inward with zero see-through interior gaps', () => {
  const scene = new THREE.Scene();
  const piano = new Piano(scene, { model: 'grand' });
  const group = piano.group;
  group.updateMatrixWorld(true);

  const rc = new THREE.Raycaster();
  // Rays from inside the soundboard cavity toward left (-X), right (+X), and rear (-Z) walls
  // must hit FrontSide faces on both grand:innerRim and grand:outerRim (not backface-culled).
  const checks = [
    { origin: new THREE.Vector3(0, 7.5, -18), dir: new THREE.Vector3(1, 0, 0), label: 'right treble bentside' },
    { origin: new THREE.Vector3(0, 7.5, -18), dir: new THREE.Vector3(-1, 0, 0), label: 'left bass spine' },
    { origin: new THREE.Vector3(-14, 7.5, -35), dir: new THREE.Vector3(0, 0, -1), label: 'rear tail rim' },
  ];
  for (const { origin, dir, label } of checks) {
    rc.set(origin, dir);
    const hits = rc.intersectObject(group, true).map((h) => h.object.name);
    assert.ok(hits.includes('grand:innerRim'), `${label}: inward ray hits grand:innerRim`);
    assert.ok(hits.includes('grand:outerRim'), `${label}: inward ray hits grand:outerRim`);
  }

  // Elevated front-top view scan across the piano width at mid-cavity height must hit no empty gaps
  // between the left and right outer rim silhouettes.
  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 2000);
  cam.position.set(0, 36, 45);
  cam.lookAt(0, 4, -22);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();

  for (const ndcY of [0.0, 0.1, 0.2]) {
    const hitCols = [];
    for (let col = -30; col <= 30; col++) {
      rc.setFromCamera(new THREE.Vector2(col / 36, ndcY), cam);
      const hits = rc.intersectObject(group, true);
      if (hits.length > 0) hitCols.push(col);
    }
    assert.ok(hitCols.length > 20, `row ndcY=${ndcY} intersects grand piano body`);
    for (let c = hitCols[0]; c <= hitCols[hitCols.length - 1]; c++) {
      assert.ok(hitCols.includes(c), `no interior see-through gap at ndcY=${ndcY}, col=${c}`);
    }
  }
  piano.dispose();
});

test('Grand interior cavity shade stays off the Upright exterior panels', () => {
  const grand = new Piano(new THREE.Scene(), { model: 'grand' });
  const mats = grand._materials;
  assert.notEqual(mats.darkWoodInterior, mats.darkWood, 'interior cavity shade uses its own material');
  assert.equal(grand.group.getObjectByName('grand:innerRim').material, mats.darkWoodInterior);
  assert.equal(grand.group.getObjectByName('grand:bridges').material, mats.darkWood);
  grand.dispose();

  const upright = new Piano(new THREE.Scene(), { model: 'upright' });
  for (const name of ['upright:frontPanels', 'upright:sidePanels', 'upright:upperSidePanels']) {
    assert.equal(
      upright.group.getObjectByName(name).material,
      upright._materials.darkWood,
      `${name} keeps the unshaded dark-wood material`,
    );
  }
  upright.dispose();
});

test('Phase 4: Piano.setFingertipPositions darkens hovered white keys by clearance and clears when hidden', () => {
  const piano = new Piano(null, { model: 'keys' });
  const c4 = piano.keys.get(60);
  const a0 = piano.keys.get(21);
  const tips = new Float32Array(30);

  // Baseline unshaded white key colour.
  piano.setFingertipPositions(tips, 0, 1);
  piano.update(0.016);
  const baseR = c4.mat.color.r;

  // Fingertip at 2 mm hover above C4 darkens C4 while leaving A0 untouched.
  tips[0] = keyX(60);
  tips[1] = 0.06 + 2 / 23.5;
  tips[2] = 1.55;
  piano.setFingertipPositions(tips, 1, 1);
  piano.update(0.016);
  const closeR = c4.mat.color.r;
  assert.ok(closeR < baseR - 0.05, `2 mm hover should darken C4 (base=${baseR.toFixed(3)}, close=${closeR.toFixed(3)})`);
  assert.ok(Math.abs(a0.mat.color.r - baseR) < 1e-4, 'distant A0 stays at base brightness');

  // Raising fingertip to 10 mm lightens the shadow relative to 2 mm.
  tips[1] = 0.06 + 10 / 23.5;
  piano.setFingertipPositions(tips, 1, 1);
  piano.update(0.016);
  const midR = c4.mat.color.r;
  assert.ok(midR > closeR && midR < baseR, `10 mm hover (${midR.toFixed(3)}) sits between 2 mm (${closeR.toFixed(3)}) and base (${baseR.toFixed(3)})`);

  // Zero opacity or count === 0 restores full base brightness.
  piano.setFingertipPositions(tips, 1, 0);
  piano.update(0.016);
  assert.ok(Math.abs(c4.mat.color.r - baseR) < 1e-4, 'hidden hands clear fingertip contact shading');

  piano.dispose();
});
