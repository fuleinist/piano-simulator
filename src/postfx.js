import { RenderPipeline } from 'three/webgpu';
import { clearcoat, float, metalness, mrt, normalView, output, pass, roughness, screenUV, vec4 } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { ssr } from 'three/addons/tsl/display/SSRNode.js';
import { reflectionConfigForTier } from './reflectionpolicy.js';

// Opt-in selective MRT bloom wrapper around three.js r187's RenderPipeline.
//
// Defaults to disabled (`enabled = false`): while disabled nothing is
// constructed and `render(scene, camera)` delegates straight to
// `renderer.render(scene, camera)` with zero overhead or visual change.
//
// When enabled via `?bloom=1` or `postfx.enable('bloom')`, builds a selective
// MRT emissive pass (`bloomEmissive`) over the backdrop world at tier-scaled
// reduced resolution so only bright world elements (lamp lenses, sun glitter,
// blackhole photon ring, star glow) bloom, never the piano, hands, keys, sheet
// panel, or UI. Adds calibrated HDR bloom in scene-linear space before
// RenderPipeline's ACES tone fit & sRGB output transform.
//
// Caches the active world's MRT-capable materials per world instance so steady-
// state frames perform zero scene traversals or heap allocations.
//
// If the pipeline cannot build or run on the current backend, logs one warning,
// disables itself, and falls back to `renderer.render(scene, camera)` without
// throwing or producing a black frame.

const DEFAULT_BLOOM = Object.freeze({
  strength: 0.55,
  radius: 0.42,
  threshold: 0.22,
});

/** Resolution scale for the selective MRT emissive pass per quality tier (0..2). */
export const BLOOM_RESOLUTION_SCALES = Object.freeze([0.5, 0.35, 0.25]);

function rendererBackend(renderer) {
  if (!renderer || !renderer.backend) return 'unknown';
  return renderer.backend.isWebGLBackend !== true ? 'webgpu' : 'webgl2';
}

export class PostFx {
  constructor(renderer, { PipelineClass = RenderPipeline, bloomFn = bloom, ssrFn = ssr } = {}) {
    this.renderer = renderer;
    this._PipelineClass = PipelineClass;
    this._bloomFn = bloomFn;
    this._ssrFn = ssrFn;
    this._backdrop = null;
    this._enabled = false;
    this._effects = { bloom: false, ssr: false };
    this._failed = false;
    this._warned = false;
    this._tier = 0;
    this._resolutionScale = BLOOM_RESOLUTION_SCALES[0];
    this._pipeline = null;
    this._scenePass = null;
    this._emissivePass = null;
    this._bloomPass = null;
    this._ssrPass = null;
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

  /** Adjust selective MRT emissive resolution scale to match the active backdrop quality tier (0..2). */
  setTier(tier) {
    const idx = Math.max(0, Math.min(BLOOM_RESOLUTION_SCALES.length - 1, tier | 0));
    this._tier = idx;
    const nextScale = BLOOM_RESOLUTION_SCALES[idx];
    if (nextScale === this._resolutionScale) return;
    this._resolutionScale = nextScale;
    if (this._emissivePass && typeof this._emissivePass.setResolutionScale === 'function') {
      this._emissivePass.setResolutionScale(nextScale);
    }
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

  /** Enable a named effect (`'bloom'` or `'ssr'`). Off by default; stays off if backend failed. */
  enable(effect = 'bloom') {
    if (effect !== 'bloom' && effect !== 'ssr') return this._enabled;
    if (this._failed) return false;
    const changed = !this._effects[effect];
    this._effects[effect] = true;
    this._enabled = true;
    if (changed) this._teardown();
    return this._enabled;
  }

  /** Disable a named effect (`'bloom'` or `'ssr'`). */
  disable(effect = 'bloom') {
    if (effect !== 'bloom' && effect !== 'ssr') return this._enabled;
    const changed = this._effects[effect];
    this._effects[effect] = false;
    this._enabled = this._effects.bloom || this._effects.ssr;
    if (changed) this._teardown();
    return this._enabled;
  }

  _ensurePipeline(scene, camera) {
    if (this._pipeline && this._scene === scene && this._camera === camera) {
      return this._pipeline;
    }
    this._teardown();

    const scenePass = pass(scene, camera);
    if (this._backdrop && Number.isFinite(this._backdrop.tier)) {
      this._tier = Math.max(0, Math.min(2, this._backdrop.tier | 0));
    }
    const search = typeof window !== 'undefined' && window.location ? window.location.search : '';
    const reflCfg = reflectionConfigForTier({ backend: rendererBackend(this.renderer), tier: this._tier, search });
    const useSsr = this._effects.ssr && reflCfg.mode === 'ssr';
    const useBloom = this._effects.bloom;
    // Lacquer-only mask mirroring materialReflectionMask(): glossy body/nameboard
    // (roughness <= 0.30, clearcoat >= 0.70) pass; satin black keys and matte felt skip.
    const lacquerMask = roughness.lessThanEqual(0.30)
      .and(clearcoat.greaterThanEqual(0.70))
      .select(float(1), float(0));
    const ssrMrt = mrt({
      output,
      normal: normalView,
      metalrough: vec4(metalness, roughness, 0, 1),
      lacquer: vec4(lacquerMask, 0, 0, 1),
    });

    if (useSsr) {
      scenePass.setMRT(ssrMrt);
    }

    const scenePassColor = scenePass.getTextureNode('output');
    let composite = scenePassColor;

    let ssrPass = null;
    if (useSsr) {
      const scenePassDepth = scenePass.getTextureNode('depth');
      const scenePassNormal = scenePass.getTextureNode('normal');
      const scenePassMetalRough = scenePass.getTextureNode('metalrough');
      const scenePassLacquer = scenePass.getTextureNode('lacquer');
      ssrPass = this._ssrFn(
        scenePassColor,
        scenePassDepth,
        scenePassNormal,
        {
          metalnessNode: scenePassMetalRough.r,
          roughnessNode: scenePassMetalRough.g,
          reflectNonMetals: true,
          camera,
        },
      );
      if (ssrPass) {
        if ('resolutionScale' in ssrPass) ssrPass.resolutionScale = reflCfg.resolutionScale;
        if (ssrPass.maxDistance && 'value' in ssrPass.maxDistance) ssrPass.maxDistance.value = reflCfg.maxDistance;
        if (ssrPass.thickness && 'value' in ssrPass.thickness) ssrPass.thickness.value = reflCfg.thickness;
        if (ssrPass.intensity && 'value' in ssrPass.intensity) ssrPass.intensity.value = reflCfg.opacity;
        if (ssrPass.quality && 'value' in ssrPass.quality) ssrPass.quality.value = Math.min(1, (reflCfg.maxSteps || 16) / 64);
        const rawSsr = typeof ssrPass.getTextureNode === 'function' ? ssrPass.getTextureNode() : ssrPass;
        const ssrSample = rawSsr && typeof rawSsr.sample === 'function' ? rawSsr.sample(screenUV) : rawSsr;
        const maskSample = scenePassLacquer && typeof scenePassLacquer.sample === 'function'
          ? scenePassLacquer.sample(screenUV).r
          : float(1);
        if (ssrSample) {
          const refl = ssrSample.mul(maskSample);
          composite = composite.add(vec4(refl.r, refl.g, refl.b, 0.0));
        }
      }
    }

    let emissivePass = null;
    let emissiveTex = null;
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
        scenePass.setMRT(useSsr
          ? mrt({
            output,
            bloomEmissive: vec4(0, 0, 0, 1),
            normal: normalView,
            metalrough: vec4(metalness, roughness, 0, 1),
            lacquer: vec4(lacquerMask, 0, 0, 1),
          })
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
    this._ssrPass = ssrPass;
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
      console.warn('PostFx selective bloom unavailable on this backend; falling back to direct render:', err);
    }
    this._enabled = false;
    this._effects.bloom = false;
    this._effects.ssr = false;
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
      const candidates = this._resolveMrtMaterials();
      for (let i = 0; i < candidates.length; i++) {
        const mat = candidates[i];
        if (mat.userData && mat.userData.bloomMrt && mat.mrtNode !== mat.userData.bloomMrt) {
          mat.mrtNode = mat.userData.bloomMrt;
          mrtMats.push(mat);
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
    if (this._ssrPass) {
      if (typeof this._ssrPass.dispose === 'function') this._ssrPass.dispose();
      this._ssrPass = null;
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
    this._effects.ssr = false;
    this._teardown();
  }
}
