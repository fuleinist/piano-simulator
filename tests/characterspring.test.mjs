import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { CharacterSpringRig } from '../src/characterspring.js';
import { SCENE_UNITS_PER_METER, SEATED_CLOTHING_POLICY } from '../src/characterpolicy.js';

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

function buildSkirtTestScene({ scale = SCENE_UNITS_PER_METER, gravityPower = 0.0, stiffness = 1.4 } = {}) {
  const pivot = new THREE.Group();
  pivot.scale.setScalar(scale);

  const modelRoot = new THREE.Group();
  pivot.add(modelRoot);

  const hips = new THREE.Bone();
  hips.name = 'hips';
  hips.position.set(0, 0.90, 0);
  modelRoot.add(hips);

  // Back skirt chain hanging straight down (-Y) behind hips (+Z).
  const back0 = new THREE.Bone();
  back0.name = 'J_Sec_Skirt_Back_01';
  back0.position.set(0, -0.02, 0.12);
  hips.add(back0);
  const back1 = new THREE.Bone();
  back1.name = 'J_Sec_Skirt_Back_02';
  back1.position.set(0, -0.18, 0.02);
  back0.add(back1);
  const backEnd = new THREE.Bone();
  backEnd.name = 'J_Sec_Skirt_Back_End';
  backEnd.position.set(0, -0.18, 0.01);
  back1.add(backEnd);

  // Front skirt chain hanging straight down (-Y) forward of hips (-Z).
  const front0 = new THREE.Bone();
  front0.name = 'J_Sec_Skirt_Front_01';
  front0.position.set(0, -0.02, -0.14);
  hips.add(front0);
  const front1 = new THREE.Bone();
  front1.name = 'J_Sec_Skirt_Front_02';
  front1.position.set(0, -0.18, -0.04);
  front0.add(front1);
  const frontEnd = new THREE.Bone();
  frontEnd.name = 'J_Sec_Skirt_Front_End';
  frontEnd.position.set(0, -0.18, -0.02);
  front1.add(frontEnd);

  // Hair chain to verify clothing profile & bench collider never touch hair.
  const head = new THREE.Bone();
  head.name = 'head';
  head.position.set(0, 0.65, 0);
  hips.add(head);
  const hair0 = new THREE.Bone();
  hair0.name = 'J_Sec_Hair_01';
  hair0.position.set(0.1, 0, 0);
  head.add(hair0);
  const hairEnd = new THREE.Bone();
  hairEnd.name = 'J_Sec_Hair_End';
  hairEnd.position.set(0.12, 0, 0);
  hair0.add(hairEnd);

  const nodes = new Map([
    [0, hips],
    [1, back0],
    [2, back1],
    [3, backEnd],
    [4, front0],
    [5, front1],
    [6, frontEnd],
    [7, head],
    [8, hair0],
    [9, hairEnd],
  ]);

  const gltfJson = {
    extensions: {
      VRMC_springBone: {
        colliders: [],
        colliderGroups: [],
        springs: [
          {
            name: 'SkirtBack',
            joints: [
              { node: 1, hitRadius: 0.02, stiffness, gravityPower, gravityDir: [0, -1, 0], dragForce: 0.25 },
              { node: 2, hitRadius: 0.02, stiffness, gravityPower, gravityDir: [0, -1, 0], dragForce: 0.25 },
              { node: 3 },
            ],
            colliderGroups: [],
          },
          {
            name: 'SkirtFront',
            joints: [
              { node: 4, hitRadius: 0.02, stiffness, gravityPower, gravityDir: [0, -1, 0], dragForce: 0.25 },
              { node: 5, hitRadius: 0.02, stiffness, gravityPower, gravityDir: [0, -1, 0], dragForce: 0.25 },
              { node: 6 },
            ],
            colliderGroups: [],
          },
          {
            name: 'Hair',
            joints: [
              { node: 8, hitRadius: 0.02, stiffness: 1.0, gravityPower: 0.1, gravityDir: [0, -1, 0], dragForce: 0.3 },
              { node: 9 },
            ],
            colliderGroups: [],
          },
        ],
      },
    },
  };

  pivot.updateMatrixWorld(true);
  const springRig = new CharacterSpringRig(gltfJson, (i) => nodes.get(i) || null, modelRoot, {
    bones: { hips, head },
    scale,
  });

  return { pivot, hips, back0, back1, backEnd, front0, front1, frontEnd, hair0, springRig };
}

describe('CharacterSpringRig seated clothing colliders and warm-start settle', () => {
  it('applySeatedClothingProfile adjusts only clothing chains and preserves hair', () => {
    const { springRig } = buildSkirtTestScene({ gravityPower: 0.0, stiffness: 1.4 });
    assert.equal(springRig.hasClothingSprings, true);

    const hairChain = springRig.chains.find((c) => c.group === 'hair');
    const origHairGrav = hairChain.joints[0].gravityPower;
    const origHairStiff = hairChain.joints[0].stiffness;

    const adjusted = springRig.applySeatedClothingProfile(SEATED_CLOTHING_POLICY);
    assert.equal(adjusted, 4, 'should adjust all 4 clothing joints across back & front skirt');

    const skirtChain = springRig.chains.find((c) => c.group === 'clothing');
    assert.ok(skirtChain.joints[0].gravityPower >= SEATED_CLOTHING_POLICY.gravityFloor);
    assert.ok(skirtChain.joints[0].stiffness < 1.4);
    assert.ok(skirtChain.joints[0].dragForce >= SEATED_CLOTHING_POLICY.dragFloor);

    assert.equal(hairChain.joints[0].gravityPower, origHairGrav, 'hair gravity must remain untouched');
    assert.equal(hairChain.joints[0].stiffness, origHairStiff, 'hair stiffness must remain untouched');
  });

  it('finite bench box collider keeps back skirt above bench top while allowing front hem to drape over front edge', () => {
    const { hips, back1, backEnd, frontEnd, springRig } = buildSkirtTestScene();
    springRig.applySeatedClothingProfile(SEATED_CLOTHING_POLICY);

    const hipsPos = new THREE.Vector3();
    hips.getWorldPosition(hipsPos);
    const benchTopY = hipsPos.y - 4.5;
    // Finite bench extends behind hips (+Z) and stops just before the front skirt lip (-Z).
    const benchFrontZ = hipsPos.z - 5.5;
    const benchBackZ = hipsPos.z + 20.0;

    springRig.addWorldCollider({
      id: 'bench',
      shape: 'box',
      groups: ['clothing'],
      min: [-14, benchTopY - 4.0, benchFrontZ],
      max: [14, benchTopY, benchBackZ],
      topBiasMargin: SEATED_CLOTHING_POLICY.benchTopBiasMargin,
    });

    springRig.settle(SEATED_CLOTHING_POLICY.settleSteps, {
      onlyGroup: 'clothing',
      liftBiasY: SEATED_CLOTHING_POLICY.settleLiftBiasY,
      stepDt: SEATED_CLOTHING_POLICY.settleStepDt,
      dragFloor: SEATED_CLOTHING_POLICY.settleDragFloor,
    });

    for (let i = 0; i < 30; i++) {
      springRig.update(1 / 60);
    }

    const backMid = new THREE.Vector3();
    const backTip = new THREE.Vector3();
    const frontTip = new THREE.Vector3();
    back1.getWorldPosition(backMid);
    backEnd.getWorldPosition(backTip);
    frontEnd.getWorldPosition(frontTip);

    assert.ok(
      backMid.y >= benchTopY - 0.15,
      `back skirt mid-joint (${backMid.y.toFixed(2)}) must stay on/above bench top (${benchTopY.toFixed(2)})`,
    );
    assert.ok(
      backTip.y >= benchTopY - 0.15,
      `back skirt tip (${backTip.y.toFixed(2)}) must not poke beneath bench top (${benchTopY.toFixed(2)})`,
    );
    assert.ok(
      frontTip.y < benchTopY - 1.0,
      `front skirt past bench front lip (${frontTip.z.toFixed(2)} < ${benchFrontZ.toFixed(2)}) should drape downward (${frontTip.y.toFixed(2)} < ${benchTopY.toFixed(2)})`,
    );
  });

  it('world capsule collider pushes front skirt forward over seated thigh', () => {
    const { hips, frontEnd, springRig } = buildSkirtTestScene();
    springRig.applySeatedClothingProfile(SEATED_CLOTHING_POLICY);

    const hipsPos = new THREE.Vector3();
    hips.getWorldPosition(hipsPos);

    // Thigh capsule extending forward (-Z) directly beneath the front skirt chain.
    springRig.addWorldCollider({
      id: 'thigh',
      shape: 'capsule',
      groups: ['clothing'],
      topBias: true,
      start: [0, hipsPos.y - 3.5, hipsPos.z],
      end: [0, hipsPos.y - 3.5, hipsPos.z - 16.0],
      radius: 3.6,
    });

    springRig.settle(SEATED_CLOTHING_POLICY.settleSteps, {
      onlyGroup: 'clothing',
      liftBiasY: SEATED_CLOTHING_POLICY.settleLiftBiasY,
    });

    const tip = new THREE.Vector3();
    frontEnd.getWorldPosition(tip);
    assert.ok(
      tip.y > hipsPos.y - 6.0 || tip.z < hipsPos.z - 9.0,
      `thigh capsule must hold front skirt above/in front of thigh (tip=${tip.x.toFixed(2)},${tip.y.toFixed(2)},${tip.z.toFixed(2)})`,
    );
    assert.ok(Number.isFinite(tip.x) && Number.isFinite(tip.y) && Number.isFinite(tip.z));
  });
});

function buildRadialSkirtRingScene({ scale = SCENE_UNITS_PER_METER, stiffness = 0.9 } = {}) {
  const pivot = new THREE.Group();
  pivot.scale.setScalar(scale);
  const modelRoot = new THREE.Group();
  pivot.add(modelRoot);

  const hips = new THREE.Bone();
  hips.name = 'hips';
  hips.position.set(0, 0.90, 0);
  modelRoot.add(hips);

  const chest = new THREE.Bone();
  chest.name = 'chest';
  chest.position.set(0, 0.40, 0);
  hips.add(chest);

  const nodes = new Map();
  let nextIdx = 0;
  const reg = (bone) => {
    const idx = nextIdx++;
    nodes.set(idx, bone);
    return idx;
  };
  reg(hips);
  reg(chest);

  // 6 radial skirt chains around hips (front -Z, frontL, backL, back +Z, backR, frontR).
  const radius = 0.13;
  const specs = [
    ['Skirt_Front', 0],
    ['Skirt_FrontL', -Math.PI / 3],
    ['Skirt_BackL', -(2 * Math.PI) / 3],
    ['Skirt_Back', Math.PI],
    ['Skirt_BackR', (2 * Math.PI) / 3],
    ['Skirt_FrontR', Math.PI / 3],
  ];

  const springs = [];
  const skirtBones = {};
  for (const [name, az] of specs) {
    const rx = Math.sin(az) * radius;
    const rz = -Math.cos(az) * radius;
    const b0 = new THREE.Bone();
    b0.name = `J_Sec_${name}_01`;
    b0.position.set(rx, -0.02, rz);
    hips.add(b0);
    const b1 = new THREE.Bone();
    b1.name = `J_Sec_${name}_02`;
    b1.position.set(0, -0.18, 0);
    b0.add(b1);
    const bEnd = new THREE.Bone();
    bEnd.name = `J_Sec_${name}_End`;
    bEnd.position.set(0, -0.18, 0);
    b1.add(bEnd);

    const i0 = reg(b0);
    const i1 = reg(b1);
    const i2 = reg(bEnd);
    skirtBones[name] = { b0, b1, bEnd };
    springs.push({
      name,
      joints: [
        { node: i0, hitRadius: 0.02, stiffness, gravityPower: 0.2, gravityDir: [0, -1, 0], dragForce: 0.3 },
        { node: i1, hitRadius: 0.02, stiffness, gravityPower: 0.2, gravityDir: [0, -1, 0], dragForce: 0.3 },
        { node: i2 },
      ],
      colliderGroups: [],
    });
  }

  // Upper-body necktie (clothing group, above hips) must NOT be treated as a seated skirt.
  const tie0 = new THREE.Bone();
  tie0.name = 'J_Sec_Necktie_01';
  tie0.position.set(0, 0.05, -0.08);
  chest.add(tie0);
  const tieEnd = new THREE.Bone();
  tieEnd.name = 'J_Sec_Necktie_End';
  tieEnd.position.set(0, -0.16, 0);
  tie0.add(tieEnd);
  const t0 = reg(tie0);
  const t1 = reg(tieEnd);
  springs.push({
    name: 'Necktie',
    joints: [
      { node: t0, hitRadius: 0.01, stiffness: 0.8, gravityPower: 0.2, gravityDir: [0, -1, 0], dragForce: 0.3 },
      { node: t1 },
    ],
    colliderGroups: [],
  });

  const gltfJson = {
    extensions: {
      VRMC_springBone: { colliders: [], colliderGroups: [], springs },
    },
  };

  pivot.updateMatrixWorld(true);
  const springRig = new CharacterSpringRig(gltfJson, (i) => nodes.get(i) || null, modelRoot, {
    bones: { hips, chest },
    scale,
  });

  return { pivot, hips, skirtBones, tie0, springRig };
}

describe('Phase 2 seated skirt rest-pose pre-folding and circumferential ring cohesion', () => {
  it('biases front skirt forward and back skirt backward while excluding upper-body necktie', () => {
    const { hips, skirtBones, springRig } = buildRadialSkirtRingScene();
    springRig.applySeatedClothingProfile(SEATED_CLOTHING_POLICY);

    const tieChain = springRig.chains.find((c) => c.name === 'Necktie');
    assert.equal(tieChain.isSkirt, false, 'necktie must not be classified as a lower-body skirt');
    assert.equal(tieChain.joints[0].seatedPitchForward, 0);

    const frontChain = springRig.chains.find((c) => c.name === 'Skirt_Front');
    const backChain = springRig.chains.find((c) => c.name === 'Skirt_Back');
    assert.equal(frontChain.isSkirt, true);
    assert.equal(backChain.isSkirt, true);
    assert.ok(frontChain.joints[0].seatedPitchForward > 0.3);
    assert.ok(backChain.joints[0].seatedFlareZ > 0.15);

    // 6 radial panels x 2 joints per chain = 12 circumferential ring links.
    assert.equal(springRig.clothingRingLinks.length, 12);

    springRig.settle(SEATED_CLOTHING_POLICY.settleSteps, { onlyGroup: 'clothing' });
    for (let i = 0; i < 20; i++) springRig.update(1 / 60);

    const hipsPos = new THREE.Vector3();
    const frontTip = new THREE.Vector3();
    const backTip = new THREE.Vector3();
    hips.getWorldPosition(hipsPos);
    skirtBones.Skirt_Front.bEnd.getWorldPosition(frontTip);
    skirtBones.Skirt_Back.bEnd.getWorldPosition(backTip);

    assert.ok(frontTip.z < hipsPos.z - 8.0, `front skirt should pitch forward over lap (z=${frontTip.z.toFixed(2)} vs hips=${hipsPos.z.toFixed(2)})`);
    assert.ok(backTip.z > hipsPos.z + 5.5, `back skirt should flare backward over bench (z=${backTip.z.toFixed(2)} vs hips=${hipsPos.z.toFixed(2)})`);
  });

  it('ring cohesion recalibrates seated rest distances, pulls neighbors during live motion, and stays scale-invariant', () => {
    const unit = buildRadialSkirtRingScene({ scale: 1.0 });
    const scaled = buildRadialSkirtRingScene({ scale: SCENE_UNITS_PER_METER });
    let seatedRestGap = 0;

    for (const s of [unit, scaled]) {
      s.springRig.applySeatedClothingProfile(SEATED_CLOTHING_POLICY);
      s.springRig.settle(SEATED_CLOTHING_POLICY.settleSteps, {
        onlyGroup: 'clothing',
        dragFloor: SEATED_CLOTHING_POLICY.settleDragFloor,
      });

      const hipsPos = new THREE.Vector3();
      s.hips.getWorldPosition(hipsPos);
      if (s === scaled) {
        const a = new THREE.Vector3();
        const b = new THREE.Vector3();
        s.skirtBones.Skirt_Front.bEnd.getWorldPosition(a);
        s.skirtBones.Skirt_FrontL.bEnd.getWorldPosition(b);
        seatedRestGap = a.distanceTo(b);
      }

      // Live thigh lift under Skirt_Front after settle: ring cohesion must carry free Skirt_FrontL along.
      s.springRig.addWorldCollider({
        id: 'front-thigh',
        shape: 'capsule',
        groups: ['clothing'],
        topBias: true,
        start: [0, hipsPos.y - 0.08 * s.springRig.scale, hipsPos.z],
        end: [0, hipsPos.y - 0.08 * s.springRig.scale, hipsPos.z - 0.35 * s.springRig.scale],
        radius: 0.09 * s.springRig.scale,
      });
      for (let i = 0; i < 20; i++) s.springRig.update(1 / 60);
    }

    const angleDiff = unit.skirtBones.Skirt_FrontL.b0.quaternion.angleTo(scaled.skirtBones.Skirt_FrontL.b0.quaternion);
    assert.ok(angleDiff < 5e-3, `ring cohesion must remain scale-invariant across 42.55x scale (diff=${angleDiff})`);

    const fPos = new THREE.Vector3();
    const flPos = new THREE.Vector3();
    scaled.skirtBones.Skirt_Front.bEnd.getWorldPosition(fPos);
    scaled.skirtBones.Skirt_FrontL.bEnd.getWorldPosition(flPos);
    const hemGap = fPos.distanceTo(flPos);
    assert.ok(
      hemGap < seatedRestGap * 1.65,
      `ring cohesion must bound hem splitting between adjacent panels (gap=${hemGap.toFixed(2)} vs seatedRest=${seatedRestGap.toFixed(2)})`,
    );
  });
});
