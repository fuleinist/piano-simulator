// Studio Upright Piano 3D body builder (Yamaha U1-class proportions).
// Procedural geometry only (no external assets, no custom GLSL shaders).
// Features an open-front upper acoustic bay exposing the Sitka spruce
// soundboard, gilded cast-iron harp and section struts, vertical steel treble
// strings, diagonally overstrung copper bass strings, tuning pins, wooden
// hammer rest rail, lower action sticker rods, and 88 live-animated sculpted
// hammers alongside the lower framed cabinet, open fallboard, overhanging
// beveled top lid, tapered console legs, and 3 recessed brass pedals.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { MIDI_MIN, MIDI_MAX, keyX } from '../layout.js';
import { PIANO_DIMS } from '../pianopolicy.js';
import { createLoftedColumnGeometry, createPedalBladeGeometry } from './grand.js';
import { HAMMER_PHYSICS } from './hammerpolicy.js';
import { createSculptedHammerGeometry } from './hammers.js';

/** Normalize geometries to non-indexed with position/normal/uv before merging. */
function mergeParts(parts) {
  const prepped = parts.map((g) => {
    const out = g.index ? g.toNonIndexed() : g.clone();
    if (!out.attributes.normal) out.computeVertexNormals();
    if (!out.attributes.uv) {
      const count = out.attributes.position.count;
      out.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(count * 2), 2));
    }
    g.dispose();
    return out;
  });
  const merged = mergeGeometries(prepped, false);
  for (const g of prepped) g.dispose();
  merged.computeBoundingBox();
  return merged;
}

/**
 * L-profile studio upright music desk ledge with a raised front retainer lip.
 * Extruded along X so bevels stay uniform; stays strictly behind KEY_BACK_Z.
 */
function createMusicDeskGeometry(width, depth) {
  const bevel = 0.045;
  const shelfT = 0.36;
  const lipH = 0.44;
  const lipT = 0.28;
  const d = Math.max(0.6, depth - bevel * 2);

  // Shape in (z_offset from back, y_offset from shelf underside).
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.lineTo(d, 0);
  shape.lineTo(d, shelfT + lipH);
  shape.lineTo(d - lipT, shelfT + lipH);
  shape.lineTo(d - lipT, shelfT);
  shape.lineTo(0, shelfT);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width - bevel * 2,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 1,
    curveSegments: 1,
  });
  // Map shape (z, y, x) -> Three.js (x, y, z) with x centred and z=0 at back edge.
  geo.rotateY(-Math.PI / 2);
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const cx = (bb.min.x + bb.max.x) / 2;
  geo.translate(-cx, -bb.min.y, -bb.min.z);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Sculpted S-curved studio upright cheek arm sweeping forward from the upper
 * vertical cabinet down to frame the left and right ends of the keyboard.
 */
function createUprightCheekGeometry(cheekW, bottomY, topY, frontZ, backZ) {
  const bevel = 0.09;
  const frontTopY = 1.95;
  const s = new THREE.Shape();
  // Shape coords: x = world z (front + to back -), y = world y.
  s.moveTo(backZ, bottomY);
  s.lineTo(frontZ, bottomY);
  s.lineTo(frontZ, frontTopY - 0.5);
  s.quadraticCurveTo(frontZ, frontTopY, frontZ - 0.55, frontTopY);
  s.lineTo(0.9, frontTopY + 0.12);
  s.bezierCurveTo(-2.2, frontTopY + 0.35, -3.2, topY - 0.4, backZ + 0.6, topY);
  s.lineTo(backZ, topY);
  s.closePath();

  const geo = new THREE.ExtrudeGeometry(s, {
    depth: cheekW - bevel * 2,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 12,
  });
  geo.rotateY(-Math.PI / 2);
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  geo.translate(-(bb.min.x + bb.max.x) / 2, 0, 0);
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  return geo;
}

/**
 * Hollow framed upper vertical cabinet shell preserving the exact U1-class
 * outer bounding box while opening the front acoustic bay so the internal
 * hammers, rest rail, harp struts, and strings remain clearly visible.
 */
function createOpenUpperCabinetGeometry(cabW, upperBottomY, cabinetTopY, upperFrontZ, cabinetBackZ, bayBottomY, bayTopY) {
  const upperH = cabinetTopY - upperBottomY;
  const upperMidY = upperBottomY + upperH / 2;
  const upperDepth = upperFrontZ - cabinetBackZ;
  const upperMidZ = (upperFrontZ + cabinetBackZ) / 2;
  const wallT = 2.4;
  const backT = 1.9;
  const headerH = Math.max(1.2, cabinetTopY - bayTopY);
  const sillH = Math.max(1.4, bayBottomY - upperBottomY);

  // Rear structural back wall.
  const backWall = new RoundedBoxGeometry(cabW, upperH, backT, 1, 0.10);
  backWall.translate(0, upperMidY, cabinetBackZ + backT / 2);

  // Left & right structural side walls.
  const leftWall = new RoundedBoxGeometry(wallT, upperH, upperDepth, 1, 0.10);
  leftWall.translate(-cabW / 2 + wallT / 2, upperMidY, upperMidZ);

  const rightWall = new RoundedBoxGeometry(wallT, upperH, upperDepth, 1, 0.10);
  rightWall.translate(cabW / 2 - wallT / 2, upperMidY, upperMidZ);

  // Top header rail directly beneath the overhanging top lid.
  const topRail = new RoundedBoxGeometry(cabW - wallT * 2 + 0.2, headerH, upperDepth, 1, 0.10);
  topRail.translate(0, cabinetTopY - headerH / 2, upperMidZ);

  // Lower action sill framing the bottom of the open bay above the fallboard.
  const bottomSill = new RoundedBoxGeometry(cabW - wallT * 2 + 0.2, sillH, upperDepth, 1, 0.10);
  bottomSill.translate(0, upperBottomY + sillH / 2, upperMidZ);

  return mergeParts([backWall, leftWall, rightWall, topRail, bottomSill]);
}

/**
 * Build the Studio Upright Piano body group, returning `{ group, geometries, pedals, hammers }`.
 * `pedals` exposes `{ unaCorda, sostenuto, damper }` pivot groups for live animation.
 * `hammers` exposes the instanced 88-hammer bank for live escapement animation.
 */
export function buildUprightBody(materials) {
  const d = PIANO_DIMS.upright;
  const floorY = PIANO_DIMS.floorY;
  const group = new THREE.Group();
  group.name = 'piano:upright';
  const geometries = [];
  const dummy = new THREE.Object3D();
  const up = new THREE.Vector3(0, 1, 0);
  const vStart = new THREE.Vector3();
  const vEnd = new THREE.Vector3();
  const vDir = new THREE.Vector3();
  const qRot = new THREE.Quaternion();

  const track = (geo) => { geometries.push(geo); return geo; };

  const addMesh = (geo, mat, name, { cast = true, receive = true } = {}) => {
    track(geo);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    group.add(mesh);
    return mesh;
  };

  const cabW = d.cabinetHalfW * 2; // 63.4 u (1490 mm)
  const lowerDepth = d.cabinetFrontZ - d.cabinetBackZ; // 17.2 u
  const lowerMidZ = (d.cabinetFrontZ + d.cabinetBackZ) / 2;
  const plinthTopY = floorY + 1.5;
  const lowerH = d.lowerTopY - plinthTopY;
  const lowerMidY = plinthTopY + lowerH / 2;

  const upperDepth = d.upperFrontZ - d.cabinetBackZ; // 15.5 u
  const upperMidZ = (d.upperFrontZ + d.cabinetBackZ) / 2;
  const upperBottomY = d.lowerTopY - 0.12;
  const bayH = d.bayTopY - d.bayBottomY;
  const bayMidY = (d.bayBottomY + d.bayTopY) / 2;
  const bayInnerW = cabW - 4.8; // 58.6 u clear interior span

  const lowerPanelMidY = -16.2;
  const upperPanelMidY = 12.6;

  // 1. Lower vertical acoustic cabinet carcase.
  const cabinet = addMesh(
    new RoundedBoxGeometry(cabW, lowerH, lowerDepth, 2, 0.16),
    materials.body,
    'upright:cabinet',
  );
  cabinet.position.set(0, lowerMidY, lowerMidZ);

  // 2. Hollow framed upper vertical cabinet exposing the internal action bay.
  addMesh(
    createOpenUpperCabinetGeometry(
      cabW, upperBottomY, d.cabinetTopY, d.upperFrontZ, d.cabinetBackZ, d.bayBottomY, d.bayTopY,
    ),
    materials.body,
    'upright:upperCabinet',
  );

  // 3. Lower base plinth resting cleanly above the concealed casters at floorY.
  const plinthH = 1.05;
  const plinth = addMesh(
    new RoundedBoxGeometry(cabW + 0.36, plinthH, lowerDepth + 0.30, 2, 0.08),
    materials.body,
    'upright:plinth',
  );
  plinth.position.set(0, floorY + 0.50 + plinthH / 2, lowerMidZ);

  // 4. Beveled overhanging top lid capping the upper cabinet (~1530 mm wide, ~35 mm thick).
  const lidH = d.lidTopY - d.cabinetTopY;
  const lidFrontOver = d.lidOverhang;
  const lidRearOver = 0.40;
  const lidDepth = upperDepth + lidFrontOver + lidRearOver;
  const lidMidZ = upperMidZ + (lidFrontOver - lidRearOver) / 2;
  const lid = addMesh(
    new RoundedBoxGeometry(cabW + d.lidOverhang * 2, lidH, lidDepth, 2, 0.12),
    materials.body,
    'upright:topLid',
  );
  lid.position.set(0, d.lidTopY - lidH / 2, lidMidZ);

  // 5. Recessed framed lower front panels (3 inset panels across lower kickboard).
  const panelGeo = track(new RoundedBoxGeometry(17.2, 16.4, 0.24, 1, 0.05));
  const frontPanels = new THREE.InstancedMesh(panelGeo, materials.darkWood, 3);
  frontPanels.name = 'upright:frontPanels';
  frontPanels.receiveShadow = true;
  for (let i = 0; i < 3; i++) {
    dummy.position.set((i - 1) * 19.2, lowerPanelMidY, d.cabinetFrontZ + 0.02);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    frontPanels.setMatrixAt(i, dummy.matrix);
  }
  frontPanels.instanceMatrix.needsUpdate = true;
  group.add(frontPanels);

  // 6. Raised front molding rails, stiles, upper cornice & open-bay frame trim (instanced).
  const trimGeo = track(new RoundedBoxGeometry(1, 1, 1, 1, 0.05));
  const trimSpecs = [
    // Lower board horizontal rails
    [0, -7.45, d.cabinetFrontZ + 0.16, cabW - 2.2, 1.15, 0.36],
    [0, -24.95, d.cabinetFrontZ + 0.16, cabW - 2.2, 1.15, 0.36],
    // Lower board vertical stiles
    [-28.8, lowerPanelMidY, d.cabinetFrontZ + 0.16, 1.95, 18.6, 0.36],
    [-9.6, lowerPanelMidY, d.cabinetFrontZ + 0.16, 1.85, 18.6, 0.36],
    [9.6, lowerPanelMidY, d.cabinetFrontZ + 0.16, 1.85, 18.6, 0.36],
    [28.8, lowerPanelMidY, d.cabinetFrontZ + 0.16, 1.95, 18.6, 0.36],
    // Open upper bay perimeter frame trim (top, bottom, left, right)
    [0, d.bayTopY + 0.45, d.upperFrontZ + 0.14, cabW - 1.6, 0.90, 0.36],
    [0, d.bayBottomY - 0.35, d.upperFrontZ + 0.14, cabW - 1.6, 0.72, 0.36],
    [-cabW / 2 + 1.2, bayMidY, d.upperFrontZ + 0.14, 1.80, bayH + 0.8, 0.36],
    [cabW / 2 - 1.2, bayMidY, d.upperFrontZ + 0.14, 1.80, bayH + 0.8, 0.36],
    // Upper cornice frieze molding directly under the top lid overhang
    [0, d.cabinetTopY - 0.32, d.upperFrontZ + 0.22, cabW + 0.4, 0.65, 0.46],
    // Horizontal lock-rail divider above the fallboard/music-desk zone
    [0, 6.25, d.upperFrontZ + 0.28, cabW - 1.2, 0.56, 0.56],
  ];
  const frontTrims = new THREE.InstancedMesh(trimGeo, materials.body, trimSpecs.length);
  frontTrims.name = 'upright:frontMoldings';
  frontTrims.castShadow = true;
  frontTrims.receiveShadow = true;
  for (let i = 0; i < trimSpecs.length; i++) {
    const [x, y, z, sx, sy, sz] = trimSpecs[i];
    dummy.position.set(x, y, z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(sx, sy, sz);
    dummy.updateMatrix();
    frontTrims.setMatrixAt(i, dummy.matrix);
  }
  frontTrims.instanceMatrix.needsUpdate = true;
  group.add(frontTrims);

  // --- Exposed Internal Acoustic & Hammer Action Bay ------------------------

  // 7. Vertical Sitka spruce soundboard backing the open upper bay.
  const soundboard = addMesh(
    new THREE.BoxGeometry(bayInnerW, bayH + 0.6, 0.42),
    materials.spruce,
    'upright:soundboard',
    { cast: false, receive: true },
  );
  soundboard.position.set(0, bayMidY, d.soundboardZ);

  // 7b. Diagonal spruce soundboard ribs (instanced).
  const ribGeo = track(new THREE.BoxGeometry(0.45, 1.0, 0.28));
  const ribSpecs = [
    [-25.5, 7.2, -16.0, 17.6],
    [-16.5, 7.2, -7.0, 17.6],
    [-7.5, 7.2, 2.0, 17.6],
    [1.5, 7.2, 11.0, 17.6],
    [10.5, 7.2, 20.0, 17.6],
    [19.5, 7.2, 27.5, 16.4],
  ];
  const ribs = new THREE.InstancedMesh(ribGeo, materials.spruce, ribSpecs.length);
  ribs.name = 'upright:soundboardRibs';
  ribs.receiveShadow = true;
  for (let i = 0; i < ribSpecs.length; i++) {
    const [x0, y0, x1, y1] = ribSpecs[i];
    const len = Math.hypot(x1 - x0, y1 - y0);
    dummy.position.set((x0 + x1) / 2, (y0 + y1) / 2, d.soundboardZ + 0.34);
    dummy.rotation.set(0, 0, -Math.atan2(x1 - x0, y1 - y0));
    dummy.scale.set(1, len, 1);
    dummy.updateMatrix();
    ribs.setMatrixAt(i, dummy.matrix);
  }
  ribs.instanceMatrix.needsUpdate = true;
  group.add(ribs);

  // 7c. Gilded cast-iron vertical harp perimeter frame (merged: 1 draw call).
  const harpTop = new THREE.BoxGeometry(bayInnerW - 0.8, 1.4, 0.65);
  harpTop.translate(0, d.bayTopY - 0.7, d.harpZ);
  const harpBot = new THREE.BoxGeometry(bayInnerW - 0.8, 1.1, 0.65);
  harpBot.translate(0, d.bayBottomY + 0.55, d.harpZ);
  const harpLeft = new THREE.BoxGeometry(1.4, bayH, 0.65);
  harpLeft.translate(-bayInnerW / 2 + 1.1, bayMidY, d.harpZ);
  const harpRight = new THREE.BoxGeometry(1.4, bayH, 0.65);
  harpRight.translate(bayInnerW / 2 - 1.1, bayMidY, d.harpZ);
  addMesh(mergeParts([harpTop, harpBot, harpLeft, harpRight]), materials.harp, 'upright:harpFrame');

  // 7d. Cast-iron wrestplank / pinblock header plate at the top of the open bay.
  const wrestplank = addMesh(
    new RoundedBoxGeometry(bayInnerW - 1.6, 2.2, 0.72, 1, 0.08),
    materials.harp,
    'upright:wrestplank',
  );
  wrestplank.position.set(0, d.bayTopY - 1.35, d.harpZ + 0.38);

  // 7e. Three gilded cast-iron vertical/angled harp section struts dividing
  // the interior into bass, tenor, and treble bays (instanced).
  const strutGeo = track(new THREE.BoxGeometry(1.15, 1.0, 0.95));
  const strutSpecs = [
    [-11.8, d.bayBottomY + 0.4, -13.2, d.bayTopY - 0.4],
    [2.4, d.bayBottomY + 0.4, 1.6, d.bayTopY - 0.4],
    [16.2, d.bayBottomY + 0.4, 15.8, d.bayTopY - 0.4],
  ];
  const struts = new THREE.InstancedMesh(strutGeo, materials.harp, strutSpecs.length);
  struts.name = 'upright:harpStruts';
  struts.castShadow = true;
  struts.receiveShadow = true;
  for (let i = 0; i < strutSpecs.length; i++) {
    const [x0, y0, x1, y1] = strutSpecs[i];
    const len = Math.hypot(x1 - x0, y1 - y0);
    dummy.position.set((x0 + x1) / 2, (y0 + y1) / 2, d.harpZ + 0.75);
    dummy.rotation.set(0, 0, -Math.atan2(x1 - x0, y1 - y0));
    dummy.scale.set(1, len, 1);
    dummy.updateMatrix();
    struts.setMatrixAt(i, dummy.matrix);
  }
  struts.instanceMatrix.needsUpdate = true;
  group.add(struts);

  // 7f. 168 vertical/slightly fanned trichord steel treble & tenor strings
  // (56 3-string unisons) spanning from lower hitch rail under the pressure bar to tuning pins.
  const trebleGeo = track(new THREE.CylinderGeometry(0.026, 0.026, 1, 5, 1, true));
  const trebleMesh = new THREE.InstancedMesh(trebleGeo, materials.steelString, d.trebleStringCount);
  trebleMesh.name = 'upright:trebleStrings';
  trebleMesh.receiveShadow = true;
  const uTrebleCourses = Math.floor(d.trebleStringCount / 3);
  let utIdx = 0;
  for (let c = 0; c < uTrebleCourses; c++) {
    const u = c / (uTrebleCourses - 1);
    const cxTop = THREE.MathUtils.lerp(-13.8, 26.8, u);
    const cxBot = cxTop + THREE.MathUtils.lerp(-1.2, 0.35, u);
    const gauge = THREE.MathUtils.lerp(1.20, 0.85, u);
    for (let sIdx = -1; sIdx <= 1 && utIdx < d.trebleStringCount; sIdx++, utIdx++) {
      const xTop = cxTop + sIdx * 0.12;
      const xBot = cxBot + sIdx * 0.11;
      vStart.set(xBot, d.bayBottomY + 0.4, d.trebleStringZ);
      vEnd.set(xTop, d.bayTopY - 0.55, d.trebleStringZ);
      vDir.subVectors(vEnd, vStart);
      const len = vDir.length();
      qRot.setFromUnitVectors(up, vDir.normalize());
      dummy.position.copy(vStart).addScaledVector(vDir, len / 2);
      dummy.quaternion.copy(qRot);
      dummy.scale.set(gauge, len, gauge);
      dummy.updateMatrix();
      trebleMesh.setMatrixAt(utIdx, dummy.matrix);
    }
  }
  trebleMesh.instanceMatrix.needsUpdate = true;
  group.add(trebleMesh);

  // 7g. 44 diagonally overstrung copper-wound bass strings (8 single heavy + 18 bichord
  // courses) crossing the left third above the tenor strings.
  const bassGeo = track(new THREE.CylinderGeometry(0.054, 0.054, 1, 5, 1, true));
  const bassMesh = new THREE.InstancedMesh(bassGeo, materials.copperString, d.bassStringCount);
  bassMesh.name = 'upright:bassStrings';
  bassMesh.receiveShadow = true;
  const uSingleBass = 8;
  const uBichordBass = Math.floor((d.bassStringCount - uSingleBass) / 2);
  const uBassCourses = uSingleBass + uBichordBass;
  let ubIdx = 0;
  for (let c = 0; c < uBassCourses && ubIdx < d.bassStringCount; c++) {
    const u = c / (uBassCourses - 1);
    const cxTop = THREE.MathUtils.lerp(-27.2, -13.6, u);
    const cxBot = THREE.MathUtils.lerp(-16.5, 1.5, u);
    const gauge = THREE.MathUtils.lerp(1.32, 0.85, u);
    const perCourse = c < uSingleBass ? 1 : 2;
    for (let sIdx = 0; sIdx < perCourse && ubIdx < d.bassStringCount; sIdx++, ubIdx++) {
      const off = perCourse === 1 ? 0 : (sIdx === 0 ? -0.10 : 0.10);
      vStart.set(cxBot + off, d.bayBottomY + 0.4, d.bassStringZ);
      vEnd.set(cxTop + off, d.bayTopY - 0.55, d.bassStringZ);
      vDir.subVectors(vEnd, vStart);
      const len = vDir.length();
      qRot.setFromUnitVectors(up, vDir.normalize());
      dummy.position.copy(vStart).addScaledVector(vDir, len / 2);
      dummy.quaternion.copy(qRot);
      dummy.scale.set(gauge, len, gauge);
      dummy.updateMatrix();
      bassMesh.setMatrixAt(ubIdx, dummy.matrix);
    }
  }
  bassMesh.instanceMatrix.needsUpdate = true;
  group.add(bassMesh);

  // 7h. 184 instanced dark blued-steel tuning pins in 4 dense staggered rows along the wrestplank.
  const pinGeo = track(new THREE.CylinderGeometry(0.088, 0.088, 0.78, 5));
  pinGeo.rotateX(Math.PI / 2);
  const pins = new THREE.InstancedMesh(pinGeo, materials.bluedSteel, d.tuningPinCount);
  pins.name = 'upright:tuningPins';
  const uPinRows = 4;
  const uPinCols = Math.ceil(d.tuningPinCount / uPinRows);
  for (let i = 0; i < d.tuningPinCount; i++) {
    const row = i % uPinRows;
    const col = Math.floor(i / uPinRows);
    const u = col / (uPinCols - 1);
    dummy.position.set(
      THREE.MathUtils.lerp(-26.8, 26.8, u) + (row % 2) * 0.22,
      d.bayTopY - 0.58 - row * 0.42,
      d.harpZ + 0.92,
    );
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    pins.setMatrixAt(i, dummy.matrix);
  }
  pins.instanceMatrix.needsUpdate = true;
  group.add(pins);

  // 7h2. Horizontal steel pressure bar with domed mounting screws + lower bearing rod
  // pressing the vertical strings cleanly below the tuning pins (merged: 1 draw call).
  const pBarY = d.bayTopY - 2.38;
  const pBarZ = d.trebleStringZ + 0.16;
  const pBarParts = [];
  const mainPressureBar = new RoundedBoxGeometry(bayInnerW - 2.2, 0.46, 0.34, 1, 0.05);
  mainPressureBar.translate(0, pBarY, pBarZ);
  pBarParts.push(mainPressureBar);
  const bearingRod = new THREE.CylinderGeometry(0.10, 0.10, bayInnerW - 2.2, 6);
  bearingRod.rotateZ(Math.PI / 2);
  bearingRod.translate(0, pBarY - 0.46, pBarZ - 0.04);
  pBarParts.push(bearingRod);
  const screwCount = 11;
  for (let i = 0; i < screwCount; i++) {
    const u = i / (screwCount - 1);
    const sx = THREE.MathUtils.lerp(-25.5, 25.5, u);
    const screw = new THREE.CylinderGeometry(0.17, 0.19, 0.20, 8);
    screw.rotateX(Math.PI / 2);
    screw.translate(sx, pBarY, pBarZ + 0.18);
    pBarParts.push(screw);
  }
  addMesh(mergeParts(pBarParts), materials.steelString, 'upright:pressureBar');

  // 7h3. Crimson felt stringing braids tucked above the pressure bar and along the lower hitch rail.
  const uFeltGeo = track(new THREE.BoxGeometry(bayInnerW - 2.4, 0.24, 0.36));
  const uStringFelt = new THREE.InstancedMesh(uFeltGeo, materials.felt, 2);
  uStringFelt.name = 'upright:stringFelt';
  uStringFelt.receiveShadow = true;
  dummy.position.set(0, pBarY + 0.34, d.trebleStringZ - 0.06);
  dummy.rotation.set(0, 0, 0);
  dummy.scale.set(1, 1, 1);
  dummy.updateMatrix();
  uStringFelt.setMatrixAt(0, dummy.matrix);
  dummy.position.set(0, d.bayBottomY + 0.68, d.trebleStringZ - 0.06);
  dummy.updateMatrix();
  uStringFelt.setMatrixAt(1, dummy.matrix);
  uStringFelt.instanceMatrix.needsUpdate = true;
  group.add(uStringFelt);

  // 7i. 88 live-animated sculpted upright wooden hammers aligned to MIDI_MIN..MIDI_MAX,
  // positioned snug against the vertical treble and overstrung bass string planes.
  const hammerGeo = track(createSculptedHammerGeometry('upright'));
  const hammerMesh = new THREE.InstancedMesh(hammerGeo, materials.hammerFelt, d.hammerCount);
  hammerMesh.name = 'upright:hammers';
  hammerMesh.castShadow = true;
  hammerMesh.receiveShadow = true;
  hammerMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const baseX = new Float32Array(d.hammerCount);
  const baseY = new Float32Array(d.hammerCount);
  const baseZ = new Float32Array(d.hammerCount);
  const bassStepZ = d.bassStringZ - d.trebleStringZ;
  let hIdx = 0;
  for (let m = MIDI_MIN; m <= MIDI_MAX && hIdx < d.hammerCount; m++, hIdx++) {
    const hx = keyX(m);
    // Subtle vertical register step mirroring real upright bass-to-treble hammer line.
    const t = hIdx / (d.hammerCount - 1);
    const hy = d.hammerPivotY + (1 - t) * 0.55;
    const hz = d.hammerPivotZ + (hx < -8.5 ? bassStepZ : 0);
    baseX[hIdx] = hx;
    baseY[hIdx] = hy;
    baseZ[hIdx] = hz;
    dummy.position.set(hx, hy, hz);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    hammerMesh.setMatrixAt(hIdx, dummy.matrix);
  }
  hammerMesh.instanceMatrix.needsUpdate = true;
  group.add(hammerMesh);

  const hammers = {
    mesh: hammerMesh,
    baseX,
    baseY,
    baseZ,
    strikeAngle: HAMMER_PHYSICS.uprightStrikeAngle,
    model: 'upright',
    count: d.hammerCount,
  };

  // 7j. Turned wooden horizontal hammer rest rail + brackets across the hammer shanks.
  const railBar = new THREE.CylinderGeometry(0.24, 0.24, bayInnerW - 1.2, 10);
  railBar.rotateZ(Math.PI / 2);
  railBar.translate(0, d.hammerRailY, d.hammerRailZ);
  const bracketL = new THREE.BoxGeometry(0.55, 1.2, 1.4);
  bracketL.translate(-22.0, d.hammerRailY - 0.35, d.hammerRailZ - 0.5);
  const bracketC = new THREE.BoxGeometry(0.55, 1.2, 1.4);
  bracketC.translate(0, d.hammerRailY - 0.35, d.hammerRailZ - 0.5);
  const bracketR = new THREE.BoxGeometry(0.55, 1.2, 1.4);
  bracketR.translate(22.0, d.hammerRailY - 0.35, d.hammerRailZ - 0.5);
  addMesh(
    mergeParts([railBar, bracketL, bracketC, bracketR]),
    materials.darkWood,
    'upright:hammerRail',
  );

  // 7k. 88 slim vertical action sticker/wippen rods descending into the lower action bay.
  const rodGeo = track(new THREE.BoxGeometry(0.11, 3.8, 0.11));
  const actionRods = new THREE.InstancedMesh(rodGeo, materials.darkWood, d.hammerCount);
  actionRods.name = 'upright:actionRods';
  actionRods.receiveShadow = true;
  for (let i = 0; i < d.hammerCount; i++) {
    dummy.position.set(baseX[i], d.bayBottomY + 2.1, baseZ[i] + 0.22);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    actionRods.setMatrixAt(i, dummy.matrix);
  }
  actionRods.instanceMatrix.needsUpdate = true;
  group.add(actionRods);

  // 8. Recessed lower side panel accents on both end walls (instanced pair).
  const sidePanelGeo = track(new RoundedBoxGeometry(0.22, 19.5, lowerDepth - 3.6, 1, 0.05));
  const sidePanels = new THREE.InstancedMesh(sidePanelGeo, materials.darkWood, 2);
  sidePanels.name = 'upright:sidePanels';
  sidePanels.receiveShadow = true;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -d.cabinetHalfW - 0.02 : d.cabinetHalfW + 0.02, -16.2, lowerMidZ);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    sidePanels.setMatrixAt(i, dummy.matrix);
  }
  sidePanels.instanceMatrix.needsUpdate = true;
  group.add(sidePanels);

  // 9. Recessed upper side panel accents continuing the end walls upward (instanced pair).
  const upperSideGeo = track(new RoundedBoxGeometry(0.22, 11.4, upperDepth - 3.4, 1, 0.05));
  const upperSidePanels = new THREE.InstancedMesh(upperSideGeo, materials.darkWood, 2);
  upperSidePanels.name = 'upright:upperSidePanels';
  upperSidePanels.receiveShadow = true;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -d.cabinetHalfW - 0.02 : d.cabinetHalfW + 0.02, upperPanelMidY, upperMidZ);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    upperSidePanels.setMatrixAt(i, dummy.matrix);
  }
  upperSidePanels.instanceMatrix.needsUpdate = true;
  group.add(upperSidePanels);

  // 10. Sculpted S-curved cheek arms sweeping forward from cabinet beside the keys (instanced pair).
  const cheekGeo = track(
    createUprightCheekGeometry(PIANO_DIMS.cheekW, PIANO_DIMS.keybedBottomY, 9.2, PIANO_DIMS.keybedFrontZ, d.upperFrontZ - 0.5),
  );
  const cheeks = new THREE.InstancedMesh(cheekGeo, materials.body, 2);
  cheeks.name = 'upright:cheeks';
  cheeks.castShadow = true;
  cheeks.receiveShadow = true;
  const cheekX = PIANO_DIMS.caseHalfW - PIANO_DIMS.cheekW / 2;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -cheekX : cheekX, 0, 0);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    cheeks.setMatrixAt(i, dummy.matrix);
  }
  cheeks.instanceMatrix.needsUpdate = true;
  group.add(cheeks);

  // 11. Open fallboard panel & cheek-to-cabinet shoulder bolsters behind KEY_BACK_Z (instanced).
  const bolsterGeo = track(new RoundedBoxGeometry(1, 1, 1, 2, 0.06));
  const cheekStripSpecs = [
    // Left & right cheek-to-upper-case shoulder transitions
    [-cheekX, 4.2, d.upperFrontZ + 0.85, PIANO_DIMS.cheekW, 6.8, 1.8],
    [cheekX, 4.2, d.upperFrontZ + 0.85, PIANO_DIMS.cheekW, 6.8, 1.8],
    // Compact open upright fallboard below the open hammer bay (strictly behind KEY_BACK_Z)
    [0, 3.55, d.upperFrontZ + 0.65, PIANO_DIMS.boardW + 6.6, 5.4, 1.35],
  ];
  const cheekStrips = new THREE.InstancedMesh(bolsterGeo, materials.body, cheekStripSpecs.length);
  cheekStrips.name = 'upright:cheekStrips';
  cheekStrips.castShadow = true;
  cheekStrips.receiveShadow = true;
  for (let i = 0; i < cheekStripSpecs.length; i++) {
    const [x, y, z, sx, sy, sz] = cheekStripSpecs[i];
    dummy.position.set(x, y, z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(sx, sy, sz);
    dummy.updateMatrix();
    cheekStrips.setMatrixAt(i, dummy.matrix);
  }
  cheekStrips.instanceMatrix.needsUpdate = true;
  group.add(cheekStrips);

  // 12. Low-profile studio upright music desk ledge tucked at the lower action sill
  // so it never obstructs the exposed hammer row from front/perform views.
  const deskBackZ = d.upperFrontZ + 1.25;
  const deskDepth = d.musicDeskFrontZ - deskBackZ;
  const musicDesk = addMesh(
    createMusicDeskGeometry(d.musicDeskW, deskDepth),
    materials.body,
    'upright:musicDesk',
  );
  musicDesk.position.set(0, d.musicDeskY - 0.55, deskBackZ);

  // 13. Tapered front console legs descending from the keybed onto the toe blocks (instanced pair).
  const toeTopY = floorY + 4.15;
  const consoleLegGeo = track(createLoftedColumnGeometry([
    { y: toeTopY - 0.15, w: 1.95, d: 1.95, c: 0.14 },
    { y: PIANO_DIMS.keybedBottomY - 1.4, w: 2.35, d: 2.35, c: 0.14 },
    { y: PIANO_DIMS.keybedBottomY, w: 2.85, d: 2.95, c: 0.12 },
  ]));
  const consoleLegs = new THREE.InstancedMesh(consoleLegGeo, materials.body, 2);
  consoleLegs.name = 'upright:consoleLegs';
  consoleLegs.castShadow = true;
  consoleLegs.receiveShadow = true;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -d.consoleLegX : d.consoleLegX, 0, d.consoleLegZ);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    consoleLegs.setMatrixAt(i, dummy.matrix);
  }
  consoleLegs.instanceMatrix.needsUpdate = true;
  group.add(consoleLegs);

  // 14. Horizontal side-support toe blocks running from front console legs back into cabinet (instanced pair).
  const toeH = 3.65;
  const toeBackZ = d.cabinetBackZ + 0.6;
  const toeLen = d.toeBlockFrontZ - toeBackZ;
  const toeMidZ = (d.toeBlockFrontZ + toeBackZ) / 2;
  const toeGeo = track(new RoundedBoxGeometry(2.95, toeH, toeLen, 2, 0.14));
  const toeBlocks = new THREE.InstancedMesh(toeGeo, materials.body, 2);
  toeBlocks.name = 'upright:toeBlocks';
  toeBlocks.castShadow = true;
  toeBlocks.receiveShadow = true;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -d.consoleLegX : d.consoleLegX, floorY + 0.50 + toeH / 2, toeMidZ);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    toeBlocks.setMatrixAt(i, dummy.matrix);
  }
  toeBlocks.instanceMatrix.needsUpdate = true;
  group.add(toeBlocks);

  // 15. Four low brass casters resting cleanly at floorY under toe blocks and rear cabinet corners.
  const casterR = 0.50;
  const casterGeo = track(new THREE.CylinderGeometry(casterR, casterR, 0.78, 12));
  casterGeo.rotateZ(Math.PI / 2);
  const casters = new THREE.InstancedMesh(casterGeo, materials.brass, 4);
  casters.name = 'upright:casters';
  casters.castShadow = true;
  const casterCoords = [
    [-d.consoleLegX, d.toeBlockFrontZ - 1.5],
    [d.consoleLegX, d.toeBlockFrontZ - 1.5],
    [-d.consoleLegX, d.cabinetBackZ + 1.8],
    [d.consoleLegX, d.cabinetBackZ + 1.8],
  ];
  for (let i = 0; i < casterCoords.length; i++) {
    dummy.position.set(casterCoords[i][0], floorY + casterR, casterCoords[i][1]);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    casters.setMatrixAt(i, dummy.matrix);
  }
  casters.instanceMatrix.needsUpdate = true;
  group.add(casters);

  // 16. Brass top-lid hinges: 3 along the rear spine + 2 top fold-leaf hinges (instanced).
  const hingeGeo = track(new THREE.CylinderGeometry(0.11, 0.11, 2.2, 8));
  hingeGeo.rotateZ(Math.PI / 2);
  const hingeCoords = [
    [-21.5, d.lidTopY - 0.25, d.cabinetBackZ - lidRearOver + 0.04],
    [0, d.lidTopY - 0.25, d.cabinetBackZ - lidRearOver + 0.04],
    [21.5, d.lidTopY - 0.25, d.cabinetBackZ - lidRearOver + 0.04],
    [-16.5, d.lidTopY + 0.03, lidMidZ + 1.2],
    [16.5, d.lidTopY + 0.03, lidMidZ + 1.2],
  ];
  const lidHinges = new THREE.InstancedMesh(hingeGeo, materials.brass, hingeCoords.length);
  lidHinges.name = 'upright:lidHinges';
  for (let i = 0; i < hingeCoords.length; i++) {
    dummy.position.set(hingeCoords[i][0], hingeCoords[i][1], hingeCoords[i][2]);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    lidHinges.setMatrixAt(i, dummy.matrix);
  }
  lidHinges.instanceMatrix.needsUpdate = true;
  group.add(lidHinges);

  // 17. Recessed dark pedal alcove centered near the bottom of the lower front panel.
  const alcove = addMesh(
    new THREE.BoxGeometry(9.8, 2.2, 0.42),
    materials.keybedDark,
    'upright:pedalAlcove',
    { cast: false, receive: true },
  );
  alcove.position.set(0, d.pedalY, d.cabinetFrontZ + 0.08);

  // 18. Brushed brass escutcheon trim framing the centered 3-pedal opening.
  const escutcheon = addMesh(
    new RoundedBoxGeometry(10.8, 2.75, 0.18, 1, 0.04),
    materials.brass,
    'upright:pedalEscutcheon',
    { cast: false, receive: true },
  );
  escutcheon.position.set(0, d.pedalY, d.cabinetFrontZ + 0.02);

  // 19-21. Three live-animated recessed brass pedals (unaCorda, sostenuto, damper).
  const pedalGeo = track(createPedalBladeGeometry());
  const makePedal = (name, x) => {
    const pivot = new THREE.Group();
    pivot.name = `upright:pedal:${name}`;
    pivot.position.set(x, d.pedalY - 0.14, d.pedalZ);
    const blade = new THREE.Mesh(pedalGeo, materials.brass);
    blade.castShadow = true;
    blade.receiveShadow = true;
    pivot.add(blade);
    group.add(pivot);
    return pivot;
  };
  const pedals = {
    unaCorda: makePedal('unaCorda', -d.pedalSpacing),
    sostenuto: makePedal('sostenuto', 0),
    damper: makePedal('damper', d.pedalSpacing),
  };

  return { group, geometries, pedals, hammers };
}
