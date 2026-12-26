import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ALL_CANONICAL_BONES,
  FINGER_BONES,
  normalizeHumanoidBoneName,
  vrmFacingYaw,
  extractHumanoidBones,
} from '../src/characterbones.js';

describe('characterbones normalization and facing', () => {
  it('normalizes canonical and alias bone names cleanly', () => {
    assert.equal(normalizeHumanoidBoneName('hips'), 'hips');
    assert.equal(normalizeHumanoidBoneName('LeftUpperArm'), 'leftUpperArm');
    assert.equal(normalizeHumanoidBoneName('leftThumbMetacarpal'), 'leftThumbProximal');
    assert.equal(normalizeHumanoidBoneName('pelvis'), 'hips');
    assert.equal(normalizeHumanoidBoneName('unknownBone'), null);
  });

  it('leaves VRM 0.x at 0 and rotates VRM 1.0 / glTF by PI to face the keyboard (-Z)', () => {
    assert.equal(vrmFacingYaw('vrm0'), 0);
    assert.equal(vrmFacingYaw('vrm1'), Math.PI);
    assert.equal(vrmFacingYaw('name-fallback'), Math.PI);
  });
});

describe('extractHumanoidBones', () => {
  it('extracts VRM 0.x humanoid bone tables (madjin/vrm-samples format)', () => {
    const nodes = new Map();
    const humanBones = ALL_CANONICAL_BONES.map((bone, idx) => {
      const node = { name: `J_Bip_${bone}`, index: idx };
      nodes.set(idx, node);
      return { bone, node: idx };
    });
    const gltfJson = { extensions: { VRM: { humanoid: { humanBones } } } };

    const res = extractHumanoidBones(gltfJson, (i) => nodes.get(i), null);
    assert.equal(res.format, 'vrm0');
    assert.equal(res.hasArmChain, true);
    assert.equal(res.hasFingers, true);
    assert.equal(res.fingerCount, FINGER_BONES.length);
    assert.equal(res.bones.hips.name, 'J_Bip_hips');
    assert.equal(res.bones.leftIndexDistal.name, 'J_Bip_leftIndexDistal');
  });

  it('extracts VRM 1.0 humanoid bone objects including thumb metacarpal mapping', () => {
    const nodes = new Map([
      [0, { name: 'Hips' }],
      [1, { name: 'LeftUpperArm' }],
      [2, { name: 'LeftLowerArm' }],
      [3, { name: 'LeftHand' }],
      [4, { name: 'RightUpperArm' }],
      [5, { name: 'RightLowerArm' }],
      [6, { name: 'RightHand' }],
      [7, { name: 'L_ThumbMeta' }],
      [8, { name: 'L_ThumbProx' }],
      [9, { name: 'L_ThumbDist' }],
    ]);
    const gltfJson = {
      extensions: {
        VRMC_vrm: {
          humanoid: {
            humanBones: {
              hips: { node: 0 },
              leftUpperArm: { node: 1 },
              leftLowerArm: { node: 2 },
              leftHand: { node: 3 },
              rightUpperArm: { node: 4 },
              rightLowerArm: { node: 5 },
              rightHand: { node: 6 },
              leftThumbMetacarpal: { node: 7 },
              leftThumbProximal: { node: 8 },
              leftThumbDistal: { node: 9 },
            },
          },
        },
      },
    };

    const res = extractHumanoidBones(gltfJson, (i) => nodes.get(i), null);
    assert.equal(res.format, 'vrm1');
    assert.equal(res.hasArmChain, true);
    assert.equal(res.bones.leftThumbProximal.name, 'L_ThumbMeta');
    assert.equal(res.bones.leftThumbIntermediate.name, 'L_ThumbProx');
    assert.equal(res.bones.leftThumbDistal.name, 'L_ThumbDist');
  });

  it('falls back to Mixamo/VRoid/MakeHuman node name matching when no VRM extension exists', () => {
    const sceneRoot = {
      name: 'Root',
      children: [
        {
          name: 'mixamorig:Hips',
          children: [
            { name: 'mixamorig:Spine', children: [{ name: 'mixamorig:Head', children: [] }] },
            { name: 'mixamorig:LeftArm', children: [{ name: 'mixamorig:LeftForeArm', children: [{ name: 'mixamorig:LeftHand', children: [] }] }] },
            { name: 'mixamorig:RightArm', children: [{ name: 'mixamorig:RightForeArm', children: [{ name: 'mixamorig:RightHand', children: [] }] }] },
          ],
        },
      ],
    };

    const res = extractHumanoidBones(null, null, sceneRoot);
    assert.equal(res.format, 'name-fallback');
    assert.equal(res.hasArmChain, true);
    assert.equal(res.bones.hips.name, 'mixamorig:Hips');
    assert.equal(res.bones.head.name, 'mixamorig:Head');
  });

  it('stays pure with zero Three.js or DOM imports', () => {
    const src = readFileSync(new URL('../src/characterbones.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]three/);
    assert.doesNotMatch(src, /\b(document|window|localStorage)\b/);
  });
});
