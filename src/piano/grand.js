// Concert Grand piano 3D body builder.
// Procedural geometry only (no external assets, no custom GLSL shaders).
// Includes the bentwood S-curved rim, exposed interior soundboard/harp/strings,
// a hinged open S-curved top lid with visible dark-wood underside and treble
// prop stick, and a raised upright music desk above the nameboard.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { MIDI_MIN, MIDI_MAX, keyX } from '../layout.js';
import { PIANO_DIMS } from '../pianopolicy.js';

/**
 * 2D shape of the Concert Grand S-curved rim in shape coordinates `(x, -z)`.
 * After `rotation.x = -Math.PI / 2`, shape `+y` maps to world `-Z` and
 * extrusion `+z` maps to world `+Y`.
 */
function grandRimShape(inset = 0) {
  const d = PIANO_DIMS.grand;
  const L = d.rimLeftX + inset;
  const R = d.rimRightX - inset;
  const front = -d.rimFrontZ + inset; // +3.6 + inset
  const tail = -d.rimTailZ - inset; // +24.4 - inset
  const treble = -d.rimTrebleZ - inset * 0.7; // +10.6 - inset * 0.7

  const s = new THREE.Shape();
  s.moveTo(L, front);
  s.lineTo(L, 20.4 - inset * 0.65);
  s.bezierCurveTo(L, tail, -19.2 + inset * 0.4, tail, -11.5, tail - 0.15);
  s.bezierCurveTo(-1.8, tail - 0.4, 4.4, 20.2 - inset * 0.8, 10.6, 16.4 - inset * 0.7);
  s.bezierCurveTo(16.0, 13.0 - inset * 0.6, R, 13.6 - inset * 0.6, R, treble);
  s.lineTo(R, front);
  s.closePath();
  return s;
}

/** Sample the world `-Z` depth of the inner bentside curve at a given world X. */
function bentsideZAtX(x) {
  const t = THREE.MathUtils.clamp((x + 25.5) / 51.0, 0, 1);
  // Smooth S-curve matching the Concert Grand rim silhouette inside the hitch rail.
  if (t < 0.32) {
    const u = t / 0.32;
    return -22.2 + 0.5 * u * u;
  }
  const u = (t - 0.32) / 0.68;
  const smooth = u * u * (3 - 2 * u);
  return THREE.MathUtils.lerp(-21.7, -9.2, smooth);
}

/**
 * Upright Concert Grand music desk with a backward-tilted panel and projecting
 * lower shelf/retainer lip extruded cleanly along X.
 * Local coordinates: X centred in [-width/2, +width/2], Y in [0, height],
 * Z <= 0 with the front edge of the ledge at Z = 0.
 */
function createGrandMusicDeskGeometry(width, height, tilt) {
  const bevel = 0.025;
  const h = Math.max(0.6, height - bevel * 2);
  const ledgeDepth = 0.58;
  const ledgeH = 0.14;
  const lipH = 0.14;
  const lipT = 0.12;
  const panelT = 0.18;
  const backShift = Math.tan(tilt) * (h - ledgeH);

  // Side profile in (z_local, y_local): z = 0 at ledge front, negative toward -Z.
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.lineTo(0, ledgeH + lipH);
  shape.lineTo(-lipT, ledgeH + lipH);
  shape.lineTo(-lipT, ledgeH);
  shape.lineTo(-ledgeDepth, ledgeH);
  shape.lineTo(-ledgeDepth - backShift, h);
  shape.lineTo(-ledgeDepth - backShift - panelT, h);
  shape.lineTo(-ledgeDepth - panelT, 0);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width - bevel * 2,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 1,
    curveSegments: 1,
  });
  // Map shape (z, y, x) -> Three.js (x, y, z) with X centred, Y >= 0, Z <= 0.
  geo.rotateY(-Math.PI / 2);
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const cx = (bb.min.x + bb.max.x) / 2;
  geo.translate(-cx, -bb.min.y, -bb.max.z);
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  return geo;
}

/** Shared sculpted brass pedal blade geometry extending along +Z from pivot at Z=0. */
export function createPedalBladeGeometry() {
  const shape = new THREE.Shape();
  shape.moveTo(0, -0.07);
  shape.lineTo(1.28, -0.055);
  shape.quadraticCurveTo(1.62, -0.02, 1.72, 0.04);
  shape.quadraticCurveTo(1.76, 0.10, 1.62, 0.11);
  shape.lineTo(1.22, 0.06);
  shape.lineTo(0, 0.07);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.34,
    bevelEnabled: true,
    bevelThickness: 0.03,
    bevelSize: 0.025,
    bevelSegments: 1,
    curveSegments: 8,
  });
  geo.rotateY(-Math.PI / 2);
  geo.computeBoundingBox();
  const cx = (geo.boundingBox.min.x + geo.boundingBox.max.x) / 2;
  geo.translate(-cx, 0, -geo.boundingBox.min.z);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Build the Concert Grand body group, returning `{ group, geometries, pedals }`.
 * `pedals` exposes `{ unaCorda, sostenuto, damper }` pivot groups for live animation.
 */
export function buildGrandBody(materials) {
  const d = PIANO_DIMS.grand;
  const floorY = PIANO_DIMS.floorY;
  const group = new THREE.Group();
  group.name = 'piano:grand';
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

  // 1. Beveled S-curved bentwood outer rim (hollow shell framing the open interior).
  const rimBevel = 0.05;
  const rimDepth = d.rimTopY - d.rimBottomY - rimBevel * 2;
  const outerRim = grandRimShape(0);
  outerRim.holes.push(grandRimShape(d.rimWallThickness));
  const rimGeo = new THREE.ExtrudeGeometry(outerRim, {
    depth: rimDepth,
    bevelEnabled: true,
    bevelThickness: rimBevel,
    bevelSize: 0.04,
    bevelSegments: 2,
    curveSegments: 24,
  });
  const rimMesh = addMesh(rimGeo, materials.body, 'grand:outerRim');
  rimMesh.rotation.x = -Math.PI / 2;
  rimMesh.position.y = d.rimBottomY + rimBevel;

  // 1b. Open S-curved top lid hinged along the bass spine (left side, x = lidHingeX)
  // in a compressed open pose that stays <= lidMaxY (15) across all camera presets.
  const lidPivot = new THREE.Group();
  lidPivot.name = 'grand:lidPivot';
  lidPivot.position.set(d.lidHingeX, d.lidHingeY, 0);
  lidPivot.rotation.z = d.lidOpenAngle;
  group.add(lidPivot);

  const lidBevel = 0.04;
  const lidDepth = Math.max(0.04, d.lidThickness - lidBevel * 2);
  const lidGeo = track(new THREE.ExtrudeGeometry(grandRimShape(-d.lidOverhang), {
    depth: lidDepth,
    bevelEnabled: true,
    bevelThickness: lidBevel,
    bevelSize: 0.04,
    bevelSegments: 2,
    curveSegments: 24,
  }));
  lidGeo.rotateX(-Math.PI / 2);
  lidGeo.translate(-d.lidHingeX, lidBevel, 0);
  lidGeo.scale(d.lidSpanScale, 1, 1);
  lidGeo.computeVertexNormals();
  const lidMesh = new THREE.Mesh(lidGeo, materials.body);
  lidMesh.name = 'grand:lid';
  lidMesh.castShadow = true;
  lidMesh.receiveShadow = true;
  lidPivot.add(lidMesh);

  // 1c. Visible dark-wood inner underside panel framed by the lacquered lid edge.
  const undersideGeo = track(new THREE.ExtrudeGeometry(grandRimShape(0.45), {
    depth: 0.03,
    bevelEnabled: false,
    curveSegments: 24,
  }));
  undersideGeo.rotateX(-Math.PI / 2);
  undersideGeo.translate(-d.lidHingeX, -0.02, 0);
  undersideGeo.scale(d.lidSpanScale, 1, 1);
  undersideGeo.computeVertexNormals();
  const lidUnderside = new THREE.Mesh(undersideGeo, materials.darkWood);
  lidUnderside.name = 'grand:lidUnderside';
  lidUnderside.castShadow = false;
  lidUnderside.receiveShadow = true;
  lidPivot.add(lidUnderside);

  // 1d. Tapered prop stick from the treble inner rim ledge to the open lid underside.
  const propLocalX = (d.propLidOrigX - d.lidHingeX) * d.lidSpanScale;
  const propLocalY = -0.01;
  const cosOpen = Math.cos(d.lidOpenAngle);
  const sinOpen = Math.sin(d.lidOpenAngle);
  vStart.set(d.propBaseX, d.propBaseY, d.propBaseZ);
  vEnd.set(
    d.lidHingeX + propLocalX * cosOpen - propLocalY * sinOpen,
    d.lidHingeY + propLocalX * sinOpen + propLocalY * cosOpen,
    d.propTopZ,
  );
  vDir.subVectors(vEnd, vStart);
  const propLen = vDir.length();
  qRot.setFromUnitVectors(up, vDir.normalize());
  const propStick = addMesh(
    new THREE.CylinderGeometry(0.16, 0.24, propLen, 10),
    materials.body,
    'grand:propStick',
  );
  propStick.position.copy(vStart).addScaledVector(vDir, propLen / 2);
  propStick.quaternion.copy(qRot);

  // 1e. Raised upright music desk panel and projecting ledge behind the nameboard.
  const musicDesk = addMesh(
    createGrandMusicDeskGeometry(d.musicDeskW, d.musicDeskH, d.musicDeskTilt),
    materials.body,
    'grand:musicDesk',
  );
  musicDesk.position.set(0, d.musicDeskBaseY, d.musicDeskFrontZ);

  // 2. Stepped inner rim ledge framing the soundboard.
  const innerRim = grandRimShape(d.rimWallThickness - 0.04);
  innerRim.holes.push(grandRimShape(d.rimWallThickness + 0.65));
  const innerRimMesh = addMesh(
    new THREE.ExtrudeGeometry(innerRim, { depth: 0.92, bevelEnabled: false, curveSegments: 20 }),
    materials.darkWood,
    'grand:innerRim',
  );
  innerRimMesh.rotation.x = -Math.PI / 2;
  innerRimMesh.position.y = d.soundboardY;

  // 3. Solid bottom case plate closing the underside of the grand belly.
  const bottomMesh = addMesh(
    new THREE.ExtrudeGeometry(grandRimShape(0.22), { depth: 0.34, bevelEnabled: false, curveSegments: 20 }),
    materials.darkWood,
    'grand:bellyFloor',
  );
  bottomMesh.rotation.x = -Math.PI / 2;
  bottomMesh.position.y = d.rimBottomY;

  // 4. Recessed Sitka spruce soundboard.
  const sbMesh = addMesh(
    new THREE.ExtrudeGeometry(grandRimShape(d.rimWallThickness + 0.1), { depth: 0.14, bevelEnabled: false, curveSegments: 20 }),
    materials.spruce,
    'grand:soundboard',
    { cast: false, receive: true },
  );
  sbMesh.rotation.x = -Math.PI / 2;
  sbMesh.position.y = d.soundboardY - 0.04;

  // 5. Diagonal spruce soundboard ribs (instanced).
  const ribGeo = track(new THREE.BoxGeometry(0.24, 0.08, 1.0));
  const ribSpecs = [
    [-23.5, -18.5, -15.5, -7.2],
    [-22.0, -21.0, -9.0, -7.0],
    [-16.5, -21.8, -2.5, -7.2],
    [-10.0, -21.2, 4.0, -7.2],
    [-3.0, -19.5, 10.5, -7.2],
    [3.8, -16.8, 16.5, -7.2],
    [10.2, -13.6, 21.8, -7.2],
  ];
  const ribs = new THREE.InstancedMesh(ribGeo, materials.spruce, ribSpecs.length);
  ribs.name = 'grand:soundboardRibs';
  ribs.receiveShadow = true;
  for (let i = 0; i < ribSpecs.length; i++) {
    const [x0, z0, x1, z1] = ribSpecs[i];
    const len = Math.hypot(x1 - x0, z1 - z0);
    dummy.position.set((x0 + x1) / 2, d.soundboardY + 0.12, (z0 + z1) / 2);
    dummy.rotation.set(0, Math.atan2(x1 - x0, z1 - z0), 0);
    dummy.scale.set(1, 1, len);
    dummy.updateMatrix();
    ribs.setMatrixAt(i, dummy.matrix);
  }
  ribs.instanceMatrix.needsUpdate = true;
  group.add(ribs);

  // 6. Hardwood treble and bass bridges on the soundboard (instanced).
  const bridgeGeo = track(new THREE.BoxGeometry(0.45, 0.24, 1.0));
  const bridgeSegs = [
    [-10.0, -19.8, -2.0, -17.4],
    [-2.0, -17.4, 7.0, -14.2],
    [7.0, -14.2, 16.0, -11.0],
    [16.0, -11.0, 23.2, -8.4],
    [-19.5, -20.5, -9.5, -16.0], // bass bridge
  ];
  const bridges = new THREE.InstancedMesh(bridgeGeo, materials.darkWood, bridgeSegs.length);
  bridges.name = 'grand:bridges';
  bridges.castShadow = true;
  bridges.receiveShadow = true;
  for (let i = 0; i < bridgeSegs.length; i++) {
    const [x0, z0, x1, z1] = bridgeSegs[i];
    const len = Math.hypot(x1 - x0, z1 - z0);
    dummy.position.set((x0 + x1) / 2, d.soundboardY + 0.22, (z0 + z1) / 2);
    dummy.rotation.set(0, Math.atan2(x1 - x0, z1 - z0), 0);
    dummy.scale.set(1, 1, len);
    dummy.updateMatrix();
    bridges.setMatrixAt(i, dummy.matrix);
  }
  bridges.instanceMatrix.needsUpdate = true;
  group.add(bridges);

  // 7. Gilded cast-iron harp perimeter flange.
  const harpOuter = grandRimShape(d.rimWallThickness + 0.65);
  harpOuter.holes.push(grandRimShape(d.rimWallThickness + 2.85));
  const harpFrame = addMesh(
    new THREE.ExtrudeGeometry(harpOuter, { depth: 0.26, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 1, curveSegments: 20 }),
    materials.harp,
    'grand:harpFrame',
  );
  harpFrame.rotation.x = -Math.PI / 2;
  harpFrame.position.y = d.harpY;

  // 8. Cast-iron wrestplank / pinblock plate behind the fallboard.
  const wrestplank = addMesh(
    new RoundedBoxGeometry(49.6, 0.24, 1.9, 1, 0.04),
    materials.harp,
    'grand:wrestplank',
  );
  wrestplank.position.set(0, d.harpY + 0.14, -5.2);

  // 9. Cast-iron rear soundboard plate with 3 circular lightening holes.
  const plateShape = new THREE.Shape();
  plateShape.moveTo(-21.5, 14.5);
  plateShape.lineTo(-21.5, 20.6);
  plateShape.quadraticCurveTo(-18.5, 21.8, -11.5, 21.4);
  plateShape.quadraticCurveTo(-5.5, 20.8, -2.5, 18.2);
  plateShape.lineTo(-2.5, 14.5);
  plateShape.closePath();
  for (const [hx, hy, hr] of [[-17.5, 18.2, 1.35], [-12.2, 18.4, 1.45], [-6.8, 17.2, 1.15]]) {
    const hole = new THREE.Path();
    hole.absarc(hx, hy, hr, 0, Math.PI * 2, true);
    plateShape.holes.push(hole);
  }
  const harpPlate = addMesh(
    new THREE.ExtrudeGeometry(plateShape, { depth: 0.18, bevelEnabled: false, curveSegments: 14 }),
    materials.harp,
    'grand:harpLighteningPlate',
  );
  harpPlate.rotation.x = -Math.PI / 2;
  harpPlate.position.y = d.harpY + 0.04;

  // 10. Four radial cast-iron harp fan struts (instanced).
  const strutGeo = track(new THREE.BoxGeometry(0.55, 0.26, 1.0));
  const strutSpecs = [
    [-19.0, -5.6, -21.8, -21.2],
    [-8.5, -5.6, -12.0, -21.8],
    [3.5, -5.6, 0.5, -19.2],
    [15.0, -5.6, 14.2, -13.0],
  ];
  const struts = new THREE.InstancedMesh(strutGeo, materials.harp, strutSpecs.length);
  struts.name = 'grand:harpStruts';
  struts.castShadow = true;
  struts.receiveShadow = true;
  for (let i = 0; i < strutSpecs.length; i++) {
    const [x0, z0, x1, z1] = strutSpecs[i];
    const len = Math.hypot(x1 - x0, z1 - z0);
    dummy.position.set((x0 + x1) / 2, d.harpY + 0.22, (z0 + z1) / 2);
    dummy.rotation.set(0, Math.atan2(x1 - x0, z1 - z0), 0);
    dummy.scale.set(1, 1, len);
    dummy.updateMatrix();
    struts.setMatrixAt(i, dummy.matrix);
  }
  struts.instanceMatrix.needsUpdate = true;
  group.add(struts);

  // 11. Instanced steel treble strings.
  const stringGeo = track(new THREE.CylinderGeometry(0.024, 0.024, 1, 5));
  const trebleMesh = new THREE.InstancedMesh(stringGeo, materials.steelString, d.trebleStringCount);
  trebleMesh.name = 'grand:trebleStrings';
  for (let i = 0; i < d.trebleStringCount; i++) {
    const u = i / (d.trebleStringCount - 1);
    const x0 = THREE.MathUtils.lerp(-12.5, 24.4, u);
    const z0 = -4.65;
    const x1 = x0 + THREE.MathUtils.lerp(1.4, -0.35, u);
    const z1 = bentsideZAtX(x1) + 0.55;
    vStart.set(x0, d.trebleStringY, z0);
    vEnd.set(x1, d.trebleStringY, z1);
    vDir.subVectors(vEnd, vStart);
    const len = vDir.length();
    qRot.setFromUnitVectors(up, vDir.normalize());
    dummy.position.copy(vStart).addScaledVector(vDir, len / 2);
    dummy.quaternion.copy(qRot);
    dummy.scale.set(1, len, 1);
    dummy.updateMatrix();
    trebleMesh.setMatrixAt(i, dummy.matrix);
  }
  trebleMesh.instanceMatrix.needsUpdate = true;
  group.add(trebleMesh);

  // 12. Instanced overstrung copper-wound bass strings (diagonal fan over mid-strings).
  const bassGeo = track(new THREE.CylinderGeometry(0.042, 0.042, 1, 5));
  const bassMesh = new THREE.InstancedMesh(bassGeo, materials.copperString, d.bassStringCount);
  bassMesh.name = 'grand:bassStrings';
  for (let i = 0; i < d.bassStringCount; i++) {
    const u = i / (d.bassStringCount - 1);
    const x0 = THREE.MathUtils.lerp(-24.2, -13.2, u);
    const z0 = -4.65;
    const x1 = THREE.MathUtils.lerp(-11.2, 2.2, u);
    const z1 = THREE.MathUtils.lerp(-22.0, -17.6, u);
    vStart.set(x0, d.bassStringY, z0);
    vEnd.set(x1, d.bassStringY, z1);
    vDir.subVectors(vEnd, vStart);
    const len = vDir.length();
    qRot.setFromUnitVectors(up, vDir.normalize());
    dummy.position.copy(vStart).addScaledVector(vDir, len / 2);
    dummy.quaternion.copy(qRot);
    dummy.scale.set(1, len, 1);
    dummy.updateMatrix();
    bassMesh.setMatrixAt(i, dummy.matrix);
  }
  bassMesh.instanceMatrix.needsUpdate = true;
  group.add(bassMesh);

  // 13. Instanced tuning pins in 2 staggered rows along the wrestplank.
  const pinGeo = track(new THREE.CylinderGeometry(0.055, 0.055, 0.28, 6));
  const pins = new THREE.InstancedMesh(pinGeo, materials.steelString, d.tuningPinCount);
  pins.name = 'grand:tuningPins';
  for (let i = 0; i < d.tuningPinCount; i++) {
    const row = i % 2;
    const col = Math.floor(i / 2);
    const cols = Math.ceil(d.tuningPinCount / 2);
    const u = col / (cols - 1);
    dummy.position.set(
      THREE.MathUtils.lerp(-24.2, 24.2, u) + row * 0.22,
      d.harpY + 0.36,
      row === 0 ? -4.75 : -5.32,
    );
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    pins.setMatrixAt(i, dummy.matrix);
  }
  pins.instanceMatrix.needsUpdate = true;
  group.add(pins);

  // 14. Instanced felt hammers aligned to all 88 keys behind the nameboard.
  const hammerGeo = track(new THREE.BoxGeometry(0.32, 0.24, 0.44));
  const hammers = new THREE.InstancedMesh(hammerGeo, materials.hammerFelt, d.hammerCount);
  hammers.name = 'grand:hammers';
  let hIdx = 0;
  for (let m = MIDI_MIN; m <= MIDI_MAX && hIdx < d.hammerCount; m++, hIdx++) {
    dummy.position.set(keyX(m), d.harpY + 0.30, -4.22);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    hammers.setMatrixAt(hIdx, dummy.matrix);
  }
  hammers.instanceMatrix.needsUpdate = true;
  group.add(hammers);

  // 15. Sculpted curved cheek arms flanking the 88 keys (instanced pair).
  const cheekH = d.lidHingeY - d.rimBottomY;
  const cheekGeo = track(new RoundedBoxGeometry(PIANO_DIMS.cheekW, cheekH, 7.6, 2, 0.10));
  const cheeks = new THREE.InstancedMesh(cheekGeo, materials.body, 2);
  cheeks.name = 'grand:cheeks';
  cheeks.castShadow = true;
  cheeks.receiveShadow = true;
  const cheekX = PIANO_DIMS.caseHalfW - PIANO_DIMS.cheekW / 2;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -cheekX : cheekX, d.rimBottomY + cheekH / 2, -0.15);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    cheeks.setMatrixAt(i, dummy.matrix);
  }
  cheeks.instanceMatrix.needsUpdate = true;
  group.add(cheeks);

  // 16. Brass lid hinges along the bass spine supporting the raised open lid.
  const hwGeo = track(new THREE.CylinderGeometry(0.075, 0.075, 1.0, 8));
  const hingeZs = [-6.6, -13.4, -20.0];
  const lidHinges = new THREE.InstancedMesh(hwGeo, materials.brass, hingeZs.length);
  lidHinges.name = 'grand:lidHinges';
  for (let i = 0; i < hingeZs.length; i++) {
    dummy.position.set(d.lidHingeX - d.lidOverhang - 0.03, d.lidHingeY, hingeZs[i]);
    dummy.rotation.set(Math.PI / 2, 0, 0);
    dummy.scale.set(1, 1.15, 1);
    dummy.updateMatrix();
    lidHinges.setMatrixAt(i, dummy.matrix);
  }
  lidHinges.instanceMatrix.needsUpdate = true;
  group.add(lidHinges);

  // 17-20. Three tapered concert legs with capitals, brass ferrules & casters reaching floorY.
  const legCount = d.legPositions.length;
  const capGeo = track(new RoundedBoxGeometry(1.9, 0.68, 1.9, 1, 0.08));
  const shaftGeo = track(new THREE.CylinderGeometry(0.76, 0.44, 5.28, 8));
  const ferruleGeo = track(new THREE.CylinderGeometry(0.46, 0.36, 0.38, 10));
  const casterGeo = track(new THREE.CylinderGeometry(0.24, 0.24, 0.32, 10));
  casterGeo.rotateZ(Math.PI / 2);

  const legCaps = new THREE.InstancedMesh(capGeo, materials.body, legCount);
  const legShafts = new THREE.InstancedMesh(shaftGeo, materials.body, legCount);
  const legFerrules = new THREE.InstancedMesh(ferruleGeo, materials.brass, legCount);
  const legCasters = new THREE.InstancedMesh(casterGeo, materials.brass, legCount);
  legCaps.name = 'grand:legCapitals';
  legShafts.name = 'grand:legShafts';
  legFerrules.name = 'grand:legFerrules';
  legCasters.name = 'grand:legCasters';
  for (const m of [legCaps, legShafts, legFerrules, legCasters]) {
    m.castShadow = true;
    m.receiveShadow = true;
    group.add(m);
  }
  for (let i = 0; i < legCount; i++) {
    const [lx, lz] = d.legPositions[i];
    dummy.rotation.set(0, Math.PI / 8, 0);
    dummy.scale.set(1, 1, 1);

    dummy.position.set(lx, d.rimBottomY - 0.34, lz);
    dummy.updateMatrix();
    legCaps.setMatrixAt(i, dummy.matrix);

    dummy.position.set(lx, d.rimBottomY - 0.68 - 2.64, lz);
    dummy.updateMatrix();
    legShafts.setMatrixAt(i, dummy.matrix);

    dummy.position.set(lx, floorY + 0.66, lz);
    dummy.updateMatrix();
    legFerrules.setMatrixAt(i, dummy.matrix);

    dummy.position.set(lx, floorY + 0.24, lz);
    dummy.rotation.set(0, 0, 0);
    dummy.updateMatrix();
    legCasters.setMatrixAt(i, dummy.matrix);
  }
  for (const m of [legCaps, legShafts, legFerrules, legCasters]) m.instanceMatrix.needsUpdate = true;

  // 21. Pedal lyre: vertical pillars + diagonal bracing rods (instanced).
  const rodGeo = track(new THREE.CylinderGeometry(0.22, 0.18, 1.0, 8));
  const lyreRods = new THREE.InstancedMesh(rodGeo, materials.body, 4);
  lyreRods.name = 'grand:lyreFrame';
  lyreRods.castShadow = true;
  const rodPairs = [
    [-2.25, d.rimBottomY, d.lyreZ, -2.25, d.pedalBoxY, d.lyreZ, 1.0],
    [2.25, d.rimBottomY, d.lyreZ, 2.25, d.pedalBoxY, d.lyreZ, 1.0],
    [-1.9, d.pedalBoxY + 0.2, d.lyreZ - 0.4, -2.3, d.rimBottomY, d.lyreZ - 5.4, 0.45],
    [1.9, d.pedalBoxY + 0.2, d.lyreZ - 0.4, 2.3, d.rimBottomY, d.lyreZ - 5.4, 0.45],
  ];
  for (let i = 0; i < rodPairs.length; i++) {
    const [x0, y0, z0, x1, y1, z1, rScale] = rodPairs[i];
    vStart.set(x0, y0, z0);
    vEnd.set(x1, y1, z1);
    vDir.subVectors(vEnd, vStart);
    const len = vDir.length();
    qRot.setFromUnitVectors(up, vDir.normalize());
    dummy.position.copy(vStart).addScaledVector(vDir, len / 2);
    dummy.quaternion.copy(qRot);
    dummy.scale.set(rScale, len, rScale);
    dummy.updateMatrix();
    lyreRods.setMatrixAt(i, dummy.matrix);
  }
  lyreRods.instanceMatrix.needsUpdate = true;
  group.add(lyreRods);

  // 22. Pedal lyre housing box.
  const pedalBox = addMesh(
    new RoundedBoxGeometry(6.2, 1.02, 1.6, 2, 0.08),
    materials.body,
    'grand:pedalBox',
  );
  pedalBox.position.set(0, d.pedalBoxY, d.lyreZ);

  // 23-25. Three live-animated brass pedals (unaCorda, sostenuto, damper).
  const pedalGeo = track(createPedalBladeGeometry());
  const makePedal = (name, x) => {
    const pivot = new THREE.Group();
    pivot.name = `grand:pedal:${name}`;
    pivot.position.set(x, d.pedalBoxY - 0.08, d.lyreZ + 0.45);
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

  return { group, geometries, pedals };
}
