import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  SPRING_GROUP_LIMITS,
  classifySpringGroup,
  clampSpringParams,
  extractSpringBones,
} from '../src/characterspringparser.js';

function makeNode(name, parent = null) {
  const node = { name, parent, children: [] };
  if (parent) parent.children.push(node);
  return node;
}

describe('characterspringparser classification and parameter guardrails', () => {
  it('classifies hair, chest/bust, clothing, and ancestor-hinted chains accurately', () => {
    assert.equal(classifySpringGroup('Hair', ['J_Sec_Hair1_01']), 'hair');
    assert.equal(classifySpringGroup('', ['J_Sec_L_Bust1', 'J_Sec_L_Bust2']), 'chest');
    assert.equal(classifySpringGroup('SkirtFront', ['J_Sec_Skirt_01']), 'clothing');
    assert.equal(classifySpringGroup('', ['Bone_01'], 'head'), 'hair');
    assert.equal(classifySpringGroup('', ['Bone_02'], 'hips'), 'clothing');
    assert.equal(classifySpringGroup('', ['Bone_03']), 'other');
  });

  it('handles VRM 0.x stiffiness typo and clamps extreme parameters per group', () => {
    const chest = clampSpringParams(
      { stiffiness: 0.01, dragForce: 0.0, gravityPower: 9.0, hitRadius: 1.5, gravityDir: { x: 0, y: -2, z: 0 } },
      'chest',
    );
    assert.equal(chest.stiffness, SPRING_GROUP_LIMITS.chest.stiffnessMin);
    assert.equal(chest.dragForce, SPRING_GROUP_LIMITS.chest.dragMin);
    assert.equal(chest.gravityPower, SPRING_GROUP_LIMITS.chest.gravityMax);
    assert.equal(chest.hitRadius, SPRING_GROUP_LIMITS.chest.hitRadiusMax);
    assert.deepEqual(chest.gravityDir, [0, -1, 0]);

    const hair = clampSpringParams({ stiffness: 1.2, dragForce: 0.4, gravityPower: 0.3 }, 'hair');
    assert.equal(hair.stiffness, 1.2);
    assert.equal(hair.dragForce, 0.4);
    assert.equal(hair.gravityPower, 0.3);
  });
});

describe('extractSpringBones VRM 0.x (VRM.secondaryAnimation)', () => {
  it('expands recursive hair and bust chains with sphere colliders and leaf flags', () => {
    const head = makeNode('J_Bip_C_Head');
    const hair1 = makeNode('J_Sec_Hair1_01', head);
    const hair2 = makeNode('J_Sec_Hair1_02', hair1);

    const chest = makeNode('J_Bip_C_UpperChest');
    const bustL = makeNode('J_Sec_L_Bust1', chest);
    const bustL2 = makeNode('J_Sec_L_Bust2', bustL);

    const nodes = new Map([
      [0, head],
      [1, hair1],
      [2, hair2],
      [3, chest],
      [4, bustL],
      [5, bustL2],
    ]);

    const gltfJson = {
      extensions: {
        VRM: {
          secondaryAnimation: {
            colliderGroups: [
              {
                node: 0,
                colliders: [{ offset: { x: 0, y: 0.08, z: 0 }, radius: 0.11 }],
              },
              {
                node: 3,
                colliders: [{ offset: { x: 0, y: 0.02, z: 0.04 }, radius: 0.12 }],
              },
            ],
            boneGroups: [
              {
                comment: 'Hair',
                stiffiness: 0.85,
                gravityPower: 0.35,
                gravityDir: { x: 0, y: -1, z: 0 },
                dragForce: 0.4,
                center: -1,
                hitRadius: 0.02,
                bones: [1],
                colliderGroups: [0],
              },
              {
                comment: 'Bust',
                stiffiness: 1.5,
                gravityPower: 0.25,
                gravityDir: { x: 0, y: -1, z: 0 },
                dragForce: 0.55,
                center: 3,
                hitRadius: 0.04,
                bones: [4],
                colliderGroups: [1],
              },
            ],
          },
        },
      },
    };

    const res = extractSpringBones(gltfJson, (i) => nodes.get(i) || null, {
      bones: { head, upperChest: chest },
    });

    assert.equal(res.format, 'vrm0');
    assert.equal(res.colliders.length, 2);
    assert.equal(res.colliders[0].shape, 'sphere');
    assert.deepEqual(res.colliders[0].offset, [0, 0.08, 0]);
    assert.equal(res.chains.length, 2);

    const hairChain = res.chains[0];
    assert.equal(hairChain.group, 'hair');
    assert.equal(hairChain.centerNode, null);
    assert.deepEqual(hairChain.colliderIndices, [0]);
    assert.equal(hairChain.joints.length, 2);
    assert.equal(hairChain.joints[0].node, hair1);
    assert.equal(hairChain.joints[0].childNode, hair2);
    assert.equal(hairChain.joints[0].isLeaf, false);
    assert.equal(hairChain.joints[0].stiffness, 0.85);
    assert.equal(hairChain.joints[1].node, hair2);
    assert.equal(hairChain.joints[1].isLeaf, true);

    const bustChain = res.chains[1];
    assert.equal(bustChain.group, 'chest');
    assert.equal(bustChain.centerNode, chest);
    assert.deepEqual(bustChain.colliderIndices, [1]);
    assert.equal(bustChain.joints.length, 2);
    assert.equal(bustChain.joints[0].stiffness, 1.5);
  });
});

describe('extractSpringBones VRM 1.0 (VRMC_springBone)', () => {
  it('parses explicit joint chains with sphere and capsule colliders', () => {
    const head = makeNode('Head');
    const h0 = makeNode('Hair_0', head);
    const h1 = makeNode('Hair_1', h0);
    const hEnd = makeNode('Hair_End', h1);

    const nodes = new Map([
      [0, head],
      [1, h0],
      [2, h1],
      [3, hEnd],
    ]);

    const gltfJson = {
      extensions: {
        VRMC_springBone: {
          colliders: [
            { node: 0, shape: { sphere: { offset: [0, 0.05, 0], radius: 0.1 } } },
            { node: 0, shape: { capsule: { offset: [0, 0, 0], tail: [0, 0.12, 0], radius: 0.08 } } },
          ],
          colliderGroups: [
            { name: 'HeadColliders', colliders: [0, 1] },
          ],
          springs: [
            {
              name: 'BackHair',
              joints: [
                { node: 1, hitRadius: 0.025, stiffness: 0.9, gravityPower: 0.4, gravityDir: [0, -1, 0], dragForce: 0.35 },
                { node: 2, hitRadius: 0.02, stiffness: 0.7, gravityPower: 0.5, gravityDir: [0, -1, 0], dragForce: 0.4 },
                { node: 3 },
              ],
              colliderGroups: [0],
            },
          ],
        },
      },
    };

    const res = extractSpringBones(gltfJson, (i) => nodes.get(i) || null, { bones: { head } });
    assert.equal(res.format, 'vrm1');
    assert.equal(res.colliders.length, 2);
    assert.equal(res.colliders[0].shape, 'sphere');
    assert.equal(res.colliders[1].shape, 'capsule');
    assert.deepEqual(res.colliders[1].tail, [0, 0.12, 0]);

    assert.equal(res.chains.length, 1);
    const chain = res.chains[0];
    assert.equal(chain.group, 'hair');
    assert.deepEqual(chain.colliderIndices, [0, 1]);
    assert.equal(chain.joints.length, 2, 'final VRM 1.0 joint acts as tail endpoint');
    assert.equal(chain.joints[0].node, h0);
    assert.equal(chain.joints[0].childNode, h1);
    assert.equal(chain.joints[1].node, h1);
    assert.equal(chain.joints[1].childNode, hEnd);
    assert.equal(chain.joints[1].isLeaf, false);
  });

  it('returns empty descriptor gracefully for non-VRM or missing metadata', () => {
    assert.deepEqual(extractSpringBones(null, () => null), { format: 'none', chains: [], colliders: [] });
    assert.deepEqual(extractSpringBones({ extensions: {} }, () => null), { format: 'none', chains: [], colliders: [] });
  });

  it('stays pure with zero Three.js or DOM imports', () => {
    const src = readFileSync(new URL('../src/characterspringparser.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]three/);
    assert.doesNotMatch(src, /\b(document|window|localStorage)\b/);
  });
});
