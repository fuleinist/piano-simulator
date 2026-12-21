import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PerspectiveCamera, Scene } from 'three/webgpu';
import { BLOOM_RESOLUTION_SCALES, PostFx } from '../src/postfx.js';
import { createWorld } from '../src/backdrops/index.js';
import { createUniforms } from '../src/backdropcommon.js';

function makeFakeRenderer({ webgl = false } = {}) {
  const calls = [];
  return {
    calls,
    backend: { isWebGLBackend: webgl },
    render(scene, camera) {
      calls.push({ scene, camera });
    },
  };
}

test('PostFx is off by default, enables/disables bloom, and reports state()', () => {
  const renderer = makeFakeRenderer();
  const postfx = new PostFx(renderer);
  assert.equal(postfx.enabled, false);
  assert.deepEqual(postfx.state(), { enabled: false, backend: 'webgpu' });

  const scene = new Scene();
  const camera = new PerspectiveCamera();
  postfx.render(scene, camera);
  assert.equal(renderer.calls.length, 1, 'direct render when disabled');
  assert.equal(postfx._pipeline, null);

  assert.equal(postfx.enable('unknown'), false, 'unknown effect is ignored');
  assert.equal(postfx.enable('bloom'), true);
  assert.deepEqual(postfx.state(), { enabled: true, backend: 'webgpu' });

  assert.equal(postfx.disable('bloom'), false);
  assert.deepEqual(postfx.state(), { enabled: false, backend: 'webgpu' });
  postfx.dispose();
});

test('PostFx builds a selective MRT bloom pipeline over backdrop.planeScene when enabled', () => {
  const renderer = makeFakeRenderer();
  let pipeRenders = 0;
  let pipeDisposed = false;
  let capturedOutput = null;
  class FakePipeline {
    constructor(r) { this.renderer = r; this.outputNode = null; }
    render() { pipeRenders += 1; capturedOutput = this.outputNode; }
    dispose() { pipeDisposed = true; }
  }
  const bloomCalls = [];
  const fakeBloom = (tex, strength, radius, threshold) => {
    bloomCalls.push({ tex, strength, radius, threshold });
    return tex;
  };

  const postfx = new PostFx(renderer, { PipelineClass: FakePipeline, bloomFn: fakeBloom });
  const planeScene = new Scene();
  const outgoingGroup = { visible: true };
  postfx.setBackdrop({ planeScene, _outgoing: { group: outgoingGroup }, fade: 0.5 });
  postfx.enable('bloom');

  const stageScene = new Scene();
  const camera = new PerspectiveCamera();
  postfx.render(stageScene, camera);

  assert.equal(pipeRenders, 1, 'pipeline rendered once');
  assert.equal(renderer.calls.length, 0, 'bypassed direct render while pipeline active');
  assert.equal(bloomCalls.length, 1, 'bloom pass constructed over MRT emissive texture');
  assert.ok(postfx._emissivePass, 'selective MRT pass targets backdrop.planeScene');
  assert.ok(capturedOutput && capturedOutput.isNode, 'outputNode composites scene + bloom');
  assert.equal(outgoingGroup.visible, true, 'restores outgoing group visibility after render');

  postfx.disable('bloom');
  assert.equal(pipeDisposed, true, 'disabling bloom disposes pipeline');
  postfx.dispose();
});

test('PostFx scales emissive resolution by tier and caches per-world MRT materials', () => {
  const renderer = makeFakeRenderer();
  class FakePipeline {
    constructor(r) { this.renderer = r; this.outputNode = null; }
    render() {}
    dispose() {}
  }
  const postfx = new PostFx(renderer, { PipelineClass: FakePipeline, bloomFn: (tex) => tex });
  const u = createUniforms();
  const stageWorld = createWorld('stage', { uniforms: u });
  stageWorld.build();

  let traverseCalls = 0;
  const origTraverse = stageWorld.group.traverse.bind(stageWorld.group);
  stageWorld.group.traverse = (fn) => {
    traverseCalls += 1;
    return origTraverse(fn);
  };

  const planeScene = new Scene();
  planeScene.add(stageWorld.group);
  const backdropStub = { planeScene, _current: stageWorld, _outgoing: null, tier: 0 };
  postfx.setBackdrop(backdropStub);
  postfx.enable('bloom');

  const stageScene = new Scene();
  const camera = new PerspectiveCamera();
  postfx.render(stageScene, camera);
  postfx.render(stageScene, camera);

  assert.equal(traverseCalls, 1, 'caches MRT materials after first frame for the active world');
  assert.equal(postfx.metrics().resolutionScale, BLOOM_RESOLUTION_SCALES[0]);
  assert.ok(postfx.metrics().cachedMrtMaterials > 0, 'records cached emissive materials');

  backdropStub.tier = 2;
  postfx.render(stageScene, camera);
  assert.equal(postfx.metrics().resolutionScale, BLOOM_RESOLUTION_SCALES[2], 'adapts emissive scale on tier change');

  postfx.dispose();
  stageWorld.dispose();
});

test('PostFx logs one warning, stays off, and falls back to direct render if pipeline fails', () => {
  const renderer = makeFakeRenderer({ webgl: true });
  class BrokenPipeline {
    constructor() { this.outputNode = null; }
    render() { throw new Error('MRT unsupported on device'); }
    dispose() {}
  }

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const postfx = new PostFx(renderer, { PipelineClass: BrokenPipeline });
    postfx.enable('bloom');
    const scene = new Scene();
    const camera = new PerspectiveCamera();

    assert.doesNotThrow(() => postfx.render(scene, camera));
    assert.equal(warnings.length, 1, 'logs one warning on pipeline failure');
    assert.match(warnings[0], /selective bloom/i);
    assert.equal(postfx.enabled, false, 'turns bloom off after failure');
    assert.deepEqual(postfx.state(), { enabled: false, backend: 'webgl2' });
    assert.equal(renderer.calls.length, 1, 'falls back to direct render so no black frame occurs');

    // Re-enabling after a backend failure stays off and does not spam warnings.
    assert.equal(postfx.enable('bloom'), false);
    postfx.render(scene, camera);
    assert.equal(warnings.length, 1);
    assert.equal(renderer.calls.length, 2);
    postfx.dispose();
  } finally {
    console.warn = origWarn;
  }
});

test('bright backdrop world elements register selective MRT bloomEmissive outputs without altering bloom-off mrtNode', () => {
  const u = createUniforms();
  for (const id of ['stage', 'ocean', 'lake', 'forest', 'blackhole', 'stars']) {
    const world = createWorld(id, { uniforms: u });
    world.build();
    const emissiveMeshes = [];
    world.group.traverse((o) => {
      if ((o.isMesh || o.isInstancedMesh) && o.material) {
        assert.equal(o.material.mrtNode, null, `${id}:${o.name} keeps mrtNode null when bloom is off`);
        const bm = o.material.userData && o.material.userData.bloomMrt;
        if (bm && bm.outputNodes && bm.outputNodes.bloomEmissive) emissiveMeshes.push(o.name);
      }
    });
    assert.ok(emissiveMeshes.length > 0, `${id} registers at least one bloomEmissive MRT material`);
    world.dispose();
  }
});
