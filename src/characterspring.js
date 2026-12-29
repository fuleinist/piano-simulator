// Zero-allocation Three.js Verlet spring-bone solver for VRM 0.x & VRM 1.0
// secondary animation (hair, bust/chest, clothing) with VRM sphere/capsule
// colliders, procedural world-space box/capsule/sphere colliders, segment
// midpoint collision, directional seated skirt rest-pose pre-folding,
// circumferential skirt-ring cohesion, and scale-invariant physics
// (WebGPU + WebGL 2 compatible).

import * as THREE from 'three';
import { extractSpringBones } from './characterspringparser.js';
import {
  SEATED_CLOTHING_POLICY,
  seatedSkirtRestBias,
  computeSkirtRingConstraint,
} from './characterpolicy.js';

const MAX_DT = 0.05;
const MAX_SUBSTEP = 1 / 60;
const MAX_SUBSTEPS = 4;
const DEFAULT_LEAF_LEN_M = 0.07;

const SKIRT_INCLUDE_RE = /(?:skirt|dress|hem|apron|frill|coat|gown|pleat)/i;
const UPPER_ACCESSORY_RE = /(?:tie|scarf|collar|sleeve|hood|cape|ribbon_?(?:head|hair|neck)|necktie|bow_?tie)/i;
const WORLD_X = new THREE.Vector3(1, 0, 0);
const WORLD_Z = new THREE.Vector3(0, 0, 1);

/**
 * Runtime Verlet spring-bone solver operating on parsed VRM 0.x / 1.0 chains.
 * All hot-path math uses pre-allocated scratch vectors, quaternions, and
 * matrices to guarantee zero per-frame GC allocations.
 */
export class CharacterSpringRig {
  constructor(gltfJson, resolveNode, modelRoot, { bones = null, scale = 1.0 } = {}) {
    this.modelRoot = modelRoot || null;
    this.scale = Number.isFinite(scale) && scale > 1e-4 ? scale : 1.0;
    this._hipsBone = bones?.hips || null;
    this._seatedBiasActive = false;
    this._seatedPolicy = SEATED_CLOTHING_POLICY;

    const parsed = extractSpringBones(gltfJson, resolveNode, { bones });
    this.format = parsed.format;

    // Pre-allocated scratch buffers (zero GC in update()).
    this._headW = new THREE.Vector3();
    this._headBW = new THREE.Vector3();
    this._currW = new THREE.Vector3();
    this._prevW = new THREE.Vector3();
    this._nextW = new THREE.Vector3();
    this._tailAW = new THREE.Vector3();
    this._tailBW = new THREE.Vector3();
    this._ringDiff = new THREE.Vector3();
    this._ringPrevDelta = new THREE.Vector3();
    this._midW = new THREE.Vector3();
    this._midBeforeW = new THREE.Vector3();
    this._boxClamped = new THREE.Vector3();
    this._restAxisW = new THREE.Vector3();
    this._dirW = new THREE.Vector3();
    this._dirParent = new THREE.Vector3();
    this._restParent = new THREE.Vector3();
    this._inertia = new THREE.Vector3();
    this._stiff = new THREE.Vector3();
    this._grav = new THREE.Vector3();
    this._segAB = new THREE.Vector3();
    this._segAP = new THREE.Vector3();
    this._closest = new THREE.Vector3();
    this._push = new THREE.Vector3();
    this._kickAxis = new THREE.Vector3();
    this._hipsPosW = new THREE.Vector3();
    this._rootPosW = new THREE.Vector3();
    this._kickQ = new THREE.Quaternion();
    this._biasQ = new THREE.Quaternion();
    this._parentQ = new THREE.Quaternion();
    this._parentQInv = new THREE.Quaternion();
    this._qDelta = new THREE.Quaternion();
    this._identityQ = new THREE.Quaternion();
    this._centerInv = new THREE.Matrix4();
    this._centerInvB = new THREE.Matrix4();
    this._skirtBiasOut = { pitchForward: 0, flareX: 0, flareZ: 0, weight: 0 };

    // Runtime VRM-authored collider records with pre-allocated world-space caches.
    this.colliders = parsed.colliders.map((c) => ({
      node: c.node,
      shape: c.shape,
      offset: new THREE.Vector3(c.offset[0], c.offset[1], c.offset[2]),
      tail: c.tail ? new THREE.Vector3(c.tail[0], c.tail[1], c.tail[2]) : null,
      radius: c.radius,
      worldCenter: new THREE.Vector3(),
      worldTail: new THREE.Vector3(),
      worldRadius: c.radius * this.scale,
    }));

    // Procedural world-space colliders (e.g. piano bench box, seated thigh/lap/shin capsules).
    this.worldColliders = [];
    // Phase 2 circumferential neighbor-chain cohesion links for radial skirt rings.
    this.clothingRingLinks = [];

    if (this.modelRoot && typeof this.modelRoot.updateMatrixWorld === 'function') {
      this.modelRoot.updateMatrixWorld(true);
    }

    const tmpHead = new THREE.Vector3();
    const tmpTail = new THREE.Vector3();
    const tmpQInv = new THREE.Quaternion();

    this.chains = parsed.chains.map((chain) => {
      const joints = chain.joints.map((j) => {
        const initialLocalRotation = j.node.quaternion.clone();
        j.node.getWorldPosition(tmpHead);
        j.node.getWorldQuaternion(tmpQInv).invert();

        let boneLengthM = DEFAULT_LEAF_LEN_M;
        const boneAxisLocal = new THREE.Vector3(0, -1, 0);

        if (j.childNode) {
          j.childNode.getWorldPosition(tmpTail);
          const worldLen = tmpHead.distanceTo(tmpTail);
          if (Number.isFinite(worldLen) && worldLen > 1e-5) {
            boneLengthM = Math.max(0.005, worldLen / this.scale);
            boneAxisLocal.copy(tmpTail).sub(tmpHead).normalize().applyQuaternion(tmpQInv).normalize();
          }
        } else if (j.node.position.lengthSq() > 1e-6) {
          // Virtual leaf tail extends along parent->node direction expressed in node local frame.
          boneAxisLocal.copy(j.node.position).normalize().applyQuaternion(initialLocalRotation.clone().invert()).normalize();
        } else {
          // Fallback downward world axis in node local frame.
          boneAxisLocal.set(0, -1, 0).applyQuaternion(tmpQInv).normalize();
        }

        if (boneAxisLocal.lengthSq() < 1e-6) {
          boneAxisLocal.set(0, -1, 0);
        }

        return {
          node: j.node,
          childNode: j.childNode,
          isLeaf: j.isLeaf,
          stiffness: j.stiffness,
          dragForce: j.dragForce,
          gravityPower: j.gravityPower,
          gravityDir: new THREE.Vector3(j.gravityDir[0], j.gravityDir[1], j.gravityDir[2]),
          hitRadius: j.hitRadius,
          initialLocalRotation,
          boneAxisLocal,
          boneLengthM,
          seatedPitchForward: 0,
          seatedFlareX: 0,
          seatedFlareZ: 0,
          collidingWorld: false,
          prevTail: new THREE.Vector3(),
          currentTail: new THREE.Vector3(),
        };
      });

      return {
        name: chain.name,
        group: chain.group,
        isSkirt: false,
        skirtAzimuth: 0,
        skirtRelX: 0,
        skirtRelZ: 0,
        centerNode: chain.centerNode,
        colliderIndices: chain.colliderIndices,
        joints,
      };
    });

    this.hasSprings = this.chains.length > 0;
    this.hasClothingSprings = this.chains.some((c) => c.group === 'clothing');
    this.jointCount = this.chains.reduce((sum, c) => sum + c.joints.length, 0);

    if (this.hasSprings) {
      this.reset();
    }
  }

  /**
   * Register a procedural world-space collider (`'box'`, `'capsule'`, or
   * `'sphere'`) targeting specific semantic spring groups (default `['clothing']`).
   * Returns the live handle so callers can update its coordinates in-place per
   * frame with zero allocations.
   */
  addWorldCollider(spec = {}) {
    const shape = spec.shape === 'box' || spec.shape === 'capsule' ? spec.shape : 'sphere';
    const groupList = Array.isArray(spec.groups) && spec.groups.length > 0
      ? spec.groups
      : ['clothing'];
    const handle = {
      id: typeof spec.id === 'string' ? spec.id : `world-col-${this.worldColliders.length}`,
      shape,
      enabled: spec.enabled !== false,
      groups: new Set(groupList),
      min: new THREE.Vector3(
        Number(spec.min?.[0]) || 0,
        Number(spec.min?.[1]) || 0,
        Number(spec.min?.[2]) || 0,
      ),
      max: new THREE.Vector3(
        Number(spec.max?.[0]) || 0,
        Number(spec.max?.[1]) || 0,
        Number(spec.max?.[2]) || 0,
      ),
      start: new THREE.Vector3(
        Number(spec.start?.[0]) || 0,
        Number(spec.start?.[1]) || 0,
        Number(spec.start?.[2]) || 0,
      ),
      end: new THREE.Vector3(
        Number(spec.end?.[0]) || 0,
        Number(spec.end?.[1]) || 0,
        Number(spec.end?.[2]) || 0,
      ),
      center: new THREE.Vector3(
        Number(spec.center?.[0]) || 0,
        Number(spec.center?.[1]) || 0,
        Number(spec.center?.[2]) || 0,
      ),
      radius: Math.max(0, Number(spec.radius) || 0),
      topBiasMargin: Number.isFinite(spec.topBiasMargin) ? spec.topBiasMargin : 2.5,
      topBias: Boolean(spec.topBias),
    };
    this.worldColliders.push(handle);
    return handle;
  }

  _isSkirtChain(chain, hipsY) {
    if (chain.group !== 'clothing' || chain.joints.length === 0) return false;
    const label = `${chain.name || ''} ${chain.joints[0].node?.name || ''}`;
    if (UPPER_ACCESSORY_RE.test(label) && !SKIRT_INCLUDE_RE.test(label)) {
      return false;
    }
    if (Number.isFinite(hipsY)) {
      chain.joints[0].node.getWorldPosition(this._rootPosW);
      // Exclude neck/shoulder-level clothing (scarves, collars, ribbons) unless explicitly skirted.
      if (this._rootPosW.y > hipsY + 0.25 * this.scale && !SKIRT_INCLUDE_RE.test(label)) {
        return false;
      }
    }
    return true;
  }

  _buildClothingRingLinks() {
    this.clothingRingLinks.length = 0;
    const skirtChains = [];
    for (let c = 0; c < this.chains.length; c++) {
      if (this.chains[c].isSkirt && this.chains[c].joints.length > 0) {
        skirtChains.push(this.chains[c]);
      }
    }
    if (skirtChains.length < 2) return;

    // Sort radially around the pelvis (-PI..+PI, 0 = dead front -Z).
    skirtChains.sort((a, b) => a.skirtAzimuth - b.skirtAzimuth);

    // Build pairs between consecutive azimuthal neighbors (wrap around when >= 3 chains form a ring).
    const pairCount = skirtChains.length >= 3 ? skirtChains.length : 1;
    const tmpA = new THREE.Vector3();
    const tmpB = new THREE.Vector3();

    for (let i = 0; i < pairCount; i++) {
      const chainA = skirtChains[i];
      const chainB = skirtChains[(i + 1) % skirtChains.length];
      if (chainA === chainB) continue;

      let dAz = Math.abs(chainB.skirtAzimuth - chainA.skirtAzimuth);
      if (dAz > Math.PI) dAz = Math.PI * 2 - dAz;
      // Never pair chains across opposite sides of the body (e.g. front directly to back).
      if (dAz > Math.PI * 0.78) continue;

      const sharedDepth = Math.min(chainA.joints.length, chainB.joints.length);
      for (let j = 0; j < sharedDepth; j++) {
        const jointA = chainA.joints[j];
        const jointB = chainB.joints[j];
        this._computeUnbiasedRestTailWorld(jointA, tmpA);
        this._computeUnbiasedRestTailWorld(jointB, tmpB);
        const restDistM = tmpA.distanceTo(tmpB) / this.scale;
        if (!Number.isFinite(restDistM) || restDistM < 0.005 || restDistM > 0.65) continue;

        this.clothingRingLinks.push({
          chainA,
          jointA,
          chainB,
          jointB,
          standingRestDistM: restDistM,
          restDistM,
        });
      }
    }
  }

  _recalibrateClothingRingRestDistances() {
    const links = this.clothingRingLinks;
    if (links.length === 0) return;
    const invScale = 1 / this.scale;
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      const { chainA, jointA, chainB, jointB } = link;
      if (chainA.centerNode) {
        chainA.centerNode.updateWorldMatrix(true, false);
        this._tailAW.copy(jointA.currentTail).applyMatrix4(chainA.centerNode.matrixWorld);
      } else {
        this._tailAW.copy(jointA.currentTail);
      }
      if (chainB.centerNode) {
        chainB.centerNode.updateWorldMatrix(true, false);
        this._tailBW.copy(jointB.currentTail).applyMatrix4(chainB.centerNode.matrixWorld);
      } else {
        this._tailBW.copy(jointB.currentTail);
      }
      const seatedDistM = this._tailAW.distanceTo(this._tailBW) * invScale;
      if (Number.isFinite(seatedDistM) && seatedDistM >= 0.005) {
        link.restDistM = seatedDistM;
      }
    }
  }

  _computeUnbiasedRestTailWorld(joint, outW) {
    const node = joint.node;
    node.updateWorldMatrix(true, false);
    node.getWorldPosition(this._headW);
    if (node.parent) {
      node.parent.updateWorldMatrix(true, false);
      node.parent.getWorldQuaternion(this._parentQ);
    } else {
      this._parentQ.copy(this._identityQ);
    }
    this._restAxisW
      .copy(joint.boneAxisLocal)
      .applyQuaternion(joint.initialLocalRotation)
      .applyQuaternion(this._parentQ)
      .normalize();
    outW.copy(this._headW).addScaledVector(this._restAxisW, joint.boneLengthM * this.scale);
  }

  _applySeatedRestBias(restAxisW, joint) {
    const pitchX = joint.seatedPitchForward - joint.seatedFlareZ;
    if (Math.abs(pitchX) > 1e-5) {
      this._biasQ.setFromAxisAngle(WORLD_X, pitchX);
      restAxisW.applyQuaternion(this._biasQ);
    }
    if (Math.abs(joint.seatedFlareX) > 1e-5) {
      this._biasQ.setFromAxisAngle(WORLD_Z, joint.seatedFlareX);
      restAxisW.applyQuaternion(this._biasQ);
    }
    restAxisW.normalize();
  }

  /**
   * Apply seated-clothing drape guardrails (gravity floor, relaxed standing
   * stiffness, calm drag floor), directional seated skirt rest-pose pre-folding,
   * and circumferential skirt-ring neighbor cohesion links to `clothing` chains
   * only, leaving hair, bust, and other chains untouched.
   */
  applySeatedClothingProfile(policy = SEATED_CLOTHING_POLICY) {
    if (!this.hasSprings || !policy) return 0;
    this._seatedPolicy = policy;
    this._seatedBiasActive = true;

    const gravityFloor = Number.isFinite(policy.gravityFloor) ? policy.gravityFloor : 0.38;
    const stiffnessScale = Number.isFinite(policy.stiffnessScale) ? policy.stiffnessScale : 0.5;
    const stiffnessMin = Number.isFinite(policy.stiffnessMin) ? policy.stiffnessMin : 0.08;
    const dragFloor = Number.isFinite(policy.dragFloor) ? policy.dragFloor : 0.38;

    if (this.modelRoot && typeof this.modelRoot.updateMatrixWorld === 'function') {
      this.modelRoot.updateMatrixWorld(true);
    }

    let hipsY = NaN;
    if (this._hipsBone) {
      this._hipsBone.updateWorldMatrix(true, false);
      this._hipsBone.getWorldPosition(this._hipsPosW);
      hipsY = this._hipsPosW.y;
    } else if (this.modelRoot) {
      this.modelRoot.getWorldPosition(this._hipsPosW);
    } else {
      this._hipsPosW.set(0, 0, 0);
    }

    let adjusted = 0;
    for (let c = 0; c < this.chains.length; c++) {
      const chain = this.chains[c];
      if (chain.group !== 'clothing') continue;

      chain.isSkirt = this._isSkirtChain(chain, hipsY);
      if (chain.isSkirt && chain.joints.length > 0) {
        chain.joints[0].node.updateWorldMatrix(true, false);
        chain.joints[0].node.getWorldPosition(this._rootPosW);
        chain.skirtRelX = this._rootPosW.x - this._hipsPosW.x;
        chain.skirtRelZ = this._rootPosW.z - this._hipsPosW.z;
        chain.skirtAzimuth = Math.atan2(chain.skirtRelX, -chain.skirtRelZ);
      } else {
        chain.skirtRelX = 0;
        chain.skirtRelZ = 0;
        chain.skirtAzimuth = 0;
      }

      for (let j = 0; j < chain.joints.length; j++) {
        const joint = chain.joints[j];
        joint.gravityPower = Math.max(joint.gravityPower, gravityFloor);
        joint.stiffness = Math.max(stiffnessMin, joint.stiffness * stiffnessScale);
        joint.dragForce = Math.max(joint.dragForce, dragFloor);
        if (chain.isSkirt) {
          const bias = seatedSkirtRestBias(
            chain.skirtRelX,
            chain.skirtRelZ,
            j,
            policy,
            this._skirtBiasOut,
          );
          joint.seatedPitchForward = bias.pitchForward;
          joint.seatedFlareX = bias.flareX;
          joint.seatedFlareZ = bias.flareZ;
        } else {
          joint.seatedPitchForward = 0;
          joint.seatedFlareX = 0;
          joint.seatedFlareZ = 0;
        }
        adjusted++;
      }
    }

    this._buildClothingRingLinks();
    return adjusted;
  }

  /**
   * Snap spring tails to current rest-pose positions with zero velocity.
   * Pass `onlyGroup` (e.g. `'hair'`) to reset a single semantic group.
   */
  reset(onlyGroup = null) {
    if (!this.hasSprings) return;

    for (let c = 0; c < this.chains.length; c++) {
      const chain = this.chains[c];
      if (onlyGroup && chain.group !== onlyGroup) continue;

      const center = chain.centerNode;
      if (center) {
        center.updateWorldMatrix(true, false);
        this._centerInv.copy(center.matrixWorld).invert();
      }

      for (let j = 0; j < chain.joints.length; j++) {
        const joint = chain.joints[j];
        joint.node.quaternion.copy(joint.initialLocalRotation);
        joint.node.updateMatrixWorld(true);

        joint.node.getWorldPosition(this._headW);
        if (joint.node.parent) {
          joint.node.parent.getWorldQuaternion(this._parentQ);
        } else {
          this._parentQ.copy(this._identityQ);
        }
        this._restAxisW
          .copy(joint.boneAxisLocal)
          .applyQuaternion(joint.initialLocalRotation)
          .applyQuaternion(this._parentQ)
          .normalize();
        if (this._seatedBiasActive && chain.isSkirt) {
          this._applySeatedRestBias(this._restAxisW, joint);
        }

        const boneLenW = joint.boneLengthM * this.scale;
        this._currW.copy(this._headW).addScaledVector(this._restAxisW, boneLenW);

        if (center) {
          this._currW.applyMatrix4(this._centerInv);
        }
        joint.collidingWorld = false;
        joint.currentTail.copy(this._currW);
        joint.prevTail.copy(this._currW);
      }
    }
  }

  /**
   * Warm-start settle pass for seated clothing: resets `onlyGroup`, optionally
   * pre-lifts tails slightly above bench/thigh traps (`liftBiasY`), runs
   * `steps` damped substeps with all colliders active, and zeros residual
   * velocity so the skirt starts calmly draped on the seat and lap.
   */
  settle(
    steps = 24,
    {
      onlyGroup = 'clothing',
      liftBiasY = 0,
      stepDt = MAX_SUBSTEP,
      dragFloor = 0.72,
    } = {},
  ) {
    if (!this.hasSprings || steps <= 0) return;

    if (!onlyGroup || onlyGroup === 'clothing') {
      for (let i = 0; i < this.clothingRingLinks.length; i++) {
        this.clothingRingLinks[i].restDistM = this.clothingRingLinks[i].standingRestDistM;
      }
    }

    this.reset(onlyGroup);

    if (liftBiasY > 0) {
      for (let c = 0; c < this.chains.length; c++) {
        const chain = this.chains[c];
        if (onlyGroup && chain.group !== onlyGroup) continue;

        const center = chain.centerNode;
        if (center) {
          center.updateWorldMatrix(true, false);
          this._centerInv.copy(center.matrixWorld).invert();
        }

        for (let j = 0; j < chain.joints.length; j++) {
          const joint = chain.joints[j];
          joint.node.updateWorldMatrix(true, false);
          joint.node.getWorldPosition(this._headW);

          if (center) {
            this._currW.copy(joint.currentTail).applyMatrix4(center.matrixWorld);
          } else {
            this._currW.copy(joint.currentTail);
          }

          this._currW.y += liftBiasY;
          const boneLenW = joint.boneLengthM * this.scale;
          this._dirW.copy(this._currW).sub(this._headW);
          if (this._dirW.lengthSq() > 1e-12) {
            this._dirW.normalize();
            this._currW.copy(this._headW).addScaledVector(this._dirW, boneLenW);
          }

          if (center) {
            this._currW.applyMatrix4(this._centerInv);
          }
          joint.currentTail.copy(this._currW);
          joint.prevTail.copy(this._currW);
        }
      }
    }

    const dt = Math.min(Math.max(Number(stepDt) || MAX_SUBSTEP, 1 / 120), MAX_SUBSTEP);
    const nSteps = Math.min(120, Math.max(1, Math.trunc(steps)));
    for (let i = 0; i < nSteps; i++) {
      this.update(dt, { onlyGroup, dragFloorOverride: dragFloor, skipRing: true });
    }

    // Recalibrate skirt-ring rest distances to the settled seated pose so every
    // link starts centered inside its dead-band instead of fighting bench/thigh spread.
    if (!onlyGroup || onlyGroup === 'clothing') {
      this._recalibrateClothingRingRestDistances();
    }

    // Zero residual velocity after warm-start so frame 1 is completely calm.
    for (let c = 0; c < this.chains.length; c++) {
      const chain = this.chains[c];
      if (onlyGroup && chain.group !== onlyGroup) continue;
      for (let j = 0; j < chain.joints.length; j++) {
        chain.joints[j].prevTail.copy(chain.joints[j].currentTail);
      }
    }
  }

  _updateColliders() {
    const s = this.scale;
    for (let i = 0; i < this.colliders.length; i++) {
      const col = this.colliders[i];
      col.node.updateWorldMatrix(true, false);
      col.worldCenter.copy(col.offset).applyMatrix4(col.node.matrixWorld);
      col.worldRadius = col.radius * s;
      if (col.shape === 'capsule' && col.tail) {
        col.worldTail.copy(col.tail).applyMatrix4(col.node.matrixWorld);
      }
    }
  }

  _resolveColliders(nextW, hitRadiusW, colliderIndices) {
    let pushed = false;
    for (let i = 0; i < colliderIndices.length; i++) {
      const col = this.colliders[colliderIndices[i]];
      if (!col) continue;
      const minDist = hitRadiusW + col.worldRadius;
      if (minDist <= 0) continue;

      if (col.shape === 'capsule' && col.tail) {
        this._segAB.copy(col.worldTail).sub(col.worldCenter);
        const abLenSq = this._segAB.lengthSq();
        if (abLenSq > 1e-10) {
          this._segAP.copy(nextW).sub(col.worldCenter);
          let t = this._segAP.dot(this._segAB) / abLenSq;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          this._closest.copy(col.worldCenter).addScaledVector(this._segAB, t);
        } else {
          this._closest.copy(col.worldCenter);
        }
      } else {
        this._closest.copy(col.worldCenter);
      }

      this._push.copy(nextW).sub(this._closest);
      const distSq = this._push.lengthSq();
      if (distSq < minDist * minDist) {
        if (distSq > 1e-12) {
          const dist = Math.sqrt(distSq);
          this._push.multiplyScalar(minDist / dist);
          nextW.copy(this._closest).add(this._push);
        } else {
          nextW.copy(this._closest);
          nextW.y += minDist;
        }
        pushed = true;
      }
    }
    return pushed;
  }

  _projectOntoHorizontalPlane(ptW, headW, surfaceY, boneLenW, col) {
    ptW.y = surfaceY;
    if (!headW || !boneLenW || boneLenW <= 1e-6) return;
    const dy = headW.y - surfaceY;
    if (Math.abs(dy) >= boneLenW) return;
    const horizNeeded = Math.sqrt(Math.max(0, boneLenW * boneLenW - dy * dy));
    let hx = ptW.x - headW.x;
    let hz = ptW.z - headW.z;
    const hLen = Math.hypot(hx, hz);
    if (hLen < horizNeeded) {
      if (hLen > 1e-5) {
        const k = horizNeeded / hLen;
        hx *= k;
        hz *= k;
      } else {
        // Perfectly vertical bone: fold outward from bench center in XZ.
        const bcx = (col.min.x + col.max.x) * 0.5;
        const bcz = (col.min.z + col.max.z) * 0.5;
        let ox = headW.x - bcx;
        let oz = headW.z - bcz;
        const oLen = Math.hypot(ox, oz);
        if (oLen > 1e-5) {
          hx = (ox / oLen) * horizNeeded;
          hz = (oz / oLen) * horizNeeded;
        } else {
          hx = 0;
          hz = horizNeeded;
        }
      }
      ptW.x = headW.x + hx;
      ptW.z = headW.z + hz;
    }
  }

  _resolveBoxCollider(ptW, headW, hitRadiusW, col, boneLenW = 0, isMid = false) {
    const min = col.min;
    const max = col.max;
    const cx = ptW.x < min.x ? min.x : ptW.x > max.x ? max.x : ptW.x;
    const cy = ptW.y < min.y ? min.y : ptW.y > max.y ? max.y : ptW.y;
    const cz = ptW.z < min.z ? min.z : ptW.z > max.z ? max.z : ptW.z;
    this._boxClamped.set(cx, cy, cz);

    this._push.copy(ptW).sub(this._boxClamped);
    const distSq = this._push.lengthSq();
    if (distSq > 1e-12) {
      // Outside the AABB: apply smooth rounded-corner push within hitRadiusW.
      if (distSq < hitRadiusW * hitRadiusW) {
        const dist = Math.sqrt(distSq);
        this._push.multiplyScalar(hitRadiusW / dist);
        ptW.copy(this._boxClamped).add(this._push);
        // If resting on the top surface with a steep downward bone, fold horizontally along the seat.
        // Midpoint samples keep the plain push-out so the joint tail is not teleported onto the seat.
        if (!isMid && this._push.y > hitRadiusW * 0.7 && ptW.x >= min.x && ptW.x <= max.x && ptW.z >= min.z && ptW.z <= max.z) {
          this._projectOntoHorizontalPlane(ptW, headW, max.y + hitRadiusW, boneLenW, col);
        }
        return true;
      }
      return false;
    }

    // Inside or on the AABB: push out along the minimum-penetration face.
    // For joints rooted above the seat top, never eject downward through the bench.
    const dTop = max.y - ptW.y;
    const dBot = headW && headW.y >= max.y - col.topBiasMargin ? Infinity : ptW.y - min.y;
    const dFront = ptW.z - min.z;
    const dBack = max.z - ptW.z;
    const dLeft = ptW.x - min.x;
    const dRight = max.x - ptW.x;

    let bestDist = dTop;
    let axis = 0; // 0:+Y, 1:-Y, 2:-Z, 3:+Z, 4:-X, 5:+X
    if (dBot < bestDist) { bestDist = dBot; axis = 1; }
    if (dFront < bestDist) { bestDist = dFront; axis = 2; }
    if (dBack < bestDist) { bestDist = dBack; axis = 3; }
    if (dLeft < bestDist) { bestDist = dLeft; axis = 4; }
    if (dRight < bestDist) { bestDist = dRight; axis = 5; }

    if (axis === 0) {
      if (isMid) {
        ptW.y = max.y + hitRadiusW;
      } else {
        this._projectOntoHorizontalPlane(ptW, headW, max.y + hitRadiusW, boneLenW, col);
      }
    } else if (axis === 1) {
      ptW.y = min.y - hitRadiusW;
    } else if (axis === 2) {
      ptW.z = min.z - hitRadiusW;
    } else if (axis === 3) {
      ptW.z = max.z + hitRadiusW;
    } else if (axis === 4) {
      ptW.x = min.x - hitRadiusW;
    } else {
      ptW.x = max.x + hitRadiusW;
    }
    return true;
  }

  _hasWorldCollidersForGroup(group) {
    for (let i = 0; i < this.worldColliders.length; i++) {
      const col = this.worldColliders[i];
      if (col.enabled && col.groups.has(group)) return true;
    }
    return false;
  }

  _resolveWorldColliders(ptW, headW, hitRadiusW, group, boneLenW = 0, isMid = false) {
    let pushed = false;
    for (let i = 0; i < this.worldColliders.length; i++) {
      const col = this.worldColliders[i];
      if (!col.enabled || !col.groups.has(group)) continue;

      if (col.shape === 'box') {
        if (this._resolveBoxCollider(ptW, headW, hitRadiusW, col, boneLenW, isMid)) {
          pushed = true;
        }
        continue;
      }

      const minDist = hitRadiusW + col.radius;
      if (minDist <= 0) continue;

      if (col.shape === 'capsule') {
        this._segAB.copy(col.end).sub(col.start);
        const abLenSq = this._segAB.lengthSq();
        if (abLenSq > 1e-10) {
          this._segAP.copy(ptW).sub(col.start);
          let t = this._segAP.dot(this._segAB) / abLenSq;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          this._closest.copy(col.start).addScaledVector(this._segAB, t);
        } else {
          this._closest.copy(col.start);
        }
      } else {
        this._closest.copy(col.center);
      }

      this._push.copy(ptW).sub(this._closest);
      const distSq = this._push.lengthSq();
      if (distSq < minDist * minDist) {
        // Midpoint samples take the radial push instead of snapping onto the capsule top. A large
        // top snap on the midpoint (up to hitRadius + radius in one frame) makes the tail launch,
        // fall back, and re-snap every few frames as a visible limit cycle near the bench/thighs.
        if (col.topBias && !isMid && headW && headW.y >= this._closest.y - col.radius * 0.5) {
          // Keep waist-rooted skirts draped over the top of thighs/lap rather than trapped underneath.
          const dist = Math.sqrt(distSq);
          if (dist <= 1e-6 || this._push.y < dist * 0.35) {
            this._projectOntoHorizontalPlane(ptW, headW, this._closest.y + minDist, boneLenW, col);
          } else {
            this._push.multiplyScalar(minDist / dist);
            ptW.copy(this._closest).add(this._push);
          }
        } else if (distSq > 1e-12) {
          const dist = Math.sqrt(distSq);
          this._push.multiplyScalar(minDist / dist);
          ptW.copy(this._closest).add(this._push);
        } else {
          ptW.copy(this._closest);
          ptW.y += minDist;
        }
        pushed = true;
      }
    }
    return pushed;
  }

  _enforceBoneLength(nextW, headW, restAxisW, boneLenW) {
    this._dirW.copy(nextW).sub(headW);
    if (this._dirW.lengthSq() < 1e-12) {
      this._dirW.copy(restAxisW);
    } else {
      this._dirW.normalize();
    }
    nextW.copy(headW).addScaledVector(this._dirW, boneLenW);
  }

  _applyJointWorldTail(chain, joint, tailW, headW, centerInv, useWorldCols) {
    const node = joint.node;
    const parent = node.parent;
    if (parent) {
      parent.updateWorldMatrix(true, false);
      parent.getWorldQuaternion(this._parentQ);
    } else {
      this._parentQ.copy(this._identityQ);
    }

    this._restAxisW
      .copy(joint.boneAxisLocal)
      .applyQuaternion(joint.initialLocalRotation)
      .applyQuaternion(this._parentQ)
      .normalize();
    if (this._seatedBiasActive && chain.isSkirt) {
      this._applySeatedRestBias(this._restAxisW, joint);
    }

    const boneLenW = joint.boneLengthM * this.scale;
    this._enforceBoneLength(tailW, headW, this._restAxisW, boneLenW);
    if (useWorldCols) {
      const hitRadiusW = joint.hitRadius * this.scale;
      if (this._resolveWorldColliders(tailW, headW, hitRadiusW, chain.group, boneLenW)) {
        this._enforceBoneLength(tailW, headW, this._restAxisW, boneLenW);
      }
    }

    this._ringPrevDelta.copy(joint.currentTail);
    if (chain.centerNode) {
      joint.currentTail.copy(tailW).applyMatrix4(centerInv);
    } else {
      joint.currentTail.copy(tailW);
    }
    // Keep ring cohesion purely positional so constraint projection never pumps Verlet velocity.
    this._ringPrevDelta.subVectors(joint.currentTail, this._ringPrevDelta);
    joint.prevTail.add(this._ringPrevDelta);

    this._parentQInv.copy(this._parentQ).invert();
    this._dirParent.copy(this._dirW).applyQuaternion(this._parentQInv).normalize();
    this._restParent.copy(joint.boneAxisLocal).applyQuaternion(joint.initialLocalRotation).normalize();
    this._qDelta.setFromUnitVectors(this._restParent, this._dirParent);
    node.quaternion.copy(this._qDelta).multiply(joint.initialLocalRotation);
    node.updateMatrixWorld(true);
  }

  _solveClothingRingConstraints(useWorldCols) {
    const links = this.clothingRingLinks;
    if (links.length === 0) return;
    const policy = this._seatedPolicy || SEATED_CLOTHING_POLICY;
    const iterations = Math.min(4, Math.max(1, Math.trunc(Number(policy.ringIterations) || 2)));
    const s = this.scale;

    for (let iter = 0; iter < iterations; iter++) {
      for (let i = 0; i < links.length; i++) {
        const link = links[i];
        const { chainA, jointA, chainB, jointB, restDistM } = link;
        const pinA = Boolean(jointA.collidingWorld);
        const pinB = Boolean(jointB.collidingWorld);
        // When both endpoints rest on a world collider (bench/thigh), the collider wins.
        if (pinA && pinB) continue;

        if (chainA.centerNode) {
          chainA.centerNode.updateWorldMatrix(true, false);
          this._centerInv.copy(chainA.centerNode.matrixWorld).invert();
          this._tailAW.copy(jointA.currentTail).applyMatrix4(chainA.centerNode.matrixWorld);
        } else {
          this._tailAW.copy(jointA.currentTail);
        }

        if (chainB.centerNode) {
          chainB.centerNode.updateWorldMatrix(true, false);
          this._centerInvB.copy(chainB.centerNode.matrixWorld).invert();
          this._tailBW.copy(jointB.currentTail).applyMatrix4(chainB.centerNode.matrixWorld);
        } else {
          this._tailBW.copy(jointB.currentTail);
        }

        this._ringDiff.copy(this._tailBW).sub(this._tailAW);
        const dist = this._ringDiff.length();
        const corr = computeSkirtRingConstraint(dist, restDistM * s, policy);
        if (corr === 0) continue;

        if (!pinA) {
          this._tailAW.addScaledVector(this._ringDiff, corr);
          jointA.node.updateWorldMatrix(true, false);
          jointA.node.getWorldPosition(this._headW);
          this._applyJointWorldTail(chainA, jointA, this._tailAW, this._headW, this._centerInv, useWorldCols);
        }

        if (!pinB) {
          this._tailBW.addScaledVector(this._ringDiff, -corr);
          jointB.node.updateWorldMatrix(true, false);
          jointB.node.getWorldPosition(this._headBW);
          this._applyJointWorldTail(chainB, jointB, this._tailBW, this._headBW, this._centerInvB, useWorldCols);
        }
      }
    }
  }

  /**
   * Inject a Verlet velocity kick into the root joints of every chain in
   * `group`. `deltaWorld` is a world-space vector in character metres; its
   * component along each bone's rest axis is discarded so the kick always
   * bends the bone instead of telescoping it. Body bones are never touched.
   */
  push(group, deltaWorld) {
    if (!this.hasSprings) return 0;
    let n = 0;
    for (let c = 0; c < this.chains.length; c++) {
      const chain = this.chains[c];
      if (chain.group !== group) continue;
      const joints = chain.joints;
      const center = chain.centerNode;
      if (!joints.length) continue;
      let centerScale = 1;
      if (center) {
        center.updateWorldMatrix(true, false);
        this._centerInv.copy(center.matrixWorld).invert();
        const e = center.matrixWorld.elements;
        centerScale = Math.hypot(e[0], e[1], e[2]) || 1;
      }
      for (let j = 0; j < joints.length; j++) {
        const joint = joints[j];
        // Kick only chain roots; child joints follow through constraint.
        if (j > 0 && joint.node.parent === joints[j - 1].node) continue;
        const parent = joint.node.parent;
        if (parent) {
          parent.updateWorldMatrix(true, false);
          parent.getWorldQuaternion(this._kickQ);
        } else {
          this._kickQ.identity();
        }
        // Drop the component parallel to the bone's rest axis.
        this._kickAxis
          .copy(joint.boneAxisLocal)
          .applyQuaternion(joint.initialLocalRotation)
          .applyQuaternion(this._kickQ)
          .normalize();
        this._push.copy(deltaWorld);
        this._push.addScaledVector(this._kickAxis, -this._push.dot(this._kickAxis));
        const mag = this._push.length();
        if (mag <= 1e-9) continue;
        if (center) {
          this._push.transformDirection(this._centerInv).multiplyScalar((mag * this.scale) / centerScale);
        } else {
          this._push.multiplyScalar(this.scale);
        }
        // Pure velocity: subtract from prevTail so inertia = curr - prev gains delta.
        joint.prevTail.sub(this._push);
        n++;
      }
    }
    return n;
  }

  /**
   * Step Verlet spring-bone integration forward by `dt` seconds.
   * Safe against frame drops (`dt` clamped & substepped) and scale-invariant.
   */
  update(dt, { skipHair = false, onlyGroup = null, dragFloorOverride = 0, skipRing = false } = {}) {
    if (!this.hasSprings) return;
    const clampedDt = Math.min(Math.max(Number(dt) || 0, 0), MAX_DT);
    if (clampedDt <= 1e-6) return;

    const steps = Math.min(MAX_SUBSTEPS, Math.max(1, Math.ceil(clampedDt / MAX_SUBSTEP)));
    const subDt = clampedDt / steps;
    const s = this.scale;
    const hasWorldCols = this.worldColliders.length > 0;
    const clothingHasWorldCols = hasWorldCols && this._hasWorldCollidersForGroup('clothing');

    for (let stepIdx = 0; stepIdx < steps; stepIdx++) {
      this._updateColliders();

      for (let c = 0; c < this.chains.length; c++) {
        const chain = this.chains[c];
        if (onlyGroup && chain.group !== onlyGroup) continue;
        if (skipHair && chain.group === 'hair') continue;

        const center = chain.centerNode;
        if (center) {
          center.updateWorldMatrix(true, false);
          this._centerInv.copy(center.matrixWorld).invert();
        }

        const joints = chain.joints;
        const colIndices = chain.colliderIndices;
        const useWorldCols = hasWorldCols && this._hasWorldCollidersForGroup(chain.group);

        for (let j = 0; j < joints.length; j++) {
          const joint = joints[j];
          const node = joint.node;
          const parent = node.parent;

          if (parent) {
            parent.updateWorldMatrix(true, false);
            parent.getWorldQuaternion(this._parentQ);
          } else {
            this._parentQ.copy(this._identityQ);
          }
          node.updateWorldMatrix(true, false);
          node.getWorldPosition(this._headW);

          if (center) {
            this._currW.copy(joint.currentTail).applyMatrix4(center.matrixWorld);
            this._prevW.copy(joint.prevTail).applyMatrix4(center.matrixWorld);
          } else {
            this._currW.copy(joint.currentTail);
            this._prevW.copy(joint.prevTail);
          }

          // Rest-pose axis in world space (with directional seated skirt fold bias when active).
          this._restAxisW
            .copy(joint.boneAxisLocal)
            .applyQuaternion(joint.initialLocalRotation)
            .applyQuaternion(this._parentQ)
            .normalize();
          if (this._seatedBiasActive && chain.isSkirt) {
            this._applySeatedRestBias(this._restAxisW, joint);
          }

          const boneLenW = joint.boneLengthM * s;
          const effectiveDrag = dragFloorOverride > joint.dragForce ? dragFloorOverride : joint.dragForce;

          // Verlet integration: inertia + stiffness restoration + gravity.
          this._inertia.copy(this._currW).sub(this._prevW).multiplyScalar(1 - effectiveDrag);
          this._stiff.copy(this._restAxisW).multiplyScalar(joint.stiffness * subDt * s);
          this._grav.copy(joint.gravityDir).multiplyScalar(joint.gravityPower * subDt * s);

          this._nextW.copy(this._currW).add(this._inertia).add(this._stiff).add(this._grav);

          // Enforce exact bone length constraint.
          this._enforceBoneLength(this._nextW, this._headW, this._restAxisW, boneLenW);

          const hitRadiusW = joint.hitRadius * s;

          // Resolve VRM sphere & capsule colliders.
          let pushed = false;
          if (colIndices.length > 0) {
            if (this._resolveColliders(this._nextW, hitRadiusW, colIndices)) {
              pushed = true;
            }
          }

          if (pushed) {
            this._enforceBoneLength(this._nextW, this._headW, this._restAxisW, boneLenW);
          }

          // Resolve procedural world colliders (bench box, seated thigh/lap/shin capsules)
          // with 2 projection passes + segment midpoint check so steep downward skirt bones
          // fold smoothly along the seat and over the thighs without re-entering on length clamp.
          let hitWorldCol = false;
          if (useWorldCols) {
            for (let pass = 0; pass < 2; pass++) {
              if (this._resolveWorldColliders(this._nextW, this._headW, hitRadiusW, chain.group, boneLenW)) {
                hitWorldCol = true;
                this._enforceBoneLength(this._nextW, this._headW, this._restAxisW, boneLenW);
              } else {
                break;
              }
            }

            this._midW.copy(this._headW).add(this._nextW).multiplyScalar(0.5);
            this._midBeforeW.copy(this._midW);
            if (this._resolveWorldColliders(this._midW, this._headW, hitRadiusW, chain.group, boneLenW * 0.5, true)) {
              hitWorldCol = true;
              this._nextW.x += (this._midW.x - this._midBeforeW.x) * 1.5;
              this._nextW.y += (this._midW.y - this._midBeforeW.y) * 1.5;
              this._nextW.z += (this._midW.z - this._midBeforeW.z) * 1.5;
              this._enforceBoneLength(this._nextW, this._headW, this._restAxisW, boneLenW);
              if (this._resolveWorldColliders(this._nextW, this._headW, hitRadiusW, chain.group, boneLenW)) {
                this._enforceBoneLength(this._nextW, this._headW, this._restAxisW, boneLenW);
              }
            }
          }
          joint.collidingWorld = hitWorldCol;

          // Persist Verlet tail state.
          if (center) {
            joint.prevTail.copy(joint.currentTail);
            joint.currentTail.copy(this._nextW).applyMatrix4(this._centerInv);
          } else {
            joint.prevTail.copy(joint.currentTail);
            joint.currentTail.copy(this._nextW);
          }

          // Solve local bone rotation aligning rest axis to new world tail direction.
          this._parentQInv.copy(this._parentQ).invert();
          this._dirParent.copy(this._dirW).applyQuaternion(this._parentQInv).normalize();
          this._restParent.copy(joint.boneAxisLocal).applyQuaternion(joint.initialLocalRotation).normalize();
          this._qDelta.setFromUnitVectors(this._restParent, this._dirParent);

          node.quaternion.copy(this._qDelta).multiply(joint.initialLocalRotation);
          node.updateMatrixWorld(true);
        }
      }

      // Phase 2: Circumferential skirt-ring neighbor cohesion pass.
      if (!skipRing && this.clothingRingLinks.length > 0 && (!onlyGroup || onlyGroup === 'clothing')) {
        this._solveClothingRingConstraints(clothingHasWorldCols);
      }
    }
  }
}
