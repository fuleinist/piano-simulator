import * as THREE from 'three';
import { PMREMGenerator, RenderTarget } from 'three/webgpu';
import {
  BACKDROPS, TIERS, TIER_UP_MS, TIER_DOWN_MS, initialTier, nextTier, nextBackdrop,
  targetSize, dueThisFrame, timeScale, meanMs,
  PLATE_Y, cameraFar, plateSize, WIND, cloudDrift, starsSpinRate, skyShare, SKY_HORIZON,
} from './backdroppolicy.js';
import {
  SCENE_IDS, createUniforms, createSceneMaterial, createCompositeMaterial, createBackgroundNode,
} from './backdropnodes.js';

// The backdrop: a procedural scene drawn on a plate far under the piano.
//
// The scene is drawn once into a small offscreen target from the stage
// camera, and a quad at the far plane shows it. The piano and the bars draw
// over it, so the ground sits behind everything and still moves with the
// camera, because it was drawn through the same camera.
//
// The plate hangs five times deeper than the old floor, and its side reaches
// past the far clip from every camera position the controls allow. So the
// ground fills the frame to the horizon and reads as infinite, and the fog
// is complete before the far clip, so no edge shows. The plate's area costs
// nothing: the shader runs once per screen pixel.
//
// The target is a share of the drawing buffer, and a phone draws it every
// other frame. The frame time then steps the quality tier down or up.

// The ground colour of the stage with no backdrop, as a display colour. It is
// the lit floor read off the default view, so a fade that starts from "off"
// begins at the colour on screen.
const OFF_GROUND = 0x232327;

// The cross-fade between two scenes, in seconds.
const FADE_S = 0.6;

// Frames in the window that steps the tier.
const WINDOW = 60;

// The plate under the piano: its height and its side, from the policy.
const PLANE = plateSize(cameraFar());

/** An sRGB hex as the 0..1 floats the shaders blend in display space. */
function displayRGB(hex) {
  return [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
}

function clamp01(x) {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function smoothstep(a, b, x) {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}

function hash2(x, y) {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function vnoise2(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);
  return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uy;
}

/** Sample the sky gradient and horizon glow in display sRGB at screen UV (u, v). */
function skySample(u, v, bg) {
  const top = displayRGB(bg.top);
  const bottom = displayRGB(bg.bottom);
  const mid = bg.mid !== undefined
    ? displayRGB(bg.mid)
    : [(top[0] + bottom[0]) * 0.5, (top[1] + bottom[1]) * 0.5, (top[2] + bottom[2]) * 0.5];
  const t = skyShare(v);
  if (t <= 0) return [bottom[0], bottom[1], bottom[2]];

  // Hermite ramps keep slope zero at SKY_HORIZON, avoiding a horizon Mach band.
  const s1 = smoothstep(0, 0.72, t);
  const s2 = smoothstep(0.22, 1, t);
  const col = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const lo = bottom[c] + (mid[c] - bottom[c]) * s1;
    col[c] = lo + (top[c] - lo) * s2;
  }

  const g = bg.glow;
  if (g) {
    const hFade = smoothstep(0, 0.24, t);
    const dx = (u - g.x) / g.rx;
    const dy = (v - g.y) / g.ry;
    let w = Math.exp(-(dx * dx + dy * dy)) * g.strength * hFade;
    if (g.disc > 0) {
      const dist = Math.hypot((u - g.x) * (16 / 9), v - g.y);
      const corona = Math.exp(-(dist * dist) / (g.disc * g.disc * 5.0)) * 0.65;
      const core = smoothstep(g.disc * 1.4, g.disc * 0.4, dist) * 0.95;
      w += (corona + core) * hFade;
    }
    const gc = displayRGB(g.color);
    for (let c = 0; c < 3; c++) {
      // Exponential shoulder avoids hard clipping around the sun or moon core.
      col[c] = 1 - (1 - col[c]) * Math.exp(-w * gc[c] * 1.8);
    }
  }
  return col;
}

/** A 2D sky texture: atmospheric vertical ramp, directional glow and dither. */
function gradientTexture(bg) {
  const w = 512, h = 256;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const v = y / (h - 1);
    const ditherScale = v > SKY_HORIZON ? 1 : 0;
    for (let x = 0; x < w; x++) {
      const col = skySample(x / (w - 1), v, bg);
      const dither = ditherScale * (hash2(x, y) - 0.5) / 255;
      const i = (y * w + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round(255 * (col[0] + dither))));
      data[i + 1] = Math.min(255, Math.max(0, Math.round(255 * (col[1] + dither))));
      data[i + 2] = Math.min(255, Math.max(0, Math.round(255 * (col[2] + dither))));
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** A night sky texture: moon glow, diagonal Milky Way dust band and pinpoint stars. */
function starMapTexture(bg) {
  const w = 1024, h = 512;
  const data = new Uint8Array(w * h * 4);
  const floatBuf = new Float32Array(w * h * 3);

  for (let y = 0; y < h; y++) {
    const v = y / (h - 1);
    const t = skyShare(v);
    const hFade = smoothstep(0, 0.05, t);
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1);
      const col = skySample(u, v, bg);
      if (t > 0) {
        // Diagonal Milky Way sweeping from lower-center-right above the horizon.
        const axis = (u - 0.54) * 1.78 - (v - SKY_HORIZON) * 1.15;
        const band = Math.exp(-(axis * axis) / 0.11);
        const coreBand = Math.exp(-(axis * axis) / 0.028);
        const dust = smoothstep(
          0.32,
          0.68,
          0.65 * vnoise2(u * 14 + 2.1, v * 10 + 1.3) + 0.35 * vnoise2(u * 29 + 5.7, v * 21 + 3.4),
        );
        const rift = Math.exp(-(axis * axis) / 0.018) * dust;
        const neb = vnoise2(u * 5.5 + 8.0, v * 4.5 + 3.0);
        const mwFade = hFade * (1 - 0.72 * rift);
        // Sapphire outer halo warming to dusty rose-gold in the galactic core.
        const rMw = (0.14 * band + 0.44 * coreBand + 0.06 * neb * band) * mwFade;
        const gMw = (0.22 * band + 0.34 * coreBand + 0.04 * neb * band) * mwFade;
        const bMw = (0.48 * band + 0.30 * coreBand + 0.10 * neb * band) * mwFade;
        col[0] += rMw * 0.42;
        col[1] += gMw * 0.42;
        col[2] += bMw * 0.42;
      }
      const p = (y * w + x) * 3;
      floatBuf[p] = col[0];
      floatBuf[p + 1] = col[1];
      floatBuf[p + 2] = col[2];
    }
  }

  let seed = 17;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const g = bg.glow;
  const starCount = 2200;
  for (let s = 0; s < starCount; s++) {
    const u = rand();
    const v = SKY_HORIZON + rand() * (1 - SKY_HORIZON);
    const t = skyShare(v);
    const hFade = smoothstep(0, 0.05, t);
    if (hFade <= 0) continue;

    // Keep the face of the moon clear of foreground stars.
    if (g && g.disc > 0) {
      const distMoon = Math.hypot((u - g.x) * (16 / 9), v - g.y);
      if (distMoon < g.disc * 1.7) continue;
    }

    const axis = (u - 0.54) * 1.78 - (v - SKY_HORIZON) * 1.15;
    const band = Math.exp(-(axis * axis) / 0.11);
    // Concentrate faint stars inside the Milky Way band.
    if (rand() > 0.35 + 0.65 * band) continue;

    const px = u * (w - 1);
    const py = v * (h - 1);
    const ix = Math.round(px);
    const iy = Math.round(py);
    const mag = Math.pow(rand(), 5.5);
    const bright = (0.22 + 0.95 * mag) * hFade * (0.75 + 0.45 * band);
    const sigma = 0.52 + 0.48 * mag;
    const inv2s2 = 1 / (2 * sigma * sigma);
    const temp = rand();
    const sr = temp < 0.4 ? 0.78 + 0.22 * temp : 1.0;
    const sg = temp < 0.4 ? 0.86 + 0.14 * temp : 0.96 - 0.16 * (temp - 0.4);
    const sb = temp < 0.4 ? 1.0 : 0.98 - 0.34 * (temp - 0.4);

    for (let dy = -2; dy <= 2; dy++) {
      const yy = iy + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -2; dx <= 2; dx++) {
        const xx = ix + dx;
        if (xx < 0 || xx >= w) continue;
        const ddx = xx - px, ddy = yy - py;
        const k = Math.exp(-(ddx * ddx + ddy * ddy) * inv2s2) * bright;
        const p = (yy * w + xx) * 3;
        floatBuf[p] += sr * k;
        floatBuf[p + 1] += sg * k;
        floatBuf[p + 2] += sb * k;
      }
    }
  }

  for (let y = 0; y < h; y++) {
    const v = y / (h - 1);
    const ditherScale = v > SKY_HORIZON ? 1 : 0;
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 3;
      const dither = ditherScale * (hash2(x, y) - 0.5) / 255;
      const i = (y * w + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round(255 * (floatBuf[p] + dither))));
      data[i + 1] = Math.min(255, Math.max(0, Math.round(255 * (floatBuf[p + 1] + dither))));
      data[i + 2] = Math.min(255, Math.max(0, Math.round(255 * (floatBuf[p + 2] + dither))));
      data[i + 3] = 255;
    }
  }

  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** A sky-over-ground environment map aligned with the scene's sun, so clearcoat reflections carry the sky and sun glow. */
function environmentMap(pmrem, b) {
  const w = 16, h = 32;
  const data = new Uint8Array(w * h * 4);
  const top = displayRGB(b.background.top);
  const bottom = displayRGB(b.background.bottom);
  const ground = displayRGB(b.hemi.ground);
  const keyCol = displayRGB(b.key.color);
  const sun = b.sun || b.key.pos;
  const sunLen = Math.hypot(sun[0], sun[1], sun[2]) || 1;
  const sx = sun[0] / sunLen, sy = sun[1] / sunLen, sz = sun[2] / sunLen;

  for (let y = 0; y < h; y++) {
    const v = y / (h - 1);
    const elev = (v - 0.5) * Math.PI;
    const cosE = Math.cos(elev), sinE = Math.sin(elev);
    for (let x = 0; x < w; x++) {
      const phi = (x / w - 0.5) * 2 * Math.PI;
      const dx = cosE * Math.cos(phi);
      const dy = sinE;
      const dz = cosE * Math.sin(phi);
      const align = Math.max(0, dx * sx + dy * sy + dz * sz);
      const sunGlow = Math.pow(align, 6) * 0.45;
      const j = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        const base = v < 0.5
          ? ground[c] + (bottom[c] - ground[c]) * smoothstep(0, 0.5, v)
          : bottom[c] + (top[c] - bottom[c]) * smoothstep(0.5, 1, v);
        const lit = Math.min(1, base + keyCol[c] * sunGlow);
        data[j + c] = Math.round(255 * lit);
      }
      data[j + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.needsUpdate = true;
  const env = pmrem.fromEquirectangular(tex).texture;
  tex.dispose();
  return env;
}

export class Backdrop {
  /**
   * `lights` holds the stage's key, hemisphere, rim and warm lights, so a
   * scene can recolour them. `floor` is the old ground: it stays in view
   * with no backdrop and gives way to the backdrop otherwise.
   * `midiBus` feeds the MIDI key texture and scalar uniforms; with no bus the
   * bus's three floats rest at their idle values, and a 1x1 fallback texture
   * stands in for the key strip, so every node graph still compiles with a
   * bound sampler.
   */
  constructor(renderer, scene, camera, lights, floor, midiBus = null) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.lights = lights;
    this.floor = floor;
    this.midiBus = midiBus;

    this.id = 'off';
    this.prevId = 'off';
    this.fade = 1;
    this.frame = 0;
    this.time = 0;

    const coarse = window.matchMedia('(pointer: coarse)').matches;
    this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.floorTier = initialTier({
      cores: navigator.hardwareConcurrency || 8,
      memory: navigator.deviceMemory || 8,
      coarse,
    });
    this.tier = this.floorTier;

    this._samples = [];
    this._slowFor = 0;
    this._fastFor = 0;
    this._compiled = false;
    this._disposed = false;

    // One set of TSL uniform nodes shared by every scene material, so the fog,
    // sun, tier and MIDI bus reach all of them through one update.
    const keyTexture = midiBus && midiBus.keyTexture
      ? midiBus.keyTexture
      : (midiBus && midiBus.uKeyTexture ? midiBus.uKeyTexture.value : null);
    this._fallbackKeys = keyTexture ? null : fallbackKeyTexture();
    this.uniforms = createUniforms({ keyTexture: keyTexture || this._fallbackKeys });
    this.uniforms.uOctaves.value = TIERS[this.tier].octaves;
    this.uniforms.uMarch.value = TIERS[this.tier].march;
    this.uniforms.uExposure.value = renderer.toneMappingExposure;
    this.uniforms.uOffColor.value.setRGB(...displayRGB(OFF_GROUND), THREE.LinearSRGBColorSpace);
    this.uniforms.uWind.value.set(...WIND);
    this.uniforms.uDrift.value = cloudDrift();
    this.uniforms.uSpin.value = starsSpinRate();
    if (this.midiBus && typeof this.midiBus.bindUniforms === 'function') {
      this.midiBus.bindUniforms(this.uniforms);
    }

    this.materials = {};
    for (const name of SCENE_IDS) {
      const mat = createSceneMaterial(name, this.uniforms);
      mat.fog = false;
      mat.toneMapped = false;
      mat.depthWrite = true;
      this.materials[name] = mat;
    }

    // The plane the scene is drawn on, in a scene of its own so the offscreen
    // pass costs one draw call.
    this.plane = new THREE.Mesh(new THREE.PlaneGeometry(PLANE, PLANE), this.materials.off);
    this.plane.rotation.x = -Math.PI / 2;
    this.plane.position.y = PLATE_Y;
    this.planeScene = new THREE.Scene();
    this.planeScene.add(this.plane);

    const size = this._size();
    this.targets = [makeTarget(size), makeTarget(size)];
    this.cur = 0;
    const quadMaterial = createCompositeMaterial(this.uniforms, {
      current: this.targets[0].texture,
      previous: this.targets[1].texture,
    });
    // Transparent, so the alpha the target carries lets the stage's sky
    // show above the horizon. The quad still tests depth, so the piano
    // and the bars stay in front of it.
    quadMaterial.transparent = true;
    quadMaterial.depthWrite = false;
    quadMaterial.fog = false;
    quadMaterial.toneMapped = false;
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), quadMaterial);
    this.quad.frustumCulled = false;
    this.quad.renderOrder = -1;
    this.quad.visible = false;
    scene.add(this.quad);

    // The piano's shadow on the backdrop. A node plate takes no shadow,
    // so a transparent shadow layer lies on the plane and fades with it.
    this.shadow = new THREE.Mesh(
      new THREE.PlaneGeometry(PLANE, PLANE),
      new THREE.ShadowMaterial({ opacity: 0 }),
    );
    this.shadow.rotation.x = -Math.PI / 2;
    this.shadow.position.y = PLATE_Y + 0.01;
    this.shadow.receiveShadow = true;
    this.shadow.visible = false;
    scene.add(this.shadow);

    this.pmrem = new PMREMGenerator(renderer);
    this.homeEnvironment = scene.environment;
    this.backgrounds = {};
    this.environments = {};
    let firstSky = null;
    for (const [name, b] of Object.entries(BACKDROPS)) {
      if (name === 'off') continue;
      this.backgrounds[name] = b.background.stars
        ? starMapTexture(b.background)
        : gradientTexture(b.background);
      if (!firstSky) firstSky = this.backgrounds[name];
      this.environments[name] = environmentMap(this.pmrem, b);
    }
    this._offBg = createBackgroundNode(new THREE.Color(BACKDROPS.off.background.top), this.uniforms);
    this._skyBg = firstSky ? createBackgroundNode(firstSky, this.uniforms) : null;

    this._apply('off');
    this._fill(this.targets[1], OFF_GROUND);
  }

  /** Compile every backdrop node material once at startup so set() never stalls. */
  async compile() {
    if (this._disposed) return;
    const prevMaterial = this.plane.material;
    const prevTarget = this.renderer.getRenderTarget();
    const prevQuadVisible = this.quad.visible;
    const prevShadowVisible = this.shadow.visible;
    try {
      this.renderer.setRenderTarget(this.targets[0]);
      for (const material of Object.values(this.materials)) {
        if (this._disposed) return;
        this.plane.material = material;
        await this.renderer.compileAsync(this.planeScene, this.camera);
      }
      if (this._disposed) return;
      this.renderer.setRenderTarget(prevTarget);
      this.plane.material = prevMaterial;
      this.quad.visible = true;
      await this.renderer.compileAsync(this.quad, this.camera, this.scene);
      if (this._disposed) return;
      this.shadow.visible = true;
      await this.renderer.compileAsync(this.shadow, this.camera, this.scene);
      if (!this._disposed) this._compiled = true;
    } finally {
      if (!this._disposed) {
        this.renderer.setRenderTarget(prevTarget);
        this.plane.material = prevMaterial;
        this.quad.visible = prevQuadVisible;
        this.shadow.visible = prevShadowVisible;
      }
    }
  }

  /** The pixel size of the targets at the current tier. */
  _size() {
    const buffer = new THREE.Vector2();
    this.renderer.getDrawingBufferSize(buffer);
    return targetSize(buffer.x, buffer.y, TIERS[this.tier].scale);
  }

  _resizeTargets() {
    const [w, h] = this._size();
    for (const t of this.targets) t.setSize(w, h);
  }

  /** Fill a target with one colour, for the first fade out of "off". */
  _fill(target, hex) {
    const prevColor = new THREE.Color();
    this.renderer.getClearColor(prevColor);
    const prevAlpha = this.renderer.getClearAlpha();
    this.renderer.setRenderTarget(target);
    this.renderer.setClearColor(hex, 1);
    this.renderer.clear();
    this.renderer.setRenderTarget(null);
    this.renderer.setClearColor(prevColor, prevAlpha);
  }

  /** Recolour the stage for a scene: fog, lights, background and reflections. */
  _apply(id) {
    const b = BACKDROPS[id];
    const { hemi, key, rim, warm } = this.lights;
    key.color.setHex(b.key.color);
    key.intensity = b.key.intensity;
    key.position.set(...b.key.pos);
    hemi.color.setHex(b.hemi.sky);
    hemi.groundColor.setHex(b.hemi.ground);
    hemi.intensity = b.hemi.intensity;
    rim.color.setHex(b.rim.color);
    rim.intensity = b.rim.intensity;
    if (b.rim.pos) rim.position.set(...b.rim.pos);
    warm.color.setHex(b.warm.color);
    warm.intensity = b.warm.intensity;
    this.scene.environmentIntensity = b.environmentIntensity;
    this.scene.fog.color.setHex(b.fog);

    if (id === 'off') {
      this.scene.background = new THREE.Color(b.background.top);
      this.scene.backgroundNode = this._offBg.node;
      this.scene.environment = this.homeEnvironment;
    } else {
      this.scene.background = this.backgrounds[id];
      if (this._skyBg) {
        this._skyBg.textureNode.value = this.backgrounds[id];
        this.scene.backgroundNode = this._skyBg.node;
      }
      this.scene.environment = this.environments[id];
    }

    const sun = b.sun || b.key.pos;
    this.uniforms.uSunDir.value.set(...sun).normalize();
    this.uniforms.uSunColor.value.setHex(b.key.color);
    // The shaders blend in display space, so the fog and the ground go in as
    // their display values. A Color converts an sRGB input to linear, and the
    // linear value would show darker than the sky's texture of the same hex.
    this.uniforms.uFogColor.value.setRGB(...displayRGB(b.fog), THREE.LinearSRGBColorSpace);
    this.shadow.material.opacity = b.shadow;
    this.shadow.material.color.setHex(b.shadowColor ?? 0x000000);
  }

  /** Switch to a backdrop by id. The old scene cross-fades into the new one. */
  set(id) {
    if (!BACKDROPS[id] || id === this.id) return;
    // The image on screen becomes the previous scene. A scene in mid-fade
    // hands over what it has drawn so far.
    if (this.id !== 'off') {
      this.cur = 1 - this.cur;
    } else {
      this._fill(this.targets[1 - this.cur], OFF_GROUND);
    }
    const quad = this.quad.material.userData.uniforms;
    quad.uPrev.value = this.targets[1 - this.cur].texture;
    quad.uCur.value = this.targets[this.cur].texture;
    this.prevId = this.id;
    this.id = id;
    this.fade = 0;
    quad.uThemeMix.value = 0;

    this._apply(id);
    this.plane.material = this.materials[id];
    this.floor.visible = false;
    this.quad.visible = true;
    this.shadow.visible = id !== 'off';
    this.frame = 0;
  }

  /** The next backdrop in the cycle. */
  cycle() {
    this.set(nextBackdrop(this.id));
  }

  /** Set the quality tier directly, for a test. */
  setTier(tier) {
    const t = THREE.MathUtils.clamp(tier | 0, 0, TIERS.length - 1);
    if (t === this.tier) return;
    this.tier = t;
    this.uniforms.uOctaves.value = TIERS[t].octaves;
    this.uniforms.uMarch.value = TIERS[t].march;
    this._resizeTargets();
  }

  resize() {
    this._resizeTargets();
  }

  /**
   * Draw the backdrop for this frame, if it is due. Called just before the
   * stage renders, so the fog already carries the camera's pull-back.
   */
  prepare(dt, recording = false) {
    this.frame++;
    this.time += dt * timeScale(this.reducedMotion);
    this.uniforms.uTime.value = this.time;
    this.uniforms.uFogNear.value = this.scene.fog.near;
    this.uniforms.uFogFar.value = this.scene.fog.far;
    if (this.midiBus && typeof this.midiBus.bindUniforms === 'function') {
      this.midiBus.bindUniforms(this.uniforms);
    }

    if (this.id === 'off' && this.fade >= 1) return;

    // The cross-fade. At its end, "off" hands back to the lit floor.
    if (this.fade < 1) {
      this.fade = Math.min(1, this.fade + dt / FADE_S);
      this.quad.material.userData.uniforms.uThemeMix.value = ease(this.fade);
      if (this.fade >= 1 && this.id === 'off') {
        this.floor.visible = true;
        this.quad.visible = false;
        return;
      }
    }

    this._stepTier(dt);
    if (dueThisFrame(this.frame, TIERS[this.tier].cadence, recording)) {
      // Clear the offscreen target to alpha 0 above the horizon so the
      // composite quad lets the stage's sky show through, then restore the
      // stage's clear alpha so the main pass stays opaque.
      const prevAlpha = this.renderer.getClearAlpha();
      this.renderer.setClearAlpha(0);
      this.renderer.setRenderTarget(this.targets[this.cur]);
      this.renderer.render(this.planeScene, this.camera);
      this.renderer.setRenderTarget(null);
      this.renderer.setClearAlpha(prevAlpha);
    }
  }

  /**
   * Step the quality tier on the mean frame time. A slow window must last two
   * seconds before the tier goes down a notch, and a fast one five seconds
   * before it climbs back, never above the tier the device started on.
   */
  _stepTier(dt) {
    this._samples.push(dt * 1000);
    if (this._samples.length < WINDOW) return;
    const mean = meanMs(this._samples);
    this._samples.length = 0;
    this._slowFor = mean > TIER_UP_MS ? this._slowFor + WINDOW * dt : 0;
    this._fastFor = mean < TIER_DOWN_MS ? this._fastFor + WINDOW * dt : 0;
    const tier = nextTier(this.tier, { meanMs: mean, slowFor: this._slowFor, fastFor: this._fastFor }, this.floorTier);
    if (tier !== this.tier) {
      this.setTier(tier);
      this._slowFor = 0;
      this._fastFor = 0;
    }
  }

  /** How many backdrop scene materials are built and whether compile() has completed. */
  programs() {
    return { count: Object.keys(this.materials).length, compiled: this._compiled };
  }

  /** The state a test reads. */
  state() {
    const [w, h] = this._size();
    return { id: this.id, tier: this.tier, floorTier: this.floorTier, fade: this.fade, target: [w, h] };
  }

  /**
   * Release everything this class created: the scene materials, the plane
   * and quad geometries and the quad's own material, the shadow mesh's
   * geometry and material, the two offscreen targets, the pmrem generator
   * and the fallback key texture. The flag makes a second call a no-op, so
   * each release runs at most once. The stage's own lights, floor, scene
   * and textures belong to the caller and are not touched here.
   */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._compiled = false;

    for (const material of Object.values(this.materials)) material.dispose();
    this.materials = {};

    this.plane.geometry.dispose();
    this.quad.geometry.dispose();
    this.quad.material.dispose();
    if (this.shadow) {
      this.shadow.geometry.dispose();
      this.shadow.material.dispose();
    }

    for (const target of this.targets) target.dispose();
    this.targets = [];

    if (this.pmrem) this.pmrem.dispose();
    if (this._fallbackKeys) {
      this._fallbackKeys.dispose();
      this._fallbackKeys = null;
    }
  }
}

function ease(t) { return t * t * (3 - 2 * t); }

// The stand-in for the key strip when no MIDI bus is present: one dark byte,
// so the sampler reads black wherever a shader looks it up.
function fallbackKeyTexture() {
  const tex = new THREE.DataTexture(new Uint8Array([0]), 1, 1, THREE.RedFormat, THREE.UnsignedByteType);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  return tex;
}

function makeTarget([w, h]) {
  const t = new RenderTarget(w, h, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: true,
    stencilBuffer: false,
  });
  t.texture.generateMipmaps = false;
  return t;
}
