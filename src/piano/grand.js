// Concert Grand piano 3D body builder (Yamaha C3X-class proportions).
// Procedural geometry only (no external assets, no custom GLSL shaders).
// Includes the S-curved bentwood rim with lower molding, curved open fallboard,
// sculpted S-curved cheek arms, exposed Sitka spruce soundboard, cast-iron harp,
// overstrung strings, tuning pins, animated sculpted hammers, hinged open
// S-curved top lid with folded front flap and treble prop stick, three tapered
// square-chamfered legs with curved capitals & brass casters, and a 3-pedal lyre.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { MIDI_MIN, MIDI_MAX, keyX } from '../layout.js';
import { PIANO_DIMS } from '../pianopolicy.js';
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
 * Loft a chamfered-square column along Y from `rings = [{ y, w, d, c }]`,
 * where `w`/`d` are full X/Z widths and `c` is the corner chamfer fraction.
 */
export function createLoftedColumnGeometry(rings) {
  const ringPts = (r) => {
    const hx = r.w / 2;
    const hz = (r.d ?? r.w) / 2;
    const cx = Math.min(hx * 0.45, hx * (r.c ?? 0.16));
    const cz = Math.min(hz * 0.45, hz * (r.c ?? 0.16));
    // 8 vertices CCW when viewed from +Y (so side quads face outward).
    return [
      [-hx + cx, r.y, hz],
      [hx - cx, r.y, hz],
      [hx, r.y, hz - cz],
      [hx, r.y, -hz + cz],
      [hx - cx, r.y, -hz],
      [-hx + cx, r.y, -hz],
      [-hx, r.y, -hz + cz],
      [-hx, r.y, hz - cz],
    ];
  };

  const pos = [];
  const pushTri = (a, b, c) => pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  const pushQuad = (a, b, c, d) => { pushTri(a, b, c); pushTri(a, c, d); };

  const loop = rings.map(ringPts);
  for (let i = 0; i < loop.length - 1; i++) {
    const lo = loop[i];
    const hi = loop[i + 1];
    for (let j = 0; j < 8; j++) {
      const k = (j + 1) % 8;
      pushQuad(lo[j], lo[k], hi[k], hi[j]);
    }
  }
  // Top cap (+Y) and bottom cap (-Y).
  const top = loop[loop.length - 1];
  const topC = [0, rings[rings.length - 1].y, 0];
  for (let j = 0; j < 8; j++) pushTri(topC, top[j], top[(j + 1) % 8]);
  const bot = loop[0];
  const botC = [0, rings[0].y, 0];
  for (let j = 0; j < 8; j++) pushTri(botC, bot[(j + 1) % 8], bot[j]);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  return geo;
}

/**
 * 2D shape of the Concert Grand S-curved rim in shape coordinates `(x, -z)`.
 * After `rotation.x = -Math.PI / 2`, shape `+y` maps to world `-Z` and
 * extrusion `+z` maps to world `+Y`.
 */
function grandRimShape(inset = 0, frontWorldZ = null) {
  const d = PIANO_DIMS.grand;
  const L = d.rimLeftX + inset;
  const R = d.rimRightX - inset;
  const front = -(frontWorldZ !== null ? frontWorldZ : d.rimFrontZ) + inset;
  const tail = -d.rimTailZ - inset; // +75.0 - inset
  const treble = -d.rimTrebleZ - inset * 0.65; // +25.0 - inset * 0.65

  const s = new THREE.Shape();
  s.moveTo(L, front);
  s.lineTo(L, 61.0 - inset * 0.55);
  s.bezierCurveTo(L, tail - 3.0, -24.5 + inset * 0.5, tail, -14.5, tail);
  s.bezierCurveTo(
    -1.0 - inset * 0.5, tail,
    4.5 - inset * 0.6, 66.0 - inset * 0.6,
    10.5 - inset * 0.6, 52.0 - inset * 0.45,
  );
  s.bezierCurveTo(
    16.0 - inset * 0.6, 39.0 - inset * 0.5,
    R, 37.5 - inset * 0.55,
    R, treble,
  );
  s.lineTo(R, front);
  s.closePath();
  return s;
}

/**
 * Opposite-winding (CCW) hole path matching `grandRimShape(inset)` so
 * `ExtrudeGeometry` generates inward-facing interior vertical walls instead
 * of backface-culling them when viewed from inside the piano cavity.
 */
function grandRimHole(inset, curveSegments = 28) {
  const pts = grandRimShape(inset).getPoints(curveSegments).reverse();
  return new THREE.Path(pts);
}

/** Sample the world `-Z` depth along the inner bentside/tail curve at world X. */
function makeBentsideSampler(inset) {
  const pts = grandRimShape(inset).getPoints(36);
  // Keep only the rear boundary (shape y > 18) sorted by ascending x.
  const rear = pts.filter((p) => p.y > 18).sort((a, b) => a.x - b.x);
  return (x) => {
    if (x <= rear[0].x) return -rear[0].y;
    if (x >= rear[rear.length - 1].x) return -rear[rear.length - 1].y;
    for (let i = 0; i < rear.length - 1; i++) {
      const a = rear[i];
      const b = rear[i + 1];
      if (x >= a.x && x <= b.x) {
        const t = b.x > a.x ? (x - a.x) / (b.x - a.x) : 0;
        return -THREE.MathUtils.lerp(a.y, b.y, t);
      }
    }
    return -24;
  };
}

/**
 * Curved open fallboard standing behind the keys & nameboard, sweeping upward
 * and gently backward into the rim front like a real concert grand key cover.
 */
function createGrandFallboardGeometry(width, bottomY, topY) {
  const h = topY - bottomY;
  const shape = new THREE.Shape();
  // Profile in (z_local, y_local): z=0 at front bottom edge, extending toward -Z.
  shape.moveTo(0, 0);
  shape.quadraticCurveTo(0.35, h * 0.52, -0.55, h);
  shape.lineTo(-1.35, h);
  shape.quadraticCurveTo(-0.55, h * 0.50, -0.78, 0);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width - 0.12,
    bevelEnabled: true,
    bevelThickness: 0.06,
    bevelSize: 0.06,
    bevelSegments: 2,
    curveSegments: 10,
  });
  geo.rotateY(-Math.PI / 2);
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  geo.translate(-(bb.min.x + bb.max.x) / 2, bottomY - bb.min.y, -bb.max.z);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Sculpted S-curved grand cheek arm flanking the keyboard, rising smoothly from
 * the front keybed height up to the full bentwood rim height.
 */
function createGrandCheekGeometry(cheekW, bottomY, rimTopY, frontZ, backZ) {
  const bevel = 0.09;
  const frontTopY = 2.05;
  const s = new THREE.Shape();
  // Shape coords: x = world z (front + to back -), y = world y.
  s.moveTo(backZ, bottomY);
  s.lineTo(frontZ, bottomY);
  s.lineTo(frontZ, frontTopY - 0.5);
  s.quadraticCurveTo(frontZ, frontTopY, frontZ - 0.55, frontTopY);
  s.lineTo(0.8, frontTopY + 0.12);
  s.bezierCurveTo(-1.4, frontTopY + 0.25, -2.0, rimTopY - 0.15, backZ + 0.4, rimTopY);
  s.lineTo(backZ, rimTopY);
  s.closePath();

  const geo = new THREE.ExtrudeGeometry(s, {
    depth: cheekW - bevel * 2,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 12,
  });
  // Map shape (z, y, x) -> Three.js (x, y, z): rotateY(-PI/2) maps +x -> +z, +z -> -x.
  geo.rotateY(-Math.PI / 2);
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  geo.translate(-(bb.min.x + bb.max.x) / 2, 0, 0);
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  return geo;
}

/** Realistic brass double-wheel caster + fork assembly; bottom rests at y = 0. */
function createGrandCasterGeometry(wheelR = 1.0, topY = 2.4) {
  const wheelL = new THREE.CylinderGeometry(wheelR, wheelR, 0.42, 12);
  wheelL.rotateZ(Math.PI / 2);
  wheelL.translate(-0.46, wheelR, -0.35);

  const wheelRGeo = new THREE.CylinderGeometry(wheelR, wheelR, 0.42, 12);
  wheelRGeo.rotateZ(Math.PI / 2);
  wheelRGeo.translate(0.46, wheelR, -0.35);

  const axle = new THREE.CylinderGeometry(0.24, 0.24, 1.55, 8);
  axle.rotateZ(Math.PI / 2);
  axle.translate(0, wheelR, -0.35);

  const fork = new THREE.CylinderGeometry(0.65, 0.85, topY - wheelR * 0.9, 8);
  fork.translate(0, wheelR * 0.9 + (topY - wheelR * 0.9) / 2, -0.12);

  return mergeParts([wheelL, wheelRGeo, axle, fork]);
}

/**
 * Shared sculpted brass pedal blade geometry extending along +Z from pivot at Z = 0.
 * Real-scale dimensions: ~4.2 u (99 mm) long, ~1.05 u (25 mm) wide spoon pad.
 */
export function createPedalBladeGeometry() {
  const shape = new THREE.Shape();
  shape.moveTo(0, -0.16);
  shape.lineTo(2.95, -0.14);
  shape.quadraticCurveTo(3.85, -0.05, 4.18, 0.14);
  shape.quadraticCurveTo(4.28, 0.30, 3.92, 0.34);
  shape.lineTo(2.85, 0.16);
  shape.lineTo(0, 0.18);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.92,
    bevelEnabled: true,
    bevelThickness: 0.07,
    bevelSize: 0.06,
    bevelSegments: 1,
    curveSegments: 10,
  });
  geo.rotateY(-Math.PI / 2);
  geo.computeBoundingBox();
  const cx = (geo.boundingBox.min.x + geo.boundingBox.max.x) / 2;
  geo.translate(-cx, 0, -geo.boundingBox.min.z);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Build the Concert Grand body group, returning `{ group, geometries, pedals, hammers }`.
 * `pedals` exposes `{ unaCorda, sostenuto, damper }` pivot groups for live animation.
 * `hammers` exposes the instanced 88-hammer bank for live escapement animation.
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

  const bentsideZAtX = makeBentsideSampler(d.rimWallThickness + 2.5);

  // 1. Beveled S-curved bentwood outer rim with stepped lower molding band (merged: 1 draw call).
  const rimBevel = 0.12;
  const rimDepth = d.rimTopY - d.rimBottomY - rimBevel * 2;
  const outerRim = grandRimShape(0);
  outerRim.holes.push(grandRimHole(d.rimWallThickness, 28));
  const rimMainGeo = new THREE.ExtrudeGeometry(outerRim, {
    depth: rimDepth,
    bevelEnabled: true,
    bevelThickness: rimBevel,
    bevelSize: 0.10,
    bevelSegments: 2,
    curveSegments: 28,
  });
  rimMainGeo.rotateX(-Math.PI / 2);
  rimMainGeo.translate(0, d.rimBottomY + rimBevel, 0);

  const lowerMoldingShape = grandRimShape(-0.20);
  lowerMoldingShape.holes.push(grandRimHole(d.rimWallThickness, 28));
  const rimMoldingGeo = new THREE.ExtrudeGeometry(lowerMoldingShape, {
    depth: 1.45,
    bevelEnabled: true,
    bevelThickness: 0.08,
    bevelSize: 0.08,
    bevelSegments: 1,
    curveSegments: 28,
  });
  rimMoldingGeo.rotateX(-Math.PI / 2);
  rimMoldingGeo.translate(0, d.rimBottomY + 0.08, 0);

  addMesh(mergeParts([rimMainGeo, rimMoldingGeo]), materials.body, 'grand:outerRim');

  // 1b. Open S-curved top lid hinged along the bass spine (x = lidHingeX) with
  // folded-back front lid flap resting cleanly on top (matching reference grand).
  const lidPivot = new THREE.Group();
  lidPivot.name = 'grand:lidPivot';
  lidPivot.position.set(d.lidHingeX, d.lidHingeY, 0);
  lidPivot.rotation.z = d.lidOpenAngle;
  group.add(lidPivot);

  const lidBevel = 0.08;
  const lidDepth = Math.max(0.1, d.lidThickness - lidBevel * 2);
  const lidMainGeo = new THREE.ExtrudeGeometry(grandRimShape(-d.lidOverhang, d.lidFrontZ), {
    depth: lidDepth,
    bevelEnabled: true,
    bevelThickness: lidBevel,
    bevelSize: 0.08,
    bevelSegments: 2,
    curveSegments: 28,
  });
  lidMainGeo.rotateX(-Math.PI / 2);
  lidMainGeo.translate(-d.lidHingeX, lidBevel, 0);

  // Articulated front lid flap folded back neatly on top of the raised main lid.
  const flapSpanW = (d.rimRightX - d.rimLeftX) + d.lidOverhang * 2 - 0.12;
  const flapDepthZ = 8.4;
  const flapH = 0.96;
  const flapGeo = new RoundedBoxGeometry(flapSpanW, flapH, flapDepthZ, 2, 0.08);
  flapGeo.translate(
    (d.rimRightX - d.rimLeftX) / 2,
    d.lidThickness + flapH / 2 - 0.04,
    d.lidFrontZ - flapDepthZ / 2 - 0.25,
  );

  const lidGeo = track(mergeParts([lidMainGeo, flapGeo]));
  lidGeo.scale(d.lidSpanScale, 1, 1);
  lidGeo.computeVertexNormals();
  const lidMesh = new THREE.Mesh(lidGeo, materials.body);
  lidMesh.name = 'grand:lid';
  lidMesh.castShadow = true;
  lidMesh.receiveShadow = true;
  lidPivot.add(lidMesh);

  // 1c. Visible dark-wood inner underside panel framed by the lacquered lid edge.
  const undersideGeo = track(new THREE.ExtrudeGeometry(grandRimShape(0.85, d.lidFrontZ - 0.65), {
    depth: 0.08,
    bevelEnabled: false,
    curveSegments: 24,
  }));
  undersideGeo.rotateX(-Math.PI / 2);
  undersideGeo.translate(-d.lidHingeX, -0.04, 0);
  undersideGeo.scale(d.lidSpanScale, 1, 1);
  undersideGeo.computeVertexNormals();
  const lidUnderside = new THREE.Mesh(undersideGeo, materials.darkWood);
  lidUnderside.name = 'grand:lidUnderside';
  lidUnderside.castShadow = false;
  lidUnderside.receiveShadow = true;
  lidPivot.add(lidUnderside);

  // 1d. Tapered prop stick from the treble inner rim ledge to the open lid underside.
  const propLocalX = (d.propLidOrigX - d.lidHingeX) * d.lidSpanScale;
  const propLocalY = -0.02;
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
    new THREE.CylinderGeometry(0.32, 0.48, propLen, 10),
    materials.body,
    'grand:propStick',
  );
  propStick.position.copy(vStart).addScaledVector(vDir, propLen / 2);
  propStick.quaternion.copy(qRot);

  // 1f. Curved open glossy fallboard behind the keys & nameboard (no brand logos).
  const fallboard = addMesh(
    createGrandFallboardGeometry(PIANO_DIMS.boardW + 0.5, PIANO_DIMS.nameboardTopY - 0.08, d.fallboardTopY),
    materials.body,
    'grand:fallboard',
  );
  fallboard.position.set(0, 0, PIANO_DIMS.keyBackZ - 1.05);

  // 2. Stepped inner rim ledge and solid belly floor closing the underside (merged: 1 draw call).
  const innerRim = grandRimShape(d.rimWallThickness - 0.06);
  innerRim.holes.push(grandRimHole(d.rimWallThickness + 1.45, 24));
  const innerRimGeo = new THREE.ExtrudeGeometry(innerRim, {
    depth: d.rimTopY - d.soundboardY - 1.1,
    bevelEnabled: false,
    curveSegments: 24,
  });
  innerRimGeo.rotateX(-Math.PI / 2);
  innerRimGeo.translate(0, d.soundboardY, 0);

  const bellyFloorGeo = new THREE.ExtrudeGeometry(grandRimShape(0.35), {
    depth: 1.2,
    bevelEnabled: false,
    curveSegments: 22,
  });
  bellyFloorGeo.rotateX(-Math.PI / 2);
  bellyFloorGeo.translate(0, d.rimBottomY, 0);

  addMesh(mergeParts([innerRimGeo, bellyFloorGeo]), materials.darkWoodInterior, 'grand:innerRim');

  // 4. Recessed Sitka spruce soundboard.
  const sbMesh = addMesh(
    new THREE.ExtrudeGeometry(grandRimShape(d.rimWallThickness + 0.15), { depth: 0.45, bevelEnabled: false, curveSegments: 24 }),
    materials.spruce,
    'grand:soundboard',
    { cast: false, receive: true },
  );
  sbMesh.rotation.x = -Math.PI / 2;
  sbMesh.position.y = d.soundboardY - 0.12;

  // 5. Diagonal spruce soundboard ribs (instanced).
  const ribGeo = track(new THREE.BoxGeometry(0.55, 0.24, 1.0));
  const ribSpecs = [
    [-27.5, -56.0, -18.0, -16.0],
    [-25.5, -66.0, -11.0, -16.0],
    [-19.5, -69.5, -4.0, -16.0],
    [-12.5, -69.5, 3.0, -16.0],
    [-5.0, -64.5, 10.0, -16.0],
    [1.5, -56.5, 16.5, -16.0],
    [7.5, -47.0, 22.0, -16.0],
    [13.5, -36.5, 26.5, -16.0],
  ];
  const ribs = new THREE.InstancedMesh(ribGeo, materials.spruce, ribSpecs.length);
  ribs.name = 'grand:soundboardRibs';
  ribs.receiveShadow = true;
  for (let i = 0; i < ribSpecs.length; i++) {
    const [x0, z0, x1, z1] = ribSpecs[i];
    const len = Math.hypot(x1 - x0, z1 - z0);
    dummy.position.set((x0 + x1) / 2, d.soundboardY + 0.40, (z0 + z1) / 2);
    dummy.rotation.set(0, Math.atan2(x1 - x0, z1 - z0), 0);
    dummy.scale.set(1, 1, len);
    dummy.updateMatrix();
    ribs.setMatrixAt(i, dummy.matrix);
  }
  ribs.instanceMatrix.needsUpdate = true;
  group.add(ribs);

  // 6. Hardwood treble and bass bridges on the soundboard (instanced).
  const bridgeGeo = track(new THREE.BoxGeometry(1.05, 0.68, 1.0));
  const bridgeSegs = [
    [-12.5, -63.0, -3.5, -55.0],
    [-3.5, -55.0, 5.5, -43.5],
    [5.5, -43.5, 14.5, -32.0],
    [14.5, -32.0, 23.0, -24.5],
    [23.0, -24.5, 27.5, -20.0],
    [-23.5, -65.0, -11.5, -51.0], // bass bridge
  ];
  const bridges = new THREE.InstancedMesh(bridgeGeo, materials.darkWood, bridgeSegs.length);
  bridges.name = 'grand:bridges';
  bridges.castShadow = true;
  bridges.receiveShadow = true;
  for (let i = 0; i < bridgeSegs.length; i++) {
    const [x0, z0, x1, z1] = bridgeSegs[i];
    const len = Math.hypot(x1 - x0, z1 - z0);
    dummy.position.set((x0 + x1) / 2, d.soundboardY + 0.65, (z0 + z1) / 2);
    dummy.rotation.set(0, Math.atan2(x1 - x0, z1 - z0), 0);
    dummy.scale.set(1, 1, len);
    dummy.updateMatrix();
    bridges.setMatrixAt(i, dummy.matrix);
  }
  bridges.instanceMatrix.needsUpdate = true;
  group.add(bridges);

  // 7. Gilded cast-iron harp perimeter flange.
  const harpOuter = grandRimShape(d.rimWallThickness + 1.1);
  harpOuter.holes.push(grandRimHole(d.rimWallThickness + 4.4, 24));
  const harpFrame = addMesh(
    new THREE.ExtrudeGeometry(harpOuter, {
      depth: 0.56,
      bevelEnabled: true,
      bevelThickness: 0.06,
      bevelSize: 0.06,
      bevelSegments: 1,
      curveSegments: 24,
    }),
    materials.harp,
    'grand:harpFrame',
  );
  harpFrame.rotation.x = -Math.PI / 2;
  harpFrame.position.y = d.harpY;

  // 8. Cast-iron wrestplank / pinblock plate behind the fallboard.
  const wrestplank = addMesh(
    new RoundedBoxGeometry(57.2, 0.56, 5.2, 1, 0.08),
    materials.harp,
    'grand:wrestplank',
  );
  wrestplank.position.set(0, d.harpY + 0.28, -10.8);

  // 9. Cast-iron rear tail plate with 4 circular lightening holes.
  const plateShape = new THREE.Shape();
  plateShape.moveTo(-25.8, 44.0);
  plateShape.lineTo(-25.8, 63.0);
  plateShape.quadraticCurveTo(-22.5, 69.5, -14.5, 69.5);
  plateShape.quadraticCurveTo(-4.5, 69.0, 2.0, 56.5);
  plateShape.lineTo(2.0, 44.0);
  plateShape.closePath();
  for (const [hx, hy, hr] of [[-20.5, 58.0, 2.6], [-13.5, 60.5, 2.9], [-6.5, 56.5, 2.4], [-15.5, 50.0, 2.2]]) {
    const hole = new THREE.Path();
    hole.absarc(hx, hy, hr, 0, Math.PI * 2, true);
    plateShape.holes.push(hole);
  }
  const harpPlate = addMesh(
    new THREE.ExtrudeGeometry(plateShape, { depth: 0.42, bevelEnabled: false, curveSegments: 16 }),
    materials.harp,
    'grand:harpLighteningPlate',
  );
  harpPlate.rotation.x = -Math.PI / 2;
  harpPlate.position.y = d.harpY + 0.08;

  // 10. Five radial cast-iron harp fan struts (instanced).
  const strutGeo = track(new THREE.BoxGeometry(1.15, 0.64, 1.0));
  const strutSpecs = [
    [-22.5, -12.0, -25.8, -62.5],
    [-12.0, -12.0, -15.5, -68.5],
    [-1.0, -12.0, -4.5, -62.0],
    [10.0, -12.0, 7.8, -46.5],
    [20.5, -12.0, 19.5, -30.5],
  ];
  const struts = new THREE.InstancedMesh(strutGeo, materials.harp, strutSpecs.length);
  struts.name = 'grand:harpStruts';
  struts.castShadow = true;
  struts.receiveShadow = true;
  for (let i = 0; i < strutSpecs.length; i++) {
    const [x0, z0, x1, z1] = strutSpecs[i];
    const len = Math.hypot(x1 - x0, z1 - z0);
    dummy.position.set((x0 + x1) / 2, d.harpY + 0.45, (z0 + z1) / 2);
    dummy.rotation.set(0, Math.atan2(x1 - x0, z1 - z0), 0);
    dummy.scale.set(1, 1, len);
    dummy.updateMatrix();
    struts.setMatrixAt(i, dummy.matrix);
  }
  struts.instanceMatrix.needsUpdate = true;
  group.add(struts);

  // 11. Instanced trichord steel treble & tenor strings (60 3-string unisons = 180 wires)
  // spanning from the wrestplank tuning pins over agraffes/capo bar to the bentside hitch rail.
  const stringGeo = track(new THREE.CylinderGeometry(0.028, 0.028, 1, 5, 1, true));
  const trebleMesh = new THREE.InstancedMesh(stringGeo, materials.steelString, d.trebleStringCount);
  trebleMesh.name = 'grand:trebleStrings';
  const trebleCourses = Math.floor(d.trebleStringCount / 3);
  let tIdx = 0;
  for (let c = 0; c < trebleCourses; c++) {
    const u = c / (trebleCourses - 1);
    const cx0 = THREE.MathUtils.lerp(-14.4, 26.8, u);
    const cx1 = cx0 + THREE.MathUtils.lerp(2.0, -0.35, u);
    const gauge = THREE.MathUtils.lerp(1.22, 0.85, u);
    for (let sIdx = -1; sIdx <= 1 && tIdx < d.trebleStringCount; sIdx++, tIdx++) {
      const x0 = cx0 + sIdx * 0.13;
      const x1 = cx1 + sIdx * 0.12;
      const z0 = -9.6 - (sIdx + 1) * 0.65;
      const z1 = Math.min(-18.0, bentsideZAtX(x1) + 1.0);
      vStart.set(x0, d.trebleStringY, z0);
      vEnd.set(x1, d.trebleStringY, z1);
      vDir.subVectors(vEnd, vStart);
      const len = vDir.length();
      qRot.setFromUnitVectors(up, vDir.normalize());
      dummy.position.copy(vStart).addScaledVector(vDir, len / 2);
      dummy.quaternion.copy(qRot);
      dummy.scale.set(gauge, len, gauge);
      dummy.updateMatrix();
      trebleMesh.setMatrixAt(tIdx, dummy.matrix);
    }
  }
  trebleMesh.instanceMatrix.needsUpdate = true;
  group.add(trebleMesh);

  // 12. Instanced overstrung copper-wound bass strings (8 single heavy bass + 20 bichord
  // courses = 48 wires) fanning diagonally over the tenor strings to the rear tail hitch rail.
  const bassGeo = track(new THREE.CylinderGeometry(0.056, 0.056, 1, 5, 1, true));
  const bassMesh = new THREE.InstancedMesh(bassGeo, materials.copperString, d.bassStringCount);
  bassMesh.name = 'grand:bassStrings';
  const singleBass = 8;
  const bichordBass = Math.floor((d.bassStringCount - singleBass) / 2);
  const totalBassCourses = singleBass + bichordBass;
  let bIdx = 0;
  for (let c = 0; c < totalBassCourses && bIdx < d.bassStringCount; c++) {
    const u = c / (totalBassCourses - 1);
    const cx0 = THREE.MathUtils.lerp(-27.2, -15.0, u);
    const cx1 = THREE.MathUtils.lerp(-14.6, 2.6, u);
    const gauge = THREE.MathUtils.lerp(1.35, 0.85, u);
    const perCourse = c < singleBass ? 1 : 2;
    for (let sIdx = 0; sIdx < perCourse && bIdx < d.bassStringCount; sIdx++, bIdx++) {
      const off = perCourse === 1 ? 0 : (sIdx === 0 ? -0.10 : 0.10);
      const x0 = cx0 + off;
      const x1 = cx1 + off * 0.9;
      const z0 = -9.6 - sIdx * 0.8;
      const z1 = Math.min(-48.0, bentsideZAtX(x1) + 1.35);
      vStart.set(x0, d.bassStringY, z0);
      vEnd.set(x1, d.bassStringY, z1);
      vDir.subVectors(vEnd, vStart);
      const len = vDir.length();
      qRot.setFromUnitVectors(up, vDir.normalize());
      dummy.position.copy(vStart).addScaledVector(vDir, len / 2);
      dummy.quaternion.copy(qRot);
      dummy.scale.set(gauge, len, gauge);
      dummy.updateMatrix();
      bassMesh.setMatrixAt(bIdx, dummy.matrix);
    }
  }
  bassMesh.instanceMatrix.needsUpdate = true;
  group.add(bassMesh);

  // 13. Instanced steel tuning pins (4 staggered rows on wrestplank = 180) + rear hitch
  // pins along the curved bentside/tail hitch rail (48) in a single draw call.
  const pinGeo = track(new THREE.CylinderGeometry(0.085, 0.085, 0.68, 5));
  const pins = new THREE.InstancedMesh(pinGeo, materials.steelString, d.tuningPinCount);
  pins.name = 'grand:tuningPins';
  const frontPinCount = 180;
  const frontRows = 4;
  const frontCols = Math.ceil(frontPinCount / frontRows);
  for (let i = 0; i < frontPinCount && i < d.tuningPinCount; i++) {
    const row = i % frontRows;
    const col = Math.floor(i / frontRows);
    const u = col / (frontCols - 1);
    dummy.position.set(
      THREE.MathUtils.lerp(-27.2, 27.0, u) + (row % 2) * 0.22,
      d.harpY + 0.72,
      -8.9 - row * 0.82,
    );
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    pins.setMatrixAt(i, dummy.matrix);
  }
  const hitchPinCount = Math.max(0, d.tuningPinCount - frontPinCount);
  for (let i = 0; i < hitchPinCount; i++) {
    const u = hitchPinCount > 1 ? i / (hitchPinCount - 1) : 0.5;
    const hx = THREE.MathUtils.lerp(-24.5, 26.5, u);
    const hz = Math.min(-18.0, bentsideZAtX(hx) + 1.05);
    dummy.position.set(hx, d.harpY + 0.68, hz);
    dummy.rotation.set(-0.18, 0, 0);
    dummy.scale.set(0.85, 0.82, 0.85);
    dummy.updateMatrix();
    pins.setMatrixAt(frontPinCount + i, dummy.matrix);
  }
  pins.instanceMatrix.needsUpdate = true;
  group.add(pins);

  // 13b. Crimson felt stringing braids: front pressure strip between tuning pins and
  // agraffes plus curved rear duplex/hitch-pin felt weaving along the bentside rail.
  const feltStripGeo = track(new THREE.BoxGeometry(1.0, 0.22, 0.62));
  const rearFeltSegs = 16;
  const frontFeltSegs = [
    [-27.2, -23.1],
    [-21.8, -12.8],
    [-11.2, -1.8],
    [-0.2, 9.2],
    [10.8, 19.7],
    [21.3, 27.0],
  ];
  const stringFelt = new THREE.InstancedMesh(
    feltStripGeo,
    materials.felt,
    frontFeltSegs.length + rearFeltSegs,
  );
  stringFelt.name = 'grand:stringFelt';
  stringFelt.receiveShadow = true;
  let fIdx = 0;
  for (const [x0, x1] of frontFeltSegs) {
    dummy.position.set((x0 + x1) / 2, d.harpY + 0.58, -12.0);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(x1 - x0, 1, 1);
    dummy.updateMatrix();
    stringFelt.setMatrixAt(fIdx++, dummy.matrix);
  }
  for (let i = 0; i < rearFeltSegs; i++) {
    const u0 = i / rearFeltSegs;
    const u1 = (i + 1) / rearFeltSegs;
    const x0 = THREE.MathUtils.lerp(-24.5, 26.5, u0);
    const x1 = THREE.MathUtils.lerp(-24.5, 26.5, u1);
    const z0 = Math.min(-18.0, bentsideZAtX(x0) + 1.15);
    const z1 = Math.min(-18.0, bentsideZAtX(x1) + 1.15);
    const len = Math.hypot(x1 - x0, z1 - z0);
    dummy.position.set((x0 + x1) / 2, d.harpY + 0.58, (z0 + z1) / 2);
    dummy.rotation.set(0, -Math.atan2(z1 - z0, x1 - x0), 0);
    dummy.scale.set(len * 0.96, 0.9, 0.85);
    dummy.updateMatrix();
    stringFelt.setMatrixAt(fIdx++, dummy.matrix);
  }
  stringFelt.instanceMatrix.needsUpdate = true;
  group.add(stringFelt);

  // 13c. Brass agraffe studs along the bass/tenor speaking termination line and
  // treble capo d'astro bar segments directly behind the front crimson felt strip.
  const agraffeGeo = track(new THREE.CylinderGeometry(0.11, 0.13, 0.34, 6));
  const agraffeCount = 56;
  const agraffes = new THREE.InstancedMesh(agraffeGeo, materials.brass, agraffeCount);
  agraffes.name = 'grand:agraffes';
  for (let i = 0; i < agraffeCount; i++) {
    const u = i / (agraffeCount - 1);
    const ax = THREE.MathUtils.lerp(-27.0, 26.6, u);
    const isBass = ax < -14.5;
    const az = -12.75 - Math.sin(u * Math.PI) * 0.35;
    dummy.position.set(ax, (isBass ? d.bassStringY : d.trebleStringY) - 0.10, az);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(isBass ? 1.15 : 0.95, 1, isBass ? 1.15 : 0.95);
    dummy.updateMatrix();
    agraffes.setMatrixAt(i, dummy.matrix);
  }
  agraffes.instanceMatrix.needsUpdate = true;
  group.add(agraffes);

  // 14. Instanced sculpted wooden hammers aligned to all 88 keys directly beneath
  // the speaking string base line (behind the wrestplank) so each strike contacts
  // its treble or overstrung bass string cleanly.
  const hammerGeo = track(createSculptedHammerGeometry('grand'));
  const hammerMesh = new THREE.InstancedMesh(hammerGeo, materials.hammerFelt, d.hammerCount);
  hammerMesh.name = 'grand:hammers';
  hammerMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const baseX = new Float32Array(d.hammerCount);
  const baseY = new Float32Array(d.hammerCount);
  const baseZ = new Float32Array(d.hammerCount);
  const bassStepY = d.bassStringY - d.trebleStringY;
  let hIdx = 0;
  for (let m = MIDI_MIN; m <= MIDI_MAX && hIdx < d.hammerCount; m++, hIdx++) {
    const hx = keyX(m);
    const hy = d.hammerPivotY + (hx < -14.5 ? bassStepY : 0);
    const hz = d.hammerPivotZ;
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
    strikeAngle: HAMMER_PHYSICS.grandStrikeAngle,
    model: 'grand',
    count: d.hammerCount,
  };

  // 15. Sculpted S-curved cheek arms flanking the 88 keys (instanced pair).
  const cheekGeo = track(
    createGrandCheekGeometry(PIANO_DIMS.cheekW, d.rimBottomY, d.rimTopY, PIANO_DIMS.keybedFrontZ, d.rimFrontZ - 0.5),
  );
  const cheeks = new THREE.InstancedMesh(cheekGeo, materials.body, 2);
  cheeks.name = 'grand:cheeks';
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

  // 16. Three brass lid hinges along the straight bass spine supporting the raised open lid.
  const hwGeo = track(new THREE.CylinderGeometry(0.14, 0.14, 1.0, 8));
  const hingeZs = [-22.0, -40.5, -58.0];
  const lidHinges = new THREE.InstancedMesh(hwGeo, materials.brass, hingeZs.length);
  lidHinges.name = 'grand:lidHinges';
  for (let i = 0; i < hingeZs.length; i++) {
    dummy.position.set(d.lidHingeX - d.lidOverhang - 0.04, d.lidHingeY, hingeZs[i]);
    dummy.rotation.set(Math.PI / 2, 0, 0);
    dummy.scale.set(1, 2.4, 1);
    dummy.updateMatrix();
    lidHinges.setMatrixAt(i, dummy.matrix);
  }
  lidHinges.instanceMatrix.needsUpdate = true;
  group.add(lidHinges);

  // 17-20. Three tapered square-chamfered concert legs with flared curved capitals,
  // brass ankle ferrules & double-wheel brass casters touching floorY = -31.0.
  const legCount = d.legPositions.length;
  const casterTopY = floorY + 2.4;
  const ferruleTopY = casterTopY + 1.45;
  const capBottomY = d.rimBottomY - 3.9;

  const capGeo = track(createLoftedColumnGeometry([
    { y: capBottomY, w: 3.7, d: 3.7, c: 0.14 },
    { y: capBottomY + 1.3, w: 4.3, d: 4.5, c: 0.14 },
    { y: capBottomY + 2.7, w: 5.5, d: 6.2, c: 0.12 },
    { y: d.rimBottomY, w: 6.6, d: 7.4, c: 0.10 },
  ]));
  const shaftGeo = track(createLoftedColumnGeometry([
    { y: ferruleTopY, w: 2.25, d: 2.25, c: 0.14 },
    { y: capBottomY, w: 3.70, d: 3.70, c: 0.14 },
  ]));
  const ferruleGeo = track(createLoftedColumnGeometry([
    { y: casterTopY, w: 2.02, d: 2.02, c: 0.16 },
    { y: ferruleTopY, w: 2.34, d: 2.34, c: 0.14 },
  ]));
  const casterGeo = track(createGrandCasterGeometry(1.0, 2.4));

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
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);

    dummy.position.set(lx, 0, lz);
    dummy.updateMatrix();
    legCaps.setMatrixAt(i, dummy.matrix);
    legShafts.setMatrixAt(i, dummy.matrix);
    legFerrules.setMatrixAt(i, dummy.matrix);

    dummy.position.set(lx, floorY, lz);
    dummy.updateMatrix();
    legCasters.setMatrixAt(i, dummy.matrix);
  }
  for (const m of [legCaps, legShafts, legFerrules, legCasters]) m.instanceMatrix.needsUpdate = true;

  // 21. Pedal lyre: two sturdy vertical rectangular columns, two angled rear stay
  // rods, and three slim central pedal push-rods (instanced: 1 draw call).
  const rodGeo = track(new RoundedBoxGeometry(1.0, 1.0, 1.0, 1, 0.10));
  const rodSpecs = [
    // Two main vertical lyre pillars
    [-3.6, d.rimBottomY, d.lyreZ, -3.6, d.pedalBoxY + 0.9, d.lyreZ, 1.45, 1.30],
    [3.6, d.rimBottomY, d.lyreZ, 3.6, d.pedalBoxY + 0.9, d.lyreZ, 1.45, 1.30],
    // Two diagonal rear bracing stay rods
    [-2.9, d.pedalBoxY + 0.5, d.lyreZ - 1.1, -4.1, d.rimBottomY, d.lyreZ - 13.5, 0.34, 0.34],
    [2.9, d.pedalBoxY + 0.5, d.lyreZ - 1.1, 4.1, d.rimBottomY, d.lyreZ - 13.5, 0.34, 0.34],
    // Three central pedal actuation push-rods
    [-d.pedalSpacing, d.rimBottomY, d.lyreZ - 0.55, -d.pedalSpacing, d.pedalBoxY + 0.9, d.lyreZ - 0.55, 0.24, 0.24],
    [0, d.rimBottomY, d.lyreZ - 0.55, 0, d.pedalBoxY + 0.9, d.lyreZ - 0.55, 0.24, 0.24],
    [d.pedalSpacing, d.rimBottomY, d.lyreZ - 0.55, d.pedalSpacing, d.pedalBoxY + 0.9, d.lyreZ - 0.55, 0.24, 0.24],
  ];
  const lyreRods = new THREE.InstancedMesh(rodGeo, materials.body, rodSpecs.length);
  lyreRods.name = 'grand:lyreFrame';
  lyreRods.castShadow = true;
  lyreRods.receiveShadow = true;
  for (let i = 0; i < rodSpecs.length; i++) {
    const [x0, y0, z0, x1, y1, z1, sx, sz] = rodSpecs[i];
    vStart.set(x0, y0, z0);
    vEnd.set(x1, y1, z1);
    vDir.subVectors(vEnd, vStart);
    const len = vDir.length();
    qRot.setFromUnitVectors(up, vDir.normalize());
    dummy.position.copy(vStart).addScaledVector(vDir, len / 2);
    dummy.quaternion.copy(qRot);
    dummy.scale.set(sx, len, sz);
    dummy.updateMatrix();
    lyreRods.setMatrixAt(i, dummy.matrix);
  }
  lyreRods.instanceMatrix.needsUpdate = true;
  group.add(lyreRods);

  // 22. Pedal lyre housing box (hovering cleanly just above floorY).
  const pedalBox = addMesh(
    new RoundedBoxGeometry(10.8, 3.1, 3.4, 2, 0.16),
    materials.body,
    'grand:pedalBox',
  );
  pedalBox.position.set(0, d.pedalBoxY, d.lyreZ);

  // 23-25. Three live-animated brass pedals (unaCorda, sostenuto, damper).
  const pedalGeo = track(createPedalBladeGeometry());
  const makePedal = (name, x) => {
    const pivot = new THREE.Group();
    pivot.name = `grand:pedal:${name}`;
    pivot.position.set(x, d.pedalBoxY - 0.25, d.lyreZ + 1.05);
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
