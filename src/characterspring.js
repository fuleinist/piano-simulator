// Zero-allocation Three.js Verlet spring-bone solver for VRM 0.x & VRM 1.0
// secondary animation (hair, bust/chest, clothing) with sphere & capsule
// colliders and scale-invariant physics (WebGPU + WebGL 2 compatible).

import * as THREE from 'three';
import { extractSpringBones } from './characterspringparser.js';

const MAX_DT = 0.05;
const MAX_SUBSTEP = 1 / 60;
const MAX_SUBSTEPS = 4;
const DEFAULT_LEAF_LEN_M = 0.07;

/**
 * Runtime Verlet spring-bone solver operating on parsed VRM 0.x / 1.0 chains.
 * All hot-path math uses pre-allocated scratch vectors, quaternions, and
 * matrices to guarantee zero per-frame GC allocations.
 */
export class CharacterSpringRig {
  constructor(gltfJson, resolveNode, modelRoot, { bones = null, scale = 1.0 } = {}) {
    this.modelRoot = modelRoot || null;
    this.scale = Number.isFinite(scale) && scale > 1e-4 ? scale : 1.0;

    const parsed = extractSpringBones(gltfJson, resolveNode, { bones });
    this.format = parsed.format;

    // Pre-allocated scratch buffers (zero GC in update()).
    this._headW = new THREE.Vector3();
    this._currW = new THREE.Vector3();
    this._prevW = new THREE.Vector3();
    this._nextW = new THREE.Vector3();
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
    this._kickQ = new THREE.Quaternion();
    this._parentQ = new THREE.Quaternion();
    this._parentQInv = new THREE.Quaternion();
    this._qDelta = new THREE.Quaternion();
    this._identityQ = new THREE.Quaternion();
    this._centerInv = new THREE.Matrix4();

    // Runtime collider records with pre-allocated world-space caches.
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
          prevTail: new THREE.Vector3(),
          currentTail: new THREE.Vector3(),
        };
      });

      return {
        name: chain.name,
        group: chain.group,
        centerNode: chain.centerNode,
        colliderIndices: chain.colliderIndices,
        joints,
      };
    });

    this.hasSprings = this.chains.length > 0;
    this.jointCount = this.chains.reduce((sum, c) => sum + c.joints.length, 0);

    if (this.hasSprings) {
      this.reset();
    }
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

        const boneLenW = joint.boneLengthM * this.scale;
        this._currW.copy(this._headW).addScaledVector(this._restAxisW, boneLenW);

        if (center) {
          this._currW.applyMatrix4(this._centerInv);
        }
        joint.currentTail.copy(this._currW);
        joint.prevTail.copy(this._currW);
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
  update(dt, { skipHair = false } = {}) {
    if (!this.hasSprings) return;
    const clampedDt = Math.min(Math.max(Number(dt) || 0, 0), MAX_DT);
    if (clampedDt <= 1e-6) return;

    const steps = Math.min(MAX_SUBSTEPS, Math.max(1, Math.ceil(clampedDt / MAX_SUBSTEP)));
    const subDt = clampedDt / steps;
    const s = this.scale;

    for (let stepIdx = 0; stepIdx < steps; stepIdx++) {
      this._updateColliders();

      for (let c = 0; c < this.chains.length; c++) {
        const chain = this.chains[c];
        if (skipHair && chain.group === 'hair') continue;

        const center = chain.centerNode;
        if (center) {
          center.updateWorldMatrix(true, false);
          this._centerInv.copy(center.matrixWorld).invert();
        }

        const joints = chain.joints;
        const colIndices = chain.colliderIndices;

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

          // Rest-pose axis in world space.
          this._restAxisW
            .copy(joint.boneAxisLocal)
            .applyQuaternion(joint.initialLocalRotation)
            .applyQuaternion(this._parentQ)
            .normalize();

          const boneLenW = joint.boneLengthM * s;

          // Verlet integration: inertia + stiffness restoration + gravity.
          this._inertia.copy(this._currW).sub(this._prevW).multiplyScalar(1 - joint.dragForce);
          this._stiff.copy(this._restAxisW).multiplyScalar(joint.stiffness * subDt * s);
          this._grav.copy(joint.gravityDir).multiplyScalar(joint.gravityPower * subDt * s);

          this._nextW.copy(this._currW).add(this._inertia).add(this._stiff).add(this._grav);

          // Enforce exact bone length constraint.
          this._dirW.copy(this._nextW).sub(this._headW);
          if (this._dirW.lengthSq() < 1e-12) {
            this._dirW.copy(this._restAxisW);
          } else {
            this._dirW.normalize();
          }
          this._nextW.copy(this._headW).addScaledVector(this._dirW, boneLenW);

          // Resolve sphere & capsule colliders, then re-enforce bone length.
          if (colIndices.length > 0) {
            const pushed = this._resolveColliders(this._nextW, joint.hitRadius * s, colIndices);
            if (pushed) {
              this._dirW.copy(this._nextW).sub(this._headW);
              if (this._dirW.lengthSq() < 1e-12) {
                this._dirW.copy(this._restAxisW);
              } else {
                this._dirW.normalize();
              }
              this._nextW.copy(this._headW).addScaledVector(this._dirW, boneLenW);
            }
          }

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
    }
  }
}
