import * as THREE from 'three';
import { DataTexture, LinearFilter, MeshBasicNodeMaterial, NoColorSpace, RGBAFormat, UnsignedByteType } from 'three/webgpu';
import {
  Fn, clamp, exp, float, fract, mix, positionLocal, screenCoordinate,
  smoothstep, texture, uniform, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import { createContext, hash12, toSRGB, toneFit } from '../backdropcommon.js';
import { World, hexToSceneLinear, measureBuilders } from './base.js';
import { createCloudRenderer as defaultCreateCloudRenderer } from '../cloudlab/index.mjs';
import {
  CLOUD_LAB_DEFAULTS,
  cloudLabCanvasSize,
  cloudLabSimParams,
  cloudLabTierConfig,
  stageCameraToCloudLabCamera,
  stepCloudLabMotion,
} from '../cloudlabpolicy.js';

// Real-time volumetric cloud backdrop powered by lovisdotio/cloud-lab (WebGL 2).
// Cloud Lab renders an independent offscreen WebGL 2 volumetric cloud canvas
// (display-referred sRGB with sky, multiple scattering, volumetric light shafts,
// and filmic tone mapping). CloudsWorld uploads that canvas as a Three.js
// CanvasTexture into Backdrop's offscreen RenderTarget so cross-fades (uThemeMix)
// and WebGPURenderer's 1:1 inverse-ACES composite quad preserve Cloud Lab's
// exact look without double tone-mapping.

function createPlaceholderTexture() {
  const tex = new DataTexture(new Uint8Array([232, 169, 120, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  tex.colorSpace = NoColorSpace;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Fullscreen composite fragment node for the Cloud Lab backdrop.
 * Blends the live Cloud Lab display-referred canvas texture over a lightweight
 * golden-hour sky fallback (used during async init or when WebGL 2 is absent)
 * and layers subtle MIDI-reactive horizon warmth from uKeyTexture / uEnergy.
 */
function buildCloudLabFragment(ctx, u, cloudTexNode, uCloudReady, vUvNode) {
  const bg = BACKDROPS.clouds.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));

  // Lightweight golden-hour fallback gradient while Cloud Lab initializes or headless.
  const y = clamp(vUvNode.y, 0.0, 1.0);
  const lo = mix(botLin, midLin, smoothstep(0.05, 0.55, y));
  const fallbackLin = mix(lo, topLin, smoothstep(0.42, 0.96, y));
  const fallbackSrgb = toSRGB(toneFit(fallbackLin, u.uExposure));

  const cloudSample = cloudTexNode ? texture(cloudTexNode, vUvNode).rgb : fallbackSrgb;
  const ready = uCloudReady ? clamp(uCloudReady, 0.0, 1.0) : float(0.0);
  const baseCol = mix(fallbackSrgb, cloudSample, ready);

  // Subtle MIDI-reactive warm glow along the horizon band above sounding keys.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const keyV = clamp(ctx.sampleKey(vec2(clamp(vUvNode.x, 0.0, 1.0), 0.5)).r, 0.0, 1.0);
  const horizonDist = y.sub(0.36);
  const horizonBand = exp(horizonDist.mul(horizonDist).mul(-18.0));
  const warmTint = mix(vec3(0.95, 0.62, 0.36), vec3(1.0, 0.80, 0.52), balance);
  const midiGlow = warmTint.mul(horizonBand).mul(keyV.mul(0.65).add(0.35)).mul(energy).mul(0.14);

  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(clamp(baseCol.add(midiGlow).add(dither), 0.0, 1.0), 1.0);
}

export class CloudsWorld extends World {
  static id = 'clouds';
  static label = BACKDROPS.clouds.label;
  static budget = budgetFor('clouds');
  static midiUniforms = Object.freeze(['uEnergy', 'uPitchBalance', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._createCanvas = options.createCanvas || (
      typeof document !== 'undefined' && typeof document.createElement === 'function'
        ? () => document.createElement('canvas')
        : null
    );
    this._createCloudRenderer = options.createCloudRenderer || defaultCreateCloudRenderer;
    this._cloudOptions = { ...CLOUD_LAB_DEFAULTS, ...(options.cloudOptions || null) };

    this._fallbackTex = null;
    this._canvasTexture = null;
    this._cloudTexNode = null;
    this._uCloudReady = uniform(0, 'float').setName('uCloudReady');

    this._cloudCanvas = null;
    this._cloudRenderer = null;
    this._cloudInitStarted = false;
    this._cloudFailed = false;
    this._lastCanvasW = 0;
    this._lastCanvasH = 0;

    // Pre-allocated scratch buffers for zero hot-path allocations in update().
    this._bufSize = new THREE.Vector2(960, 540);
    this._camDir = new THREE.Vector3(0, 0, -1);
    this._stageCam = { position: [0, 0, 0], forward: [0, 0, -1], fov: 45 };
    this._cloudCam = { position: [0, 3.6, -4.2], yaw: 0, pitch: -0.17, roll: 0, fov: 45 };
    this._cloudState = { windDir: [0.923, -0.385] };
    this._drawOpts = { quality: 1, accumulate: true, history: 0.42, filtering: 0.36 };
    this._motion = { clock: 0, phase: 0, speed: 0 };
    this._motionInput = {
      baseWind: CLOUD_LAB_DEFAULTS.wind,
      windX: 0.923,
      windY: 0.385,
      drift: 0.12,
      energy: 0,
    };
    this._simInput = {
      base: this._cloudOptions,
      time: 0,
      phase: 0,
      windX: 0.923,
      windY: 0.385,
      drift: 0.12,
      energy: 0,
      pitchBalance: 0.5,
    };
  }

  _build() {
    this._fallbackTex = createPlaceholderTexture();
    this._ownedTextures.add(this._fallbackTex);
    this._cloudTexNode = texture(this._fallbackTex).setName('uCloudLabTex');

    const vUv = varying(positionLocal.xy.mul(0.5).add(0.5), 'vCloudLabUv');
    const mat = new MeshBasicNodeMaterial({
      depthWrite: true,
      depthTest: false,
      fog: false,
      toneMapped: false,
      lights: false,
    });
    mat.vertexNode = vec4(positionLocal.xy, 1.0, 1.0);
    mat.colorNode = Fn(() => buildCloudLabFragment(
      createContext(this.uniforms, false),
      this.uniforms,
      this._cloudTexNode,
      this._uCloudReady,
      vUv,
    ))();

    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    mesh.name = 'clouds:cloudlab';
    mesh.frustumCulled = false;
    this._group.add(mesh);

    this._ensureCloudLab();
  }

  _ensureCloudLab() {
    if (this._disposed || this._cloudInitStarted || this._cloudFailed || !this._createCanvas) return;
    this._cloudInitStarted = true;
    try {
      const canvas = this._createCanvas();
      const [w, h] = this._desiredCanvasSize();
      canvas.width = w;
      canvas.height = h;
      this._cloudCanvas = canvas;
      this._lastCanvasW = w;
      this._lastCanvasH = h;

      Promise.resolve(this._createCloudRenderer(canvas)).then((renderer) => {
        if (this._disposed) {
          if (renderer && typeof renderer.dispose === 'function') renderer.dispose();
          return;
        }
        this._cloudRenderer = renderer;
        const canvasTex = new THREE.CanvasTexture(canvas);
        canvasTex.colorSpace = NoColorSpace;
        canvasTex.minFilter = LinearFilter;
        canvasTex.magFilter = LinearFilter;
        canvasTex.generateMipmaps = false;
        this._canvasTexture = canvasTex;
        this._ownedTextures.add(canvasTex);
        if (this._cloudTexNode) this._cloudTexNode.value = canvasTex;
      }).catch((err) => {
        this._cloudFailed = true;
        if (!this._disposed && typeof console !== 'undefined' && console.warn) {
          console.warn('Cloud Lab WebGL 2 renderer unavailable, using fallback sky:', err);
        }
      });
    } catch (err) {
      this._cloudFailed = true;
      if (!this._disposed && typeof console !== 'undefined' && console.warn) {
        console.warn('Cloud Lab initialization failed, using fallback sky:', err);
      }
    }
  }

  _desiredCanvasSize() {
    if (this.renderer && typeof this.renderer.getDrawingBufferSize === 'function') {
      this.renderer.getDrawingBufferSize(this._bufSize);
      return cloudLabCanvasSize(this._bufSize.x, this._bufSize.y, this._tier);
    }
    return cloudLabCanvasSize(960, 540, this._tier);
  }

  setCloudOptions(options = {}) {
    if (!options || typeof options !== 'object') return;
    Object.assign(this._cloudOptions, options);
  }

  cloudLabState() {
    return {
      ready: Boolean(this._cloudRenderer && this._uCloudReady.value > 0),
      failed: this._cloudFailed,
      tier: this._tier,
      width: this._lastCanvasW,
      height: this._lastCanvasH,
      phase: this._motion.phase,
      speed: this._motion.speed,
      options: { ...this._cloudOptions },
    };
  }

  setTier(tier) {
    this._tier = Math.max(0, Math.min(2, tier | 0));
  }

  /** Per-frame Cloud Lab volumetric draw with zero hot-path JS allocations. */
  update(dt, _ctx) {
    if (this._disposed) return;
    if (!this._cloudRenderer) {
      this._ensureCloudLab();
      return;
    }

    const [w, h] = this._desiredCanvasSize();
    if (w !== this._lastCanvasW || h !== this._lastCanvasH) {
      this._cloudCanvas.width = w;
      this._cloudCanvas.height = h;
      this._lastCanvasW = w;
      this._lastCanvasH = h;
    }

    const cam = this.camera;
    if (cam && cam.position && typeof cam.getWorldDirection === 'function') {
      cam.getWorldDirection(this._camDir);
      this._stageCam.position[0] = cam.position.x;
      this._stageCam.position[1] = cam.position.y;
      this._stageCam.position[2] = cam.position.z;
      this._stageCam.forward[0] = this._camDir.x;
      this._stageCam.forward[1] = this._camDir.y;
      this._stageCam.forward[2] = this._camDir.z;
      this._stageCam.fov = Number.isFinite(cam.fov) ? cam.fov : 45;
      stageCameraToCloudLabCamera(this._stageCam, this._cloudCam);
    } else {
      stageCameraToCloudLabCamera(null, this._cloudCam);
    }

    const u = this.uniforms;
    const windX = u.uWind && u.uWind.value ? u.uWind.value.x : 0.923;
    const windY = u.uWind && u.uWind.value ? u.uWind.value.y : 0.385;
    const drift = u.uDrift ? u.uDrift.value : 0.12;
    const energy = u.uEnergy ? u.uEnergy.value : 0;

    this._motionInput.baseWind = this._cloudOptions.wind ?? CLOUD_LAB_DEFAULTS.wind;
    this._motionInput.windX = windX;
    this._motionInput.windY = windY;
    this._motionInput.drift = drift;
    this._motionInput.energy = energy;
    stepCloudLabMotion(this._motion, dt, this._motionInput);

    this._simInput.base = this._cloudOptions;
    this._simInput.time = u.uTime ? u.uTime.value : 0;
    this._simInput.phase = this._motion.phase;
    this._simInput.windX = windX;
    this._simInput.windY = windY;
    this._simInput.drift = drift;
    this._simInput.energy = energy;
    this._simInput.pitchBalance = u.uPitchBalance ? u.uPitchBalance.value : 0.5;
    cloudLabSimParams(this._simInput, this._cloudState);

    const tierCfg = cloudLabTierConfig(this._tier);
    this._drawOpts.quality = tierCfg.quality;
    this._drawOpts.accumulate = tierCfg.accumulate;
    this._drawOpts.history = tierCfg.history;
    this._drawOpts.filtering = tierCfg.filtering;

    this._cloudRenderer.draw(this._cloudState, this._cloudCam, this._cloudState.seconds, this._drawOpts);
    if (this._canvasTexture) this._canvasTexture.needsUpdate = true;
    this._uCloudReady.value = 1;
  }

  usage() {
    return measureBuilders([
      (ctx, u) => buildCloudLabFragment(ctx, u, null, null, vec2(0.5, 0.5)),
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    if (this._disposed) return;
    if (this._cloudRenderer && typeof this._cloudRenderer.dispose === 'function') {
      this._cloudRenderer.dispose();
    }
    this._cloudRenderer = null;
    if (this._cloudCanvas) {
      this._cloudCanvas.width = 0;
      this._cloudCanvas.height = 0;
      this._cloudCanvas = null;
    }
    this._canvasTexture = null;
    this._fallbackTex = null;
    this._cloudTexNode = null;
    this._uCloudReady.value = 0;
    this._lastCanvasW = 0;
    this._lastCanvasH = 0;
    this._motion.clock = 0;
    this._motion.phase = 0;
    this._motion.speed = 0;
    super.dispose();
  }
}
