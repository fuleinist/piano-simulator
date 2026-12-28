import { RenderPipeline } from 'three/webgpu';
import { builtinAOContext, mrt, normalView, output, pass, screenUV, vec4 } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import {
  BLOOM_RESOLUTION_SCALES,
  clampTier,
  gtaoConfigForTier,
  resolvePostFxPolicy,
} from './postfxpolicy.js';

// Tiered RenderPipeline wrapper around three.js r187 supporting:
//   - Selective MRT bloom (`'bloom'`) over `backdrop.planeScene`
//   - Half-resolution WebGPU MRT contact ambient occlusion (`'gtao'`) via `GTAONode`
//
// Direct instantiation (`new PostFx(renderer)`) starts with `enabled = false`
// (zero overhead direct `renderer.render(scene, camera)`). `main.js` calls
// `applyDefaults(window.location.search)` to promote tiered WebGPU Tier 0/1
// devices onto GTAO + selective bloom by default while keeping Tier 2 and
// WebGL 2 on the zero-overhead direct render path.
//
// If the pipeline cannot build or run on the current backend, logs one warning,
// disables itself, and falls back to `renderer.render(scene, camera)` without
// throwing or producing a black frame.

export { BLOOM_RESOLUTION_SCALES };

const DEFAULT_BLOOM = Object.freeze({
  strength: 0.55,
  radius: 0.42,
  threshold: 0.22,
});

function rendererBackend(renderer) {
  if (!renderer || !renderer.backend) return 'unknown';
  return renderer.backend.isWebGLBackend !== true ? 'webgpu' : 'webgl2';
}

export class PostFx {
  constructor(renderer, { PipelineClass = RenderPipeline, bloomFn = bloom, gtaoFn = ao } = {}) {
    this.renderer = renderer;
    this._PipelineClass = PipelineClass;
    this._bloomFn = bloomFn;
    this._gtaoFn = gtaoFn;
    this._backdrop = null;
    this._enabled = false;
    this._effects = { bloom: false, gtao: false };
    this._failed = false;
    this._warned = false;
    this._tier = 0;
    this._resolutionScale = BLOOM_RESOLUTION_SCALES[0];
    this._gtaoScale = gtaoConfigForTier(0).resolutionScale;
    this._pipeline = null;
    this._scenePass = null;
    this._emissivePass = null;
    this._bloomPass = null;
    this._gtaoPass = null;
    this._scene = null;
    this._camera = null;
    this._cachedWorld = null;
    this._cachedMrtMats = [];
    this._activeMrtMats = [];
  }

  get enabled() {
    return this._enabled;
  }

  /** Attach the Backdrop orchestrator so selective bloom reads `backdrop.planeScene` MRT emissive. */
  setBackdrop(backdrop) {
    if (this._backdrop === backdrop) return;
    this._backdrop = backdrop || null;
    this._cachedWorld = null;
    this._cachedMrtMats.length = 0;
    this._teardown();
  }

  /** Adjust MRT emissive and GTAO resolution scales to match the active quality tier (0..2). */
  setTier(tier) {
    const idx = clampTier(tier);
    this._tier = idx;
    const nextScale = BLOOM_RESOLUTION_SCALES[idx];
    const nextGtao = gtaoConfigForTier(idx);
    if (nextScale !== this._resolutionScale) {
      this._resolutionScale = nextScale;
      if (this._emissivePass && typeof this._emissivePass.setResolutionScale === 'function') {
        this._emissivePass.setResolutionScale(nextScale);
      }
    }
    if (nextGtao.resolutionScale !== this._gtaoScale) {
      this._gtaoScale = nextGtao.resolutionScale;
      if (this._gtaoPass && 'resolutionScale' in this._gtaoPass) {
        this._gtaoPass.resolutionScale = nextGtao.resolutionScale;
      }
    }
  }

  /** Enable or disable post-processing. Disabling releases pipeline resources immediately. */
  setEnabled(enabled) {
    const next = Boolean(enabled);
    if (next && this._failed) return false;
    if (next === this._enabled) return this._enabled;
    this._enabled = next;
    if (!next) {
      this._effects.bloom = false;
      this._effects.gtao = false;
      this._teardown();
    } else if (!this._effects.bloom && !this._effects.gtao) {
      this._effects.bloom = true;
    }
    return this._enabled;
  }

  /** Enable a named effect (`'bloom'` or `'gtao'`). Stays off if backend failed. */
  enable(effect = 'bloom') {
    if (effect !== 'bloom' && effect !== 'gtao') return this._enabled;
    if (this._failed) return false;
    const changed = !this._effects[effect];
    this._effects[effect] = true;
    this._enabled = true;
    if (changed) this._teardown();
    return this._enabled;
  }

  /** Disable a named effect (`'bloom'` or `'gtao'`). */
  disable(effect = 'bloom') {
    if (effect !== 'bloom' && effect !== 'gtao') return this._enabled;
    const changed = this._effects[effect];
    this._effects[effect] = false;
    this._enabled = this._effects.bloom || this._effects.gtao;
    if (changed) this._teardown();
    return this._enabled;
  }

  /** Apply tiered WebGPU defaults and URL query overrides (`?postfx=0`, `?gtao=0`, `?bloom=1`). */
  applyDefaults(search = '') {
    if (this._failed) return false;
    const policy = resolvePostFxPolicy({
      backend: rendererBackend(this.renderer),
      tier: this._tier,
      search,
    });
    const prevBloom = this._effects.bloom;
    const prevGtao = this._effects.gtao;
    this._effects.bloom = policy.bloom;
    this._effects.gtao = policy.gtao;
    this._enabled = policy.bloom || policy.gtao;
    if (prevBloom !== this._effects.bloom || prevGtao !== this._effects.gtao) {
      this._teardown();
    }
    return this._enabled;
  }

  _ensurePipeline(scene, camera) {
    if (this._pipeline && this._scene === scene && this._camera === camera) {
      return this._pipeline;
    }
    this._teardown();

    const scenePass = pass(scene, camera);
    const useGtao = this._effects.gtao && rendererBackend(this.renderer) === 'webgpu';
    const useBloom = this._effects.bloom;

    let emissivePass = null;
    let emissiveTex = null;
    if (useGtao) {
      scenePass.setMRT(mrt({ output, normal: normalView }));
    }

    const scenePassColor = scenePass.getTextureNode('output');
    let composite = scenePassColor;

    let gtaoPass = null;
    if (useGtao) {
      const cfg = gtaoConfigForTier(this._tier);
      const scenePassDepth = scenePass.getTextureNode('depth');
      const scenePassNormal = scenePass.getTextureNode('normal');
      gtaoPass = this._gtaoFn(scenePassDepth, scenePassNormal, camera);
      if (gtaoPass) {
        if ('resolutionScale' in gtaoPass) {
          gtaoPass.resolutionScale = cfg.resolutionScale;
        }
        if (gtaoPass.radius && 'value' in gtaoPass.radius) gtaoPass.radius.value = cfg.radius;
        if (gtaoPass.thickness && 'value' in gtaoPass.thickness) gtaoPass.thickness.value = cfg.thickness;
        if (gtaoPass.samples && 'value' in gtaoPass.samples) gtaoPass.samples.value = cfg.samples;
        if (gtaoPass.distanceExponent && 'value' in gtaoPass.distanceExponent) {
          gtaoPass.distanceExponent.value = cfg.distanceExponent;
        }
        if (gtaoPass.scale && 'value' in gtaoPass.scale) gtaoPass.scale.value = cfg.scale;
        const aoTex = typeof gtaoPass.getTextureNode === 'function' ? gtaoPass.getTextureNode() : gtaoPass;
        // The three.js GTAO example feeds the AO texture into the scene pass
        // context (builtinAOContext) rather than multiplying the final colour.
        const aoSample = typeof aoTex.sample === 'function' ? aoTex.sample(screenUV).r : aoTex;
        scenePass.contextNode = builtinAOContext(aoSample);
      }
    }

    let bloomPass = null;
    if (useBloom) {
      const mrtSpec = mrt({ output, bloomEmissive: vec4(0, 0, 0, 1) });
      if (this._backdrop && this._backdrop.planeScene) {
        // Selective MRT pass over the 3D backdrop world only (tier-scaled reduced resolution).
        emissivePass = pass(this._backdrop.planeScene, camera);
        emissivePass.setMRT(mrtSpec);
        emissivePass.setResolutionScale(this._resolutionScale);
        emissiveTex = emissivePass.getTextureNode('bloomEmissive');
      } else {
        scenePass.setMRT(useGtao
          ? mrt({ output, normal: normalView, bloomEmissive: vec4(0, 0, 0, 1) })
          : mrtSpec);
        emissiveTex = scenePass.getTextureNode('bloomEmissive');
      }

      bloomPass = this._bloomFn(
        emissiveTex,
        DEFAULT_BLOOM.strength,
        DEFAULT_BLOOM.radius,
        DEFAULT_BLOOM.threshold,
      );
      // Add calibrated HDR linear bloom before RenderPipeline's ACES tone fit + sRGB output transform.
      composite = composite.add(bloomPass);
    }

    const pipeline = new this._PipelineClass(this.renderer);
    pipeline.outputNode = composite;

    this._scene = scene;
    this._camera = camera;
    this._scenePass = scenePass;
    this._emissivePass = emissivePass;
    this._bloomPass = bloomPass;
    this._gtaoPass = gtaoPass;
    this._pipeline = pipeline;
    return pipeline;
  }

  /** Collect MRT-capable materials once per mounted world so render() avoids per-frame traversal. */
  _resolveMrtMaterials() {
    if (!this._backdrop || !this._backdrop.planeScene) return this._cachedMrtMats;
    const current = this._backdrop._current || null;
    if (current && current === this._cachedWorld) return this._cachedMrtMats;
    this._cachedWorld = current;
    this._cachedMrtMats.length = 0;
    const root = current && current.group ? current.group : this._backdrop.planeScene;
    if (typeof root.traverse === 'function') {
      root.traverse((obj) => {
        const mat = obj && obj.material;
        if (mat && mat.userData && mat.userData.bloomMrt && !this._cachedMrtMats.includes(mat)) {
          this._cachedMrtMats.push(mat);
        }
      });
    }
    return this._cachedMrtMats;
  }

  _failPipeline(err) {
    if (!this._warned) {
      this._warned = true;
      console.warn('PostFx selective bloom/GTAO unavailable on this backend; falling back to direct render:', err);
    }
    this._enabled = false;
    this._effects.bloom = false;
    this._effects.gtao = false;
    this._failed = true;
    this._teardown();
  }

  render(scene, camera) {
    if (!this._enabled || this._failed) {
      this.renderer.render(scene, camera);
      return;
    }
    if (this._backdrop && Number.isFinite(this._backdrop.tier) && this._backdrop.tier !== this._tier) {
      this.setTier(this._backdrop.tier);
    }
    const outgoing = this._backdrop && this._backdrop._outgoing;
    const prevOutVis = outgoing ? outgoing.group.visible : false;
    const mrtMats = this._activeMrtMats;
    mrtMats.length = 0;
    try {
      const pipeline = this._ensurePipeline(scene, camera);
      if (outgoing) outgoing.group.visible = false;
      if (this._effects.bloom) {
        const candidates = this._resolveMrtMaterials();
        for (let i = 0; i < candidates.length; i++) {
          const mat = candidates[i];
          if (mat.userData && mat.userData.bloomMrt && mat.mrtNode !== mat.userData.bloomMrt) {
            mat.mrtNode = mat.userData.bloomMrt;
            mrtMats.push(mat);
          }
        }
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

  metrics() {
    return {
      resolutionScale: this._resolutionScale,
      gtaoScale: this._gtaoScale,
      gtaoEnabled: this._effects.gtao,
      bloomEnabled: this._effects.bloom,
      cachedMrtMaterials: this._cachedMrtMats.length,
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
    if (this._gtaoPass) {
      if (typeof this._gtaoPass.dispose === 'function') this._gtaoPass.dispose();
      this._gtaoPass = null;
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
    this._cachedWorld = null;
    this._cachedMrtMats.length = 0;
    this._activeMrtMats.length = 0;
  }

  dispose() {
    this._enabled = false;
    this._effects.bloom = false;
    this._effects.gtao = false;
    this._teardown();
  }
}
