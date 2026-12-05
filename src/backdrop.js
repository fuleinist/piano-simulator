import * as THREE from 'three';
import {
  BACKDROPS, TIERS, TIER_UP_MS, TIER_DOWN_MS, initialTier, nextTier, nextBackdrop,
  targetSize, dueThisFrame, timeScale, meanMs,
  PLATE_Y, cameraFar, plateSize, WIND, cloudDrift, starsSpinRate, skyShare, SKY_HORIZON,
} from './backdroppolicy.js';
import {
  PLANE_VERT, COMMON, OFF_FRAG, CLOUDS_FRAG, OCEAN_FRAG, STARS_FRAG, DUNES_FRAG, QUAD_VERT, QUAD_FRAG,
} from './backdropglsl.js';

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
const FRAGMENTS = { off: OFF_FRAG, clouds: CLOUDS_FRAG, ocean: OCEAN_FRAG, stars: STARS_FRAG, dunes: DUNES_FRAG };

/** An sRGB hex as the 0..1 floats the shaders blend in display space. */
function displayRGB(hex) {
  return [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
}

/** A vertical gradient texture for the background: the sky above the horizon. */
function gradientTexture(top, bottom) {
  const h = 64;
  const data = new Uint8Array(h * 4);
  const a = displayRGB(top), b = displayRGB(bottom);
  for (let i = 0; i < h; i++) {
    const t = skyShare(i / (h - 1)); // row 0 is the bottom of the screen
    for (let c = 0; c < 3; c++) data[i * 4 + c] = Math.round(255 * (b[c] + (a[c] - b[c]) * t));
    data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, 1, h, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** A star map for the horizon: a band of faint stars over a dark sky. */
function starMapTexture(top, bottom) {
  const w = 256, h = 128;
  const data = new Uint8Array(w * h * 4);
  const a = displayRGB(top), b = displayRGB(bottom);
  let seed = 7;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = skyShare(y / (h - 1));
      // The band sits above the horizon line, in the sky the plate leaves visible.
      const band = Math.exp(-Math.pow((y - h * SKY_HORIZON - h * 0.1) / (h * 0.14), 2));
      let r = b[0] + (a[0] - b[0]) * t, g = b[1] + (a[1] - b[1]) * t, bl = b[2] + (a[2] - b[2]) * t;
      r += 0.35 * band * 0.95; g += 0.35 * band * 0.80; bl += 0.35 * band * 0.62;
      if (rand() < 0.02) {
        const s = 0.3 + 0.7 * rand() * rand();
        r += s; g += s * (0.8 + 0.2 * rand()); bl += s * (0.85 + 0.15 * rand());
      }
      const i = (y * w + x) * 4;
      data[i] = Math.min(255, Math.round(255 * r));
      data[i + 1] = Math.min(255, Math.round(255 * g));
      data[i + 2] = Math.min(255, Math.round(255 * bl));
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

/** A sky-over-ground gradient as an environment map, so reflections take the scene's colour. */
function environmentMap(pmrem, top, bottom) {
  const h = 32;
  const data = new Uint8Array(4 * h * 4);
  const a = displayRGB(top), b = displayRGB(bottom);
  for (let i = 0; i < h; i++) {
    // Row 0 is the south pole in an equirect map: the ground.
    const t = i / (h - 1);
    for (let x = 0; x < 4; x++) {
      const j = (i * 4 + x) * 4;
      for (let c = 0; c < 3; c++) data[j + c] = Math.round(255 * (b[c] + (a[c] - b[c]) * t));
      data[j + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, 4, h, THREE.RGBAFormat);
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
   */
  constructor(renderer, scene, camera, lights, floor) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.lights = lights;
    this.floor = floor;

    // The offscreen pass clears its target to nothing where the plate is not
    // drawn, which is above the horizon. The quad keeps that alpha, so the
    // stage's own sky shows there. The stage's passes set their own clear:
    // a colour background forces alpha 1, and a texture background paints
    // the whole frame.
    renderer.setClearAlpha(0);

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

    // One set of uniforms shared by every scene material, so the fog and the
    // sun reach all of them through one update.
    this.uniforms = {
      uTime: { value: 0 },
      uOctaves: { value: TIERS[this.tier].octaves },
      uMarch: { value: TIERS[this.tier].march },
      uSunDir: { value: new THREE.Vector3(0, 1, 0) },
      uSunColor: { value: new THREE.Color(1, 1, 1) },
      uFogColor: { value: new THREE.Color(0, 0, 0) },
      uFogNear: { value: 70 },
      uFogFar: { value: 160 },
      uExposure: { value: renderer.toneMappingExposure },
      uOffColor: { value: new THREE.Color().setRGB(...displayRGB(OFF_GROUND), THREE.LinearSRGBColorSpace) },
      // The wind and the sky's turn, from the policy: the clouds drift with
      // the wind, the dunes blow their sand along it, and the stars turn.
      uWind: { value: new THREE.Vector2(...WIND) },
      uDrift: { value: cloudDrift() },
      uSpin: { value: starsSpinRate() },
    };
    this.materials = {};
    for (const [name, fragment] of Object.entries(FRAGMENTS)) {
      this.materials[name] = new THREE.ShaderMaterial({
        vertexShader: PLANE_VERT,
        fragmentShader: fragment,
        uniforms: this.uniforms,
        depthWrite: true,
      });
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
    this.quad = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.ShaderMaterial({
        vertexShader: QUAD_VERT,
        fragmentShader: QUAD_FRAG,
        uniforms: {
          uCur: { value: this.targets[0].texture },
          uPrev: { value: this.targets[1].texture },
          uFade: { value: 1 },
        },
        // Transparent, so the alpha the target carries lets the stage's sky
        // show above the horizon. The quad still tests depth, so the piano
        // and the bars stay in front of it.
        transparent: true,
        depthWrite: false,
      }),
    );
    this.quad.frustumCulled = false;
    this.quad.renderOrder = -1;
    this.quad.visible = false;
    scene.add(this.quad);

    // The piano's shadow on the backdrop. A shader material takes no shadow,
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

    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.homeEnvironment = scene.environment;
    this.backgrounds = {};
    this.environments = {};
    for (const [name, b] of Object.entries(BACKDROPS)) {
      if (name === 'off') continue;
      this.backgrounds[name] = b.background.stars
        ? starMapTexture(b.background.top, b.background.bottom)
        : gradientTexture(b.background.top, b.background.bottom);
      this.environments[name] = environmentMap(this.pmrem, b.background.top, b.background.bottom);
    }

    this._apply('off');
    this._fill(this.targets[1], OFF_GROUND);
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
    warm.color.setHex(b.warm.color);
    warm.intensity = b.warm.intensity;
    this.scene.environmentIntensity = b.environmentIntensity;
    this.scene.fog.color.setHex(b.fog);

    if (id === 'off') {
      this.scene.background = new THREE.Color(b.background.top);
      this.scene.environment = this.homeEnvironment;
    } else {
      this.scene.background = this.backgrounds[id];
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
    const quad = this.quad.material.uniforms;
    quad.uPrev.value = this.targets[1 - this.cur].texture;
    quad.uCur.value = this.targets[this.cur].texture;
    this.prevId = this.id;
    this.id = id;
    this.fade = 0;
    quad.uFade.value = 0;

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

    if (this.id === 'off' && this.fade >= 1) return;

    // The cross-fade. At its end, "off" hands back to the lit floor.
    if (this.fade < 1) {
      this.fade = Math.min(1, this.fade + dt / FADE_S);
      this.quad.material.uniforms.uFade.value = ease(this.fade);
      if (this.fade >= 1 && this.id === 'off') {
        this.floor.visible = true;
        this.quad.visible = false;
        return;
      }
    }

    this._stepTier(dt);
    if (dueThisFrame(this.frame, TIERS[this.tier].cadence, recording)) {
      this.renderer.setRenderTarget(this.targets[this.cur]);
      this.renderer.render(this.planeScene, this.camera);
      this.renderer.setRenderTarget(null);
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

  /** The state a test reads. */
  state() {
    const [w, h] = this._size();
    return { id: this.id, tier: this.tier, floorTier: this.floorTier, fade: this.fade, target: [w, h] };
  }

  dispose() {
    for (const t of this.targets) t.dispose();
    this.pmrem.dispose();
  }
}

function ease(t) { return t * t * (3 - 2 * t); }

function makeTarget([w, h]) {
  const t = new THREE.WebGLRenderTarget(w, h, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: true,
    stencilBuffer: false,
  });
  t.texture.generateMipmaps = false;
  return t;
}
