// Three.js VRM/GLB pianist character rig, procedural bench, and zero-alloc
// per-frame kinematic solver (WebGPU + WebGL 2 compatible).

import * as THREE from 'three';
import {
  SCENE_UNITS_PER_METER,
  FLOOR_Y,
  seatedAnchor,
  handTargetOffset,
  solveTwoBoneIK,
  torsoSway,
  headGazeTarget,
  pedalFootAngles,
  characterVisibilityPolicy,
} from './characterpolicy.js';
import { extractHumanoidBones, vrmFacingYaw } from './characterbones.js';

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

    // Estimate standing height in metres from head/hips/foot rest positions.
    this.modelRoot.updateMatrixWorld(true);
    const heightM = this._measureHeightM(preset?.defaultHeightM || 1.65);
    this.heightM = heightM;
    this.anchor = seatedAnchor(pianoModel, heightM);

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

    // Capture bind-pose quaternions, hand frames, finger axes, and segment lengths.
    this._restQuats = new Map();
    this._restDirs = new Map();
    this._handCalib = { L: null, R: null };
    this._wristOffsets = { L: [0, 0, 0], R: [0, 0, 0] };
    this._fingerCurlAxes = new Map();
    this._fingerAbdAxes = new Map();
    this._armLengths = {
      leftUpper: this.anchor.upperArmLen,
      leftLower: this.anchor.forearmLen,
      rightUpper: this.anchor.upperArmLen,
      rightLower: this.anchor.forearmLen,
    };
    this._captureBindPose();

    // Position the avatar so its hips sit directly on anchor.pelvisPos.
    this._hipsOffsetLocal = new THREE.Vector3();
    this._calibrateSeatedRoot();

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
    this._gazeOut = { targetX: 0, targetY: 0, targetZ: 1.5, yaw: 0, pitch: -0.35 };
    this._pedalOut = { leftAnklePitch: 0, rightAnklePitch: 0, leftFootX: -3.2, rightFootX: 3.2 };

    this._shoulderArr = [0, 0, 0];
    this._targetArr = [0, 0, 0];
    this._poleL = [-0.45, -0.82, 0.35];
    this._poleR = [0.45, -0.82, 0.35];
    this._wristLArr = [-7.5, 1.5, 5.5];
    this._wristRArr = [7.5, 1.5, 5.5];
    this._camArr = [0, 36, 103];
    this._headArr = [0, 14, 22];

    // Smoothed kinematic state
    this._smoothLeanX = 0;
    this._smoothLeanZ = -0.6;
    this._smoothYaw = 0;
    this._smoothPitch = 0.08;
    this._smoothRoll = 0;
    this._smoothGazeYaw = 0;
    this._smoothGazePitch = -0.32;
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

    const pairs = [
      ['leftUpperArm', 'leftLowerArm', 'leftUpper'],
      ['leftLowerArm', 'leftHand', 'leftLower'],
      ['rightUpperArm', 'rightLowerArm', 'rightUpper'],
      ['rightLowerArm', 'rightHand', 'rightLower'],
    ];
    const p1 = new THREE.Vector3();
    const p2 = new THREE.Vector3();
    const qInv = new THREE.Quaternion();

    for (const [parentKey, childKey, lenKey] of pairs) {
      const pBone = this.bones[parentKey];
      const cBone = this.bones[childKey];
      if (!pBone || !cBone) continue;
      pBone.getWorldPosition(p1);
      cBone.getWorldPosition(p2);
      const worldLen = p1.distanceTo(p2);
      if (Number.isFinite(worldLen) && worldLen > 1) {
        this._armLengths[lenKey] = worldLen;
      }
      // Direction from parent to child expressed in parent bone's local rest frame.
      pBone.getWorldQuaternion(qInv).invert();
      const localDir = p2.clone().sub(p1).normalize().applyQuaternion(qInv);
      if (localDir.lengthSq() > 0.01) {
        this._restDirs.set(parentKey, localDir.normalize());
      }
    }

    this._calibrateHandFrame('L');
    this._calibrateHandFrame('R');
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
    this._applyRootPosition(0, 0);
  }

  _applyRootPosition(leanX, leanZ) {
    this.avatarPivot.position.set(
      this.anchor.pelvisPos[0] - this._hipsOffsetLocal.x + leanX,
      this.anchor.pelvisPos[1] - this._hipsOffsetLocal.y,
      this.anchor.pelvisPos[2] - this._hipsOffsetLocal.z + leanZ,
    );
  }

  setPianoModel(pianoModel) {
    if (pianoModel === this.pianoModel) return;
    this.pianoModel = pianoModel;
    this.anchor = seatedAnchor(pianoModel, this.heightM);
    this.bench.group.position.set(
      this.anchor.benchPos[0],
      this.anchor.benchPos[1],
      this.anchor.benchPos[2],
    );
    this.bench.group.visible = this.anchor.showBench;
    this._applyRootPosition(this._smoothLeanX, this._smoothLeanZ);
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

    const posL = hands?.L?.pos;
    const posR = hands?.R?.pos;
    this._wristLArr[0] = posL ? posL.x : -7.5;
    this._wristLArr[1] = posL ? posL.y : 1.5;
    this._wristLArr[2] = posL ? posL.z : 5.5;
    this._wristRArr[0] = posR ? posR.x : 7.5;
    this._wristRArr[1] = posR ? posR.y : 1.5;
    this._wristRArr[2] = posR ? posR.z : 5.5;

    // 1. Torso sway & seated pelvis placement
    const sway = torsoSway(this._wristLArr[0], this._wristRArr[0], energy, this._swayOut);
    this._smoothLeanX += (sway.leanX - this._smoothLeanX) * alpha;
    this._smoothLeanZ += (sway.leanZ - this._smoothLeanZ) * alpha;
    this._smoothYaw += (sway.spineYaw - this._smoothYaw) * alpha;
    this._smoothPitch += (sway.spinePitch - this._smoothPitch) * alpha;
    this._smoothRoll += (sway.chestRoll - this._smoothRoll) * alpha;

    // After GLTFLoader, VRM 0.x local forward is -Z (yaw 0) while VRM 1.0 / glTF
    // local forward is +Z (rotated PI around Y). `forwardSign` aligns local X/Z
    // rotations (torso pitch/roll, thigh/knee/ankle flexion, gaze pitch) for both.
    const forwardSign = this.format === 'vrm0' ? 1 : -1;

    this._applyRootPosition(this._smoothLeanX, this._smoothLeanZ);
    this._applyDeltaEuler(
      'spine',
      -forwardSign * this._smoothPitch * 0.55,
      this._smoothYaw * 0.55,
      forwardSign * this._smoothRoll * 0.5,
    );
    this._applyDeltaEuler(
      'chest',
      -forwardSign * this._smoothPitch * 0.45,
      this._smoothYaw * 0.45,
      forwardSign * this._smoothRoll * 0.5,
    );

    // 2. Seated legs + pedal ankle articulation
    // Positive X-pitch swings a -Y thigh toward -Z (VRM 0.x forward); negative
    // X-pitch swings it toward +Z (VRM 1.0 forward). Knees counter-rotate so shins
    // drop vertically toward the pedals.
    const foot = pedalFootAngles(pedals, this._pedalOut);
    this._applyDeltaEuler('leftUpperLeg', forwardSign * 1.45, 0, 0);
    this._applyDeltaEuler('rightUpperLeg', forwardSign * 1.45, 0, 0);
    this._applyDeltaEuler('leftLowerLeg', forwardSign * -1.42, 0, 0);
    this._applyDeltaEuler('rightLowerLeg', forwardSign * -1.42, 0, 0);
    this._applyDeltaEuler('leftFoot', forwardSign * -foot.leftAnklePitch, 0, 0);
    this._applyDeltaEuler('rightFoot', forwardSign * -foot.rightAnklePitch, 0, 0);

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

    // 6. Camera-preset occlusion & near-head protection
    this._applyVisibilityPolicy(preset, camera);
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
