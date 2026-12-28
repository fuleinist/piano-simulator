// Shared 88-key assembly, realistic white/black key profiles, and keybed framing.
// Preserves exact src/layout.js coordinates: WHITE_TOP = 0, BLACK_TOP = 0.5,
// KEY_BACK_Z = -3.2, KEY_FRONT_Z = +3.2, pivot at (keyX(m), 0, KEY_BACK_Z).

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import {
  MIDI_MIN, MIDI_MAX, KEY_BACK_Z, KEY_FRONT_Z, BOARD_W,
  keyX, isBlack, noteName,
} from '../layout.js';
import { PIANO_DIMS } from '../pianopolicy.js';

/**
 * Realistic two-piece white key profile: beveled acrylic/ivory top cap with
 * front overhang lip above a slightly recessed lower keystick.
 * Local coordinates: X in [-W/2, +W/2], Y in [-WHITE_H, 0], Z in [0, WHITE_LEN].
 */
export function createWhiteKeyGeometry() {
  const bevel = 0.018;
  const w = PIANO_DIMS.whiteKeyW - 2 * bevel;
  const len = PIANO_DIMS.whiteKeyLen - 2 * bevel;
  const h = PIANO_DIMS.whiteKeyH - 2 * bevel;
  const lipH = PIANO_DIMS.whiteKeyLipH - bevel;
  const recess = PIANO_DIMS.whiteKeyLipRecess;

  // Profile in (z_local, y_local): z = 0 (back) .. len (front), y = -h .. 0.
  const shape = new THREE.Shape();
  shape.moveTo(0, -h);
  shape.lineTo(len - recess, -h);
  shape.lineTo(len - recess, -lipH);
  shape.lineTo(len, -lipH);
  shape.lineTo(len, 0);
  shape.lineTo(0, 0);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: w,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 1,
    curveSegments: 1,
  });

  // Map shape (z, y, x) -> Three.js (x, y, z) and align exact contact bounds.
  geo.rotateY(-Math.PI / 2);
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const cx = (bb.min.x + bb.max.x) / 2;
  geo.translate(-cx, -bb.max.y, -bb.min.z);
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  return geo;
}

/**
 * Authentic tapered trapezoidal black key with angled front slope and gently
 * beveled top playing face.
 * Local coordinates: X in [-BLACK_W/2, +BLACK_W/2], Y in [0, BLACK_TOP], Z in [0, BLACK_LEN].
 */
export function createBlackKeyGeometry() {
  const bw = PIANO_DIMS.blackKeyBaseW / 2;
  const bl = PIANO_DIMS.blackKeyBaseLen;
  const h = PIANO_DIMS.blackKeyH;

  // Three horizontal cross-sections: base, upper shoulder, chamfered top cap.
  const rings = [
    { y: 0, x0: -bw, x1: bw, z0: 0, z1: bl },
    { y: h - 0.055, x0: -bw * 0.78, x1: bw * 0.78, z0: 0.04, z1: bl * 0.91 },
    { y: h, x0: -bw * 0.68, x1: bw * 0.68, z0: 0.08, z1: bl * 0.885 },
  ];

  const pos = [];
  const pushTri = (a, b, c) => {
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };
  const pushQuad = (a, b, c, d) => {
    pushTri(a, b, c);
    pushTri(a, c, d);
  };
  const corners = (r) => [
    [r.x0, r.y, r.z0], // 0: back-left
    [r.x1, r.y, r.z0], // 1: back-right
    [r.x1, r.y, r.z1], // 2: front-right
    [r.x0, r.y, r.z1], // 3: front-left
  ];

  // Side walls for both tiers (outward CCW winding).
  for (let i = 0; i < rings.length - 1; i++) {
    const lo = corners(rings[i]);
    const hi = corners(rings[i + 1]);
    // Back (-Z), Right (+X), Front (+Z), Left (-X)
    pushQuad(lo[1], lo[0], hi[0], hi[1]);
    pushQuad(lo[2], lo[1], hi[1], hi[2]);
    pushQuad(lo[3], lo[2], hi[2], hi[3]);
    pushQuad(lo[0], lo[3], hi[3], hi[0]);
  }

  // Top playing cap (+Y) and underside (-Y).
  const top = corners(rings[rings.length - 1]);
  pushQuad(top[0], top[3], top[2], top[1]);
  const bot = corners(rings[0]);
  pushQuad(bot[0], bot[1], bot[2], bot[3]);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  return geo;
}

/**
 * Build all 88 individual piano keys with exact `src/layout.js` pivots and
 * per-key cloned materials so `keyHighlight()` tints and glows each key independently.
 */
export function buildKeyboardAssembly(materials) {
  const group = new THREE.Group();
  group.name = 'piano:keys';
  const keys = new Map();
  const keyList = [];

  const whiteGeo = createWhiteKeyGeometry();
  const blackGeo = createBlackKeyGeometry();

  for (let m = MIDI_MIN; m <= MIDI_MAX; m++) {
    const black = isBlack(m);
    const mat = (black ? materials.blackKeyBase : materials.whiteKeyBase).clone();
    mat.emissive = new THREE.Color(0x000000);
    mat.mrtNode = null;

    const mesh = new THREE.Mesh(black ? blackGeo : whiteGeo, mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;

    const pivot = new THREE.Group();
    pivot.position.set(keyX(m), 0, KEY_BACK_Z);
    pivot.add(mesh);
    group.add(pivot);

    const entry = {
      pivot,
      mat,
      black,
      baseColor: mat.color.clone(),
      target: 0,
      glow: 0,
      glowTarget: 0,
      velocity: 0,
      contact: { creviceAo: 0, gapGlow: 0, feltBounce: 0 },
      color: new THREE.Color(0xffffff),
    };
    keys.set(m, entry);
    keyList.push(entry);
  }

  return {
    group,
    keys,
    keyList,
    geometries: [whiteGeo, blackGeo],
  };
}

/**
 * Build the shared keybed, dark key-gap floor, crimson backrail felt strip,
 * contoured front keyslip, inner keyboard cheek blocks, dark nameboard
 * (preserving KeyLabels contrast), and fallboard hinge accents.
 */
export function buildSharedKeybed(materials) {
  const group = new THREE.Group();
  group.name = 'piano:keybed';
  const geometries = [];

  const add = (geo, mat, x, y, z, name, { cast = true, receive = true } = {}) => {
    geometries.push(geo);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.position.set(x, y, z);
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    group.add(mesh);
    return mesh;
  };

  // Main keybed structural slab beneath the keys (~120 mm thick).
  const keybedDepth = PIANO_DIMS.keybedFrontZ - PIANO_DIMS.keybedBackZ;
  const keybedH = PIANO_DIMS.keybedTopY - PIANO_DIMS.keybedBottomY;
  const keybedMidZ = (PIANO_DIMS.keybedFrontZ + PIANO_DIMS.keybedBackZ) / 2;
  const keybedMidY = (PIANO_DIMS.keybedTopY + PIANO_DIMS.keybedBottomY) / 2;
  add(
    new RoundedBoxGeometry(PIANO_DIMS.caseW, keybedH, keybedDepth, 2, 0.16),
    materials.body,
    0, keybedMidY, keybedMidZ,
    'piano:keybedSlab',
  );

  // Dark recessed keybed floor directly under the 88 keys for crisp key-gap AO.
  add(
    new THREE.BoxGeometry(BOARD_W + 0.12, 0.08, PIANO_DIMS.whiteKeyLen + 0.06),
    materials.keybedDark,
    0, PIANO_DIMS.keybedTopY + 0.02, 0,
    'piano:keybedWell',
    { cast: false, receive: true },
  );

  // Signature deep crimson backrail felt strip tucked along KEY_BACK_Z.
  add(
    new RoundedBoxGeometry(BOARD_W + 0.08, 0.14, 0.14, 1, 0.03),
    materials.felt,
    0, PIANO_DIMS.feltY, PIANO_DIMS.feltZ,
    'piano:backrailFelt',
    { cast: false, receive: true },
  );

  // Contoured front keyslip rail below the white-key overhang lip.
  const slipH = 2.1;
  add(
    new RoundedBoxGeometry(BOARD_W + 0.36, slipH, 0.86, 2, 0.09),
    materials.body,
    0, PIANO_DIMS.keyslipTopY - slipH / 2, PIANO_DIMS.keyslipZ,
    'piano:keyslip',
  );

  // Inner keyboard cheek blocks (~82 mm wide) flanking A0 and C8 inside the outer cheek arms.
  const kbTopY = 0.78;
  const kbH = kbTopY - PIANO_DIMS.keybedTopY;
  const kbFrontZ = PIANO_DIMS.keybedFrontZ - 0.18;
  const kbBackZ = KEY_BACK_Z - 1.2;
  const kbDepth = kbFrontZ - kbBackZ;
  const kbGeo = new RoundedBoxGeometry(PIANO_DIMS.keyblockW + 0.08, kbH, kbDepth, 2, 0.10);
  geometries.push(kbGeo);
  const keyblocks = new THREE.InstancedMesh(kbGeo, materials.body, 2);
  keyblocks.name = 'piano:keyblocks';
  keyblocks.castShadow = true;
  keyblocks.receiveShadow = true;
  const dummy = new THREE.Object3D();
  const kbX = BOARD_W / 2 + PIANO_DIMS.keyblockW / 2;
  for (let i = 0; i < 2; i++) {
    dummy.position.set(
      i === 0 ? -kbX : kbX,
      PIANO_DIMS.keybedTopY + kbH / 2,
      (kbFrontZ + kbBackZ) / 2,
    );
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    keyblocks.setMatrixAt(i, dummy.matrix);
  }
  keyblocks.instanceMatrix.needsUpdate = true;
  group.add(keyblocks);

  // Clean dark nameboard & lower fallboard rail behind KEY_BACK_Z so KeyLabels
  // letters stay legible over every body finish (including Pearl White).
  const nbH = PIANO_DIMS.nameboardTopY - PIANO_DIMS.keybedTopY;
  add(
    new RoundedBoxGeometry(BOARD_W + 0.16, nbH, 1.12, 2, 0.06),
    materials.nameboard,
    0, PIANO_DIMS.keybedTopY + nbH / 2, PIANO_DIMS.nameboardZ,
    'piano:nameboard',
  );

  // Two brass fallboard hinge pins near the cheek ends (instanced: 1 draw call).
  const hingeGeo = new THREE.CylinderGeometry(0.06, 0.06, 0.9, 8);
  hingeGeo.rotateZ(Math.PI / 2);
  geometries.push(hingeGeo);
  const hinges = new THREE.InstancedMesh(hingeGeo, materials.brass, 2);
  hinges.name = 'piano:fallboardHinges';
  for (let i = 0; i < 2; i++) {
    dummy.position.set(i === 0 ? -25.1 : 25.1, PIANO_DIMS.nameboardTopY + 0.01, KEY_BACK_Z - 1.05);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    hinges.setMatrixAt(i, dummy.matrix);
  }
  hinges.instanceMatrix.needsUpdate = true;
  group.add(hinges);

  return { group, geometries };
}

/**
 * Build subtle octave labels (C1..C8) near the front of C white keys.
 * Skips CanvasTexture creation cleanly in headless Node environments.
 */
export function buildOctaveLabels() {
  const group = new THREE.Group();
  group.name = 'piano:octaveLabels';
  const geometries = [];
  const materials = [];
  const textures = [];

  if (typeof document === 'undefined') {
    return { group, geometries, materials, textures };
  }

  const planeGeo = new THREE.PlaneGeometry(0.8, 0.4);
  geometries.push(planeGeo);

  for (let m = 24; m <= MIDI_MAX; m += 12) {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;
    ctx.clearRect(0, 0, 128, 64);
    ctx.fillStyle = 'rgba(70,74,86,0.9)';
    ctx.font = '600 34px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(noteName(m), 64, 34);
    const tex = new THREE.CanvasTexture(canvas);
    tex.anisotropy = 4;
    textures.push(tex);

    const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false });
    mat.mrtNode = null;
    materials.push(mat);

    const plane = new THREE.Mesh(planeGeo, mat);
    plane.rotation.x = -Math.PI / 2;
    plane.position.set(keyX(m), 0.02, KEY_FRONT_Z - 0.55);
    group.add(plane);
  }

  return { group, geometries, materials, textures };
}
