import * as THREE from 'three';
import { PMREMGenerator, RenderTarget } from 'three/webgpu';
import {
  BACKDROPS, TIERS, TIER_UP_MS, TIER_DOWN_MS, initialTier, nextTier, nextBackdrop,
  targetSize, dueThisFrame, timeScale, meanMs, budgetFor, budgetViolations,
  PLATE_Y, cameraFar, plateSize, WIND, cloudDrift, starsSpinRate,
} from './backdroppolicy.js';
import {
  OFF_GROUND, createUniforms, createCompositeMaterial, createBackgroundNode, fallbackKeyTexture,
} from './backdropcommon.js';
import { displayRGB, buildSkyAssets, applyStageAtmosphere } from './backdropsky.js';
import { worldRegistry } from './backdrops/index.js';
import { VideoBackdrop } from './backdropvideo.js';

// Backdrop world orchestrator: owns up to two live worlds (current + outgoing
// during a cross-fade), mounts their groups into planeScene, renders each into
// its own RenderTarget, composites them via uThemeMix, and disposes outgoing
// once fade reaches 1. Contains no scene maths of its own.

const FADE_S = 0.6;
const WINDOW = 60;
const PLANE = plateSize(cameraFar());

export class Backdrop {
  /**
   * `lights` holds the stage lights; `floor` is the default floor mesh;
   * `midiBus` supplies MIDI uniforms and the key strip texture. When `renderer`
   * is null (headless Node tests), GPU-bound paths degrade cleanly to no-ops.
   */
  constructor(renderer, scene, camera, lights, floor, midiBus = null) {
    this.renderer = renderer || null;
    this.scene = scene || null;
    this.camera = camera || null;
    this.lights = lights || null;
    this.floor = floor || null;
    this.midiBus = midiBus;
    this._registry = worldRegistry;

    this.id = 'off';
    this.prevId = 'off';
    this.fade = 1;
    this.frame = 0;
    this.time = 0;

    const hasWindow = typeof window !== 'undefined';
    const mm = hasWindow && typeof window.matchMedia === 'function' ? (q) => window.matchMedia(q).matches : () => false;
    this.reducedMotion = mm('(prefers-reduced-motion: reduce)');
    const nav = hasWindow && typeof navigator !== 'undefined' ? navigator : null;
    this.floorTier = initialTier({ cores: (nav && nav.hardwareConcurrency) || 8, memory: (nav && nav.deviceMemory) || 8, coarse: mm('(pointer: coarse)') });
    this.tier = this.floorTier;

    this._samples = []; this._slowFor = 0; this._fastFor = 0;
    this._temporalFrames = 0;
    this._compiled = false; this._disposed = false;
    this._warmed = new Set();
    this._loggedErrors = new Set(); this._checkedBudgets = new Set(); this._budgetWarnings = [];
    this._bufSize = new THREE.Vector2(); this._clearColor = new THREE.Color();

    const keyTexture = midiBus && (midiBus.keyTexture || (midiBus.uKeyTexture && midiBus.uKeyTexture.value)) || null;
    this._fallbackKeys = keyTexture ? null : fallbackKeyTexture();
    this.uniforms = createUniforms({ keyTexture: keyTexture || this._fallbackKeys });
    this.uniforms.uOctaves.value = TIERS[this.tier].octaves;
    this.uniforms.uMarch.value = TIERS[this.tier].march;
    this.uniforms.uExposure.value = this.renderer && Number.isFinite(this.renderer.toneMappingExposure) ? this.renderer.toneMappingExposure : 1;
    this.uniforms.uOffColor.value.setRGB(...displayRGB(OFF_GROUND), THREE.LinearSRGBColorSpace);
    this.uniforms.uWind.value.set(...WIND);
    this.uniforms.uDrift.value = cloudDrift();
    this.uniforms.uSpin.value = starsSpinRate();
    if (this.midiBus && typeof this.midiBus.bindUniforms === 'function') this.midiBus.bindUniforms(this.uniforms);
    this._updateCtx = { tier: this.tier, uniforms: this.uniforms };

    this.planeScene = new THREE.Scene();
    this._current = this._mountWorld('off');
    this._outgoing = null;

    const size = this._size();
    this.targets = [makeTarget(size), makeTarget(size)];
    this.cur = 0;
    const quadMaterial = createCompositeMaterial(this.uniforms, { current: this.targets[0].texture, previous: this.targets[1].texture });
    quadMaterial.transparent = true;
    quadMaterial.depthWrite = false;
    quadMaterial.fog = false;
    quadMaterial.toneMapped = false;
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), quadMaterial);
    this.quad.frustumCulled = false; this.quad.renderOrder = -1; this.quad.visible = false;
    if (this.scene) this.scene.add(this.quad);

    this.shadow = new THREE.Mesh(new THREE.PlaneGeometry(PLANE, PLANE), new THREE.ShadowMaterial({ opacity: 0, depthWrite: false }));
    this.shadow.rotation.x = -Math.PI / 2; this.shadow.position.y = PLATE_Y + 0.01;
    this.shadow.receiveShadow = true; this.shadow.visible = false;
    if (this.scene) this.scene.add(this.shadow);

    this.pmrem = this.renderer ? new PMREMGenerator(this.renderer) : null;
    this.homeEnvironment = this.scene ? this.scene.environment : null;
    const skyAssets = this.renderer ? buildSkyAssets(this.pmrem, BACKDROPS) : { backgrounds: {}, environments: {}, firstSky: null };
    this.backgrounds = skyAssets.backgrounds;
    this.environments = skyAssets.environments;
    this._offBg = createBackgroundNode(new THREE.Color(BACKDROPS.off.background.top), this.uniforms);
    this._skyBg = skyAssets.firstSky ? createBackgroundNode(skyAssets.firstSky, this.uniforms) : null;
    this.video = new VideoBackdrop(this.uniforms);
    this.onVideoChange = null;
    this.video.onChange = () => {
      if (this.id === 'video') {
        if (!this.video.loaded) this.set('off');
        else this._apply('video');
      }
      if (this.onVideoChange) this.onVideoChange();
    };

    this._apply('off');
    if (this.renderer) this._fill(this.targets[1], OFF_GROUND);
  }

  worlds() { return [...this._registry.ids]; }

  live() {
    const ids = [];
    if (this._outgoing) ids.push(this._outgoing.id);
    if (this._current) ids.push(this._current.id);
    return ids;
  }

  _worldPolicy(id) {
    return { backdrop: BACKDROPS[id], budget: budgetFor(id), tiers: TIERS, plateY: PLATE_Y, plateSize: PLANE, stageScene: this.scene };
  }

  _mountWorld(id) {
    if (this._warmed) this._warmed.add(id);
    const world = this._registry.create(id, {
      scene: this.planeScene, camera: this.camera, renderer: this.renderer,
      uniforms: this.uniforms, policy: this._worldPolicy(id),
    });
    world.build();
    world.setTier(this.tier);
    if (this.renderer && !this._checkedBudgets.has(id)) {
      this._checkedBudgets.add(id);
      this._checkBudget(world);
    }
    this.planeScene.add(world.group);
    return world;
  }

  /** Compare a world's first rendered build against policy & MAX_BUDGET; warn once, never throw. */
  _checkBudget(world) {
    try {
      const measured = world && typeof world.budget === 'function' ? world.budget() : null;
      const misses = budgetViolations(world.id, measured);
      if (!misses.length) return;
      const miss = misses[0];
      this._budgetWarnings.push(miss);
      console.warn(`Backdrop world "${miss.id}" exceeded budget: ${miss.field}=${miss.value} > ${miss.ceiling}`);
    } catch { /* never throw or block fade */ }
  }

  budgetWarnings() { return [...this._budgetWarnings]; }

  _unmountWorld(world) {
    if (!world) return;
    this.planeScene.remove(world.group);
    world.dispose();
  }

  _finishFade() {
    if (!this._outgoing) return;
    this._unmountWorld(this._outgoing);
    this._outgoing = null;
  }

  _reportWorldError(id, err) {
    const key = String(id || 'unknown');
    if (this._loggedErrors.has(key)) return;
    this._loggedErrors.add(key);
    console.error(`Backdrop world "${key}" failed:`, err);
  }

  /** Run `fn(world)` safely; on throw, log once and recover so the frame loop stays alive. */
  _guardWorld(world, fn) {
    if (!world) return;
    try { fn(world); }
    catch (err) { this._recoverWorld(world, err); }
  }

  /** Roll back from a broken world so the loop and previous world stay alive. */
  _recoverWorld(failed, err) {
    this._reportWorldError(failed ? failed.id : this.id, err);
    const quad = this.quad.material.userData.uniforms;
    if (failed === this._outgoing) {
      this._finishFade();
      this.fade = 1;
      quad.uThemeMix.value = 1;
      return;
    }
    const prev = this._outgoing;
    this._unmountWorld(this._current);
    this._outgoing = null;
    if (prev) {
      this._current = prev;
      if (prev.id !== 'off') this.cur = 1 - this.cur;
      this.id = this.prevId = prev.id;
    } else {
      this._current = this._mountWorld('off'); this.id = this.prevId = 'off';
    }
    this.fade = 1;
    this._temporalFrames = 0;
    quad.uCur.value = this.targets[this.cur].texture; quad.uPrev.value = this.targets[1 - this.cur].texture;
    quad.uThemeMix.value = 1;
    quad.uTemporalMix.value = 0;
    this._apply(this.id);
    if (this.floor) this.floor.visible = this.id === 'off';
    this.quad.visible = this.shadow.visible = this.id !== 'off';
  }

  /**
   * Warm one world that opted out of boot precompilation (`World.prewarm =
   * false`), on demand: the UI calls this when the pointer or keyboard focus
   * reaches the world's button. Heavy worlds are never built at page load or in
   * the background — compiling Nebula's shader blocks the main thread for
   * 0.5-2.3 s here, and a warm that fired right after load read as a random
   * freeze. Each world is mounted, compiled, given the chance to finish one-off
   * GPU set-up through `warmUp()`, and unmounted again; the later `set()` then
   * finds it prepared.
   */
  prewarm(id) {
    if (this._disposed || !this.renderer) return Promise.resolve();
    const WorldClass = this._registry.get(id);
    if (!WorldClass || WorldClass.prewarm !== false) return Promise.resolve();
    if (this._warmed.has(id)) return Promise.resolve();
    if (this._current && this._current.id === id) return Promise.resolve();
    this._warmed.add(id);
    return this._warmWorlds([id]).catch(() => {});
  }

  async _warmWorlds(ids) {
    if (!this.renderer || this._disposed) return;
    const prevTarget = this.renderer.getRenderTarget();
    const prevCurVis = this._current ? this._current.group.visible : true;
    const prevOutVis = this._outgoing ? this._outgoing.group.visible : false;
    try {
      this.renderer.setRenderTarget(this.targets[0]);
      for (const id of ids) {
        if (this._disposed) return;
        if (this._current && this._current.id === id) continue;
        let temp = null;
        try {
          temp = this._mountWorld(id);
          if (this._current) this._current.group.visible = false;
          if (this._outgoing) this._outgoing.group.visible = false;
          temp.group.visible = true;
          await this.renderer.compileAsync(this.planeScene, this.camera);
          if (typeof temp.warmUp === 'function') temp.warmUp();
          // Draw one frame of the world while nothing is on screen yet, after
          // warmUp() so the final (volume-ready) variant is what gets compiled:
          // the render pass is what actually creates the GPU pipeline, so the
          // first real switch finds it built instead of stalling a frame.
          if (this.id === 'off' && typeof this.renderer.render === 'function') this.renderer.render(this.planeScene, this.camera);
        } catch (err) { this._reportWorldError(id, err); }
        finally { if (temp) this._unmountWorld(temp); }
      }
    } finally {
      if (!this._disposed) {
        this.renderer.setRenderTarget(prevTarget);
        if (this._current) this._current.group.visible = prevCurVis;
        if (this._outgoing) this._outgoing.group.visible = prevOutVis;
      }
    }
  }

  /** Compile every registered world once at startup so set() never stalls. */
  async compile() {
    if (this._disposed || !this.renderer) return;
    const prevTarget = this.renderer.getRenderTarget();
    const prevQuad = this.quad.visible; const prevShadow = this.shadow.visible;
    const prevCurVis = this._current ? this._current.group.visible : true;
    const prevOutVis = this._outgoing ? this._outgoing.group.visible : false;
    try {
      this.renderer.setRenderTarget(this.targets[0]);
      for (const id of this._registry.ids) {
        if (this._disposed) return;
        const WorldClass = this._registry.get(id);
        // A world that opts out of boot precompilation is warmed from an idle
        // callback instead, so its shader build never blocks page load.
        if (WorldClass && WorldClass.prewarm === false) continue;
        const isCurrent = this._current && this._current.id === id;
        let temp = null;
        try {
          temp = isCurrent ? null : this._mountWorld(id);
          if (this._current) this._current.group.visible = isCurrent;
          if (this._outgoing) this._outgoing.group.visible = false;
          if (temp) temp.group.visible = true;
          await this.renderer.compileAsync(this.planeScene, this.camera);
        } catch (err) { this._reportWorldError(id, err); }
        finally { if (temp) this._unmountWorld(temp); }
      }
      if (this._disposed) return;
      this.renderer.setRenderTarget(prevTarget);
      if (this._current) this._current.group.visible = prevCurVis;
      if (this._outgoing) this._outgoing.group.visible = prevOutVis;
      this.quad.visible = true; await this.renderer.compileAsync(this.quad, this.camera, this.scene);
      if (this._disposed) return;
      this.shadow.visible = true; await this.renderer.compileAsync(this.shadow, this.camera, this.scene);
      if (!this._disposed) this._compiled = true;
    } finally {
      if (!this._disposed) {
        this.renderer.setRenderTarget(prevTarget);
        if (this._current) this._current.group.visible = prevCurVis;
        if (this._outgoing) this._outgoing.group.visible = prevOutVis;
        this.quad.visible = prevQuad; this.shadow.visible = prevShadow;
      }
    }
  }

  /** The pixel size of the targets at the current tier. */
  _size() {
    if (!this.renderer || typeof this.renderer.getDrawingBufferSize !== 'function') {
      return targetSize(1, 1, TIERS[this.tier].scale);
    }
    this.renderer.getDrawingBufferSize(this._bufSize);
    return targetSize(this._bufSize.x, this._bufSize.y, TIERS[this.tier].scale);
  }

  _resizeTargets() {
    const [w, h] = this._size();
    for (const t of this.targets) t.setSize(w, h);
    this._temporalFrames = 0;
    if (this.quad && this.quad.material && this.quad.material.userData.uniforms) {
      this.quad.material.userData.uniforms.uTemporalMix.value = 0;
    }
  }

  /** Fill a target with one colour, for the first fade out of "off". */
  _fill(target, hex) {
    if (!this.renderer) return;
    this.renderer.getClearColor(this._clearColor);
    const prevAlpha = this.renderer.getClearAlpha();
    this.renderer.setRenderTarget(target);
    this.renderer.setClearColor(hex, 1);
    this.renderer.clear();
    this.renderer.setRenderTarget(null);
    this.renderer.setClearColor(this._clearColor, prevAlpha);
  }

  /** Bind one world's sun and display-space fog uniforms (zero allocation). */
  _applyWorldUniforms(id) {
    const b = BACKDROPS[id];
    const sun = b.sun || b.key.pos;
    this.uniforms.uSunDir.value.set(sun[0], sun[1], sun[2]).normalize();
    this.uniforms.uSunColor.value.setHex(b.key.color);
    const hex = b.fog;
    this.uniforms.uFogColor.value.setRGB(
      ((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255,
      THREE.LinearSRGBColorSpace,
    );
  }

  _apply(id) {
    if (id === 'video') {
      this._apply('off');
      if (this.scene) this.scene.backgroundNode = this.video.background;
      return;
    }
    const b = BACKDROPS[id];
    applyStageAtmosphere({
      scene: this.scene, lights: this.lights, backgrounds: this.backgrounds,
      environments: this.environments, offBg: this._offBg, skyBg: this._skyBg,
      homeEnvironment: this.homeEnvironment, id, spec: b,
    });
    this._applyWorldUniforms(id);
    this.shadow.material.opacity = b.shadow;
    this.shadow.material.color.setHex(b.shadowColor ?? 0x000000);
    // A world whose surface is not on the plate (e.g. the lowered ocean) sets
    // `shadowY` so the piano's shadow lands on its surface, not in mid-air.
    this.shadow.position.y = (Number.isFinite(b.shadowY) ? b.shadowY : PLATE_Y) + 0.01;
  }

  /** Switch to a backdrop by id. The outgoing world cross-fades into the incoming one. */
  set(id) {
    if (this._disposed) return;
    if (id === 'video') {
      if (!this.video.loaded) return;
      this._finishFade();
      this.id = this.prevId = 'video';
      this.fade = 1;
      this.quad.visible = this.shadow.visible = false;
      if (this._current) this._current.group.visible = false;
      if (this.floor) this.floor.visible = false;
      this._apply('video');
      this.video.setActive(true);
      return;
    }
    // Video switches are immediate: never fade a stale ground plate over the footage.
    if (this.id === 'video' && this._registry.has(id)) {
      this.video.setActive(false);
      this.id = this.prevId = 'off';
      this._apply('off');
      if (this._current) this._unmountWorld(this._current);
      this._current = this._mountWorld('off');
      if (this.floor) this.floor.visible = true;
    }
    if (this._disposed || !this._registry.has(id) || id === this.id) return;

    let incoming = null;
    try { incoming = this._mountWorld(id); }
    catch (err) { this._reportWorldError(id, err); if (incoming) this._unmountWorld(incoming); return; }

    // Never own more than two live worlds: unmount and dispose any active outgoing world first.
    if (this._outgoing) this._finishFade();

    // The image on screen becomes the previous scene.
    if (this.id !== 'off') this.cur = 1 - this.cur;
    else if (this.renderer) this._fill(this.targets[1 - this.cur], OFF_GROUND);

    this._outgoing = this._current;
    this._current = incoming;

    const quad = this.quad.material.userData.uniforms;
    quad.uPrev.value = this.targets[1 - this.cur].texture;
    quad.uCur.value = this.targets[this.cur].texture;
    this.prevId = this.id;
    this.id = id;
    this.fade = 0;
    this._temporalFrames = 0;
    quad.uThemeMix.value = 0;
    quad.uTemporalMix.value = 0;

    this._apply(id);
    if (this.floor) this.floor.visible = false;
    this.quad.visible = true;
    this.shadow.visible = id !== 'off';
    this.frame = 0;
  }

  cycle() { this.set(nextBackdrop(this.id)); }

  setTier(tier) {
    const t = THREE.MathUtils.clamp(tier | 0, 0, TIERS.length - 1);
    if (t === this.tier) return;
    this.tier = t;
    this.uniforms.uOctaves.value = TIERS[t].octaves;
    this.uniforms.uMarch.value = TIERS[t].march;
    this._guardWorld(this._current, (w) => w.setTier(t));
    this._guardWorld(this._outgoing, (w) => w.setTier(t));
    this._resizeTargets();
  }

  resize() { this._resizeTargets(); }

  /** Render one mounted world in isolation into its offscreen RenderTarget. */
  _renderWorld(world, target) {
    this._applyWorldUniforms(world.id);
    if (this._outgoing) this._outgoing.group.visible = world === this._outgoing;
    if (this._current) this._current.group.visible = world === this._current;
    // A world built at a larger scale than cameraFar() reaches may declare the
    // far plane it needs. Raise the camera's far for this pass only, then put
    // the stage camera back before the main scene renders.
    const cam = this.camera;
    const baseFar = cam ? cam.far : 0;
    const worldFar = cam && Number.isFinite(world.renderFar) && world.renderFar > baseFar ? world.renderFar : 0;
    if (worldFar) {
      cam.far = worldFar;
      cam.updateProjectionMatrix();
    }
    try {
      this.renderer.setRenderTarget(target);
      this.renderer.render(this.planeScene, this.camera);
    } finally {
      if (worldFar) {
        cam.far = baseFar;
        cam.updateProjectionMatrix();
      }
    }
  }

  render() {
    if (!this.renderer || this._disposed) return;
    const prevAlpha = this.renderer.getClearAlpha();
    this.renderer.setClearAlpha(0);
    try {
      const quad = this.quad && this.quad.material && this.quad.material.userData.uniforms;
      const useTemporal = Boolean(
        this.fade >= 1 &&
        !this._outgoing &&
        this._current &&
        this._current.constructor &&
        this._current.constructor.temporalAccum === true,
      );
      if (useTemporal && quad) {
        if (this._temporalFrames > 0) {
          this.cur = 1 - this.cur;
          quad.uCur.value = this.targets[this.cur].texture;
          quad.uPrev.value = this.targets[1 - this.cur].texture;
          quad.uTemporalMix.value = 0.42;
        } else {
          quad.uTemporalMix.value = 0;
        }
        this._guardWorld(this._current, (w) => this._renderWorld(w, this.targets[this.cur]));
        this._temporalFrames++;
      } else {
        if (quad) quad.uTemporalMix.value = 0;
        this._temporalFrames = 0;
        if (this._outgoing && this.fade < 1) {
          this._guardWorld(this._outgoing, (w) => this._renderWorld(w, this.targets[1 - this.cur]));
        }
        this._guardWorld(this._current, (w) => this._renderWorld(w, this.targets[this.cur]));
      }
    } finally {
      if (this._outgoing) this._outgoing.group.visible = true;
      if (this._current) this._current.group.visible = true;
      this.renderer.setRenderTarget(null);
      this.renderer.setClearAlpha(prevAlpha);
    }
  }

  prepare(dt, recording = false) {
    if (this._disposed) return;
    if (this.id === 'video') {
      if (this.renderer) {
        this.renderer.getDrawingBufferSize(this._bufSize);
        this.video.resize(this._bufSize.x, this._bufSize.y);
      }
      return;
    }
    const stepDt = Number.isFinite(dt) && dt > 0 ? dt : 0;
    this.frame++;
    const scaledDt = stepDt * timeScale(this.reducedMotion);
    this.time += scaledDt;
    this.uniforms.uTime.value = this.time;
    if (this.scene && this.scene.fog) {
      this.uniforms.uFogNear.value = this.scene.fog.near;
      this.uniforms.uFogFar.value = this.scene.fog.far;
    }
    if (this.midiBus && typeof this.midiBus.bindUniforms === 'function') this.midiBus.bindUniforms(this.uniforms);

    if (this.id === 'off' && this.fade >= 1) return;

    if (this.fade < 1) {
      this.fade = Math.min(1, this.fade + stepDt / FADE_S);
      this.quad.material.userData.uniforms.uThemeMix.value = ease(this.fade);
      if (this.fade >= 1) {
        this._finishFade();
        if (this.id === 'off') {
          if (this.floor) this.floor.visible = true;
          this.quad.visible = false;
          return;
        }
      }
    }

    this._updateCtx.tier = this.tier;
    this._guardWorld(this._outgoing, (w) => w.update(scaledDt, this._updateCtx));
    this._guardWorld(this._current, (w) => w.update(scaledDt, this._updateCtx));

    this._stepTier(stepDt);
    if (this.renderer && dueThisFrame(this.frame, TIERS[this.tier].cadence, recording)) this.render();
  }

  _stepTier(dt) {
    this._samples.push(dt * 1000);
    if (this._samples.length < WINDOW) return;
    const mean = meanMs(this._samples); this._samples.length = 0;
    this._slowFor = mean > TIER_UP_MS ? this._slowFor + WINDOW * dt : 0;
    this._fastFor = mean < TIER_DOWN_MS ? this._fastFor + WINDOW * dt : 0;
    const tier = nextTier(this.tier, { meanMs: mean, slowFor: this._slowFor, fastFor: this._fastFor }, this.floorTier);
    if (tier !== this.tier) { this.setTier(tier); this._slowFor = 0; this._fastFor = 0; }
  }

  programs() { return { count: this._registry.ids.length, compiled: this._compiled }; }

  state() {
    const [w, h] = this._size();
    return { id: this.id, tier: this.tier, floorTier: this.floorTier, fade: this.fade, target: [w, h] };
  }

  dispose() {
    if (this._disposed) return;
    if (this.id === 'video') this.set('off');
    this._disposed = true;
    this.video.dispose();
    this._compiled = false;
    if (this._outgoing) { this._unmountWorld(this._outgoing); this._outgoing = null; }
    if (this._current) { this._unmountWorld(this._current); this._current = null; }
    this.quad.geometry.dispose();
    this.quad.material.dispose();
    if (this.shadow) { this.shadow.geometry.dispose(); this.shadow.material.dispose(); }
    for (const target of this.targets) target.dispose();
    this.targets = [];
    if (this.pmrem) this.pmrem.dispose();
    if (this._fallbackKeys) { this._fallbackKeys.dispose(); this._fallbackKeys = null; }
  }
}

function ease(t) { return t * t * (3 - 2 * t); }

function makeTarget([w, h]) {
  const t = new RenderTarget(w, h, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: true, stencilBuffer: false });
  t.texture.generateMipmaps = false;
  return t;
}
