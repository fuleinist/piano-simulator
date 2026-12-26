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
  return {
    visible: true,
    suppressed: false,
    setMeshSuppressed(v) { this.suppressed = Boolean(v); },
  };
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
    assert.equal(hands.suppressed, false);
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
    assert.equal(hands.suppressed, true);

    mgr.setPianoModel('upright');
    assert.equal(created[0].pianoModel, 'upright');

    mgr.update(0.016, {});
    assert.equal(created[0].updates, 1);

    await mgr.setPreset('off');
    assert.equal(created[0].disposed, true);
    assert.equal(scene.children.size, 0);
    assert.equal(hands.suppressed, false);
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
    assert.equal(hands.suppressed, false, 'keeps standalone hands visible if custom rig lacks fingers');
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
