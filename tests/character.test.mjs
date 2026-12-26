import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CharacterManager } from '../src/character.js';
import { VRM_SAMPLES_CDN_BASE, VRM_SAMPLES_RAW_BASE } from '../src/characterpolicy.js';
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
import { SEATED_PELVIS_Z, PEDAL_Z } from '../src/characterpolicy.js';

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

describe('CharacterRig facing yaw and seated leg orientation', () => {
  for (const format of ['vrm0', 'vrm1']) {
    it(`faces the keyboard (-Z) with feet forward near pedals for ${format}`, () => {
      const gltf = buildSyntheticVrmGltf(format);
      const rig = new CharacterRig(gltf, { preset: { id: format, defaultHeightM: 1.62 }, pianoModel: 'grand' });
      rig.update(0.016, {
        pedals: { unaCorda: 0, sostenuto: 0, damper: 0 },
        preset: 'perform',
      });
      rig.root.updateMatrixWorld(true);

      const expectedYaw = format === 'vrm0' ? 0 : Math.PI;
      assert.equal(rig.avatarPivot.rotation.y, expectedYaw);

      const lFoot = new THREE.Vector3();
      const lToes = new THREE.Vector3();
      const rFoot = new THREE.Vector3();
      const rToes = new THREE.Vector3();
      rig.bones.leftFoot.getWorldPosition(lFoot);
      rig.bones.leftToes.getWorldPosition(lToes);
      rig.bones.rightFoot.getWorldPosition(rFoot);
      rig.bones.rightToes.getWorldPosition(rToes);

      // Feet must be in front of the bench toward the pedals (not behind at z > 30).
      assert.ok(lFoot.z < SEATED_PELVIS_Z - 10, `${format} leftFoot.z=${lFoot.z} should be forward of pelvis`);
      assert.ok(rFoot.z < SEATED_PELVIS_Z - 10, `${format} rightFoot.z=${rFoot.z} should be forward of pelvis`);
      assert.ok(Math.abs(lFoot.z - PEDAL_Z) < 6, `${format} leftFoot.z=${lFoot.z} should land near PEDAL_Z=${PEDAL_Z}`);

      // Toes must point toward -Z (facing the keyboard, not the audience).
      assert.ok(lToes.z < lFoot.z, `${format} leftToes.z=${lToes.z} must be < leftFoot.z=${lFoot.z}`);
      assert.ok(rToes.z < rFoot.z, `${format} rightToes.z=${rToes.z} must be < rightFoot.z=${rFoot.z}`);

      // Left foot on bass (-X, unaCorda) side, right foot on treble (+X, damper) side.
      assert.ok(lFoot.x < -1, `${format} leftFoot.x=${lFoot.x} should be on bass (-X) side`);
      assert.ok(rFoot.x > 1, `${format} rightFoot.x=${rFoot.x} should be on treble (+X) side`);

      rig.dispose();
    });
  }
});
