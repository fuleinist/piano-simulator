// Three.js VRM/GLB pianist character rig, procedural bench, and zero-alloc
// per-frame kinematic solver (WebGPU + WebGL 2 compatible).

import * as THREE from 'three';
import {
  SCENE_UNITS_PER_METER,
  FLOOR_Y,
  seatedAnchor,
  pedalTargets,
  handTargetOffset,
  solveTwoBoneIK,
  torsoSway,
  torsoBreathing,
  headGazeTarget,
  pedalFootAngles,
  characterVisibilityPolicy,
  benchColliderBounds,
  SEATED_CLOTHING_POLICY,
} from './characterpolicy.js';
import { extractHumanoidBones, vrmFacingYaw } from './characterbones.js';
import { CharacterSpringRig } from './characterspring.js';

const FINGER_KEY_PREFIX = Object.freeze([
  null,
  'Thumb',
  'Index',
  'Middle',
  'Ring',
  'Little',
]);
const PHALANX_SUFFIX = Object.freeze(['Proximal', 'Intermediate', 'Distal']);
const WORLD_RIGHT = new THREE.Vector3(1, 0, 0);
const WORLD_UP = new THREE.Vector3(0, 1, 0);
const WORLD_FORWARD_Z = new THREE.Vector3(0, 0, 1);

/**
 * Normalize all character materials for Three.js r187 WebGPURenderer + PostFx
 * MRT bloom compatibility (`mat.mrtNode = null`) and capture original material
 * properties for camera-preset opacity fade.
 */
export function normalizeCharacterMaterials(root) {
  const materials = [];
  const seen = new Set();

  root.traverse((obj) => {
    if (obj.isSkinnedMesh || obj.isMesh) {
      obj.castShadow = true;
      obj.receiveShadow = true;
      if (obj.isSkinnedMesh) obj.frustumCulled = false;

      const list = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of list) {
        if (!mat || seen.has(mat)) continue;
        seen.add(mat);
        // Exclude character surfaces from PostFx selective MRT bloom.
        mat.mrtNode = null;
        if (mat.userData._baseOpacity === undefined) {
          mat.userData._baseOpacity = typeof mat.opacity === 'number' ? mat.opacity : 1;
          mat.userData._baseTransparent = Boolean(mat.transparent);
          mat.userData._baseDepthWrite = mat.depthWrite !== false;
        }
        materials.push(mat);
      }
    }
  });

  return materials;
}

/**
 * Build a minimal procedural ebony piano bench aligned with `anchor` and
 * excluded from selective bloom (`mat.mrtNode = null`).
 */
export function buildPianoBench(anchor) {
  const group = new THREE.Group();
  group.name = 'character-piano-bench';

  const woodMat = new THREE.MeshPhysicalMaterial({
    color: 0x141418,
    roughness: 0.24,
    metalness: 0.05,
    clearcoat: 0.7,
    clearcoatRoughness: 0.18,
  });
  woodMat.mrtNode = null;

  const cushionMat = new THREE.MeshStandardMaterial({
    color: 0x1c1b20,
    roughness: 0.78,
    metalness: 0.02,
  });
  cushionMat.mrtNode = null;

  const w = anchor.benchWidth;
  const d = anchor.benchDepth;
  const legH = Math.max(4, anchor.benchTopY - FLOOR_Y - 2.6);
  const geometries = [];

  // Padded leather cushion top
  const cushionGeo = new THREE.BoxGeometry(w, 2.0, d);
  geometries.push(cushionGeo);
  const cushion = new THREE.Mesh(cushionGeo, cushionMat);
  cushion.position.set(0, -1.0, 0);
  cushion.castShadow = true;
  cushion.receiveShadow = true;
  group.add(cushion);

  // Apron frame beneath cushion
  const apronGeo = new THREE.BoxGeometry(w - 1.2, 2.2, d - 1.2);
  geometries.push(apronGeo);
  const apron = new THREE.Mesh(apronGeo, woodMat);
  apron.position.set(0, -2.9, 0);
  apron.castShadow = true;
  apron.receiveShadow = true;
  group.add(apron);

  // Four tapered legs resting cleanly on FLOOR_Y
  const legGeo = new THREE.BoxGeometry(1.7, legH, 1.7);
  geometries.push(legGeo);
  const xOff = w * 0.5 - 2.2;
  const zOff = d * 0.5 - 2.0;
  const legY = -2.6 - legH * 0.5;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const leg = new THREE.Mesh(legGeo, woodMat);
      leg.position.set(sx * xOff, legY, sz * zOff);
      leg.castShadow = true;
      leg.receiveShadow = true;
      group.add(leg);
    }
  }

  group.position.set(anchor.benchPos[0], anchor.benchPos[1], anchor.benchPos[2]);
  group.visible = anchor.showBench;

  return {
    group,
    dispose() {
      for (const g of geometries) g.dispose();
      woodMat.dispose();
      cushionMat.dispose();
    },
  };
}

/**
 * Runtime pianist character rig wrapping a loaded VRM/GLB scene.
 * All hot-path math uses pre-allocated scratch vectors/quaternions to keep
 * per-frame GC allocations at zero.
 */
export class CharacterRig {
  constructor(gltf, { preset = null, pianoModel = 'grand' } = {}) {
    this.gltf = gltf;
    this.preset = preset;
    this.pianoModel = pianoModel;

    this.root = new THREE.Group();
    this.root.name = `character-rig-${preset?.id || 'custom'}`;

    this.modelRoot = gltf.scene;
    this.materials = normalizeCharacterMaterials(this.modelRoot);

    // Resolve GLTF node indices to Three.js Object3D instances synchronously
    // when available via parser associations, falling back to name lookup.
    const nodeCache = new Map();
    const associations = gltf.parser?.associations;
    if (associations && typeof associations.forEach === 'function') {
      associations.forEach((assoc, obj) => {
        if (assoc && typeof assoc.nodes === 'number') {
          nodeCache.set(assoc.nodes, obj);
        }
      });
    }
    const gltfJson = gltf.parser?.json || null;
    const resolveNode = (idx) => {
      if (nodeCache.has(idx)) return nodeCache.get(idx);
      const name = gltfJson?.nodes?.[idx]?.name;
      if (name) {
        const found = this.modelRoot.getObjectByName(name);
        if (found) {
          nodeCache.set(idx, found);
          return found;
        }
      }
      return null;
    };

    this.rigInfo = extractHumanoidBones(gltfJson, resolveNode, this.modelRoot);
    this.bones = this.rigInfo.bones;
    this.format = this.rigInfo.format;
    this.hasArmChain = this.rigInfo.hasArmChain;
    this.hasFingers = this.rigInfo.hasFingers;
    this.hasLegChain = Boolean(
      this.bones.leftUpperLeg && this.bones.leftLowerLeg && this.bones.leftFoot &&
      this.bones.rightUpperLeg && this.bones.rightLowerLeg && this.bones.rightFoot,
    );

    // Estimate standing height in metres from head/hips/foot rest positions.
    this.modelRoot.updateMatrixWorld(true);
    const heightM = this._measureHeightM(preset?.defaultHeightM || 1.65);
    this.heightM = heightM;
    this.anchor = seatedAnchor(pianoModel, heightM);
    this._pedalTargets = pedalTargets(pianoModel);

    // Build pivot holding the scaled + oriented VRM model.
    this.avatarPivot = new THREE.Group();
    this.avatarPivot.name = 'character-avatar-pivot';
    this.avatarPivot.scale.setScalar(this.anchor.scale);
    this.avatarPivot.rotation.y = vrmFacingYaw(this.format);
    this.avatarPivot.add(this.modelRoot);
    this.root.add(this.avatarPivot);

    // Procedural piano bench aligned to piano model.
    this.bench = buildPianoBench(this.anchor);
    this.root.add(this.bench.group);

    // Capture bind-pose quaternions, hand/foot frames, finger axes, and segment lengths.
    this._restQuats = new Map();
    this._restDirs = new Map();
    this._handCalib = { L: null, R: null };
    this._wristOffsets = { L: [0, 0, 0], R: [0, 0, 0] };
    this._footCalib = { L: null, R: null };
    this._footMetrics = {
      L: { ankleToSoleY: 3.0, ankleToBallZ: 5.2 },
      R: { ankleToSoleY: 3.0, ankleToBallZ: 5.2 },
    };
    this._fingerCurlAxes = new Map();
    this._fingerAbdAxes = new Map();
    this._armLengths = {
      leftUpper: this.anchor.upperArmLen,
      leftLower: this.anchor.forearmLen,
      rightUpper: this.anchor.upperArmLen,
      rightLower: this.anchor.forearmLen,
    };
    const defaultLegSeg = heightM * 0.245 * SCENE_UNITS_PER_METER;
    this._legLengths = {
      leftUpper: defaultLegSeg,
      leftLower: defaultLegSeg,
      rightUpper: defaultLegSeg,
      rightLower: defaultLegSeg,
    };
    this._hipsToHipJointY = 1.6;
    this._captureBindPose();

    // Position the avatar so its thighs rest flush on benchTopY without floating or sinking.
    this._hipsOffsetLocal = new THREE.Vector3();
    this._seatedPelvisY = this.anchor.pelvisPos[1];
    this._calibrateSeatedRoot();

    // VRM 0.x / 1.0 secondary animation (hair, bust/chest, clothing) Verlet solver.
    this.root.updateMatrixWorld(true);
    this.springRig = new CharacterSpringRig(gltfJson, resolveNode, this.modelRoot, {
      bones: this.bones,
      scale: this.anchor.scale,
    });
    this.hasSprings = this.springRig.hasSprings;
    this._springInitialized = false;
    this._benchBounds = benchColliderBounds(this.anchor);
    this._seatedColliders = null;
    if (this.springRig.hasClothingSprings) {
      this.springRig.applySeatedClothingProfile(SEATED_CLOTHING_POLICY);
      this._initSeatedColliders();
    }

    // Pre-allocated scratch buffers (zero GC in update()).
    this._vA = new THREE.Vector3();
    this._vB = new THREE.Vector3();
    this._vC = new THREE.Vector3();
    this._vD = new THREE.Vector3();
    this._qA = new THREE.Quaternion();
    this._qB = new THREE.Quaternion();
    this._qC = new THREE.Quaternion();
    this._qD = new THREE.Quaternion();
    this._qParentInv = new THREE.Quaternion();
    this._euler = new THREE.Euler(0, 0, 0, 'XYZ');

    this._ikOut = { elbow: [0, 0, 0], target: [0, 0, 0], reachRatio: 0, clamped: false };
    this._swayOut = { leanX: 0, leanZ: 0, spineYaw: 0, spinePitch: 0, chestRoll: 0 };
    this._breathOut = { spinePitch: 0, chestPitch: 0 };
    this._gazeOut = { targetX: 0, targetY: 0, targetZ: 1.5, yaw: 0, pitch: -0.35 };
    this._pedalOut = {
      leftAnklePitch: -0.16,
      rightAnklePitch: -0.16,
      leftFootX: this._pedalTargets.unaCordaX,
      rightFootX: this._pedalTargets.damperX,
    };

    this._shoulderArr = [0, 0, 0];
    this._targetArr = [0, 0, 0];
    this._hipArr = [0, 0, 0];
    this._ankleArr = [0, 0, 0];
    this._poleL = [-0.45, -0.82, 0.35];
    this._poleR = [0.45, -0.82, 0.35];
    // Knee bends forward (-Z) and upward (+Y) relative to the hip->ankle line.
    this._poleLegL = [-0.12, 0.35, -0.92];
    this._poleLegR = [0.12, 0.35, -0.92];
    this._wristLArr = [-7.5, 1.5, 5.5];
    this._wristRArr = [7.5, 1.5, 5.5];
    this._camArr = [0, 36, 103];
    this._headArr = [0, 14, 19];

    // Smoothed kinematic state
    this._smoothLeanX = 0;
    this._smoothLeanZ = -0.6;
    this._smoothYaw = 0;
    this._smoothPitch = 0.08;
    this._smoothRoll = 0;
    this._smoothGazeYaw = 0;
    this._smoothGazePitch = -0.32;
    this._smoothPedalState = { unaCorda: 0, sostenuto: 0, damper: 0 };
    this._smoothLeftFootX = this._pedalTargets.unaCordaX;
    this._elapsedTime = 0;
    this._prevEnergy = 0;
    this._smoothImpulse = 0;
    this._lastOpacity = 1;
    this._headHidden = false;
  }

  _measureHeightM(fallbackM) {
    const head = this.bones.head;
    const foot = this.bones.leftFoot || this.bones.rightFoot;
    if (head && foot) {
      const hPos = new THREE.Vector3();
      const fPos = new THREE.Vector3();
      head.getWorldPosition(hPos);
      foot.getWorldPosition(fPos);
      const measured = Math.abs(hPos.y - fPos.y) + 0.16;
      if (Number.isFinite(measured) && measured > 0.8 && measured < 2.6) {
        return measured;
      }
    }
    return fallbackM;
  }

  _captureBindPose() {
    this.root.updateMatrixWorld(true);
    for (const [name, bone] of Object.entries(this.bones)) {
      if (!bone) continue;
      this._restQuats.set(name, bone.quaternion.clone());
    }

    const p1 = new THREE.Vector3();
    const p2 = new THREE.Vector3();
    const qInv = new THREE.Quaternion();

    const captureChain = (pairs, lengthsOut) => {
      for (const [parentKey, childKey, lenKey] of pairs) {
        const pBone = this.bones[parentKey];
        const cBone = this.bones[childKey];
        if (!pBone || !cBone) continue;
        pBone.getWorldPosition(p1);
        cBone.getWorldPosition(p2);
        const worldLen = p1.distanceTo(p2);
        if (Number.isFinite(worldLen) && worldLen > 1) {
          lengthsOut[lenKey] = worldLen;
        }
        // Direction from parent to child expressed in parent bone's local rest frame.
        pBone.getWorldQuaternion(qInv).invert();
        const localDir = p2.clone().sub(p1).normalize().applyQuaternion(qInv);
        if (localDir.lengthSq() > 0.01) {
          this._restDirs.set(parentKey, localDir.normalize());
        }
      }
    };

    captureChain([
      ['leftUpperArm', 'leftLowerArm', 'leftUpper'],
      ['leftLowerArm', 'leftHand', 'leftLower'],
      ['rightUpperArm', 'rightLowerArm', 'rightUpper'],
      ['rightLowerArm', 'rightHand', 'rightLower'],
    ], this._armLengths);

    captureChain([
      ['leftUpperLeg', 'leftLowerLeg', 'leftUpper'],
      ['leftLowerLeg', 'leftFoot', 'leftLower'],
      ['rightUpperLeg', 'rightLowerLeg', 'rightUpper'],
      ['rightLowerLeg', 'rightFoot', 'rightLower'],
    ], this._legLengths);

    // Measure vertical offset between hips bone and hip sockets so thighs sit flush on benchTopY.
    const hips = this.bones.hips;
    const lLeg = this.bones.leftUpperLeg;
    const rLeg = this.bones.rightUpperLeg;
    if (hips && (lLeg || rLeg)) {
      hips.getWorldPosition(p1);
      let legY = 0;
      let count = 0;
      if (lLeg) { lLeg.getWorldPosition(p2); legY += p2.y; count++; }
      if (rLeg) { rLeg.getWorldPosition(p2); legY += p2.y; count++; }
      const diff = p1.y - (legY / count);
      if (Number.isFinite(diff) && diff >= -1.0 && diff <= 6.0) {
        this._hipsToHipJointY = diff;
      }
    }

    this._calibrateHandFrame('L');
    this._calibrateHandFrame('R');
    this._calibrateFootFrame('L');
    this._calibrateFootFrame('R');
  }

  _calibrateFootFrame(side) {
    const prefix = side === 'L' ? 'left' : 'right';
    const footBone = this.bones[`${prefix}Foot`];
    if (!footBone) return;
    const toesBone = this.bones[`${prefix}Toes`];

    const pFoot = new THREE.Vector3();
    footBone.getWorldPosition(pFoot);

    // In standing VRM bind pose, soles rest at y = 0 so pFoot.y is ankle height above sole.
    let ankleToSoleY = pFoot.y;
    let ankleToBallZ = 5.2;
    const fwdW = new THREE.Vector3(0, 0, -1);

    if (toesBone) {
      const pToes = new THREE.Vector3();
      toesBone.getWorldPosition(pToes);
      const horizX = pToes.x - pFoot.x;
      const horizZ = pToes.z - pFoot.z;
      const horizLen = Math.hypot(horizX, horizZ);
      if (Number.isFinite(horizLen) && horizLen > 1.5) {
        ankleToBallZ = Math.max(3.0, Math.min(7.0, horizLen));
        fwdW.set(horizX / horizLen, 0, horizZ / horizLen);
      }
      if (!Number.isFinite(ankleToSoleY) || ankleToSoleY < 1.5 || ankleToSoleY > 6.5) {
        ankleToSoleY = Math.max(2.4, (pFoot.y - pToes.y) + 1.2);
      }
    }
    if (!Number.isFinite(ankleToSoleY) || ankleToSoleY < 1.8 || ankleToSoleY > 6.0) {
      ankleToSoleY = 3.0;
    }

    this._footMetrics[side].ankleToSoleY = ankleToSoleY;
    this._footMetrics[side].ankleToBallZ = ankleToBallZ;

    // Build orthonormal bind-pose foot basis [X_b, Y_b, Z_b] matching canonical
    // posed frame [+X right, +Y up, -Z toes forward].
    const zBasis = fwdW.clone().negate().normalize();
    const xBasis = new THREE.Vector3().crossVectors(WORLD_UP, zBasis).normalize();
    const yBasis = new THREE.Vector3().crossVectors(zBasis, xBasis).normalize();
    const bindBasisMat = new THREE.Matrix4().makeBasis(xBasis, yBasis, zBasis);
    const qBindBasis = new THREE.Quaternion().setFromRotationMatrix(bindBasisMat);
    const qFootWorld = new THREE.Quaternion();
    footBone.getWorldQuaternion(qFootWorld);
    this._footCalib[side] = qBindBasis.invert().multiply(qFootWorld);
  }

  _calibrateHandFrame(side) {
    const isLeft = side === 'L';
    const prefix = isLeft ? 'left' : 'right';
    const handBone = this.bones[`${prefix}Hand`];
    if (!handBone) return;

    const pHand = new THREE.Vector3();
    handBone.getWorldPosition(pHand);

    const midProx = this.bones[`${prefix}MiddleProximal`] || this.bones[`${prefix}IndexProximal`];
    const midDist = this.bones[`${prefix}MiddleDistal`] || this.bones[`${prefix}IndexDistal`];
    const idxProx = this.bones[`${prefix}IndexProximal`];
    const litProx = this.bones[`${prefix}LittleProximal`];

    // Forward direction along palm from wrist to middle knuckle (bind pose, world space).
    const fwdW = new THREE.Vector3();
    let palmLen = 3.2;
    if (midProx) {
      midProx.getWorldPosition(fwdW).sub(pHand);
      const len = fwdW.length();
      if (Number.isFinite(len) && len > 0.5) palmLen = len;
    }
    if (fwdW.lengthSq() < 1e-6) {
      fwdW.set(isLeft ? -1 : 1, 0, 0);
    } else {
      fwdW.normalize();
    }

    // Measure finger length (knuckle -> distal * 1.32 for distal tip pad) for wrist offset.
    let fingerLen = 3.4;
    if (midProx && midDist) {
      const a = new THREE.Vector3();
      const b = new THREE.Vector3();
      midProx.getWorldPosition(a);
      midDist.getWorldPosition(b);
      const d = a.distanceTo(b);
      if (Number.isFinite(d) && d > 0.5) fingerLen = d * 1.32;
    }
    handTargetOffset(palmLen, fingerLen, this._wristOffsets[side]);

    // Ulnar across-palm vector (index -> pinky). In posed flat-over-keys orientation:
    // Left across = -X, fwd = -Z => fwd x across = +Y (dorsal up).
    // Right across = +X, fwd = -Z => across x fwd = +Y (dorsal up).
    const acrossW = new THREE.Vector3();
    if (idxProx && litProx) {
      const a = new THREE.Vector3();
      const b = new THREE.Vector3();
      idxProx.getWorldPosition(a);
      litProx.getWorldPosition(b);
      acrossW.copy(b).sub(a);
    }
    if (acrossW.lengthSq() < 1e-6) {
      acrossW.set(0, 0, 1);
    } else {
      acrossW.normalize();
    }

    const upW = new THREE.Vector3();
    if (isLeft) {
      upW.crossVectors(fwdW, acrossW);
    } else {
      upW.crossVectors(acrossW, fwdW);
    }
    if (upW.lengthSq() < 1e-6) {
      upW.set(0, 1, 0);
    } else {
      upW.normalize();
    }
    const downW = upW.clone().negate();

    // Build orthonormal bind-pose palm basis [X_b, Y_b, Z_b] matching canonical
    // posed frame [+X right, +Y dorsal up, -Z fingers forward].
    const zBasis = fwdW.clone().negate().normalize();
    const xBasis = new THREE.Vector3().crossVectors(upW, zBasis).normalize();
    const yBasis = new THREE.Vector3().crossVectors(zBasis, xBasis).normalize();
    const bindBasisMat = new THREE.Matrix4().makeBasis(xBasis, yBasis, zBasis);
    const qBindBasis = new THREE.Quaternion().setFromRotationMatrix(bindBasisMat);
    const qHandWorld = new THREE.Quaternion();
    handBone.getWorldQuaternion(qHandWorld);
    // Constant calibration: Q_desiredHandWorld = Q_targetPalmWorld * Q_offset.
    this._handCalib[side] = qBindBasis.invert().multiply(qHandWorld);

    // Calibrate per-finger local curl (flexion toward palmDown) and abduction axes
    // directly from bind-pose world geometry so VRM 0.x (identity rolls) and
    // VRM 1.0 / Blender (+Y along bone) rigs behave identically.
    const defaultCurlW = new THREE.Vector3().crossVectors(fwdW, downW).normalize();
    const qBoneInv = new THREE.Quaternion();
    const boneDirW = new THREE.Vector3();
    const boneCurlW = new THREE.Vector3();
    const pA = new THREE.Vector3();
    const pB = new THREE.Vector3();

    for (let f = 1; f <= 5; f++) {
      const fName = FINGER_KEY_PREFIX[f];
      const proxBone = this.bones[`${prefix}${fName}Proximal`];
      const distBone = this.bones[`${prefix}${fName}Distal`] || this.bones[`${prefix}${fName}Intermediate`];
      if (f === 1 && proxBone && distBone) {
        proxBone.getWorldPosition(pA);
        distBone.getWorldPosition(pB);
        boneDirW.copy(pB).sub(pA);
        if (boneDirW.lengthSq() > 1e-6) {
          boneDirW.normalize();
          boneCurlW.crossVectors(boneDirW, downW);
          if (boneCurlW.lengthSq() > 1e-6) {
            boneCurlW.normalize();
          } else {
            boneCurlW.copy(defaultCurlW);
          }
        } else {
          boneCurlW.copy(defaultCurlW);
        }
      } else {
        boneCurlW.copy(defaultCurlW);
      }

      for (let p = 0; p < 3; p++) {
        const key = `${prefix}${fName}${PHALANX_SUFFIX[p]}`;
        const bone = this.bones[key];
        if (!bone) continue;
        bone.getWorldQuaternion(qBoneInv).invert();
        this._fingerCurlAxes.set(key, boneCurlW.clone().applyQuaternion(qBoneInv).normalize());
        this._fingerAbdAxes.set(key, downW.clone().applyQuaternion(qBoneInv).normalize());
      }
    }
  }

  _calibrateSeatedRoot() {
    this.avatarPivot.position.set(0, 0, 0);
    this.root.updateMatrixWorld(true);
    const hips = this.bones.hips;
    if (hips) {
      const hipsWorld = new THREE.Vector3();
      hips.getWorldPosition(hipsWorld);
      this._hipsOffsetLocal.copy(hipsWorld);
    } else {
      this._hipsOffsetLocal.set(0, this.heightM * 0.52 * SCENE_UNITS_PER_METER, 0);
    }
    this._seatedPelvisY = this.anchor.benchTopY + this.anchor.thighRadius + this._hipsToHipJointY;
    this._applyRootPosition(0);
  }

  _applyRootPosition(leanX) {
    // Keep pelvis firmly planted over the bench in Z (forward engagement is
    // driven by spinePitch) and damp lateral hip slide so thighs stay on cushion.
    this.avatarPivot.position.set(
      this.anchor.pelvisPos[0] - this._hipsOffsetLocal.x + leanX * 0.45,
      this._seatedPelvisY - this._hipsOffsetLocal.y,
      this.anchor.pelvisPos[2] - this._hipsOffsetLocal.z,
    );
  }

  _initSeatedColliders() {
    const groups = ['clothing'];
    const thighR = this.anchor.thighRadius + SEATED_CLOTHING_POLICY.thighRadiusMargin;
    const lapR = thighR * SEATED_CLOTHING_POLICY.lapBridgeRadiusRatio;
    const shinR = thighR * SEATED_CLOTHING_POLICY.shinRadiusRatio;
    const b = benchColliderBounds(this.anchor, this._benchBounds);

    this._seatedColliders = {
      bench: this.springRig.addWorldCollider({
        id: 'seated-bench',
        shape: 'box',
        groups,
        enabled: b.enabled,
        min: b.min,
        max: b.max,
        topBiasMargin: SEATED_CLOTHING_POLICY.benchTopBiasMargin,
      }),
      leftThigh: this.springRig.addWorldCollider({
        id: 'seated-left-thigh',
        shape: 'capsule',
        groups,
        enabled: false,
        topBias: true,
        radius: thighR,
      }),
      rightThigh: this.springRig.addWorldCollider({
        id: 'seated-right-thigh',
        shape: 'capsule',
        groups,
        enabled: false,
        topBias: true,
        radius: thighR,
      }),
      lapBridge: this.springRig.addWorldCollider({
        id: 'seated-lap-bridge',
        shape: 'capsule',
        groups,
        enabled: false,
        topBias: true,
        radius: lapR,
      }),
      leftShin: this.springRig.addWorldCollider({
        id: 'seated-left-shin',
        shape: 'capsule',
        groups,
        enabled: false,
        radius: shinR,
      }),
      rightShin: this.springRig.addWorldCollider({
        id: 'seated-right-shin',
        shape: 'capsule',
        groups,
        enabled: false,
        radius: shinR,
      }),
    };
  }

  _syncSeatedColliders() {
    const sc = this._seatedColliders;
    if (!sc) return;

    const b = benchColliderBounds(this.anchor, this._benchBounds);
    sc.bench.enabled = b.enabled;
    sc.bench.min.set(b.min[0], b.min[1], b.min[2]);
    sc.bench.max.set(b.max[0], b.max[1], b.max[2]);

    const thighR = this.anchor.thighRadius + SEATED_CLOTHING_POLICY.thighRadiusMargin;
    const lapR = thighR * SEATED_CLOTHING_POLICY.lapBridgeRadiusRatio;
    const shinR = thighR * SEATED_CLOTHING_POLICY.shinRadiusRatio;

    const lUp = this.bones.leftUpperLeg;
    const lLo = this.bones.leftLowerLeg;
    const lFt = this.bones.leftFoot;
    const rUp = this.bones.rightUpperLeg;
    const rLo = this.bones.rightLowerLeg;
    const rFt = this.bones.rightFoot;

    const hasLThigh = Boolean(lUp && lLo);
    const hasRThigh = Boolean(rUp && rLo);

    if (hasLThigh) {
      lUp.getWorldPosition(sc.leftThigh.start);
      lLo.getWorldPosition(sc.leftThigh.end);
      sc.leftThigh.radius = thighR;
      sc.leftThigh.enabled = true;
    } else {
      sc.leftThigh.enabled = false;
    }

    if (hasRThigh) {
      rUp.getWorldPosition(sc.rightThigh.start);
      rLo.getWorldPosition(sc.rightThigh.end);
      sc.rightThigh.radius = thighR;
      sc.rightThigh.enabled = true;
    } else {
      sc.rightThigh.enabled = false;
    }

    if (hasLThigh && hasRThigh) {
      // Transverse lap bridge at mid-thigh prevents skirts from sinking into the gap between legs.
      sc.lapBridge.start.copy(sc.leftThigh.start).lerp(sc.leftThigh.end, 0.55);
      sc.lapBridge.end.copy(sc.rightThigh.start).lerp(sc.rightThigh.end, 0.55);
      sc.lapBridge.radius = lapR;
      sc.lapBridge.enabled = true;
    } else {
      sc.lapBridge.enabled = false;
    }

    if (lLo && lFt) {
      lLo.getWorldPosition(sc.leftShin.start);
      lFt.getWorldPosition(sc.leftShin.end);
      sc.leftShin.radius = shinR;
      sc.leftShin.enabled = true;
    } else {
      sc.leftShin.enabled = false;
    }

    if (rLo && rFt) {
      rLo.getWorldPosition(sc.rightShin.start);
      rFt.getWorldPosition(sc.rightShin.end);
      sc.rightShin.radius = shinR;
      sc.rightShin.enabled = true;
    } else {
      sc.rightShin.enabled = false;
    }
  }

  setPianoModel(pianoModel) {
    if (pianoModel === this.pianoModel) return;
    this.pianoModel = pianoModel;
    this.anchor = seatedAnchor(pianoModel, this.heightM);
    this._pedalTargets = pedalTargets(pianoModel);
    this._seatedPelvisY = this.anchor.benchTopY + this.anchor.thighRadius + this._hipsToHipJointY;
    this.bench.group.position.set(
      this.anchor.benchPos[0],
      this.anchor.benchPos[1],
      this.anchor.benchPos[2],
    );
    this.bench.group.visible = this.anchor.showBench;
    this._applyRootPosition(this._smoothLeanX);
    if (this.springRig?.hasSprings) {
      this.root.updateMatrixWorld(true);
      this._syncSeatedColliders();
      this.springRig.reset();
      if (this.springRig.hasClothingSprings) {
        this.springRig.settle(SEATED_CLOTHING_POLICY.settleSteps, {
          onlyGroup: 'clothing',
          liftBiasY: SEATED_CLOTHING_POLICY.settleLiftBiasY,
          stepDt: SEATED_CLOTHING_POLICY.settleStepDt,
          dragFloor: SEATED_CLOTHING_POLICY.settleDragFloor,
        });
      }
    }
  }

  _applyDeltaEuler(boneKey, rx, ry, rz) {
    const bone = this.bones[boneKey];
    const rest = this._restQuats.get(boneKey);
    if (!bone || !rest) return;
    this._euler.set(rx, ry, rz, 'XYZ');
    this._qA.setFromEuler(this._euler);
    bone.quaternion.copy(rest).multiply(this._qA);
  }

  _aimBoneTowardWorld(boneKey, targetX, targetY, targetZ) {
    const bone = this.bones[boneKey];
    const restDir = this._restDirs.get(boneKey);
    if (!bone || !restDir || !bone.parent) return;

    bone.parent.updateWorldMatrix(true, false);
    bone.getWorldPosition(this._vA);
    this._vB.set(targetX, targetY, targetZ).sub(this._vA);
    if (this._vB.lengthSq() < 1e-6) return;
    this._vB.normalize();

    // Transform desired world direction into parent's local coordinate frame.
    bone.parent.getWorldQuaternion(this._qParentInv).invert();
    this._vC.copy(this._vB).applyQuaternion(this._qParentInv).normalize();

    // Rotate restDir (expressed in bone local frame) to align with desired dir in parent frame.
    const restQuat = this._restQuats.get(boneKey);
    this._vD.copy(restDir).applyQuaternion(restQuat).normalize();
    this._qA.setFromUnitVectors(this._vD, this._vC);
    bone.quaternion.copy(this._qA).multiply(restQuat);
    bone.updateMatrixWorld(true);
  }

  _orientFoot(side, anklePitchRad) {
    const footKey = side === 'L' ? 'leftFoot' : 'rightFoot';
    const footBone = this.bones[footKey];
    const calib = this._footCalib[side];
    if (!footBone || !calib || !footBone.parent) return;

    // Positive anklePitchRad = toe down (plantarflexion) -> negative rotation around +X.
    // Negative anklePitchRad = toe up (dorsiflexion on raised pedal) -> positive rotation around +X.
    this._qA.setFromAxisAngle(WORLD_RIGHT, -anklePitchRad);
    this._qD.copy(this._qA).multiply(calib);

    footBone.parent.updateWorldMatrix(true, false);
    footBone.parent.getWorldQuaternion(this._qParentInv).invert();
    footBone.quaternion.copy(this._qParentInv).multiply(this._qD);
    footBone.updateMatrixWorld(true);
  }

  _poseLeg(side, footX, pressAmount, anklePitchRad, poleDir) {
    const isLeft = side === 'L';
    const upperKey = isLeft ? 'leftUpperLeg' : 'rightUpperLeg';
    const lowerKey = isLeft ? 'leftLowerLeg' : 'rightLowerLeg';
    const upperBone = this.bones[upperKey];
    const lowerBone = this.bones[lowerKey];
    if (!upperBone || !lowerBone) return;

    const metrics = this._footMetrics[side];
    const pt = this._pedalTargets;

    upperBone.getWorldPosition(this._vA);
    this._hipArr[0] = this._vA.x;
    this._hipArr[1] = this._vA.y;
    this._hipArr[2] = this._vA.z;

    // With pedals, keep the heel on FLOOR_Y and place the ball sole on the
    // pedal spoon top. Pitch the foot up around the ankle by the pedal height
    // so the chunky shoe rests on the blade instead of swallowing it.
    let ankleY = FLOOR_Y + metrics.ankleToSoleY - (pt.hasPedals ? pressAmount * 0.15 : 0);
    let ankleZ = pt.hasPedals ? pt.pedalTipZ + metrics.ankleToBallZ : pt.pedalTipZ;
    let footPitch = anklePitchRad;
    if (pt.hasPedals) {
      const ballZ = Math.max(2.5, metrics.ankleToBallZ);
      const soleY = Math.max(1.5, metrics.ankleToSoleY);
      const lift = Math.max(0, pt.pedalTopY - pressAmount * (pt.pedalTravelY || 0) - FLOOR_Y);
      const heelSpan = Math.max(ballZ * 1.35, 4.5);
      footPitch = -Math.asin(Math.min(0.85, lift / heelSpan));
      const sinP = Math.sin(footPitch);
      const cosP = Math.cos(footPitch);
      ankleY = FLOOR_Y + lift + sinP * ballZ + cosP * soleY;
      ankleZ = pt.pedalTipZ + cosP * ballZ - sinP * soleY;
    }

    this._ankleArr[0] = footX;
    this._ankleArr[1] = Math.max(FLOOR_Y + metrics.ankleToSoleY - 0.15, ankleY);
    this._ankleArr[2] = ankleZ;

    const L1 = isLeft ? this._legLengths.leftUpper : this._legLengths.rightUpper;
    const L2 = isLeft ? this._legLengths.leftLower : this._legLengths.rightLower;

    const ik = solveTwoBoneIK(
      this._hipArr,
      this._ankleArr,
      L1,
      L2,
      poleDir,
      this._ikOut,
    );

    this._aimBoneTowardWorld(upperKey, ik.elbow[0], ik.elbow[1], ik.elbow[2]);
    this._aimBoneTowardWorld(lowerKey, ik.target[0], ik.target[1], ik.target[2]);
    this._orientFoot(side, pt.hasPedals ? footPitch : 0);
  }

  _orientHand(side, handCtrl) {
    const handKey = side === 'L' ? 'leftHand' : 'rightHand';
    const handBone = this.bones[handKey];
    const calib = this._handCalib[side];
    if (!handBone || !calib || !handBone.parent) return;

    const yaw = Number(handCtrl?.wristYaw) || 0;
    const pitch = Number(handCtrl?.wristPitch) || 0;
    const rollSign = handCtrl?.rig?.rollSign ?? (side === 'L' ? -1 : 1);
    const roll = (Number(handCtrl?.roll) || 0) * rollSign;

    // Target palm orientation in world space: flat over keys (-Z forward, +Y dorsal up)
    // modulated by RiggedHand's solved wristYaw, wristPitch, and forearm roll.
    this._qA.setFromAxisAngle(WORLD_UP, yaw);
    this._qB.setFromAxisAngle(WORLD_RIGHT, pitch);
    this._qC.setFromAxisAngle(WORLD_FORWARD_Z, roll);
    this._qD.copy(this._qA).multiply(this._qB).multiply(this._qC).multiply(calib);

    handBone.parent.updateWorldMatrix(true, false);
    handBone.parent.getWorldQuaternion(this._qParentInv).invert();
    handBone.quaternion.copy(this._qParentInv).multiply(this._qD);
    handBone.updateMatrixWorld(true);
  }

  _poseArm(side, handCtrl, poleDir) {
    const wristPos = handCtrl?.pos;
    if (!wristPos) return;
    const isLeft = side === 'L';
    const upperKey = isLeft ? 'leftUpperArm' : 'rightUpperArm';
    const lowerKey = isLeft ? 'leftLowerArm' : 'rightLowerArm';
    const upperBone = this.bones[upperKey];
    const lowerBone = this.bones[lowerKey];
    if (!upperBone || !lowerBone) return;

    upperBone.getWorldPosition(this._vA);
    this._shoulderArr[0] = this._vA.x;
    this._shoulderArr[1] = this._vA.y;
    this._shoulderArr[2] = this._vA.z;

    const wOff = this._wristOffsets[side];
    this._targetArr[0] = wristPos.x + wOff[0];
    this._targetArr[1] = wristPos.y + wOff[1];
    this._targetArr[2] = wristPos.z + wOff[2];

    const L1 = isLeft ? this._armLengths.leftUpper : this._armLengths.rightUpper;
    const L2 = isLeft ? this._armLengths.leftLower : this._armLengths.rightLower;

    const ik = solveTwoBoneIK(
      this._shoulderArr,
      this._targetArr,
      L1,
      L2,
      poleDir,
      this._ikOut,
    );

    this._aimBoneTowardWorld(upperKey, ik.elbow[0], ik.elbow[1], ik.elbow[2]);
    this._aimBoneTowardWorld(lowerKey, ik.target[0], ik.target[1], ik.target[2]);
    this._orientHand(side, handCtrl);
  }

  _poseFingers(side, handCtrl) {
    if (!this.hasFingers || !handCtrl?.curls) return;
    const sidePrefix = side === 'L' ? 'left' : 'right';
    const curls = handCtrl.curls;
    const abduction = handCtrl.abduction;

    for (let f = 1; f <= 5; f++) {
      const fCurls = curls[f];
      if (!fCurls) continue;
      const fName = FINGER_KEY_PREFIX[f];
      const abd = Number(abduction?.[f]) || 0;
      const curlScale = f === 1 ? 0.65 : 1.0;

      for (let p = 0; p < 3; p++) {
        const key = `${sidePrefix}${fName}${PHALANX_SUFFIX[p]}`;
        const bone = this.bones[key];
        const rest = this._restQuats.get(key);
        const curlAxis = this._fingerCurlAxes.get(key);
        if (!bone || !rest || !curlAxis) continue;

        const c = Math.max(-0.4, Math.min(1.5, (Number(fCurls[p]) || 0) * curlScale));
        this._qA.setFromAxisAngle(curlAxis, c);

        if (p === 0 && Math.abs(abd) > 1e-4) {
          const abdAxis = this._fingerAbdAxes.get(key);
          if (abdAxis) {
            this._qB.setFromAxisAngle(abdAxis, Math.max(-0.6, Math.min(0.6, abd)));
            bone.quaternion.copy(rest).multiply(this._qB).multiply(this._qA);
            continue;
          }
        }
        bone.quaternion.copy(rest).multiply(this._qA);
      }
    }
  }

  _applyVisibilityPolicy(presetName, camera) {
    if (camera?.position) {
      this._camArr[0] = camera.position.x;
      this._camArr[1] = camera.position.y;
      this._camArr[2] = camera.position.z;
    }
    if (this.bones.head) {
      this.bones.head.getWorldPosition(this._vA);
      this._headArr[0] = this._vA.x;
      this._headArr[1] = this._vA.y;
      this._headArr[2] = this._vA.z;
    }

    const policy = characterVisibilityPolicy(presetName, this._camArr, this._headArr);

    // Hide head cleanly via bone scale when top/close/near-head would occlude keys.
    const hideHead = !policy.showHead;
    if (hideHead !== this._headHidden && this.bones.head) {
      this._headHidden = hideHead;
      const s = hideHead ? 0.0001 : 1.0;
      this.bones.head.scale.setScalar(s);
      // Reset hair spring tails when restoring head from 0.0001 scale to prevent explosion.
      if (!hideHead && this.springRig?.hasSprings) {
        this.root.updateMatrixWorld(true);
        this.springRig.reset('hair');
      }
    }

    if (Math.abs(policy.opacity - this._lastOpacity) > 0.01) {
      this._lastOpacity = policy.opacity;
      const faded = policy.opacity < 0.99;
      for (let i = 0; i < this.materials.length; i++) {
        const mat = this.materials[i];
        mat.opacity = mat.userData._baseOpacity * policy.opacity;
        mat.transparent = faded || mat.userData._baseTransparent;
        mat.depthWrite = faded ? false : mat.userData._baseDepthWrite;
      }
    }
  }

  /**
   * Zero-allocation per-frame pose update synchronized with `hands`, `pedals`,
   * and active camera preset.
   */
  update(dt, { hands = null, pedals = null, camera = null, preset = 'perform', energy = 0 } = {}) {
    const step = Math.min(Math.max(dt || 0.016, 0.001), 0.1);
    const alpha = 1 - Math.exp(-9.0 * step);
    const pedalAlpha = 1 - Math.exp(-18.0 * step);
    this._elapsedTime += step;

    const e = Math.min(1, Math.max(0, Number(energy) || 0));
    const energyDelta = Math.max(0, e - this._prevEnergy);
    this._prevEnergy = e;
    this._smoothImpulse = Math.min(1, this._smoothImpulse * Math.exp(-7.0 * step) + energyDelta * 1.4);

    // Note attacks nudge the chest spring chain directly instead of pitching the
    // whole torso, so the bust jiggles without shaking upper body and head.
    if (this.springRig?.hasSprings && energyDelta > 0.02) {
      const k = Math.min(1, energyDelta / 0.5);
      this.root.getWorldQuaternion(this._qA);
      this._vA.set(0, 0, -1).applyQuaternion(this._qA);
      this.springRig.push('chest', this._vA.multiplyScalar(0.010 * k));
    }


    const posL = hands?.L?.pos;
    const posR = hands?.R?.pos;
    this._wristLArr[0] = posL ? posL.x : -7.5;
    this._wristLArr[1] = posL ? posL.y : 1.5;
    this._wristLArr[2] = posL ? posL.z : 5.5;
    this._wristRArr[0] = posR ? posR.x : 7.5;
    this._wristRArr[1] = posR ? posR.y : 1.5;
    this._wristRArr[2] = posR ? posR.z : 5.5;

    // 1. Torso sway, subtle breathing/strike impulse & seated pelvis placement
    const sway = torsoSway(this._wristLArr[0], this._wristRArr[0], e, this._swayOut);
    const breath = torsoBreathing(this._elapsedTime, e, this._smoothImpulse, this._breathOut);
    this._smoothLeanX += (sway.leanX - this._smoothLeanX) * alpha;
    this._smoothLeanZ += (sway.leanZ - this._smoothLeanZ) * alpha;
    this._smoothYaw += (sway.spineYaw - this._smoothYaw) * alpha;
    this._smoothPitch += (sway.spinePitch - this._smoothPitch) * alpha;
    this._smoothRoll += (sway.chestRoll - this._smoothRoll) * alpha;

    // After GLTFLoader, VRM 0.x local forward is -Z (yaw 0) while VRM 1.0 / glTF
    // local forward is +Z (rotated PI around Y). `forwardSign` aligns local X/Z
    // rotations (torso pitch/roll, gaze pitch) for both.
    const forwardSign = this.format === 'vrm0' ? 1 : -1;

    this._applyRootPosition(this._smoothLeanX);
    this._applyDeltaEuler(
      'spine',
      -forwardSign * (this._smoothPitch * 0.55 + breath.spinePitch),
      this._smoothYaw * 0.55,
      forwardSign * this._smoothRoll * 0.5,
    );
    this._applyDeltaEuler(
      'chest',
      -forwardSign * (this._smoothPitch * 0.45 + breath.chestPitch),
      this._smoothYaw * 0.45,
      forwardSign * this._smoothRoll * 0.5,
    );

    // 2. Smooth pedal state & 2-bone leg IK targeting heel-on-floor + ball-on-pedal
    const rawUna = pedals?.unaCorda ? Number(pedals.unaCorda) : 0;
    const rawSos = pedals?.sostenuto ? Number(pedals.sostenuto) : 0;
    const rawDmp = pedals?.damper ? Number(pedals.damper) : 0;
    this._smoothPedalState.unaCorda += (rawUna - this._smoothPedalState.unaCorda) * pedalAlpha;
    this._smoothPedalState.sostenuto += (rawSos - this._smoothPedalState.sostenuto) * pedalAlpha;
    this._smoothPedalState.damper += (rawDmp - this._smoothPedalState.damper) * pedalAlpha;

    const foot = pedalFootAngles(this._smoothPedalState, this._pedalOut);
    const targetLeftX = this._pedalTargets.hasPedals ? foot.leftFootX : this._pedalTargets.unaCordaX;
    const targetRightX = this._pedalTargets.hasPedals ? foot.rightFootX : this._pedalTargets.damperX;
    this._smoothLeftFootX += (targetLeftX - this._smoothLeftFootX) * alpha;

    this.root.updateMatrixWorld(true);
    if (this.hasLegChain) {
      const leftPress = Math.max(this._smoothPedalState.unaCorda, this._smoothPedalState.sostenuto);
      this._poseLeg('L', this._smoothLeftFootX, leftPress, foot.leftAnklePitch, this._poleLegL);
      this._poseLeg('R', targetRightX, this._smoothPedalState.damper, foot.rightAnklePitch, this._poleLegR);
    } else {
      this._applyDeltaEuler('leftUpperLeg', forwardSign * 1.45, 0, 0);
      this._applyDeltaEuler('rightUpperLeg', forwardSign * 1.45, 0, 0);
      this._applyDeltaEuler('leftLowerLeg', forwardSign * -1.42, 0, 0);
      this._applyDeltaEuler('rightLowerLeg', forwardSign * -1.42, 0, 0);
      this._applyDeltaEuler('leftFoot', forwardSign * -foot.leftAnklePitch, 0, 0);
      this._applyDeltaEuler('rightFoot', forwardSign * -foot.rightAnklePitch, 0, 0);
    }

    // 3. Head gaze tracking the active playing region
    const gaze = headGazeTarget(this._wristLArr, this._wristRArr, 0.5, this._gazeOut);
    this._smoothGazeYaw += (gaze.yaw - this._smoothGazeYaw) * alpha;
    this._smoothGazePitch += (gaze.pitch - this._smoothGazePitch) * alpha;
    this._applyDeltaEuler('neck', forwardSign * this._smoothGazePitch * 0.35, this._smoothGazeYaw * 0.4, 0);
    this._applyDeltaEuler('head', forwardSign * this._smoothGazePitch * 0.65, this._smoothGazeYaw * 0.6, 0);

    // 4. 2-bone arm IK locked onto live wrist positions from hands.js
    this.root.updateMatrixWorld(true);
    if (this.hasArmChain) {
      if (hands?.L?.pos) this._poseArm('L', hands.L, this._poleL);
      if (hands?.R?.pos) this._poseArm('R', hands.R, this._poleR);
    }

    // 5. Finger articulation from RiggedHand curls
    if (hands?.L) this._poseFingers('L', hands.L);
    if (hands?.R) this._poseFingers('R', hands.R);

    // 6. Camera-preset occlusion & near-head protection (applies head scale)
    this._applyVisibilityPolicy(preset, camera);

    // 7. VRM spring-bone secondary animation (hair, bust & seated clothing).
    // Seed tails after the first seated pose frame and warm-start clothing
    // colliders so skirts drape calmly onto the bench and thighs without whip.
    if (this.springRig?.hasSprings) {
      this.root.updateMatrixWorld(true);
      this._syncSeatedColliders();
      if (!this._springInitialized) {
        this.springRig.reset();
        if (this.springRig.hasClothingSprings) {
          this.springRig.settle(SEATED_CLOTHING_POLICY.settleSteps, {
            onlyGroup: 'clothing',
            liftBiasY: SEATED_CLOTHING_POLICY.settleLiftBiasY,
            stepDt: SEATED_CLOTHING_POLICY.settleStepDt,
            dragFloor: SEATED_CLOTHING_POLICY.settleDragFloor,
          });
        }
        this._springInitialized = true;
      } else {
        this.springRig.update(step, { skipHair: this._headHidden });
      }
    }
  }

  dispose() {
    this.bench.dispose();
    const disposedGeo = new Set();
    const disposedMat = new Set();
    const disposedTex = new Set();

    this.modelRoot.traverse((obj) => {
      if (obj.geometry && !disposedGeo.has(obj.geometry)) {
        disposedGeo.add(obj.geometry);
        obj.geometry.dispose();
      }
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat || disposedMat.has(mat)) continue;
        disposedMat.add(mat);
        for (const val of Object.values(mat)) {
          if (val && val.isTexture && !disposedTex.has(val)) {
            disposedTex.add(val);
            val.dispose();
          }
        }
        mat.dispose();
      }
    });
    if (this.root.parent) {
      this.root.parent.remove(this.root);
    }
  }
}
