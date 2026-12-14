import { RenderPipeline } from 'three/webgpu';
import { mrt, output, pass, vec4 } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';

// Opt-in selective MRT bloom wrapper around three.js r187's RenderPipeline.
//
// Defaults to disabled (`enabled = false`): while disabled nothing is
// constructed and `render(scene, camera)` delegates straight to
// `renderer.render(scene, camera)` with zero overhead or visual change.
//
// When enabled via `?bloom=1` or `postfx.enable('bloom')`, builds a selective
// MRT emissive pass (`bloomEmissive`) over the backdrop world so only bright
// world elements (lamp lenses, sun glitter, swirl rings, star glow) bloom,
// never the piano, hands, keys, sheet panel, or UI. Adds bloom in scene-linear
// space before RenderPipeline's ACES tone fit & sRGB output transform.
//
// If the pipeline cannot build or run on the current backend, logs one warning,
// disables itself, and falls back to `renderer.render(scene, camera)` without
// throwing or producing a black frame.

const DEFAULT_BLOOM = Object.freeze({
  strength: 0.65,
  radius: 0.50,
  threshold: 0.12,
});

function rendererBackend(renderer) {
  if (!renderer || !renderer.backend) return 'unknown';
  return renderer.backend.isWebGLBackend !== true ? 'webgpu' : 'webgl2';
}

export class PostFx {
  constructor(renderer, { PipelineClass = RenderPipeline, bloomFn = bloom } = {}) {
    this.renderer = renderer;
    this._PipelineClass = PipelineClass;
    this._bloomFn = bloomFn;
    this._backdrop = null;
    this._enabled = false;
    this._failed = false;
    this._warned = false;
    this._pipeline = null;
    this._scenePass = null;
    this._emissivePass = null;
    this._bloomPass = null;
    this._scene = null;
    this._camera = null;
    this._activeMrtMats = [];
  }

  get enabled() {
    return this._enabled;
  }

  /** Attach the Backdrop orchestrator so selective bloom reads `backdrop.planeScene` MRT emissive. */
  setBackdrop(backdrop) {
    if (this._backdrop === backdrop) return;
    this._backdrop = backdrop || null;
    this._teardown();
  }

  /** Enable or disable post-processing. Disabling releases pipeline resources immediately. */
  setEnabled(enabled) {
    const next = Boolean(enabled);
    if (next && this._failed) return false;
    if (next === this._enabled) return this._enabled;
    this._enabled = next;
    if (!next) this._teardown();
    return this._enabled;
  }

  /** Enable a named effect (`'bloom'`). Off by default; stays off if backend failed. */
  enable(effect = 'bloom') {
    if (effect !== 'bloom') return this._enabled;
    return this.setEnabled(true);
  }

  /** Disable a named effect (`'bloom'`). */
  disable(effect = 'bloom') {
    if (effect !== 'bloom') return this._enabled;
    return this.setEnabled(false);
  }

  _ensurePipeline(scene, camera) {
    if (this._pipeline && this._scene === scene && this._camera === camera) {
      return this._pipeline;
    }
    this._teardown();

    const scenePass = pass(scene, camera);
    const scenePassColor = scenePass.getTextureNode('output');
    const mrtSpec = mrt({ output, bloomEmissive: vec4(0, 0, 0, 1) });

    let emissivePass = null;
    let emissiveTex = null;
    if (this._backdrop && this._backdrop.planeScene) {
      // Selective MRT pass over the 3D backdrop world only (half-res for low GPU cost).
      emissivePass = pass(this._backdrop.planeScene, camera);
      emissivePass.setMRT(mrtSpec);
      emissivePass.setResolutionScale(0.5);
      emissiveTex = emissivePass.getTextureNode('bloomEmissive');
    } else {
      scenePass.setMRT(mrtSpec);
      emissiveTex = scenePass.getTextureNode('bloomEmissive');
    }

    const bloomPass = this._bloomFn(
      emissiveTex,
      DEFAULT_BLOOM.strength,
      DEFAULT_BLOOM.radius,
      DEFAULT_BLOOM.threshold,
    );
    const pipeline = new this._PipelineClass(this.renderer);
    // Add linear bloom before RenderPipeline's ACES tone fit + sRGB output transform.
    pipeline.outputNode = scenePassColor.add(bloomPass);

    this._scene = scene;
    this._camera = camera;
    this._scenePass = scenePass;
    this._emissivePass = emissivePass;
    this._bloomPass = bloomPass;
    this._pipeline = pipeline;
    return pipeline;
  }

  _failPipeline(err) {
    if (!this._warned) {
      this._warned = true;
      console.warn('PostFx selective bloom unavailable on this backend; falling back to direct render:', err);
    }
    this._enabled = false;
    this._failed = true;
    this._teardown();
  }

  render(scene, camera) {
    if (!this._enabled || this._failed) {
      this.renderer.render(scene, camera);
      return;
    }
    const outgoing = this._backdrop && this._backdrop._outgoing;
    const prevOutVis = outgoing ? outgoing.group.visible : false;
    const mrtMats = this._activeMrtMats;
    mrtMats.length = 0;
    try {
      const pipeline = this._ensurePipeline(scene, camera);
      if (outgoing) outgoing.group.visible = false;
      if (this._backdrop && this._backdrop.planeScene) {
        this._backdrop.planeScene.traverse((obj) => {
          const mat = obj && obj.material;
          if (mat && mat.userData && mat.userData.bloomMrt && mat.mrtNode !== mat.userData.bloomMrt) {
            mat.mrtNode = mat.userData.bloomMrt;
            mrtMats.push(mat);
          }
        });
      }
      pipeline.render();
    } catch (err) {
      this._failPipeline(err);
      this.renderer.render(scene, camera);
    } finally {
      for (let i = 0; i < mrtMats.length; i++) mrtMats[i].mrtNode = null;
      mrtMats.length = 0;
      if (outgoing) outgoing.group.visible = prevOutVis;
    }
  }

  state() {
    return {
      enabled: this._enabled,
      backend: rendererBackend(this.renderer),
    };
  }

  _teardown() {
    if (this._pipeline) {
      if (typeof this._pipeline.dispose === 'function') this._pipeline.dispose();
      this._pipeline = null;
    }
    if (this._bloomPass) {
      if (typeof this._bloomPass.dispose === 'function') this._bloomPass.dispose();
      this._bloomPass = null;
    }
    if (this._emissivePass) {
      if (typeof this._emissivePass.dispose === 'function') this._emissivePass.dispose();
      this._emissivePass = null;
    }
    if (this._scenePass) {
      if (typeof this._scenePass.dispose === 'function') this._scenePass.dispose();
      this._scenePass = null;
    }
    this._scene = null;
    this._camera = null;
    this._activeMrtMats = [];
  }

  dispose() {
    this._enabled = false;
    this._teardown();
  }
}
