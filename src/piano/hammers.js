// Sculpted procedural piano hammer geometry and zero-allocation instance sync.
// Builds a low-poly tapered shank + teardrop felt head pivoting at (0, 0, 0)
// so rotation around X swings grand hammers upward into horizontal strings
// and upright hammers backward (-Z) into vertical strings.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { unaCordaOffset } from './hammerpolicy.js';

function prepForMerge(geo) {
  const out = geo.index ? geo.toNonIndexed() : geo.clone();
  if (!out.attributes.normal) out.computeVertexNormals();
  if (!out.attributes.uv) {
    const count = out.attributes.position.count;
    out.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(count * 2), 2));
  }
  geo.dispose();
  return out;
}

/**
 * Build a sculpted low-poly hammer geometry (~60 triangles) with pivot at local (0, 0, 0).
 *
 * - `'grand'`: horizontal wooden shank along -Z with an upright teardrop felt head
 *   at the tip; positive `rotation.x` swings the head upward toward the strings.
 * - `'upright'`: vertical wooden shank along +Y with a teardrop felt head angled
 *   toward -Z; negative `rotation.x` swings the head backward into the vertical strings.
 */
export function createSculptedHammerGeometry(orientation = 'grand') {
  const headWidth = orientation === 'upright' ? 0.34 : 0.24;

  // Teardrop felt hammer head profile in 2D (z_local, y_local).
  const headShape = new THREE.Shape();
  if (orientation === 'upright') {
    headShape.moveTo(0.24, -0.34);
    headShape.quadraticCurveTo(-0.34, -0.26, -0.58, 0.02);
    headShape.quadraticCurveTo(-0.32, 0.34, 0.24, 0.28);
    headShape.quadraticCurveTo(0.36, -0.02, 0.24, -0.34);
  } else {
    headShape.moveTo(-0.24, -0.14);
    headShape.quadraticCurveTo(-0.28, 0.24, 0.0, 0.56);
    headShape.quadraticCurveTo(0.28, 0.24, 0.24, -0.14);
    headShape.closePath();
  }

  const headGeo = new THREE.ExtrudeGeometry(headShape, {
    depth: headWidth,
    bevelEnabled: false,
    curveSegments: 4,
  });
  // Map shape (z, y, x) -> Three.js (x, y, z) and centre X.
  headGeo.rotateY(-Math.PI / 2);
  headGeo.computeBoundingBox();
  const hb = headGeo.boundingBox;
  headGeo.translate(-(hb.min.x + hb.max.x) / 2, 0, 0);

  // Slim tapered wooden shank pivoting at local (0, 0, 0).
  let shankGeo;
  if (orientation === 'upright') {
    const shankLen = 2.85;
    shankGeo = new THREE.CylinderGeometry(0.055, 0.075, shankLen, 5);
    shankGeo.translate(0, shankLen / 2, 0.14);
    headGeo.translate(0, shankLen + 0.10, -0.08);
  } else {
    const shankLen = 1.45;
    shankGeo = new THREE.CylinderGeometry(0.045, 0.06, shankLen, 5);
    shankGeo.rotateX(Math.PI / 2);
    shankGeo.translate(0, 0, -shankLen / 2);
    headGeo.translate(0, 0.06, -shankLen);
  }

  const merged = mergeGeometries([prepForMerge(shankGeo), prepForMerge(headGeo)], false);
  merged.computeVertexNormals();
  merged.computeBoundingBox();
  return merged;
}

/**
 * Sync all 88 instanced hammer transforms from `hammerBank` with zero allocations.
 */
export function syncHammerInstances(hammers, bank, unaCordaDepth, dummy) {
  if (!hammers || !hammers.mesh || !bank || !dummy) return;
  const count = Math.min(hammers.count, bank.count);
  const { shiftX, restRatio } = unaCordaOffset(hammers.model, unaCordaDepth);
  const strikeAngle = hammers.strikeAngle;
  const slots = bank.slots;
  const bx = hammers.baseX;
  const by = hammers.baseY;
  const bz = hammers.baseZ;

  dummy.scale.set(1, 1, 1);
  for (let i = 0; i < count; i++) {
    const norm = Math.max(restRatio, slots[i].angle);
    dummy.position.set(bx[i] + shiftX, by[i], bz[i]);
    dummy.rotation.set(norm * strikeAngle, 0, 0);
    dummy.updateMatrix();
    hammers.mesh.setMatrixAt(i, dummy.matrix);
  }
  hammers.mesh.instanceMatrix.needsUpdate = true;
}
