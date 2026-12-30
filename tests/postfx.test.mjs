import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Mesh, NodeMaterial, PerspectiveCamera, PlaneGeometry, Scene, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu';
import { Backdrop } from '../src/backdrop.js';
import { BLOOM_RESOLUTION_SCALES, PostFx } from '../src/postfx.js';
import { fallboardPlanarSpec, materialReflectionMask, reflectionConfigForTier } from '../src/reflectionpolicy.js';
import { GTAO_TIER_CONFIG, aaModeForTier, resolvePostFxPolicy } from '../src/postfxpolicy.js';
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
  for (const id of ['stage', 'ocean', 'lake', 'forest', 'blackhole', 'nebula', 'stars', 'impasto']) {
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


test('reflectionpolicy masks glossy lacquer (fallboard/lid) while excluding satin ebony black keys and matte felt', () => {
  const nameboardMask = materialReflectionMask({ roughness: 0.24, clearcoat: 0.85 });
  const lidMask = materialReflectionMask({ roughness: 0.14, clearcoat: 0.95 });
  assert.ok(nameboardMask > 0.55 && nameboardMask <= 1, 'glossy nameboard/fallboard qualifies for reflections');
  assert.ok(lidMask > nameboardMask, 'smoother ebony lid reflects more strongly than nameboard');

  const blackKeyMask = materialReflectionMask({ roughness: 0.48, clearcoat: 0.0 });
  const feltMask = materialReflectionMask({ roughness: 0.95, clearcoat: 0.0 });
  assert.equal(blackKeyMask, 0, 'satin ebony black keys skip SSR to preserve top-view contrast');
  assert.equal(feltMask, 0, 'matte felt skips SSR');

  assert.equal(reflectionConfigForTier({ backend: 'webgpu', tier: 0 }).mode, 'ssr');
  assert.equal(reflectionConfigForTier({ backend: 'webgpu', tier: 1 }).mode, 'planar');
  assert.equal(reflectionConfigForTier({ backend: 'webgl2', tier: 0 }).mode, 'planar');
  assert.equal(reflectionConfigForTier({ backend: 'webgpu', tier: 2 }).mode, 'off');
  assert.equal(reflectionConfigForTier({ backend: 'webgpu', tier: 0, search: '?reflections=0' }).mode, 'off');

  const plane = fallboardPlanarSpec({ boardW: 52, nameboardTopY: 2.6, fallboardTopY: 6.2, keyBackZ: -4.2 });
  assert.deepEqual(plane.normal, [0, 0, 1]);
  assert.ok(plane.height > 3 && plane.width === 52);
});

test('PostFx wires SSRNode on WebGPU Tier 0 and disposes cleanly on disable()', () => {
  const renderer = makeFakeRenderer();
  let ssrDisposed = false;
  let capturedOutput = null;
  class FakePipeline {
    constructor(r) { this.renderer = r; this.outputNode = null; }
    render() { capturedOutput = this.outputNode; }
    dispose() {}
  }
  const ssrCalls = [];
  const fakeSsr = (color, depth, normal, options) => {
    ssrCalls.push({ color, depth, normal, options });
    return {
      isNode: true,
      resolutionScale: 1,
      maxDistance: { value: 0 },
      thickness: { value: 0 },
      intensity: { value: 0 },
      quality: { value: 0 },
      getTextureNode() { return depth; },
      dispose() { ssrDisposed = true; },
    };
  };

  const postfx = new PostFx(renderer, { PipelineClass: FakePipeline, bloomFn: (tex) => tex, ssrFn: fakeSsr });
  postfx.enable('ssr');
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  postfx.render(scene, camera);

  assert.equal(ssrCalls.length, 1, 'builds SSRNode pass on WebGPU Tier 0');
  assert.equal(ssrCalls[0].options.reflectNonMetals, true, 'dielectric lacquer reflects (reflectNonMetals)');
  assert.ok(ssrCalls[0].options.metalnessNode && ssrCalls[0].options.roughnessNode, 'passes MRT metalness and roughness nodes');
  assert.equal(ssrCalls[0].options.camera, camera, 'passes the render camera in options');
  assert.equal(postfx._ssrPass.resolutionScale, 0.5, 'sets SSRNode resolutionScale property');
  assert.equal(postfx._ssrPass.intensity.value, 0.48, 'maps policy opacity to SSRNode intensity');
  assert.ok(capturedOutput && capturedOutput.isNode, 'composites SSR onto scene output');

  postfx.disable('ssr');
  assert.equal(ssrDisposed, true, 'disabling ssr disposes SSRNode pass');
  postfx.dispose();
});

test('resolvePostFxPolicy enables tiered GTAO + bloom on WebGPU Tier 0/1 and keeps Tier 2 / WebGL 2 direct', () => {
  const t0 = resolvePostFxPolicy({ backend: 'webgpu', tier: 0, search: '' });
  assert.equal(t0.gtao, true);
  assert.equal(t0.bloom, true);
  assert.equal(t0.gtaoConfig.resolutionScale, GTAO_TIER_CONFIG[0].resolutionScale);

  const t1 = resolvePostFxPolicy({ backend: 'webgpu', tier: 1, search: '' });
  assert.equal(t1.gtao, true);
  assert.equal(t1.bloom, true);
  assert.ok(t1.gtaoConfig.resolutionScale < t0.gtaoConfig.resolutionScale);

  const t2 = resolvePostFxPolicy({ backend: 'webgpu', tier: 2, search: '' });
  assert.equal(t2.gtao, false);
  assert.equal(t2.bloom, false);

  const gl = resolvePostFxPolicy({ backend: 'webgl2', tier: 0, search: '' });
  assert.equal(gl.gtao, false);
  assert.equal(gl.bloom, false);

  const off = resolvePostFxPolicy({ backend: 'webgpu', tier: 0, search: '?postfx=0' });
  assert.equal(off.gtao, false);
  assert.equal(off.bloom, false);

  const noGtao = resolvePostFxPolicy({ backend: 'webgpu', tier: 0, search: '?gtao=0' });
  assert.equal(noGtao.gtao, false);
  assert.equal(noGtao.bloom, true);
});

test('PostFx wires GTAONode on WebGPU and disposes it cleanly on disable()', () => {
  const renderer = makeFakeRenderer();
  let gtaoDisposed = false;
  let capturedOutput = null;
  class FakePipeline {
    constructor(r) { this.renderer = r; this.outputNode = null; }
    render() { capturedOutput = this.outputNode; }
    dispose() {}
  }
  const gtaoCalls = [];
  const fakeGtao = (depth, normal, camera) => {
    gtaoCalls.push({ depth, normal, camera });
    return {
      radius: { value: 0 },
      thickness: { value: 0 },
      samples: { value: 0 },
      distanceExponent: { value: 0 },
      scale: { value: 0 },
      resolutionScale: 1,
      getTextureNode() { return depth; },
      dispose() { gtaoDisposed = true; },
    };
  };

  const postfx = new PostFx(renderer, { PipelineClass: FakePipeline, bloomFn: (tex) => tex, gtaoFn: fakeGtao, smaaFn: (input) => input });
  postfx.applyDefaults('');
  assert.equal(postfx.enabled, true);
  assert.equal(postfx.metrics().gtaoEnabled, true);

  const scene = new Scene();
  const camera = new PerspectiveCamera();
  postfx.render(scene, camera);

  assert.equal(gtaoCalls.length, 1, 'builds GTAONode pass with depth, normalView, and camera');
  assert.ok(capturedOutput && capturedOutput.isNode, 'outputNode composites AO + bloom');
  assert.equal(postfx._gtaoPass.resolutionScale, GTAO_TIER_CONFIG[0].resolutionScale, 'GTAONode resolutionScale property receives the half-res tier value');
  postfx.setTier(1);
  assert.equal(postfx._gtaoPass.resolutionScale, GTAO_TIER_CONFIG[1].resolutionScale, 'tier change updates the GTAONode resolutionScale property');

  postfx.disable('gtao');
  assert.equal(gtaoDisposed, true, 'disabling gtao disposes GTAONode pass');
  postfx.dispose();
});

test('aaModeForTier enables SMAA on WebGPU Tier 0/1 and respects ?aa=0 and Tier 2 / WebGL 2', () => {
  assert.equal(aaModeForTier({ backend: 'webgpu', tier: 0, search: '' }), 'smaa');
  assert.equal(aaModeForTier({ backend: 'webgpu', tier: 1, search: '' }), 'smaa');
  assert.equal(aaModeForTier({ backend: 'webgpu', tier: 2, search: '' }), 'none');
  assert.equal(aaModeForTier({ backend: 'webgl2', tier: 0, search: '' }), 'none');
  assert.equal(aaModeForTier({ backend: 'webgpu', tier: 0, search: '?aa=0' }), 'none');
  assert.equal(aaModeForTier({ backend: 'webgpu', tier: 0, search: '?postfx=0' }), 'none');
  assert.equal(aaModeForTier({ backend: 'webgpu', tier: 2, search: '?aa=smaa' }), 'smaa');
});

test('PostFx wires SMAANode as the final WebGPU pass and disposes cleanly on disable()', () => {
  const renderer = makeFakeRenderer();
  let smaaDisposed = false;
  let capturedOutput = null;
  class FakePipeline {
    constructor(r) { this.renderer = r; this.outputNode = null; }
    render() { capturedOutput = this.outputNode; }
    dispose() {}
  }
  const smaaInputs = [];
  const fakeSmaa = (inputNode) => {
    smaaInputs.push(inputNode);
    return {
      isNode: true,
      isSmaaNode: true,
      dispose() { smaaDisposed = true; },
    };
  };

  const postfx = new PostFx(renderer, {
    PipelineClass: FakePipeline,
    bloomFn: (tex) => tex,
    smaaFn: fakeSmaa,
  });
  postfx.enable('smaa');
  assert.equal(postfx.metrics().smaaEnabled, true);

  const scene = new Scene();
  const camera = new PerspectiveCamera();
  postfx.render(scene, camera);

  assert.equal(smaaInputs.length, 1, 'invokes SMAANode on composite output');
  assert.equal(capturedOutput && capturedOutput.isSmaaNode, true, 'SMAANode is final pipeline output');

  postfx.disable('smaa');
  assert.equal(smaaDisposed, true, 'disabling smaa disposes SMAANode');
  assert.equal(postfx.metrics().smaaEnabled, false);
  postfx.dispose();
});

test('PostFx occludes backdrop bloomEmissive by scenePass depth (standard & reversed) and compiles to WGSL', () => {
  for (const reversedDepthBuffer of [false, true]) {
    const renderer = makeFakeRenderer();
    renderer.reversedDepthBuffer = reversedDepthBuffer;
    let bloomInput = null;
    class FakePipeline {
      constructor(r) { this.renderer = r; this.outputNode = null; }
      render() {}
      dispose() {}
    }
    const postfx = new PostFx(renderer, {
      PipelineClass: FakePipeline,
      bloomFn: (tex) => {
        bloomInput = tex;
        return tex;
      },
    });
    const planeScene = new Scene();
    postfx.setBackdrop({ planeScene, _outgoing: null, fade: 1 });
    postfx.enable('bloom');

    const stageScene = new Scene();
    const camera = new PerspectiveCamera();
    postfx.render(stageScene, camera);

    assert.ok(bloomInput && bloomInput.isNode, 'passes a TSL node into bloomFn');
    assert.notEqual(
      bloomInput,
      postfx._emissivePass.getTextureNode('bloomEmissive'),
      'masks raw backdrop bloomEmissive by scenePass depth before bloom blur',
    );

    const wgslRenderer = new WebGPURenderer({
      canvas: { width: 1, height: 1, style: {}, addEventListener() {}, removeEventListener() {} },
    });
    wgslRenderer._bindings = { getSharedBindGroup: (g) => g };
    wgslRenderer.hasFeature = () => true;
    wgslRenderer.backend.capabilities.getUniformBufferLimit = () => 65536;
    const mat = new NodeMaterial();
    mat.fragmentNode = bloomInput;
    const builder = new WGSLNodeBuilder(new Mesh(new PlaneGeometry(2, 2), mat), wgslRenderer);
    builder.camera = camera;
    builder.build();
    assert.match(builder.fragmentShader, /texture_depth_2d/, 'samples scenePass depth texture in WGSL');
    if (reversedDepthBuffer) {
      assert.match(builder.fragmentShader, /<= 0\.00001/, 'reversed depth keeps cleared background at <= 1e-5');
    } else {
      assert.match(builder.fragmentShader, />= 0\.99999/, 'standard depth keeps cleared background at >= 0.99999');
    }

    postfx.dispose();
  }
});

test('Backdrop shadow-catcher keeps depthWrite disabled so below-horizon backdrop bloom is never masked out', () => {
  const stageScene = new Scene();
  const camera = new PerspectiveCamera();
  const backdrop = new Backdrop(null, stageScene, camera, null, null, null);
  try {
    assert.equal(backdrop.shadow.material.depthWrite, false, 'ShadowMaterial must not write fake depth into scenePass');
    assert.equal(backdrop.quad.material.depthWrite, false, 'backdrop composite quad must not write depth into scenePass');
  } finally {
    backdrop.dispose();
  }
});
