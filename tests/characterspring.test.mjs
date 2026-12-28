import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { CharacterSpringRig } from '../src/characterspring.js';
import { SCENE_UNITS_PER_METER } from '../src/characterpolicy.js';

function buildSpringTestScene({
  scale = 1.0,
  stiffness = 0.6,
  gravityPower = 0.8,
  dragForce = 0.35,
  bustGravityPower = 0.5,
  bustDragForce = 0.5,
  withCapsuleCollider = false,
  withSphereCollider = false,
} = {}) {
  const pivot = new THREE.Group();
  pivot.scale.setScalar(scale);

  const modelRoot = new THREE.Group();
  pivot.add(modelRoot);

  const chest = new THREE.Bone();
  chest.name = 'chest';
  chest.position.set(0, 1.2, 0);
  modelRoot.add(chest);

  const head = new THREE.Bone();
  head.name = 'head';
  head.position.set(0, 0.3, 0);
  chest.add(head);

  // Horizontal hair strand sticking out along +X so downward gravity visibly sags it.
  const hair0 = new THREE.Bone();
  hair0.name = 'J_Sec_Hair_01';
  hair0.position.set(0.1, 0.05, 0);
  head.add(hair0);

  const hair1 = new THREE.Bone();
  hair1.name = 'J_Sec_Hair_02';
  hair1.position.set(0.15, 0, 0);
  hair0.add(hair1);

  const hairEnd = new THREE.Bone();
  hairEnd.name = 'J_Sec_Hair_End';
  hairEnd.position.set(0.15, 0, 0);
  hair1.add(hairEnd);

  // Bust bone sticking out forward along -Z so gravity sags it downward.
  const bust0 = new THREE.Bone();
  bust0.name = 'J_Sec_L_Bust1';
  bust0.position.set(-0.08, 0.05, -0.06);
  chest.add(bust0);

  const bustEnd = new THREE.Bone();
  bustEnd.name = 'J_Sec_L_Bust2';
  bustEnd.position.set(0, 0, -0.10);
  bust0.add(bustEnd);

  const nodes = new Map([
    [0, chest],
    [1, head],
    [2, hair0],
    [3, hair1],
    [4, hairEnd],
    [5, bust0],
    [6, bustEnd],
  ]);

  const colliders = [];
  const colliderIndices = [];
  if (withSphereCollider) {
    // Sphere directly below hair1 to block downward sag.
    colliders.push({
      node: 1,
      shape: { sphere: { offset: [0.22, -0.06, 0], radius: 0.14 } },
    });
    colliderIndices.push(colliders.length - 1);
  }
  if (withCapsuleCollider) {
    // Horizontal capsule below hair1 to block downward sag.
    colliders.push({
      node: 1,
      shape: { capsule: { offset: [0.10, -0.06, 0], tail: [0.35, -0.06, 0], radius: 0.13 } },
    });
    colliderIndices.push(colliders.length - 1);
  }

  const gltfJson = {
    extensions: {
      VRMC_springBone: {
        colliders,
        colliderGroups: colliderIndices.length ? [{ name: 'Col', colliders: colliderIndices }] : [],
        springs: [
          {
            name: 'Hair',
            joints: [
              { node: 2, hitRadius: 0.02, stiffness, gravityPower, gravityDir: [0, -1, 0], dragForce },
              { node: 3, hitRadius: 0.02, stiffness, gravityPower, gravityDir: [0, -1, 0], dragForce },
              { node: 4 },
            ],
            colliderGroups: colliderIndices.length ? [0] : [],
          },
          {
            name: 'Bust',
            joints: [
              { node: 5, hitRadius: 0.03, stiffness: 1.2, gravityPower: bustGravityPower, gravityDir: [0, -1, 0], dragForce: bustDragForce },
              { node: 6 },
            ],
            colliderGroups: [],
          },
        ],
      },
    },
  };

  pivot.updateMatrixWorld(true);
  const springRig = new CharacterSpringRig(gltfJson, (i) => nodes.get(i) || null, modelRoot, {
    bones: { chest, head },
    scale,
  });

  return { pivot, modelRoot, chest, head, hair0, hair1, hairEnd, bust0, bustEnd, springRig };
}

describe('CharacterSpringRig Verlet solver', () => {
  it('applies downward gravity sag to hair and bust chains at rest', () => {
    const { hairEnd, bustEnd, springRig } = buildSpringTestScene({ scale: 1.0 });
    assert.equal(springRig.hasSprings, true);
    assert.equal(springRig.jointCount, 3);

    const restHairY = new THREE.Vector3();
    const restBustY = new THREE.Vector3();
    hairEnd.getWorldPosition(restHairY);
    bustEnd.getWorldPosition(restBustY);

    for (let i = 0; i < 60; i++) {
      springRig.update(1 / 60);
    }

    const saggedHair = new THREE.Vector3();
    const saggedBust = new THREE.Vector3();
    hairEnd.getWorldPosition(saggedHair);
    bustEnd.getWorldPosition(saggedBust);

    assert.ok(saggedHair.y < restHairY.y - 0.04, `hair should sag under gravity (${saggedHair.y} vs ${restHairY.y})`);
    assert.ok(saggedBust.y < restBustY.y - 0.008, `bust should sag slightly under gravity (${saggedBust.y} vs ${restBustY.y})`);
  });

  it('produces identical angular deflection at 1m scale and SCENE_UNITS_PER_METER (~42.55x) scale', () => {
    const unit = buildSpringTestScene({ scale: 1.0 });
    const scaled = buildSpringTestScene({ scale: SCENE_UNITS_PER_METER });

    for (let i = 0; i < 45; i++) {
      unit.springRig.update(1 / 60);
      scaled.springRig.update(1 / 60);
    }

    const angleDiff = unit.hair0.quaternion.angleTo(scaled.hair0.quaternion);
    assert.ok(angleDiff < 1e-4, `hair0 quaternion angle drift across 42.55x scale: ${angleDiff}`);

    const bustAngleDiff = unit.bust0.quaternion.angleTo(scaled.bust0.quaternion);
    assert.ok(bustAngleDiff < 1e-4, `bust0 quaternion angle drift across 42.55x scale: ${bustAngleDiff}`);
  });

  it('produces inertial lag when chest/head moves dynamically', () => {
    const { pivot, hairEnd, springRig } = buildSpringTestScene({ scale: SCENE_UNITS_PER_METER, gravityPower: 0.0 });
    const before = new THREE.Vector3();
    hairEnd.getWorldPosition(before);

    // Move character rapidly upward; hair tip should trail below its static rest height.
    pivot.position.y += 4.0;
    pivot.updateMatrixWorld(true);
    springRig.update(1 / 60);

    const after = new THREE.Vector3();
    hairEnd.getWorldPosition(after);
    const staticExpectedY = before.y + 4.0;
    assert.ok(after.y < staticExpectedY - 0.5, `hair tip should lag behind upward acceleration (${after.y} vs ${staticExpectedY})`);
  });

  it('prevents penetration against both sphere and capsule colliders', () => {
    const free = buildSpringTestScene({ scale: SCENE_UNITS_PER_METER });
    const withSphere = buildSpringTestScene({ scale: SCENE_UNITS_PER_METER, withSphereCollider: true });
    const withCapsule = buildSpringTestScene({ scale: SCENE_UNITS_PER_METER, withCapsuleCollider: true });

    for (let i = 0; i < 60; i++) {
      free.springRig.update(1 / 60);
      withSphere.springRig.update(1 / 60);
      withCapsule.springRig.update(1 / 60);
    }

    const freePos = new THREE.Vector3();
    const sphPos = new THREE.Vector3();
    const capPos = new THREE.Vector3();
    free.hair1.getWorldPosition(freePos);
    withSphere.hair1.getWorldPosition(sphPos);
    withCapsule.hair1.getWorldPosition(capPos);

    assert.ok(sphPos.y > freePos.y + 0.5, `sphere collider must hold hair above free sag (${sphPos.y} vs ${freePos.y})`);
    assert.ok(capPos.y > freePos.y + 0.5, `capsule collider must hold hair above free sag (${capPos.y} vs ${freePos.y})`);
  });

  it('stays finite under huge dt spikes, supports skipHair, and cleanly resets', () => {
    const { hair0, bust0, springRig } = buildSpringTestScene({ scale: SCENE_UNITS_PER_METER });
    const initialHairQ = hair0.quaternion.clone();

    // Pause hair while bust still simulates.
    springRig.update(1 / 60, { skipHair: true });
    assert.ok(hair0.quaternion.angleTo(initialHairQ) < 1e-6, 'hair must stay frozen when skipHair is true');

    // Huge dt spike (e.g. background tab resume) must clamp safely without NaN.
    springRig.update(5.0);
    assert.ok(Number.isFinite(hair0.quaternion.x) && Number.isFinite(bust0.quaternion.y));

    // Reset restores rest pose with zero residual velocity.
    springRig.reset();
    assert.ok(hair0.quaternion.angleTo(initialHairQ) < 1e-6, 'reset must restore rest orientation');
  });

  it('push() kicks only the requested group root joints and decays back to rest', () => {
    const unit = buildSpringTestScene({ scale: 1.0, gravityPower: 0.0, dragForce: 0.05, bustGravityPower: 0.0, bustDragForce: 0.05 });
    const scaled = buildSpringTestScene({ scale: SCENE_UNITS_PER_METER, gravityPower: 0.0, dragForce: 0.05, bustGravityPower: 0.0, bustDragForce: 0.05 });

    for (const { bust0, hair0, springRig } of [unit, scaled]) {
      springRig.reset();
      const bustRestQ = bust0.quaternion.clone();
      const hairQ = hair0.quaternion.clone();

      const kicked = springRig.push('chest', new THREE.Vector3(0, 0.02, 0));
      assert.ok(kicked >= 1, 'push must kick at least one bust chain root');

      let peak = 0;
      for (let i = 0; i < 12; i++) {
        springRig.update(1 / 60);
        peak = Math.max(peak, bust0.quaternion.angleTo(bustRestQ));
      }
      assert.ok(peak > 0.02, `push must deflect the bust bone (peak ${peak})`);
      assert.ok(Number.isFinite(bust0.quaternion.x), 'push must stay finite');
      assert.ok(hair0.quaternion.angleTo(hairQ) < 1e-3, 'push on chest must not move hair');

      for (let i = 0; i < 240; i++) springRig.update(1 / 60);
      assert.ok(bust0.quaternion.angleTo(bustRestQ) < 0.05, 'bust must settle back near rest');
    }

    // Same push produces the same angular response at both scales.
    unit.springRig.reset();
    scaled.springRig.reset();
    unit.springRig.push('chest', new THREE.Vector3(0, 0.02, 0));
    scaled.springRig.push('chest', new THREE.Vector3(0, 0.02, 0));
    for (let i = 0; i < 10; i++) {
      unit.springRig.update(1 / 60);
      scaled.springRig.update(1 / 60);
    }
    assert.ok(unit.bust0.quaternion.angleTo(scaled.bust0.quaternion) < 1e-4, 'push response must be scale-invariant');
  });
});
