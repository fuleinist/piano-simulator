// Upright Piano 3D body builder.
// Procedural geometry only (no external assets, no custom GLSL shaders).
// Builds a full studio upright piano silhouette with lower and upper vertical
// paneled cabinets, matching recessed front and side inset panels, raised
// molding rails and stiles, a narrow music desk and folded fallboard bolster
// strip behind the keys, contoured cheek arms, a beveled overhanging top lid
// with brass lid hinges, sculpted console legs with toe blocks and brass
// casters, and a recessed 3-pedal brass kickplate.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { PIANO_DIMS } from '../pianopolicy.js';
import { createPedalBladeGeometry } from './grand.js';

/**
 * Narrow L-profile music desk shelf with a raised front retainer lip.
 * Extruded along X so bevels stay uniform; stays strictly behind KEY_BACK_Z.
 */
function createMusicDeskGeometry(width, depth) {
  const bevel = 0.02;
  const shelfT = 0.16;
  const lipH = 0.16;
  const lipT = 0.12;
  const d = Math.max(0.3, depth - bevel * 2);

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
 * Build the Upright Piano body group, returning `{ group, geometries, pedals }`.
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

  const cabW = d.cabinetHalfW * 2;
  const lowerDepth = d.cabinetFrontZ - d.cabinetBackZ;
  const lowerMidZ = (d.cabinetFrontZ + d.cabinetBackZ) / 2;
  const lowerH = d.lowerTopY - (floorY + 0.72);
  const lowerMidY = floorY + 0.72 + lowerH / 2;

  const upperDepth = d.upperFrontZ - d.cabinetBackZ;
  const upperMidZ = (d.upperFrontZ + d.cabinetBackZ) / 2;
  const upperBottomY = d.lowerTopY - 0.06;
  const upperH = d.cabinetTopY - upperBottomY;
  const upperMidY = upperBottomY + upperH / 2;
  const upperPanelMidY = 3.12;

  // 1. Lower vertical acoustic cabinet carcase.
  const cabinet = addMesh(
    new RoundedBoxGeometry(cabW, lowerH, lowerDepth, 2, 0.08),
    materials.body,
    'upright:cabinet',
  );
  cabinet.position.set(0, lowerMidY, lowerMidZ);

  // 2. Tall upper vertical cabinet carcase rising above the keyboard and nameboard.
  const upperCabinet = addMesh(
    new RoundedBoxGeometry(cabW, upperH, upperDepth, 2, 0.08),
    materials.body,
    'upright:upperCabinet',
  );
  upperCabinet.position.set(0, upperMidY, upperMidZ);

  // 3. Lower base plinth resting on the casters above floorY.
  const plinthH = 0.62;
  const plinth = addMesh(
    new RoundedBoxGeometry(cabW + 0.36, plinthH, lowerDepth + 0.24, 2, 0.05),
    materials.body,
    'upright:plinth',
  );
  plinth.position.set(0, floorY + 0.30 + plinthH / 2, lowerMidZ);

  // 4. Beveled top lid with overhang capping the upper cabinet.
  const lidH = d.lidTopY - d.cabinetTopY;
  const lid = addMesh(
    new RoundedBoxGeometry(cabW + d.lidOverhang * 2, lidH, upperDepth + d.lidOverhang * 2, 2, 0.06),
    materials.body,
    'upright:topLid',
  );
  lid.position.set(0, d.lidTopY - lidH / 2, upperMidZ);

  // 5. Recessed architectural lower front panels (3 inset panels on lower board).
  const panelGeo = track(new RoundedBoxGeometry(14.8, 3.85, 0.16, 1, 0.03));
  const frontPanels = new THREE.InstancedMesh(panelGeo, materials.darkWood, 3);
  frontPanels.name = 'upright:frontPanels';
  frontPanels.receiveShadow = true;
  for (let i = 0; i < 3; i++) {
    dummy.position.set((i - 1) * 16.8, -4.35, d.cabinetFrontZ + 0.01);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    frontPanels.setMatrixAt(i, dummy.matrix);
  }
  frontPanels.instanceMatrix.needsUpdate = true;
  group.add(frontPanels);

  // 6. Recessed architectural upper front panels (3 matching inset panels on upper board).
  const upperPanelGeo = track(new RoundedBoxGeometry(14.8, 3.10, 0.16, 1, 0.03));
  const upperFrontPanels = new THREE.InstancedMesh(upperPanelGeo, materials.darkWood, 3);
  upperFrontPanels.name = 'upright:upperFrontPanels';
  upperFrontPanels.receiveShadow = true;
  for (let i = 0; i < 3; i++) {
    dummy.position.set((i - 1) * 16.8, upperPanelMidY, d.upperFrontZ + 0.01);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    upperFrontPanels.setMatrixAt(i, dummy.matrix);
  }
  upperFrontPanels.instanceMatrix.needsUpdate = true;
  group.add(upperFrontPanels);

  // 7. Raised front molding rails, stiles & upper cornice framing both boards (instanced).
  const trimGeo = track(new RoundedBoxGeometry(1, 1, 1, 1, 0.03));
  const trimSpecs = [
    // Lower board horizontal rails
    [0, -2.18, d.cabinetFrontZ + 0.10, cabW - 1.4, 0.42, 0.24],
    [0, -6.52, d.cabinetFrontZ + 0.10, cabW - 1.4, 0.42, 0.24],
    // Lower board vertical stiles
    [-25.2, -4.35, d.cabinetFrontZ + 0.10, 1.15, 4.76, 0.24],
    [-8.4, -4.35, d.cabinetFrontZ + 0.10, 1.15, 4.76, 0.24],
    [8.4, -4.35, d.cabinetFrontZ + 0.10, 1.15, 4.76, 0.24],
    [25.2, -4.35, d.cabinetFrontZ + 0.10, 1.15, 4.76, 0.24],
    // Upper board horizontal rails
    [0, 4.86, d.upperFrontZ + 0.10, cabW - 1.4, 0.40, 0.24],
    [0, 1.38, d.upperFrontZ + 0.10, cabW - 1.4, 0.40, 0.24],
    // Upper board vertical stiles matching lower stiles
    [-25.2, upperPanelMidY, d.upperFrontZ + 0.10, 1.15, 3.88, 0.24],
    [-8.4, upperPanelMidY, d.upperFrontZ + 0.10, 1.15, 3.88, 0.24],
    [8.4, upperPanelMidY, d.upperFrontZ + 0.10, 1.15, 3.88, 0.24],
    [25.2, upperPanelMidY, d.upperFrontZ + 0.10, 1.15, 3.88, 0.24],
    // Upper cornice frieze molding directly under the top lid overhang
    [0, d.cabinetTopY - 0.14, d.upperFrontZ + 0.11, cabW + 0.14, 0.28, 0.26],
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
  const sidePanelGeo = track(new RoundedBoxGeometry(0.16, 6.2, lowerDepth - 1.6, 1, 0.04));
  const sidePanels = new THREE.InstancedMesh(sidePanelGeo, materials.darkWood, 2);
  sidePanels.name = 'upright:sidePanels';
  sidePanels.receiveShadow = true;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -d.cabinetHalfW - 0.01 : d.cabinetHalfW + 0.01, -3.9, lowerMidZ);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    sidePanels.setMatrixAt(i, dummy.matrix);
  }
  sidePanels.instanceMatrix.needsUpdate = true;
  group.add(sidePanels);

  // 9. Recessed upper side panel accents continuing the end walls upward (instanced pair).
  const upperSideGeo = track(new RoundedBoxGeometry(0.16, 3.8, upperDepth - 1.5, 1, 0.04));
  const upperSidePanels = new THREE.InstancedMesh(upperSideGeo, materials.darkWood, 2);
  upperSidePanels.name = 'upright:upperSidePanels';
  upperSidePanels.receiveShadow = true;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -d.cabinetHalfW - 0.01 : d.cabinetHalfW + 0.01, upperPanelMidY, upperMidZ);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    upperSidePanels.setMatrixAt(i, dummy.matrix);
  }
  upperSidePanels.instanceMatrix.needsUpdate = true;
  group.add(upperSidePanels);

  // 10. Contoured cheek arms extending forward from the cabinet beside the keys (instanced pair).
  const cheekGeo = track(new RoundedBoxGeometry(PIANO_DIMS.cheekW, 2.40, 7.95, 2, 0.10));
  const cheeks = new THREE.InstancedMesh(cheekGeo, materials.body, 2);
  cheeks.name = 'upright:cheeks';
  cheeks.castShadow = true;
  cheeks.receiveShadow = true;
  const cheekX = PIANO_DIMS.caseHalfW - PIANO_DIMS.cheekW / 2;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -cheekX : cheekX, -0.50, -0.35);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    cheeks.setMatrixAt(i, dummy.matrix);
  }
  cheeks.instanceMatrix.needsUpdate = true;
  group.add(cheeks);

  // 11. Cheek/arm shoulder bolsters & narrow folded-fallboard strip where upper case meets keys.
  const bolsterGeo = track(new RoundedBoxGeometry(1, 1, 1, 1, 0.04));
  const cheekStripSpecs = [
    // Left & right cheek-to-upper-case shoulder strips
    [-cheekX, 0.90, d.upperFrontZ + 0.42, PIANO_DIMS.cheekW, 0.56, 0.90],
    [cheekX, 0.90, d.upperFrontZ + 0.42, PIANO_DIMS.cheekW, 0.56, 0.90],
    // Narrow folded fallboard bolster rail above the nameboard (behind KEY_BACK_Z)
    [0, 0.78, d.upperFrontZ + 0.24, PIANO_DIMS.boardW + 0.36, 0.34, 0.48],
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

  // 12. Narrow music desk ledge mounted on the upper front board (stays behind KEY_BACK_Z).
  const deskDepth = d.musicDeskFrontZ - d.upperFrontZ;
  const musicDesk = addMesh(
    createMusicDeskGeometry(d.musicDeskW, deskDepth),
    materials.body,
    'upright:musicDesk',
  );
  musicDesk.position.set(0, d.musicDeskY, d.upperFrontZ);

  // 13. Front console legs / sculpted trusses descending from the keybed (instanced pair).
  const legH = (-PIANO_DIMS.keybedBottomY) ? (PIANO_DIMS.keybedBottomY - (floorY + 0.92)) : 5.86;
  const consoleLegGeo = track(new RoundedBoxGeometry(1.18, legH, 1.12, 2, 0.10));
  const consoleLegs = new THREE.InstancedMesh(consoleLegGeo, materials.body, 2);
  consoleLegs.name = 'upright:consoleLegs';
  consoleLegs.castShadow = true;
  consoleLegs.receiveShadow = true;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(
      i === 0 ? -d.consoleLegX : d.consoleLegX,
      floorY + 0.92 + legH / 2,
      d.consoleLegZ,
    );
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    consoleLegs.setMatrixAt(i, dummy.matrix);
  }
  consoleLegs.instanceMatrix.needsUpdate = true;
  group.add(consoleLegs);

  // 14. Horizontal toe-blocks tying the front console legs into the cabinet plinth (instanced pair).
  const toeLen = d.toeBlockFrontZ - d.cabinetFrontZ + 0.3;
  const toeMidZ = (d.toeBlockFrontZ + d.cabinetFrontZ) / 2;
  const toeGeo = track(new RoundedBoxGeometry(1.52, 0.72, toeLen, 2, 0.08));
  const toeBlocks = new THREE.InstancedMesh(toeGeo, materials.body, 2);
  toeBlocks.name = 'upright:toeBlocks';
  toeBlocks.castShadow = true;
  toeBlocks.receiveShadow = true;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -d.consoleLegX : d.consoleLegX, floorY + 0.66, toeMidZ);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    toeBlocks.setMatrixAt(i, dummy.matrix);
  }
  toeBlocks.instanceMatrix.needsUpdate = true;
  group.add(toeBlocks);

  // 15. Four brass casters resting cleanly at floorY under toe blocks and rear plinth corners.
  const casterGeo = track(new THREE.CylinderGeometry(0.18, 0.18, 0.34, 10));
  casterGeo.rotateZ(Math.PI / 2);
  const casters = new THREE.InstancedMesh(casterGeo, materials.brass, 4);
  casters.name = 'upright:casters';
  casters.castShadow = true;
  const casterCoords = [
    [-d.consoleLegX, d.toeBlockFrontZ - 0.5],
    [d.consoleLegX, d.toeBlockFrontZ - 0.5],
    [-d.consoleLegX, d.cabinetBackZ + 0.9],
    [d.consoleLegX, d.cabinetBackZ + 0.9],
  ];
  for (let i = 0; i < casterCoords.length; i++) {
    dummy.position.set(casterCoords[i][0], floorY + 0.18, casterCoords[i][1]);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    casters.setMatrixAt(i, dummy.matrix);
  }
  casters.instanceMatrix.needsUpdate = true;
  group.add(casters);

  // 16. Brass top-lid hinges: 3 along the rear spine + 2 top fold-leaf hinges (instanced).
  const hingeGeo = track(new THREE.CylinderGeometry(0.065, 0.065, 1.35, 8));
  hingeGeo.rotateZ(Math.PI / 2);
  const hingeCoords = [
    [-18.5, d.lidTopY - 0.12, d.cabinetBackZ - d.lidOverhang + 0.02],
    [0, d.lidTopY - 0.12, d.cabinetBackZ - d.lidOverhang + 0.02],
    [18.5, d.lidTopY - 0.12, d.cabinetBackZ - d.lidOverhang + 0.02],
    [-14.5, d.lidTopY + 0.015, upperMidZ + 0.35],
    [14.5, d.lidTopY + 0.015, upperMidZ + 0.35],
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

  // 17. Recessed dark pedal alcove in the lower kickplate.
  const alcove = addMesh(
    new THREE.BoxGeometry(6.4, 1.24, 0.24),
    materials.keybedDark,
    'upright:pedalAlcove',
    { cast: false, receive: true },
  );
  alcove.position.set(0, d.pedalY, d.cabinetFrontZ + 0.04);

  // 18. Brushed brass escutcheon trim framing the recessed pedals.
  const escutcheon = addMesh(
    new RoundedBoxGeometry(7.0, 1.48, 0.10, 1, 0.02),
    materials.brass,
    'upright:pedalEscutcheon',
    { cast: false, receive: true },
  );
  escutcheon.position.set(0, d.pedalY, d.cabinetFrontZ + 0.01);

  // 19-21. Three live-animated recessed brass pedals (unaCorda, sostenuto, damper).
  const pedalGeo = track(createPedalBladeGeometry());
  const makePedal = (name, x) => {
    const pivot = new THREE.Group();
    pivot.name = `upright:pedal:${name}`;
    pivot.position.set(x, d.pedalY - 0.06, d.pedalZ);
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
