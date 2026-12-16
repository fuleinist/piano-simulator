// Studio Upright Piano 3D body builder (Yamaha U1-class proportions).
// Procedural geometry only (no external assets, no custom GLSL shaders).
// Builds a full-height studio upright piano silhouette with lower and upper
// vertical framed cabinets, subtle recessed front and side panels, crisp
// molding rails and stiles, open fallboard panel and music desk ledge behind
// the keys, sculpted S-curved side cheek arms, beveled overhanging top lid
// with brass hinges, tapered square-chamfered front console legs resting on
// horizontal side toe-block runners with brass casters, and a centered
// recessed 3-pedal brass escutcheon.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { PIANO_DIMS } from '../pianopolicy.js';
import { createLoftedColumnGeometry, createPedalBladeGeometry } from './grand.js';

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
 * Build the Studio Upright Piano body group, returning `{ group, geometries, pedals }`.
 * `pedals` exposes `{ unaCorda, sostenuto, damper }` pivot groups for live animation.
 */
export function buildUprightBody(materials) {
  const d = PIANO_DIMS.upright;
  const floorY = PIANO_DIMS.floorY;
  const group = new THREE.Group();
  group.name = 'piano:upright';
  const geometries = [];
  const dummy = new THREE.Object3D();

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
  const upperH = d.cabinetTopY - upperBottomY;
  const upperMidY = upperBottomY + upperH / 2;

  const lowerPanelMidY = -16.2;
  const upperPanelMidY = 14.0;

  // 1. Lower vertical acoustic cabinet carcase.
  const cabinet = addMesh(
    new RoundedBoxGeometry(cabW, lowerH, lowerDepth, 2, 0.16),
    materials.body,
    'upright:cabinet',
  );
  cabinet.position.set(0, lowerMidY, lowerMidZ);

  // 2. Tall upper vertical cabinet carcase rising behind the keys and fallboard.
  const upperCabinet = addMesh(
    new RoundedBoxGeometry(cabW, upperH, upperDepth, 2, 0.16),
    materials.body,
    'upright:upperCabinet',
  );
  upperCabinet.position.set(0, upperMidY, upperMidZ);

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

  // 6. Recessed framed upper front panels (3 matching inset panels above fallboard).
  const upperPanelGeo = track(new RoundedBoxGeometry(17.2, 9.2, 0.24, 1, 0.05));
  const upperFrontPanels = new THREE.InstancedMesh(upperPanelGeo, materials.darkWood, 3);
  upperFrontPanels.name = 'upright:upperFrontPanels';
  upperFrontPanels.receiveShadow = true;
  for (let i = 0; i < 3; i++) {
    dummy.position.set((i - 1) * 19.2, upperPanelMidY, d.upperFrontZ + 0.02);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    upperFrontPanels.setMatrixAt(i, dummy.matrix);
  }
  upperFrontPanels.instanceMatrix.needsUpdate = true;
  group.add(upperFrontPanels);

  // 7. Raised front molding rails, stiles & upper cornice framing both boards (instanced).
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
    // Upper board horizontal rails
    [0, 19.1, d.upperFrontZ + 0.16, cabW - 2.2, 1.10, 0.36],
    [0, 8.9, d.upperFrontZ + 0.16, cabW - 2.2, 1.10, 0.36],
    // Upper board vertical stiles aligned with lower stiles
    [-28.8, upperPanelMidY, d.upperFrontZ + 0.16, 1.95, 11.3, 0.36],
    [-9.6, upperPanelMidY, d.upperFrontZ + 0.16, 1.85, 11.3, 0.36],
    [9.6, upperPanelMidY, d.upperFrontZ + 0.16, 1.85, 11.3, 0.36],
    [28.8, upperPanelMidY, d.upperFrontZ + 0.16, 1.95, 11.3, 0.36],
    // Upper cornice frieze molding directly under the top lid overhang
    [0, d.cabinetTopY - 0.32, d.upperFrontZ + 0.22, cabW + 0.4, 0.65, 0.46],
    // Horizontal lock-rail divider above the fallboard/music-desk zone
    [0, 8.15, d.upperFrontZ + 0.32, cabW - 1.2, 0.60, 0.62],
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
    [-cheekX, 4.8, d.upperFrontZ + 0.85, PIANO_DIMS.cheekW, 8.2, 1.8],
    [cheekX, 4.8, d.upperFrontZ + 0.85, PIANO_DIMS.cheekW, 8.2, 1.8],
    // Open upright fallboard / key-cover board behind nameboard (strictly behind KEY_BACK_Z)
    [0, 4.35, d.upperFrontZ + 0.65, PIANO_DIMS.boardW + 6.6, 7.1, 1.35],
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

  // 12. Studio upright music desk ledge mounted on the open fallboard / upper front (behind KEY_BACK_Z).
  const deskBackZ = d.upperFrontZ + 1.25;
  const deskDepth = d.musicDeskFrontZ - deskBackZ;
  const musicDesk = addMesh(
    createMusicDeskGeometry(d.musicDeskW, deskDepth),
    materials.body,
    'upright:musicDesk',
  );
  musicDesk.position.set(0, d.musicDeskY, deskBackZ);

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

  // 19-21. Three live-animated brass pedals (unaCorda, sostenuto, damper).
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

  return { group, geometries, pedals };
}
