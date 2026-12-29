import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CharacterManager } from '../src/character.js';
import {
  VRM_SAMPLES_CDN_BASE,
  VRM_SAMPLES_RAW_BASE,
  FLOOR_Y,
  BENCH_TOP_Y,
  SEATED_PELVIS_Z,
  PEDAL_Z,
  PEDAL_X,
} from '../src/characterpolicy.js';
import { CHARACTER_MESSAGES, characterText } from '../src/characterui.js';

function makeMockScene() {
  const children = new Set();
  return {
    children,
    add(obj) { children.add(obj); },
    remove(obj) { children.delete(obj); },
  };
}

function makeMockHands() {
  const hands = {
    visible: true,
    L: { root: { visible: true } },
    R: { root: { visible: true } },
    setVisible(v) {
      this.visible = Boolean(v);
      this.L.root.visible = this.visible;
      this.R.root.visible = this.visible;
    },
  };
  return hands;
}

function makeMockRigFactory({ hasFingers = true } = {}) {
  const created = [];
  const factory = (gltf, opts) => {
    const rig = {
      gltf,
      opts,
      root: { id: `rig-${created.length + 1}` },
      hasFingers,
      pianoModel: opts.pianoModel,
      disposed: false,
      updates: 0,
      setPianoModel(m) { this.pianoModel = m; },
      update() { this.updates++; },
      dispose() { this.disposed = true; },
    };
    created.push(rig);
    return rig;
  };
  return { factory, created };
}

describe('CharacterManager lifecycle and on-demand loading', () => {
  it('starts Off with zero network requests and zero scene additions', () => {
    const scene = makeMockScene();
    const hands = makeMockHands();
    let fetches = 0;
    const mgr = new CharacterManager(scene, {
      hands,
      fetchImpl: async () => { fetches++; throw new Error('should not fetch'); },
    });

    assert.equal(mgr.preset, 'off');
    assert.equal(mgr.status, 'idle');
    assert.equal(mgr.rig, null);
    assert.equal(fetches, 0);
    assert.equal(scene.children.size, 0);
    assert.equal(hands.L.root.visible, true);
  });

  it('falls back from jsDelivr CDN to GitHub Raw and suppresses standalone hands when rigged with fingers', async () => {
    const scene = makeMockScene();
    const hands = makeMockHands();
    const seenUrls = [];
    const { factory, created } = makeMockRigFactory({ hasFingers: true });

    const mgr = new CharacterManager(scene, {
      hands,
      fetchImpl: async (url) => {
        seenUrls.push(url);
        if (url.startsWith(VRM_SAMPLES_CDN_BASE)) {
          return { ok: false, status: 503 };
        }
        return {
          ok: true,
          status: 200,
          clone() { return this; },
          async arrayBuffer() { return new ArrayBuffer(16); },
        };
      },
      loaderFactory: () => ({
        async parseAsync(buf) { return { scene: { byteLength: buf.byteLength } }; },
      }),
      rigFactory: factory,
    });

    const ok = await mgr.setPreset('sample-a');
    assert.equal(ok, true);
    assert.equal(seenUrls.length, 2);
    assert.ok(seenUrls[0].startsWith(VRM_SAMPLES_CDN_BASE));
    assert.ok(seenUrls[1].startsWith(VRM_SAMPLES_RAW_BASE));
    assert.equal(mgr.status, 'ready');
    assert.equal(scene.children.size, 1);
    assert.equal(hands.L.root.visible, false);

    mgr.setPianoModel('upright');
    assert.equal(created[0].pianoModel, 'upright');

    mgr.update(0.016, {});
    assert.equal(created[0].updates, 1);

    // Switching back to Off disposes the rig and restores standalone hands.
    await mgr.setPreset('off');
    assert.equal(created[0].disposed, true);
    assert.equal(scene.children.size, 0);
    assert.equal(hands.L.root.visible, true);
  });

  it('ignores stale in-flight loads when the user switches presets rapidly', async () => {
    const scene = makeMockScene();
    const hands = makeMockHands();
    const { factory, created } = makeMockRigFactory({ hasFingers: true });
    let resolveFirst;
    const firstPromise = new Promise((r) => { resolveFirst = r; });

    const mgr = new CharacterManager(scene, {
      hands,
      fetchImpl: async (url) => {
        if (url.includes('AvatarSample_A')) {
          await firstPromise;
        }
        return {
          ok: true,
          status: 200,
          clone() { return this; },
          async arrayBuffer() { return new ArrayBuffer(8); },
        };
      },
      loaderFactory: () => ({ async parseAsync() { return { scene: {} }; } }),
      rigFactory: factory,
    });

    const p1 = mgr.setPreset('sample-a');
    const p2 = mgr.setPreset('sample-b');
    await p2;
    resolveFirst();
    const r1 = await p1;

    assert.equal(r1, false, 'stale load must be discarded');
    assert.equal(mgr.preset, 'sample-b');
    assert.equal(created.length, 1);
    assert.equal(created[0].opts.preset.id, 'sample-b');
  });

  it('loads a local .vrm/.glb File without network access', async () => {
    const scene = makeMockScene();
    const hands = makeMockHands();
    const { factory } = makeMockRigFactory({ hasFingers: false });
    const mgr = new CharacterManager(scene, {
      hands,
      fetchImpl: async () => { throw new Error('network should not be called'); },
      loaderFactory: () => ({ async parseAsync() { return { scene: {} }; } }),
      rigFactory: factory,
    });

    const fakeFile = {
      name: 'my-pianist.vrm',
      async arrayBuffer() { return new ArrayBuffer(32); },
    };
    const ok = await mgr.loadLocalFile(fakeFile);
    assert.equal(ok, true);
    assert.equal(mgr.preset, 'custom');
    assert.equal(mgr.customName, 'my-pianist.vrm');
    assert.equal(hands.L.root.visible, true, 'keeps standalone hands visible if custom rig lacks fingers');
    mgr.dispose();
    assert.equal(mgr.rig, null);
  });
});

describe('characterui 6-language i18n parity', () => {
  it('provides complete key and placeholder parity across en, zh, ja, ko, fr, de', () => {
    const langs = ['en', 'zh', 'ja', 'ko', 'fr', 'de'];
    const enKeys = Object.keys(CHARACTER_MESSAGES.en).sort();
    for (const lang of langs) {
      assert.ok(CHARACTER_MESSAGES[lang], `missing locale ${lang}`);
      assert.deepEqual(Object.keys(CHARACTER_MESSAGES[lang]).sort(), enKeys, `key mismatch in ${lang}`);
      const loaded = characterText(lang, 'statusLoading', { name: 'Aria' });
      assert.ok(loaded.includes('Aria'), `placeholder missing in ${lang}`);
    }
  });
});

import * as THREE from 'three';
import { CharacterRig } from '../src/characterrig.js';

function buildSyntheticVrmGltf(format) {
  // VRM 0.x: faces -Z, left is -X, right is +X.
  // VRM 1.0: faces +Z, left is +X, right is -X.
  const fwd = format === 'vrm0' ? -1 : 1;
  const leftX = format === 'vrm0' ? -0.09 : 0.09;
  const rightX = -leftX;

  const scene = new THREE.Group();
  const nodes = [];
  const associations = new Map();
  const addBone = (name, parent, x, y, z) => {
    const b = new THREE.Bone();
    b.name = name;
    b.position.set(x, y, z);
    parent.add(b);
    const idx = nodes.length;
    nodes.push({ name });
    associations.set(b, { nodes: idx });
    return { bone: b, idx };
  };

  const hips = addBone('hips', scene, 0, 0.90, 0);
  const spine = addBone('spine', hips.bone, 0, 0.12, 0);
  const chest = addBone('chest', spine.bone, 0, 0.16, 0);
  const neck = addBone('neck', chest.bone, 0, 0.18, 0);
  const head = addBone('head', neck.bone, 0, 0.10, 0);

  const lUpLeg = addBone('leftUpperLeg', hips.bone, leftX, -0.04, 0);
  const lLoLeg = addBone('leftLowerLeg', lUpLeg.bone, 0, -0.40, 0);
  const lFoot = addBone('leftFoot', lLoLeg.bone, 0, -0.40, 0);
  const lToes = addBone('leftToes', lFoot.bone, 0, -0.03, fwd * 0.14);

  const rUpLeg = addBone('rightUpperLeg', hips.bone, rightX, -0.04, 0);
  const rLoLeg = addBone('rightLowerLeg', rUpLeg.bone, 0, -0.40, 0);
  const rFoot = addBone('rightFoot', rLoLeg.bone, 0, -0.40, 0);
  const rToes = addBone('rightToes', rFoot.bone, 0, -0.03, fwd * 0.14);

  const map = {
    hips: hips.idx,
    spine: spine.idx,
    chest: chest.idx,
    neck: neck.idx,
    head: head.idx,
    leftUpperLeg: lUpLeg.idx,
    leftLowerLeg: lLoLeg.idx,
    leftFoot: lFoot.idx,
    leftToes: lToes.idx,
    rightUpperLeg: rUpLeg.idx,
    rightLowerLeg: rLoLeg.idx,
    rightFoot: rFoot.idx,
    rightToes: rToes.idx,
  };

  const extensions = format === 'vrm0'
    ? { VRM: { humanoid: { humanBones: Object.entries(map).map(([bone, node]) => ({ bone, node })) } } }
    : { VRMC_vrm: { humanoid: { humanBones: Object.fromEntries(Object.entries(map).map(([k, node]) => [k, { node }])) } } };

  return {
    scene,
    parser: {
      json: { nodes, extensions },
      associations,
    },
  };
}

describe('CharacterRig facing yaw, bench seating, floor clearance, and pedal IK', () => {
  for (const format of ['vrm0', 'vrm1']) {
    it(`seats hips on bench, keeps feet above FLOOR_Y, and presses grand pedals for ${format}`, () => {
      const gltf = buildSyntheticVrmGltf(format);
      const rig = new CharacterRig(gltf, { preset: { id: format, defaultHeightM: 1.62 }, pianoModel: 'grand' });
      for (let i = 0; i < 40; i++) {
        rig.update(0.016, {
          pedals: { unaCorda: 0, sostenuto: 0, damper: 0 },
          preset: 'perform',
        });
      }
      rig.root.updateMatrixWorld(true);

      const expectedYaw = format === 'vrm0' ? 0 : Math.PI;
      assert.equal(rig.avatarPivot.rotation.y, expectedYaw);

      const lHip = new THREE.Vector3();
      const lFoot = new THREE.Vector3();
      const lToes = new THREE.Vector3();
      const rFoot = new THREE.Vector3();
      const rToesRest = new THREE.Vector3();
      rig.bones.leftUpperLeg.getWorldPosition(lHip);
      rig.bones.leftFoot.getWorldPosition(lFoot);
      rig.bones.leftToes.getWorldPosition(lToes);
      rig.bones.rightFoot.getWorldPosition(rFoot);
      rig.bones.rightToes.getWorldPosition(rToesRest);

      // Hip socket must sit cleanly above BENCH_TOP_Y by thigh radius (no clipping into cushion).
      assert.ok(
        lHip.y >= BENCH_TOP_Y + 2.4 && lHip.y <= BENCH_TOP_Y + 4.5,
        `${format} leftUpperLeg.y=${lHip.y} must sit flush on BENCH_TOP_Y=${BENCH_TOP_Y}`,
      );

      // Feet must never sink below FLOOR_Y (ankles sit above floor by sole height, toes above FLOOR_Y).
      assert.ok(lFoot.y >= FLOOR_Y + 1.8, `${format} leftFoot.y=${lFoot.y} must stay above FLOOR_Y=${FLOOR_Y}`);
      assert.ok(rFoot.y >= FLOOR_Y + 1.8, `${format} rightFoot.y=${rFoot.y} must stay above FLOOR_Y=${FLOOR_Y}`);
      assert.ok(lToes.y >= FLOOR_Y + 0.5, `${format} leftToes.y=${lToes.y} must stay above FLOOR_Y=${FLOOR_Y}`);
      assert.ok(rToesRest.y >= FLOOR_Y + 0.5, `${format} rightToes.y=${rToesRest.y} must stay above FLOOR_Y=${FLOOR_Y}`);

      // Toes must reach the grand piano's actual pedal blades (PEDAL_Z = -7.7) and point forward (-Z).
      assert.ok(lFoot.z < SEATED_PELVIS_Z - 15, `${format} leftFoot.z=${lFoot.z} should reach forward toward pedals`);
      assert.ok(lToes.z < lFoot.z, `${format} leftToes.z=${lToes.z} must be < leftFoot.z=${lFoot.z}`);
      assert.ok(rToesRest.z < rFoot.z, `${format} rightToes.z=${rToesRest.z} must be < rightFoot.z=${rFoot.z}`);
      assert.ok(Math.abs(rToesRest.z - PEDAL_Z) < 2.0, `${format} rightToes.z=${rToesRest.z} should contact grand pedal Z=${PEDAL_Z}`);
      assert.ok(Math.abs(lFoot.x - PEDAL_X.unaCorda) < 1.0, `${format} leftFoot.x=${lFoot.x} should align with unaCorda X=${PEDAL_X.unaCorda}`);
      assert.ok(Math.abs(rFoot.x - PEDAL_X.damper) < 1.0, `${format} rightFoot.x=${rFoot.x} should align with damper X=${PEDAL_X.damper}`);

      // Pressing damper pedal must depress right toes downward while keeping sole above FLOOR_Y.
      for (let i = 0; i < 40; i++) {
        rig.update(0.016, {
          pedals: { unaCorda: 0, sostenuto: 0, damper: 1 },
          preset: 'perform',
        });
      }
      rig.root.updateMatrixWorld(true);
      const rToesPressed = new THREE.Vector3();
      rig.bones.rightToes.getWorldPosition(rToesPressed);
      assert.ok(
        rToesPressed.y < rToesRest.y - 0.6,
        `${format} pressed rightToes.y=${rToesPressed.y} must dip below rest ${rToesRest.y}`,
      );
      assert.ok(
        rToesPressed.y >= FLOOR_Y + 0.2,
        `${format} pressed rightToes.y=${rToesPressed.y} must not sink below FLOOR_Y=${FLOOR_Y}`,
      );

      rig.dispose();
    });
  }
});

describe('CharacterRig hand orientation and calibrated finger flexion', () => {
  for (const format of ['vrm0', 'vrm1']) {
    it(`aligns palm flat over keys (-Z forward, +Y up) and curls fingers downward for ${format}`, () => {
      const gltf = buildSyntheticVrmGltf(format);
      // Add arm + hand + finger bones to the synthetic skeleton.
      // For vrm1, mimic Seed-san's 90-deg Blender bone roll (+Y along bone) to prove roll invariance.
      const { scene, parser } = gltf;
      const nodes = parser.json.nodes;
      const associations = parser.associations;
      const chest = scene.getObjectByName('chest');

      const addBone = (name, parent, x, y, z, quat = null) => {
        const b = new THREE.Bone();
        b.name = name;
        b.position.set(x, y, z);
        if (quat) b.quaternion.fromArray(quat);
        parent.add(b);
        const idx = nodes.length;
        nodes.push({ name });
        associations.set(b, { nodes: idx });
        return { bone: b, idx };
      };

      const isVrm0 = format === 'vrm0';
      const lSign = isVrm0 ? -1 : 1; // local left X direction
      const fwdZ = isVrm0 ? -1 : 1;  // local forward Z direction
      const added = {};

      for (const side of ['left', 'right']) {
        const sx = side === 'left' ? lSign : -lSign;
        const upArm = addBone(`${side}UpperArm`, chest, sx * 0.14, 0.14, 0);
        const loArm = addBone(`${side}LowerArm`, upArm.bone, sx * 0.25, 0, 0);
        // Give vrm1 hand a 90-deg local Y rotation (like Blender/Seed-san)
        const handQ = !isVrm0 ? [0, side === 'left' ? 0.7071 : -0.7071, 0, 0.7071] : null;
        const hand = addBone(`${side}Hand`, loArm.bone, sx * 0.24, 0, 0, handQ);
        added[`${side}UpperArm`] = upArm.idx;
        added[`${side}LowerArm`] = loArm.idx;
        added[`${side}Hand`] = hand.idx;

        // Place fingers along local palm axis (for vrm0: sx*X; for vrm1 rotated +/-90Y: along local Z)
        const fSpecs = [
          ['Thumb', 0.02, -0.01, -0.025],
          ['Index', 0.06, 0, -0.02],
          ['Middle', 0.062, 0, 0],
          ['Ring', 0.06, 0, 0.02],
          ['Little', 0.056, 0, 0.038],
        ];
        for (const [fName, dist, yOff, acrossOff] of fSpecs) {
          const px = isVrm0 ? sx * dist : acrossOff * (side === 'left' ? -1 : 1);
          const pz = isVrm0 ? -fwdZ * acrossOff : dist;
          const stepX = isVrm0 ? sx * 0.026 : 0;
          const stepZ = isVrm0 ? 0 : 0.026;
          const p1 = addBone(`${side}${fName}Proximal`, hand.bone, px, yOff, pz);
          const p2 = addBone(`${side}${fName}Intermediate`, p1.bone, stepX, 0, stepZ);
          const p3 = addBone(`${side}${fName}Distal`, p2.bone, stepX, 0, stepZ);
          added[`${side}${fName}Proximal`] = p1.idx;
          added[`${side}${fName}Intermediate`] = p2.idx;
          added[`${side}${fName}Distal`] = p3.idx;
        }
      }

      if (isVrm0) {
        for (const [bone, node] of Object.entries(added)) {
          parser.json.extensions.VRM.humanoid.humanBones.push({ bone, node });
        }
      } else {
        for (const [bone, node] of Object.entries(added)) {
          parser.json.extensions.VRMC_vrm.humanoid.humanBones[bone] = { node };
        }
      }

      const rig = new CharacterRig(gltf, { preset: { id: format, defaultHeightM: 1.60 }, pianoModel: 'grand' });
      assert.equal(rig.hasArmChain, true);
      assert.equal(rig.hasFingers, true);

      const mockHands = {
        L: {
          pos: new THREE.Vector3(-8.5, 2.2, 6.2),
          wristYaw: 0,
          wristPitch: 0,
          roll: 0,
          curls: { 1: [0.3, 0.3, 0.2], 2: [0.6, 0.7, 0.4], 3: [0.1, 0.1, 0.1], 4: [0.1, 0.1, 0.1], 5: [0.1, 0.1, 0.1] },
          abduction: { 1: 0, 2: 0.1, 3: 0, 4: 0, 5: -0.1 },
        },
        R: {
          pos: new THREE.Vector3(6.5, 2.2, 6.2),
          wristYaw: 0,
          wristPitch: 0,
          roll: 0,
          curls: { 1: [0.3, 0.3, 0.2], 2: [0.1, 0.1, 0.1], 3: [0.6, 0.7, 0.4], 4: [0.1, 0.1, 0.1], 5: [0.1, 0.1, 0.1] },
          abduction: { 1: 0, 2: -0.1, 3: 0, 4: 0, 5: 0.1 },
        },
      };

      for (let i = 0; i < 30; i++) {
        rig.update(0.016, { hands: mockHands, pedals: { unaCorda: 0, sostenuto: 0, damper: 0 }, preset: 'perform' });
      }
      rig.root.updateMatrixWorld(true);

      const pos = (k) => { const v = new THREE.Vector3(); rig.bones[k].getWorldPosition(v); return v; };
      const lHand = pos('leftHand');
      const lMidP = pos('leftMiddleProximal');
      const lIdxP = pos('leftIndexProximal');
      const lLitP = pos('leftLittleProximal');
      const lIdxD = pos('leftIndexDistal');
      const lMidD = pos('leftMiddleDistal');

      const palmFwd = lMidP.clone().sub(lHand).normalize();
      const palmAcross = lLitP.clone().sub(lIdxP).normalize();
      const palmUp = new THREE.Vector3().crossVectors(palmFwd, palmAcross).normalize();

      // Palm must point straight forward (-Z) and lie flat (+Y dorsal up, zero sideways roll).
      assert.ok(palmFwd.z < -0.98, `${format} palmFwd.z=${palmFwd.z} must point along -Z`);
      assert.ok(Math.abs(palmFwd.y) < 0.08, `${format} palmFwd.y=${palmFwd.y} must be level`);
      assert.ok(palmUp.y > 0.98, `${format} palmUp.y=${palmUp.y} must face +Y (flat palm, no sideways roll)`);
      assert.ok(palmAcross.x < -0.95, `${format} palmAcross.x=${palmAcross.x} must point toward -X (pinky left)`);

      // Struck index finger (high curl) must dip noticeably lower in Y than relaxed middle finger.
      assert.ok(lIdxD.y < lMidD.y - 0.3, `${format} struck index (${lIdxD.y}) must curl downward below relaxed middle (${lMidD.y})`);

      rig.dispose();
    });
  }
});

describe('CharacterRig spring-bone hair & bust physics integration', () => {
  for (const format of ['vrm0', 'vrm1']) {
    it(`simulates hair and bust gravity and survives top->free head-hide transitions for ${format}`, () => {
      const gltf = buildSyntheticVrmGltf(format);
      const { scene, parser } = gltf;
      const nodes = parser.json.nodes;
      const associations = parser.associations;
      const head = scene.getObjectByName('head');
      const chest = scene.getObjectByName('chest');

      const addBone = (name, parent, x, y, z) => {
        const b = new THREE.Bone();
        b.name = name;
        b.position.set(x, y, z);
        parent.add(b);
        const idx = nodes.length;
        nodes.push({ name });
        associations.set(b, { nodes: idx });
        return { bone: b, idx };
      };

      const hair0 = addBone('J_Sec_Hair_01', head, 0.12, 0.06, 0);
      const hair1 = addBone('J_Sec_Hair_02', hair0.bone, 0.14, 0, 0);
      const bust0 = addBone('J_Sec_L_Bust1', chest, -0.08, 0.04, format === 'vrm0' ? -0.06 : 0.06);
      const bust1 = addBone('J_Sec_L_Bust2', bust0.bone, 0, 0, format === 'vrm0' ? -0.08 : 0.08);

      if (format === 'vrm0') {
        parser.json.extensions.VRM.secondaryAnimation = {
          colliderGroups: [],
          boneGroups: [
            {
              comment: 'Hair',
              stiffiness: 0.7,
              gravityPower: 0.6,
              gravityDir: { x: 0, y: -1, z: 0 },
              dragForce: 0.35,
              center: -1,
              hitRadius: 0.02,
              bones: [hair0.idx],
              colliderGroups: [],
            },
            {
              comment: 'Bust',
              stiffiness: 1.2,
              gravityPower: 0.45,
              gravityDir: { x: 0, y: -1, z: 0 },
              dragForce: 0.5,
              center: -1,
              hitRadius: 0.03,
              bones: [bust0.idx],
              colliderGroups: [],
            },
          ],
        };
      } else {
        parser.json.extensions.VRMC_springBone = {
          colliders: [],
          colliderGroups: [],
          springs: [
            {
              name: 'Hair',
              joints: [
                { node: hair0.idx, stiffness: 0.7, gravityPower: 0.6, gravityDir: [0, -1, 0], dragForce: 0.35, hitRadius: 0.02 },
                { node: hair1.idx },
              ],
              colliderGroups: [],
            },
            {
              name: 'Bust',
              joints: [
                { node: bust0.idx, stiffness: 1.2, gravityPower: 0.45, gravityDir: [0, -1, 0], dragForce: 0.5, hitRadius: 0.03 },
                { node: bust1.idx },
              ],
              colliderGroups: [],
            },
          ],
        };
      }

      const rig = new CharacterRig(gltf, { preset: { id: format, defaultHeightM: 1.62 }, pianoModel: 'grand' });
      assert.equal(rig.hasSprings, true);

      // Frame 1 seeds seated rest tails without whip; subsequent frames apply gravity & motion.
      rig.update(0.016, { preset: 'perform', energy: 0.2 });
      const initialHairQ = hair0.bone.quaternion.clone();
      const initialBustQ = bust0.bone.quaternion.clone();

      for (let i = 0; i < 30; i++) {
        rig.update(0.016, { preset: 'perform', energy: i % 10 === 0 ? 0.9 : 0.3 });
      }
      assert.ok(hair0.bone.quaternion.angleTo(initialHairQ) > 0.01, `${format} hair spring should deflect under gravity`);
      assert.ok(bust0.bone.quaternion.angleTo(initialBustQ) > 0.005, `${format} bust spring should deflect under gravity`);

      // Hide head in top view (head.scale = 0.0001), then restore to free view without NaN or blow-up.
      rig.update(0.016, { preset: 'top', energy: 0.5 });
      rig.update(0.016, { preset: 'top', energy: 0.5 });
      rig.update(0.016, { preset: 'free', energy: 0.5 });
      rig.setPianoModel('upright');
      rig.update(0.016, { preset: 'free', energy: 0.4 });

      assert.ok(
        Number.isFinite(hair0.bone.quaternion.x) &&
        Number.isFinite(hair0.bone.quaternion.y) &&
        Number.isFinite(bust0.bone.quaternion.x) &&
        Number.isFinite(bust0.bone.quaternion.y),
        `${format} spring bones must remain finite across visibility and piano-model switches`,
      );

      rig.dispose();
    });
  }
});

describe('CharacterRig seated clothing bench & leg collider integration', () => {
  for (const format of ['vrm0', 'vrm1']) {
    it(`keeps back/side skirt chains above BENCH_TOP_Y and settles cleanly on ${format}`, () => {
      const gltf = buildSyntheticVrmGltf(format);
      const { scene, parser } = gltf;
      const nodes = parser.json.nodes;
      const associations = parser.associations;
      const hips = scene.getObjectByName('hips');
      const fwd = format === 'vrm0' ? -1 : 1;

      const addBone = (name, parent, x, y, z) => {
        const b = new THREE.Bone();
        b.name = name;
        b.position.set(x, y, z);
        parent.add(b);
        const idx = nodes.length;
        nodes.push({ name });
        associations.set(b, { nodes: idx });
        return { bone: b, idx };
      };

      // Back skirt chain behind hips (-fwd in model space => +Z in world space).
      const back0 = addBone('J_Sec_Skirt_Back_01', hips, 0, -0.03, -fwd * 0.12);
      const back1 = addBone('J_Sec_Skirt_Back_02', back0.bone, 0, -0.18, -fwd * 0.02);
      const back2 = addBone('J_Sec_Skirt_Back_End', back1.bone, 0, -0.18, -fwd * 0.01);

      // Front skirt chain in front of hips (+fwd in model space => -Z in world space).
      const front0 = addBone('J_Sec_Skirt_Front_01', hips, 0, -0.03, fwd * 0.12);
      const front1 = addBone('J_Sec_Skirt_Front_02', front0.bone, 0, -0.18, fwd * 0.02);
      const front2 = addBone('J_Sec_Skirt_Front_End', front1.bone, 0, -0.18, fwd * 0.01);

      if (format === 'vrm0') {
        parser.json.extensions.VRM.secondaryAnimation = {
          colliderGroups: [],
          boneGroups: [
            {
              comment: 'SkirtBack',
              stiffiness: 1.2,
              gravityPower: 0.0,
              gravityDir: { x: 0, y: -1, z: 0 },
              dragForce: 0.25,
              center: -1,
              hitRadius: 0.02,
              bones: [back0.idx],
              colliderGroups: [],
            },
            {
              comment: 'SkirtFront',
              stiffiness: 1.2,
              gravityPower: 0.0,
              gravityDir: { x: 0, y: -1, z: 0 },
              dragForce: 0.25,
              center: -1,
              hitRadius: 0.02,
              bones: [front0.idx],
              colliderGroups: [],
            },
          ],
        };
      } else {
        parser.json.extensions.VRMC_springBone = {
          colliders: [],
          colliderGroups: [],
          springs: [
            {
              name: 'SkirtBack',
              joints: [
                { node: back0.idx, stiffness: 1.2, gravityPower: 0.0, gravityDir: [0, -1, 0], dragForce: 0.25, hitRadius: 0.02 },
                { node: back1.idx, stiffness: 1.2, gravityPower: 0.0, gravityDir: [0, -1, 0], dragForce: 0.25, hitRadius: 0.02 },
                { node: back2.idx },
              ],
              colliderGroups: [],
            },
            {
              name: 'SkirtFront',
              joints: [
                { node: front0.idx, stiffness: 1.2, gravityPower: 0.0, gravityDir: [0, -1, 0], dragForce: 0.25, hitRadius: 0.02 },
                { node: front1.idx, stiffness: 1.2, gravityPower: 0.0, gravityDir: [0, -1, 0], dragForce: 0.25, hitRadius: 0.02 },
                { node: front2.idx },
              ],
              colliderGroups: [],
            },
          ],
        };
      }

      const rig = new CharacterRig(gltf, { preset: { id: format, defaultHeightM: 1.62 }, pianoModel: 'grand' });
      assert.equal(rig.springRig.hasClothingSprings, true);
      assert.ok(rig.springRig.worldColliders.length >= 4, 'must register bench + leg/lap world colliders');

      for (let i = 0; i < 30; i++) {
        rig.update(0.016, { preset: 'side', energy: 0.25 });
      }

      const backMid = new THREE.Vector3();
      const backTip = new THREE.Vector3();
      const frontTip = new THREE.Vector3();
      back1.bone.getWorldPosition(backMid);
      back2.bone.getWorldPosition(backTip);
      front2.bone.getWorldPosition(frontTip);

      // Back skirt must never penetrate inside the bench box (either rests on BENCH_TOP_Y or drapes cleanly past the back edge).
      const benchBackZ = rig.anchor.benchPos[2] + rig.anchor.benchDepth * 0.5;
      assert.ok(
        backMid.y >= BENCH_TOP_Y - 0.5 || backMid.z >= benchBackZ - 0.2,
        `${format} back skirt mid (y=${backMid.y.toFixed(2)}, z=${backMid.z.toFixed(2)}) must rest on bench (${BENCH_TOP_Y}) or clear back edge (${benchBackZ.toFixed(2)})`,
      );
      assert.ok(
        backTip.y >= BENCH_TOP_Y - 0.5 || backTip.z >= benchBackZ - 0.2,
        `${format} back skirt tip (y=${backTip.y.toFixed(2)}, z=${backTip.z.toFixed(2)}) must not slice under bench`,
      );
      assert.ok(
        Number.isFinite(frontTip.x) && Number.isFinite(frontTip.y) && Number.isFinite(frontTip.z),
        `${format} front skirt tip must remain finite`,
      );

      // Switching piano models updates bench collider and re-settles cleanly.
      rig.setPianoModel('upright');
      rig.update(0.016, { preset: 'side', energy: 0.2 });
      rig.setPianoModel('keys');
      rig.update(0.016, { preset: 'side', energy: 0.2 });
      assert.equal(rig._seatedColliders.bench.enabled, false, 'bench collider disables in keys-only mode');

      rig.dispose();
    });
  }
});

describe('Phase 2 CharacterRig radial skirt pre-folding and ring cohesion integration', () => {
  for (const format of ['vrm0', 'vrm1']) {
    it(`builds circumferential skirt ring links and folds 4-panel skirt over seated lap for ${format}`, () => {
      const gltf = buildSyntheticVrmGltf(format);
      const { scene, parser } = gltf;
      const nodes = parser.json.nodes;
      const associations = parser.associations;
      const hips = scene.getObjectByName('hips');
      const fwd = format === 'vrm0' ? -1 : 1;

      const addBone = (name, parent, x, y, z) => {
        const b = new THREE.Bone();
        b.name = name;
        b.position.set(x, y, z);
        parent.add(b);
        const idx = nodes.length;
        nodes.push({ name });
        associations.set(b, { nodes: idx });
        return { bone: b, idx };
      };

      const panels = [
        ['SkirtFront', 0, fwd * 0.12],
        ['SkirtLeft', -0.12, 0],
        ['SkirtBack', 0, -fwd * 0.12],
        ['SkirtRight', 0.12, 0],
      ];

      const boneGroups = [];
      const springs = [];
      const tips = {};

      for (const [label, rx, rz] of panels) {
        const b0 = addBone(`J_Sec_${label}_01`, hips, rx, -0.02, rz);
        const b1 = addBone(`J_Sec_${label}_02`, b0.bone, 0, -0.18, 0);
        const b2 = addBone(`J_Sec_${label}_End`, b1.bone, 0, -0.18, 0);
        tips[label] = b2.bone;

        if (format === 'vrm0') {
          boneGroups.push({
            comment: label,
            stiffiness: 1.0,
            gravityPower: 0.1,
            gravityDir: { x: 0, y: -1, z: 0 },
            dragForce: 0.3,
            center: -1,
            hitRadius: 0.02,
            bones: [b0.idx],
            colliderGroups: [],
          });
        } else {
          springs.push({
            name: label,
            joints: [
              { node: b0.idx, stiffness: 1.0, gravityPower: 0.1, gravityDir: [0, -1, 0], dragForce: 0.3, hitRadius: 0.02 },
              { node: b1.idx, stiffness: 1.0, gravityPower: 0.1, gravityDir: [0, -1, 0], dragForce: 0.3, hitRadius: 0.02 },
              { node: b2.idx },
            ],
            colliderGroups: [],
          });
        }
      }

      if (format === 'vrm0') {
        parser.json.extensions.VRM.secondaryAnimation = { colliderGroups: [], boneGroups };
      } else {
        parser.json.extensions.VRMC_springBone = { colliders: [], colliderGroups: [], springs };
      }

      const rig = new CharacterRig(gltf, { preset: { id: format, defaultHeightM: 1.62 }, pianoModel: 'grand' });
      assert.ok(rig.springRig.clothingRingLinks.length >= 4, `${format} must build circumferential skirt ring links`);

      for (let i = 0; i < 30; i++) {
        rig.update(0.016, { preset: 'side', energy: 0.3 });
      }

      const hipsPos = new THREE.Vector3();
      const frontTip = new THREE.Vector3();
      const backTip = new THREE.Vector3();
      rig.bones.hips.getWorldPosition(hipsPos);
      tips.SkirtFront.getWorldPosition(frontTip);
      tips.SkirtBack.getWorldPosition(backTip);

      const benchBackZ = rig.anchor.benchPos[2] + rig.anchor.benchDepth * 0.5;
      assert.ok(frontTip.z < hipsPos.z - 5.0, `${format} front skirt tip must fold forward over seated lap`);
      assert.ok(
        backTip.y >= BENCH_TOP_Y - 0.5 || backTip.z >= benchBackZ - 0.2,
        `${format} back skirt tip (y=${backTip.y.toFixed(2)}, z=${backTip.z.toFixed(2)}) must rest on bench or clear back edge`,
      );
      assert.ok(Number.isFinite(frontTip.x) && Number.isFinite(backTip.x));

      rig.dispose();
    });
  }

  it('stays oscillation-free on an 8-panel x 4-joint radial skirt in seated side pose', () => {
    const gltf = buildSyntheticVrmGltf('vrm1');
    const { scene, parser } = gltf;
    const nodes = parser.json.nodes;
    const associations = parser.associations;
    const hips = scene.getObjectByName('hips');

    const addBone = (name, parent, x, y, z) => {
      const b = new THREE.Bone();
      b.name = name;
      b.position.set(x, y, z);
      parent.add(b);
      const idx = nodes.length;
      nodes.push({ name });
      associations.set(b, { nodes: idx });
      return { bone: b, idx };
    };

    const springs = [];
    const tipBones = [];
    for (let p = 0; p < 8; p++) {
      const az = (p / 8) * Math.PI * 2;
      let parent = hips;
      const joints = [];
      for (let j = 0; j < 4; j++) {
        const b = addBone(
          `J_Sec_Skirt_${p}_0${j + 1}`,
          parent,
          j === 0 ? Math.sin(az) * 0.13 : 0,
          j === 0 ? -0.02 : -0.14,
          j === 0 ? Math.cos(az) * 0.13 : 0,
        );
        parent = b.bone;
        joints.push({ node: b.idx, stiffness: 0.9, gravityPower: 0.1, gravityDir: [0, -1, 0], dragForce: 0.3, hitRadius: 0.02 });
      }
      const end = addBone(`J_Sec_Skirt_${p}_End`, parent, 0, -0.14, 0);
      joints.push({ node: end.idx });
      tipBones.push(end.bone);
      springs.push({ name: `Skirt_${p}`, joints, colliderGroups: [] });
    }

    parser.json.extensions.VRMC_springBone = { colliders: [], colliderGroups: [], springs };

    const rig = new CharacterRig(gltf, { preset: { id: 'vrm1', defaultHeightM: 1.62 }, pianoModel: 'grand' });
    assert.equal(rig.springRig.clothingRingLinks.length, 32);

    // Warm up 60 frames, then measure 600 idle frames at 60 fps.
    for (let i = 0; i < 60; i++) rig.update(1 / 60, { preset: 'side', energy: 0 });
    const prevPos = tipBones.map((b) => { const v = new THREE.Vector3(); b.getWorldPosition(v); return v; });
    const currPos = tipBones.map(() => new THREE.Vector3());
    const prevDy = tipBones.map(() => 0);
    const minPos = prevPos.map((v) => v.clone());
    const maxPos = prevPos.map((v) => v.clone());
    let stepSum = 0;
    let stepCount = 0;
    let reversals = 0;

    for (let f = 0; f < 600; f++) {
      rig.update(1 / 60, { preset: 'side', energy: 0 });
      for (let i = 0; i < tipBones.length; i++) {
        tipBones[i].getWorldPosition(currPos[i]);
        stepSum += currPos[i].distanceTo(prevPos[i]);
        stepCount++;
        const dy = currPos[i].y - prevPos[i].y;
        if (Math.abs(dy) > 1e-4 && Math.abs(prevDy[i]) > 1e-4 && Math.sign(dy) !== Math.sign(prevDy[i])) {
          reversals++;
        }
        if (Math.abs(dy) > 1e-4) prevDy[i] = dy;
        minPos[i].min(currPos[i]);
        maxPos[i].max(currPos[i]);
        prevPos[i].copy(currPos[i]);
      }
    }

    let peakAmp = 0;
    for (let i = 0; i < tipBones.length; i++) {
      peakAmp = Math.max(peakAmp, minPos[i].distanceTo(maxPos[i]));
    }
    const meanStep = stepSum / stepCount;

    assert.ok(meanStep < 0.002, `expected settled skirt meanStep < 0.002 (got ${meanStep.toFixed(6)})`);
    assert.equal(reversals, 0, `expected 0 oscillation reversals (got ${reversals})`);
    assert.ok(peakAmp < 0.05, `expected peak amplitude < 0.05 units (got ${peakAmp.toFixed(6)})`);

    rig.dispose();
  });
});
