// Upright Piano 3D body builder.
// Procedural geometry only (no external assets, no custom GLSL shaders).
// Builds a compact acoustic console upright silhouette with vertical cabinet,
// recessed front and side architectural panels, beveled top lid overhang,
// brass lid hinges, sculpted console legs with toe blocks and brass casters,
// and a recessed 3-pedal brass kickplate—while staying strictly below
// PIANO_DIMS.barClearanceY across the -Z falling-bar highway in all 5 presets.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { PIANO_DIMS } from '../pianopolicy.js';
import { createPedalBladeGeometry } from './grand.js';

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
  const cabDepth = d.cabinetFrontZ - d.cabinetBackZ;
  const cabMidZ = (d.cabinetFrontZ + d.cabinetBackZ) / 2;
  const cabH = d.cabinetTopY - (floorY + 0.72);
  const cabMidY = floorY + 0.72 + cabH / 2;

  // 1. Main vertical acoustic cabinet carcase.
  const cabinet = addMesh(
    new RoundedBoxGeometry(cabW, cabH, cabDepth, 2, 0.08),
    materials.body,
    'upright:cabinet',
  );
  cabinet.position.set(0, cabMidY, cabMidZ);

  // 2. Lower base plinth resting on the casters above floorY.
  const plinthH = 0.62;
  const plinth = addMesh(
    new RoundedBoxGeometry(cabW + 0.36, plinthH, cabDepth + 0.24, 2, 0.05),
    materials.body,
    'upright:plinth',
  );
  plinth.position.set(0, floorY + 0.30 + plinthH / 2, cabMidZ);

  // 3. Beveled top lid overhang (top strictly <= 0.75 < barClearanceY = 0.82).
  const lidH = 0.20;
  const lid = addMesh(
    new RoundedBoxGeometry(cabW + d.lidOverhang * 2, lidH, cabDepth + d.lidOverhang * 2, 2, 0.05),
    materials.body,
    'upright:topLid',
  );
  lid.position.set(0, d.lidTopY - lidH / 2, cabMidZ);

  // 4. Recessed architectural front panels (3 recessed inset panels on lower board).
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

  // 5. Raised front molding rails & stiles framing the 3 lower panels (instanced).
  const trimGeo = track(new RoundedBoxGeometry(1, 1, 1, 1, 0.03));
  const frontTrims = new THREE.InstancedMesh(trimGeo, materials.body, 6);
  frontTrims.name = 'upright:frontMoldings';
  frontTrims.castShadow = true;
  frontTrims.receiveShadow = true;
  const trimSpecs = [
    // Top & bottom horizontal molding rails
    [0, -2.18, d.cabinetFrontZ + 0.10, cabW - 1.4, 0.42, 0.24],
    [0, -6.52, d.cabinetFrontZ + 0.10, cabW - 1.4, 0.42, 0.24],
    // Four vertical stiles dividing the 3 panels
    [-25.2, -4.35, d.cabinetFrontZ + 0.10, 1.15, 4.76, 0.24],
    [-8.4, -4.35, d.cabinetFrontZ + 0.10, 1.15, 4.76, 0.24],
    [8.4, -4.35, d.cabinetFrontZ + 0.10, 1.15, 4.76, 0.24],
    [25.2, -4.35, d.cabinetFrontZ + 0.10, 1.15, 4.76, 0.24],
  ];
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

  // 6. Recessed vertical side panel accents on both end walls (instanced pair).
  const sidePanelGeo = track(new RoundedBoxGeometry(0.16, 6.2, cabDepth - 1.6, 1, 0.04));
  const sidePanels = new THREE.InstancedMesh(sidePanelGeo, materials.darkWood, 2);
  sidePanels.name = 'upright:sidePanels';
  sidePanels.receiveShadow = true;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -d.cabinetHalfW - 0.01 : d.cabinetHalfW + 0.01, -3.9, cabMidZ);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    sidePanels.setMatrixAt(i, dummy.matrix);
  }
  sidePanels.instanceMatrix.needsUpdate = true;
  group.add(sidePanels);

  // 7. Contoured cheek arms extending forward from the cabinet beside the keys (instanced pair).
  const cheekGeo = track(new RoundedBoxGeometry(PIANO_DIMS.cheekW, 2.40, 7.35, 2, 0.10));
  const cheeks = new THREE.InstancedMesh(cheekGeo, materials.body, 2);
  cheeks.name = 'upright:cheeks';
  cheeks.castShadow = true;
  cheeks.receiveShadow = true;
  const cheekX = PIANO_DIMS.caseHalfW - PIANO_DIMS.cheekW / 2;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -cheekX : cheekX, -0.50, -0.05);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    cheeks.setMatrixAt(i, dummy.matrix);
  }
  cheeks.instanceMatrix.needsUpdate = true;
  group.add(cheeks);

  // 8. Front console legs / sculpted trusses descending from the keybed (instanced pair).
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

  // 9. Horizontal toe-blocks tying the front console legs into the cabinet plinth (instanced pair).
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

  // 10. Four brass casters resting cleanly at floorY under toe blocks and rear plinth corners.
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

  // 11. Three brass top-lid hinges along the rear spine (instanced).
  const hingeGeo = track(new THREE.CylinderGeometry(0.065, 0.065, 1.35, 8));
  hingeGeo.rotateZ(Math.PI / 2);
  const lidHinges = new THREE.InstancedMesh(hingeGeo, materials.brass, 3);
  lidHinges.name = 'upright:lidHinges';
  for (let i = 0; i < 3; i++) {
    dummy.position.set((i - 1) * 18.5, d.lidTopY - 0.10, d.cabinetBackZ - d.lidOverhang + 0.02);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    lidHinges.setMatrixAt(i, dummy.matrix);
  }
  lidHinges.instanceMatrix.needsUpdate = true;
  group.add(lidHinges);

  // 12. Recessed dark pedal alcove in the lower kickplate.
  const alcove = addMesh(
    new THREE.BoxGeometry(6.4, 1.24, 0.24),
    materials.keybedDark,
    'upright:pedalAlcove',
    { cast: false, receive: true },
  );
  alcove.position.set(0, d.pedalY, d.cabinetFrontZ + 0.04);

  // 13. Brushed brass escutcheon trim framing the recessed pedals.
  const escutcheon = addMesh(
    new RoundedBoxGeometry(7.0, 1.48, 0.10, 1, 0.02),
    materials.brass,
    'upright:pedalEscutcheon',
    { cast: false, receive: true },
  );
  escutcheon.position.set(0, d.pedalY, d.cabinetFrontZ + 0.01);

  // 14-16. Three live-animated recessed brass pedals (unaCorda, sostenuto, damper).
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
