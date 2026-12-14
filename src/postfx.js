import { RenderPipeline } from 'three/webgpu';
import { pass } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';

// Post-processing wrapper around three.js r187's RenderPipeline.
//
// Defaults to disabled (`enabled = false`): while disabled nothing is
// constructed and `render(scene, camera)` delegates straight to
// `renderer.render(scene, camera)`.
//
// When enabled it builds a full-scene `pass(scene, camera)` + `bloom(...)`
// chain and drives `pipeline.render()`. Selective MRT bloom is not wired yet
// because it requires every stage material to write MRT outputs.

const DEFAULT_BLOOM = {
  strength: 0.35,
  radius: 0.4,
  threshold: 0.85,
};

function rendererBackend(renderer) {
  if (!renderer || !renderer.backend) return 'unknown';
  return renderer.backend.isWebGLBackend !== true ? 'webgpu' : 'webgl2';
}

export class PostFx {
  constructor(renderer) {
    this.renderer = renderer;
    this._enabled = false;
    this._pipeline = null;
    this._scenePass = null;
    this._bloomPass = null;
    this._scene = null;
    this._camera = null;
  }

  get enabled() {
    return this._enabled;
  }

  /** Enable or disable post-processing. Disabling releases pipeline resources immediately. */
  setEnabled(enabled) {
    const next = Boolean(enabled);
    if (next === this._enabled) return this._enabled;
    this._enabled = next;
    if (!next) this._teardown();
    return this._enabled;
  }

  _ensurePipeline(scene, camera) {
    if (this._pipeline && this._scene === scene && this._camera === camera) {
      return this._pipeline;
    }
    this._teardown();

    const scenePass = pass(scene, camera);
    const scenePassColor = scenePass.getTextureNode('output');
    const bloomPass = bloom(
      scenePassColor,
      DEFAULT_BLOOM.strength,
      DEFAULT_BLOOM.radius,
      DEFAULT_BLOOM.threshold,
    );
    const pipeline = new RenderPipeline(this.renderer);
    pipeline.outputNode = scenePassColor.add(bloomPass);

    this._scene = scene;
    this._camera = camera;
    this._scenePass = scenePass;
    this._bloomPass = bloomPass;
    this._pipeline = pipeline;
    return pipeline;
  }

  render(scene, camera) {
    if (!this._enabled) {
      this.renderer.render(scene, camera);
      return;
    }
    const pipeline = this._ensurePipeline(scene, camera);
    pipeline.render();
  }

  state() {
    return {
      enabled: this._enabled,
      backend: rendererBackend(this.renderer),
    };
  }

  _teardown() {
    if (this._pipeline) {
      this._pipeline.dispose();
      this._pipeline = null;
    }
    if (this._bloomPass) {
      this._bloomPass.dispose();
      this._bloomPass = null;
    }
    if (this._scenePass) {
      this._scenePass.dispose();
      this._scenePass = null;
    }
    this._scene = null;
    this._camera = null;
  }

  dispose() {
    this._enabled = false;
    this._teardown();
  }
}
