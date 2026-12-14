import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ACESFilmicToneMapping,
  PCFShadowMap,
  PCFSoftShadowMap,
  SRGBColorSpace,
  Scene,
  PerspectiveCamera,
} from 'three/webgpu';
import { createRenderer, rendererSettings } from '../src/renderer.js';
import { PostFx } from '../src/postfx.js';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

function walkJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function makeFakeRendererClass({ failFirst = false, failDispose = false, webgl = false } = {}) {
  const calls = [];
  class FakeRenderer {
    constructor(opts) {
      this.opts = opts;
      this.pixelRatio = 1;
      this.shadowMap = { enabled: false, type: null };
      this.toneMapping = null;
      this.toneMappingExposure = 1;
      this.outputColorSpace = null;
      this.backend = { isWebGLBackend: Boolean(opts.forceWebGL || webgl) };
      this.disposed = false;
      calls.push({ opts, instance: this });
    }

    setPixelRatio(r) {
      this.pixelRatio = r;
    }

    async init() {
      if (failFirst && !this.opts.forceWebGL) {
        throw new Error('No WebGPU adapter');
      }
      return this;
    }

    async dispose() {
      this.disposed = true;
      if (failDispose) throw new Error('dispose awaited rejected init');
    }
  }
  return { FakeRenderer, calls };
}

test('rendererSettings returns the exact WebGPURenderer configuration flags', () => {
  const s = rendererSettings();
  assert.equal(s.antialias, true);
  assert.equal(s.powerPreference, 'high-performance');
  assert.equal(s.maxPixelRatio, 2);
  assert.equal(s.shadowMapEnabled, true);
  assert.equal(s.shadowMapType, PCFShadowMap);
  assert.notEqual(s.shadowMapType, PCFSoftShadowMap, 'PCFSoftShadowMap is removed in WebGPURenderer');
  assert.equal(s.toneMapping, ACESFilmicToneMapping);
  assert.equal(s.toneMappingExposure, 1.06);
  assert.equal(s.outputColorSpace, SRGBColorSpace);
});

test('src/renderer.js is the only module under src/ that names WebGPURenderer, and none names WebGLRenderer', () => {
  const srcRoot = path.resolve(new URL('../src', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const files = walkJs(srcRoot);
  assert.ok(files.length >= 10, 'src directory contains project modules');

  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const webgpuHits = [];
  const webglHits = [];
  for (const file of files) {
    const rel = path.relative(srcRoot, file).replace(/\\/g, '/');
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    if (/\bWebGPURenderer\b/.test(code)) webgpuHits.push(rel);
    if (/\bWebGLRenderer\b/.test(code)) webglHits.push(rel);
  }
  assert.deepEqual(webgpuHits, ['renderer.js'], 'only src/renderer.js may reference WebGPURenderer in code');
  assert.deepEqual(webglHits, [], 'no module in src/ may construct or reference WebGLRenderer in code');
});

test('createRenderer initializes WebGPURenderer and applies settings', async () => {
  const { FakeRenderer, calls } = makeFakeRendererClass();
  const canvas = { tagName: 'CANVAS' };
  const { renderer, backend } = await createRenderer(canvas, { RendererClass: FakeRenderer });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.canvas, canvas);
  assert.equal(calls[0].opts.antialias, true);
  assert.equal(calls[0].opts.powerPreference, 'high-performance');
  assert.equal(calls[0].opts.forceWebGL, undefined);
  assert.equal(backend, 'webgpu');
  assert.equal(renderer.shadowMap.enabled, true);
  assert.equal(renderer.shadowMap.type, PCFShadowMap);
  assert.equal(renderer.toneMapping, ACESFilmicToneMapping);
  assert.equal(renderer.toneMappingExposure, 1.06);
  assert.equal(renderer.outputColorSpace, SRGBColorSpace);
});

test('createRenderer reports webgl2 when WebGPURenderer automatically selects WebGLBackend', async () => {
  const { FakeRenderer, calls } = makeFakeRendererClass({ webgl: true });
  const { backend } = await createRenderer({}, { RendererClass: FakeRenderer });
  assert.equal(calls.length, 1);
  assert.equal(backend, 'webgl2');
});

test('createRenderer disposes a failed WebGPU attempt and retries once with forceWebGL: true', async () => {
  const { FakeRenderer, calls } = makeFakeRendererClass({ failFirst: true, failDispose: true });
  const canvas = { tagName: 'CANVAS' };
  const { renderer, backend } = await createRenderer(canvas, { RendererClass: FakeRenderer });

  assert.equal(calls.length, 2, 'retries once after init failure');
  assert.equal(calls[0].instance.disposed, true, 'disposes the failed renderer before retrying');
  assert.equal(calls[1].opts.forceWebGL, true, 'retry forces WebGL2 backend');
  assert.equal(calls[1].opts.canvas, canvas);
  assert.equal(renderer, calls[1].instance);
  assert.equal(backend, 'webgl2');
  assert.equal(renderer.shadowMap.type, PCFShadowMap);
  assert.equal(renderer.toneMappingExposure, 1.06);
});

test('PostFx defaults to disabled, constructs nothing, and delegates render() to renderer.render()', () => {
  let renderCalls = 0;
  const fakeRenderer = {
    backend: { isWebGLBackend: false },
    render(s, c) {
      renderCalls++;
      assert.ok(s instanceof Scene);
      assert.ok(c instanceof PerspectiveCamera);
    },
  };
  const postfx = new PostFx(fakeRenderer);
  assert.equal(postfx.enabled, false);
  assert.deepEqual(postfx.state(), { enabled: false, backend: 'webgpu' });
  assert.equal(postfx._pipeline, null, 'no RenderPipeline is constructed while disabled');

  postfx.render(new Scene(), new PerspectiveCamera());
  assert.equal(renderCalls, 1);
  assert.equal(postfx._pipeline, null);

  postfx.setEnabled(true);
  assert.deepEqual(postfx.state(), { enabled: true, backend: 'webgpu' });
  postfx.dispose();
  assert.equal(postfx.enabled, false);
  assert.equal(postfx._pipeline, null);
});

test('scene.js and main.js wire asynchronous WebGPU boot, PMREMGenerator, and PostFx', () => {
  const scene = read('src/scene.js');
  const main = read('src/main.js');
  assert.match(scene, /import \{ PMREMGenerator \} from 'three\/webgpu'/);
  assert.match(scene, /import \{ createRenderer \} from '\.\/renderer\.js'/);
  assert.match(scene, /import \{ PostFx \} from '\.\/postfx\.js'/);
  assert.match(scene, /static async create\(canvas\)/);
  assert.match(scene, /await createRenderer\(canvas\)/);
  assert.match(scene, /await scene\.backdrop\.compile\(\)/);
  assert.match(scene, /this\.postfx = new PostFx\(this\.renderer\)/);
  assert.match(scene, /this\.postfx\.render\(this\.scene, this\.camera\)/);
  assert.match(main, /const scene = await Scene\.create\(canvas\);/);
  assert.match(main, /postfx:\s*scene\.postfx/);
});
