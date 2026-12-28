import * as THREE from 'three';
import { PMREMGenerator } from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { BOARD_W } from './layout.js';
import { FRAMES, frameSize, fitBox } from './frames.js';
import { VIEW_LIFT, fitScale, nextFit } from './framing.js';
import { Backdrop } from './backdrop.js';
import { MidiBus } from './midibus.js';
import { FOG_NEAR, FOG_FAR, FOG_REFERENCE, MAX_DISTANCE, PLATE_Y, cameraFar, plateSize, environmentProbeSpec, shadowFrustumForPreset } from './backdroppolicy.js';
import { createRenderer } from './renderer.js';
import { PostFx } from './postfx.js';
import { KEYBOARD_SHADOW_FRUSTUM } from './handmaterialpolicy.js';

// Camera presets. "top" is the default: a true 90° overhead view, with the
// camera directly above its target, so the keys read at their real width and
// a hand span can be judged by eye. Presets marked `follow` shift along the
// keys with the hands, so the player stays in frame at either end of the
// keyboard.
export const PRESETS = {
  // pos.x/z equal target.x/z: the view direction is exactly (0, -1, 0).
  top: { pos: [0, 60, 0], target: [0, 0, 0] },
  perform: { pos: [0, 36, 103], target: [0, -9, -21] },
  front: { pos: [0, 9, 112], target: [0, -5, -18], follow: true },
  side: { pos: [66, 32, 108], target: [4, -14, -18], follow: true },
  close: { pos: [6, 16, 20], target: [4, 0.5, 0.5], follow: true },
};

// How far a following preset may slide from its anchor, in scene units.
export const FOLLOW_LIMIT = 12;

const CAMERA_FOV = 45;

/** The screen axes of the view, for a step across the picture. */
function screenAxes(dir) {
  const view = dir.clone().normalize();
  const right = new THREE.Vector3().crossVectors(view, new THREE.Vector3(0, 1, 0));
  // A straight-down view gives no right vector, so pick the key axis.
  if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
  right.normalize();
  const up = new THREE.Vector3().crossVectors(right, view).normalize();
  return { right, up };
}

/** The height of the window at the focus distance, in scene units. */
function visibleHeight(distance, fov = CAMERA_FOV) {
  return 2 * distance * Math.tan(THREE.MathUtils.degToRad(fov / 2));
}

/** The world vector that moves the view up the screen by VIEW_LIFT. */
function viewLift(pos, target, fov = CAMERA_FOV) {
  const dir = new THREE.Vector3().subVectors(target, pos).normalize();
  const { up } = screenAxes(dir);
  return up.multiplyScalar(visibleHeight(pos.distanceTo(target), fov) * VIEW_LIFT);
}

/**
 * Effective live camera `{ pos, target, fov }` for a preset after applying
 * any clamped `followX` shift and the `VIEW_LIFT` screen-up offset used by
 * `Scene.setPreset()` and `Scene.update()`.
 */
export function presetView(name, _aspect = 16 / 9, followX = 0) {
  const key = PRESETS[name] ? name : 'top';
  const p = PRESETS[key];
  const shift = p.follow ? THREE.MathUtils.clamp(followX, -FOLLOW_LIMIT, FOLLOW_LIMIT) : 0;
  const pos = new THREE.Vector3(p.pos[0] + shift, p.pos[1], p.pos[2]);
  const target = new THREE.Vector3(p.target[0] + shift, p.target[1], p.target[2]);
  const lift = viewLift(pos, target, CAMERA_FOV);
  pos.add(lift);
  target.add(lift);
  return {
    pos: [pos.x, pos.y, pos.z],
    target: [target.x, target.y, target.z],
    fov: CAMERA_FOV,
  };
}

// The vertical axis of the scene, for a pan.
const UP = new THREE.Vector3(0, 1, 0);

// The camera animation is over once it sits this close to the goal, in scene
// units. From then on nothing may touch the camera.
const ARRIVE = 0.02;

// The paper takes the top of the window, so the stage sits below centre: the
// whole view slides up the screen, which moves the piano down and leaves the
// band clear of the keys. A share of the visible height, so it holds at any
// window shape. src/framing.js carries the share, because the recording fit
// measures the same slide and both must read one number.

// The depth range the fog fades over, tuned for the default view. A recording
// fit, or a manual zoom-out, pulls the camera back, and a fixed range would
// walk the piano into the haze, so the range rides the pull-back (update).
// The numbers live in src/backdroppolicy.js, where the backdrop's plate and
// the camera's far plane derive from them.

export class Scene {
  static async create(canvas) {
    const { renderer, backend } = await createRenderer(canvas);
    const scene = new Scene(canvas, { renderer, backend });
    await scene.backdrop.compile();
    return scene;
  }

  constructor(canvas, { renderer, backend }) {
    this.renderer = renderer;
    this.backend = backend;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x07090f);
    this.scene.fog = new THREE.Fog(0x07090f, FOG_NEAR, FOG_FAR);

    // The far plane clears the fog at the farthest pull-back, so the backdrop
    // plate runs to the horizon without a visible clip line.
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, cameraFar());
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 7;
    // A recording fit is a lower bound on the distance, and a narrow frame can
    // ask for the whole keyboard: the cap must leave room for that.
    this.controls.maxDistance = MAX_DISTANCE;
    this.controls.maxPolarAngle = 1.48;
    this.controls.screenSpacePanning = false;

    this._lights();
    this._environment();
    this._floor();
    // The MIDI bus feeds the backdrop's shaders: the energy of the keyboard,
    // where the sound sits on it, the damper pedal, and the keys themselves
    // as one data texture.
    this.midiBus = new MidiBus();
    // The procedural ground under the piano. It owns the lights and the fog
    // from here on, because each scene recolours both.
    this.backdrop = new Backdrop(this.renderer, this.scene, this.camera, this._stageLights, this._floorMesh, this.midiBus);
    this.postfx = new PostFx(this.renderer);

    // Camera state. `_base` is the view the camera settles on: a preset
    // anchor, or the view that the player moved it to. `_followX` is the
    // slide along the keys that keeps the hands in frame.
    this._base = { pos: new THREE.Vector3(), target: new THREE.Vector3(), follow: false };
    this._followX = 0;
    this._focusX = null;

    // True while the camera travels to a new anchor.
    this._settling = false;

    // Recording frame: null while the stage fills the window.
    this._frameName = null;

    // Recording fit: the boxes of pressed keys a capture must hold in frame,
    // and the pull-back the camera applies to hold them. `_fitWant` is the
    // committed value, which moves only when a need earns it; `_fit` eases
    // towards it, and both are 1 outside a recording.
    this._fitBox = null;
    this._fitHold = null;
    this._fitWant = 1;
    this._fitState = { fit: 1, narrowFor: 0 };
    this._fit = 1;

    // A gesture owns the camera while it runs, so a preset animation must not
    // pull the view back under the pointer. A gesture also cancels a follow
    // and any travel that is still in flight. When the gesture ends, the idle
    // frame takes the view it reached as the anchor (see update), so a drag,
    // a wheel zoom, or a pan stays where the player put it.
    this._dragging = false;
    this.controls.addEventListener('start', () => {
      this._dragging = true;
      this._base.follow = false;
      this._settling = false;
      this._followX = 0;
    });
    this.controls.addEventListener('end', () => {
      this._dragging = false;
      // A recording fit keeps the camera off the idle path, so the anchor must
      // take the view the gesture reached here instead. The fit restarts from
      // that view: the player's choice is the floor, so a zoom-out survives.
      this._syncBaseFromCamera();
      this._fit = 1;
      this._fitWant = 1;
      this._fitState = { fit: 1, narrowFor: 0 };
    });

    this.setPreset('top', true);
    this.resize();
  }

  _environment() {
    this._envCache = new Map();
    this._activeEnvId = null;
    this._applyEnvironment('off');
  }

  _buildEnvironmentFor(spec) {
    const pmrem = new PMREMGenerator(this.renderer);
    const envScene = new RoomEnvironment();
    const horizonTint = new THREE.Color(spec.horizonColor);
    const zenithTint = new THREE.Color(spec.zenithColor);
    // Soften RoomEnvironment's bright emissive light panels and tint them subtly
    // toward the active backdrop palette. Attenuate the +Y zenith ceiling panel
    // (light6 at y=20, intensity 100) strongly (`spec.zenithScale`) so horizontal
    // dark surfaces like black keys never reflect a grey glare veil from top views.
    envScene.traverse((obj) => {
      if (!obj.isMesh || !obj.material) return;
      const mat = obj.material;
      if (mat.emissive && mat.emissive.r + mat.emissive.g + mat.emissive.b > 0) {
        const isZenith = obj.position.y >= 19;
        const scale = isZenith ? spec.zenithScale : spec.panelScale;
        mat.emissiveIntensity = (mat.emissiveIntensity ?? 1) * scale;
        mat.emissive.lerp(isZenith ? zenithTint : horizonTint, isZenith ? 0.35 : 0.45);
      }
    });

    const disposables = [];
    const addPanel = (w, h, colorHex, intensity, pos, rotX, rotY = 0) => {
      const geo = new THREE.PlaneGeometry(w, h);
      const col = new THREE.Color(colorHex).multiplyScalar(intensity);
      const mat = new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(pos[0], pos[1], pos[2]);
      mesh.rotation.set(rotX, rotY, 0);
      envScene.add(mesh);
      disposables.push(geo, mat);
    };

    // Off-zenith key strip so tilted glossy piano lids catch a world-matched gradient
    // reflection without blasting straight down onto flat black keys.
    addPanel(6.5, 1.5, spec.keyStripColor, spec.keyStripIntensity, [3.4, 5.2, -3.2], Math.PI / 2);
    // Secondary rim strip on the opposite side for curved rim, harp, and brass highlights.
    addPanel(5.2, 1.4, spec.rimStripColor, spec.rimStripIntensity, [-4.2, 3.6, 3.6], Math.PI / 2.4, Math.PI / 4);
    // Low-elevation horizon & ground bounce panels so glossy surfaces sit inside the backdrop.
    addPanel(14, 3.2, spec.horizonColor, 0.36, [0, 1.8, -7.2], 0);
    addPanel(14, 14, spec.groundColor, 0.45, [0, -4.5, 0], -Math.PI / 2);

    const renderTarget = pmrem.fromScene(envScene, spec.blurSigma);
    for (let i = 0; i < disposables.length; i++) disposables[i].dispose();
    envScene.dispose();
    pmrem.dispose();
    return {
      renderTarget,
      texture: renderTarget.texture,
      intensity: spec.environmentIntensity,
    };
  }

  _applyEnvironment(backdropId) {
    if (!this._envCache) this._envCache = new Map();
    const spec = environmentProbeSpec(backdropId);
    if (this._activeEnvId === spec.id) return;
    let entry = this._envCache.get(spec.id);
    if (!entry) {
      entry = this._buildEnvironmentFor(spec);
      this._envCache.set(spec.id, entry);
    }
    this.scene.environment = entry.texture;
    this.scene.environmentIntensity = entry.intensity;
    this._activeEnvId = spec.id;
  }

  /** Dispose all cached backdrop PMREM render targets. */
  disposeEnvironments() {
    if (!this._envCache) return;
    for (const entry of this._envCache.values()) {
      if (entry.renderTarget && typeof entry.renderTarget.dispose === 'function') {
        entry.renderTarget.dispose();
      }
    }
    this._envCache.clear();
    this._activeEnvId = null;
  }

  _lights() {
    const hemi = new THREE.HemisphereLight(0x93a7cc, 0x0c0f16, 0.55);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xfff0da, 2.4);
    key.position.set(20, 44, 26);
    key.castShadow = true;
    key.shadow.mapSize.set(KEYBOARD_SHADOW_FRUSTUM.mapSize, KEYBOARD_SHADOW_FRUSTUM.mapSize);
    const c = key.shadow.camera;
    c.left = KEYBOARD_SHADOW_FRUSTUM.left;
    c.right = KEYBOARD_SHADOW_FRUSTUM.right;
    c.top = KEYBOARD_SHADOW_FRUSTUM.top;
    c.bottom = KEYBOARD_SHADOW_FRUSTUM.bottom;
    c.near = KEYBOARD_SHADOW_FRUSTUM.near;
    c.far = KEYBOARD_SHADOW_FRUSTUM.far;
    key.shadow.bias = KEYBOARD_SHADOW_FRUSTUM.bias;
    key.shadow.normalBias = KEYBOARD_SHADOW_FRUSTUM.normalBias;
    key.shadow.radius = KEYBOARD_SHADOW_FRUSTUM.radius;
    this.scene.add(key);

    const rim = new THREE.DirectionalLight(0x5f7dff, 0.6);
    rim.position.set(-24, 18, -34);
    this.scene.add(rim);

    const warm = new THREE.PointLight(0xffb877, 0.5, 60, 2);
    warm.position.set(0, 12, 10);
    this.scene.add(warm);

    // Localized ~2800K warm treble accent pooling across the top lid, exposed upright
    // hammers, and upper register with natural falloff toward the cooler bass side.
    const treble = new THREE.PointLight(0xffc88a, 38, 65, 1.8);
    treble.position.set(22, 28, 4);
    this.scene.add(treble);

    this._stageLights = { hemi, key, rim, warm, treble };
    this._applyShadowFrustum('top');
  }

  _applyShadowFrustum(presetName) {
    const key = this._stageLights && this._stageLights.key;
    if (!key || !key.shadow || !key.shadow.camera) return;
    const spec = shadowFrustumForPreset(presetName);
    const c = key.shadow.camera;
    c.left = spec.left;
    c.right = spec.right;
    c.top = spec.top;
    c.bottom = spec.bottom;
    c.near = spec.near;
    c.far = spec.far;
    c.updateProjectionMatrix();
    key.shadow.bias = spec.bias;
    key.shadow.normalBias = spec.normalBias;
    key.shadow.radius = spec.radius;
  }

  _floor() {
    const side = plateSize(cameraFar());
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(side, side),
      new THREE.MeshStandardMaterial({ color: 0x0a0d15, roughness: 0.88, metalness: 0.04 })
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = PLATE_Y;
    floor.receiveShadow = true;
    this.scene.add(floor);
    this._floorMesh = floor;
  }

  /**
   * Set the backdrop under the piano: 'off', 'clouds', 'ocean', 'stars' or 'dunes'.
   * A new scene cross-fades in over the one on screen.
   */
  setBackdrop(id) {
    this.backdrop.set(id);
    this._applyEnvironment(this.backdrop.id);
  }

  setPreset(name, instant = false) {
    const key = PRESETS[name] ? name : 'top';
    this._applyShadowFrustum(key);
    const p = PRESETS[key];
    this._base.pos.set(...p.pos);
    this._base.target.set(...p.target);
    this._base.follow = Boolean(p.follow);
    this._followX = 0;
    if (instant) {
      // The anchor carries no lift, so the camera takes the lift here. The
      // idle frame reads the anchor back off the camera, so the two must
      // start in step.
      const lift = this._lift(this._base.pos, this._base.target);
      this.camera.position.copy(this._base.pos).add(lift);
      this.controls.target.copy(this._base.target).add(lift);
      this._settling = false;
    } else {
      // A preset replaces every gesture: the pan, the zoom, and the tilt all
      // come back to the anchor. The travel starts on the next frame.
      this._settling = true;
    }
  }

  /**
   * Set the recording frame, or clear it with null.
   *
   * A set frame gives the canvas the frame's shape at the frame's pixel size,
   * and shows it centred in the window. The camera takes the same shape, so
   * the saved video has no letterbox.
   *
   * The frame never moves the camera. A view the player has zoomed, panned, or
   * turned stays where it is, so a frame change cannot throw the work away.
   */
  setFrame(name) {
    this._frameName = name && FRAMES[name] ? name : null;

    // The frame is recorded at its own pixel size, so the window pixel ratio
    // must not multiply it.
    if (this._frameName) this.renderer.setPixelRatio(1);
    else this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.resize();
  }

  // Centre of the playing hands, in scene units. Following presets slide to it.
  setFocus(x) {
    this._focusX = Number.isFinite(x) ? x : null;
  }

  /**
   * Set the keys a recording must keep in frame, or clear both boxes with null.
   *
   * `box` is what the frame must hold right now: a note inside it pulls the
   * camera back at once. `hold` is what the near future will need, and it
   * decides when the camera may come back in.
   *
   * While a box is set the camera pulls back along its own view direction far
   * enough that every corner projects inside the frame, and returns to the
   * view the player chose once the boxes no longer need it. It never zooms in
   * past that view, so a fit cannot throw away a shot the player set up.
   */
  setFitBox(box, hold = box) {
    this._fitBox = box || null;
    this._fitHold = hold || this._fitBox;
  }

  /** The pull-back one box needs from the anchor, 1 when it already fits. */
  _fitNeed(box) {
    if (!box) return 1;
    const to = this._base.target;
    const offset = new THREE.Vector3().subVectors(this._base.pos, to);
    const distance = offset.length();
    if (!distance) return 1;
    return fitScale(box, {
      // A follow slide moves what the frame holds, so the box is measured from
      // the target the goal view uses.
      target: [to.x + this._followX, to.y, to.z],
      dir: [offset.x / distance, offset.y / distance, offset.z / distance],
      distance,
      fov: this.camera.fov,
      aspect: this.camera.aspect,
    });
  }

  /**
   * Take the camera as it stands as the new anchor. The lift belongs to the
   * view and not to the anchor, so it comes off first. An idle frame calls
   * this on every frame, so the anchor can never drift from the picture on
   * screen and a preset change always starts from that picture.
   */
  _syncBaseFromCamera() {
    const pos = new THREE.Vector3().copy(this.camera.position);
    const target = new THREE.Vector3().copy(this.controls.target);
    const lift = this._lift(pos, target);
    this._base.pos.copy(pos).sub(lift);
    this._base.target.copy(target).sub(lift);
  }

  /**
   * Take the view on screen as the anchor. A follow slide and the run of the
   * keys belong to the view, so they fold into the anchor first: the next step
   * starts from the picture the player sees.
   */
  _takeView() {
    if (this._followX) {
      this._base.pos.x += this._followX;
      this._base.target.x += this._followX;
      this._followX = 0;
    }
    this._base.follow = false;
  }

  /** Move the view along the keys, in scene units. */
  panBy(dx) {
    this._takeView();
    this._base.pos.x += dx;
    this._base.target.x += dx;
    this._settling = true;
  }

  /**
   * Spin the view around its target about the vertical axis, by `deg` degrees.
   * The camera keeps its distance and its target, so only the angle changes.
   * A positive angle swings the camera to its own left.
   */
  orbitBy(deg) {
    this._takeView();
    const offset = new THREE.Vector3().subVectors(this._base.pos, this._base.target);
    offset.applyAxisAngle(UP, THREE.MathUtils.degToRad(deg));
    this._base.pos.copy(this._base.target).add(offset);
    this._settling = true;
  }

  zoomBy(factor) {
    this._takeView();
    const dir = new THREE.Vector3().subVectors(this._base.pos, this._base.target);
    const len = THREE.MathUtils.clamp(dir.length() * factor, this.controls.minDistance, this.controls.maxDistance);
    dir.setLength(len);
    this._base.pos.copy(this._base.target).add(dir);
    this._settling = true;
  }

  /**
   * The frame's box on the page, in CSS pixels. With no frame set, the box is
   * the whole window.
   */
  frameRect() {
    const vw = window.innerWidth, vh = window.innerHeight;
    if (!this._frameName) return { left: 0, top: 0, width: vw, height: vh };
    const { width, height } = frameSize(this._frameName);
    const box = fitBox(vw, vh, width / height);
    return {
      left: (vw - box.width) / 2,
      top: (vh - box.height) / 2,
      width: box.width,
      height: box.height,
    };
  }

  resize() {
    const vw = window.innerWidth, vh = window.innerHeight;
    const canvas = this.renderer.domElement;

    if (this._frameName) {
      // Draw at the video's own pixel size, then show that bitmap in the
      // largest box of the same shape that fits the window.
      const { width, height } = frameSize(this._frameName);
      const box = this.frameRect();
      this.renderer.setSize(width, height, false);
      canvas.classList.add('framed');
      canvas.style.width = `${box.width}px`;
      canvas.style.height = `${box.height}px`;
      this.camera.aspect = width / height;
    } else {
      canvas.classList.remove('framed');
      this.renderer.setSize(vw, vh);
      this.camera.aspect = vw / vh;
    }
    this.camera.updateProjectionMatrix();
    this.backdrop.resize();
  }

  update(dt) {
    // The backdrop's clock and cross-fade run on the same frame step.
    this._lastDt = dt;
    if (this.backdrop && this.backdrop.id !== this._activeEnvId) {
      this._applyEnvironment(this.backdrop.id);
    }
    // Slide a following preset along the keys toward the hands.
    const follow = this._base.follow && this._focusX !== null;
    const wantX = follow
      ? THREE.MathUtils.clamp(this._focusX - this._base.target.x, -FOLLOW_LIMIT, FOLLOW_LIMIT)
      : 0;
    this._followX += (wantX - this._followX) * (1 - Math.pow(0.02, dt));

    // Pull the camera back until the recording frame holds every pressed key.
    //
    // The committed pull-back moves only when a need earns it: a note in the
    // near window widens the view at once, and the view comes back in only
    // when the hold window has needed less for a moment. A steady passage
    // therefore keeps a steady frame, and the two transitions are eased on
    // their own clocks rather than chased frame by frame.
    const out = this._fitNeed(this._fitBox);
    const hold = this._fitNeed(this._fitHold);
    this._fitState = nextFit(this._fitState, out, hold, dt);
    this._fitWant = this._fitState.fit;
    const rate = this._fitWant > this._fit ? 0.02 : 0.15; // out over ~0.7 s, in over ~1.5 s
    this._fit += (this._fitWant - this._fit) * (1 - Math.pow(rate, dt));
    if (this._fitWant === 1 && Math.abs(this._fit - 1) < 1e-3) this._fit = 1;
    const fitting = this._fit > 1.0005 || this._fitWant > 1.0005;

    // A pull-back lengthens every sight line, so the fog would otherwise fade
    // the piano the moment the frame needs it small. The range rides the
    // camera's own distance from the keys, and is untouched at the default
    // view distance.
    const pull = Math.max(1, this.camera.position.distanceTo(this.controls.target) / FOG_REFERENCE);
    const fogScale = this.backdrop && this.backdrop.id === 'off' ? 0.72 : 1.0;
    this.scene.fog.near = FOG_NEAR * pull * fogScale;
    this.scene.fog.far = FOG_FAR * pull * fogScale;

    // A gesture owns the camera while it runs.
    if (this._dragging) {
      this.controls.update();
      return;
    }

    // Only a preset change in flight, a follow, or a recording fit moves the
    // camera. An idle frame leaves a drag, a wheel zoom, or a step where it
    // is, and keeps the anchor on the view that the player sees, so the next
    // preset change starts from that view.
    if (!this._settling && !follow && !fitting) {
      this.controls.update();
      this._syncBaseFromCamera();
      return;
    }

    const k = 1 - Math.pow(0.001, dt); // smooth approach
    const goalPos = new THREE.Vector3(
      this._base.pos.x + this._followX,
      this._base.pos.y,
      this._base.pos.z,
    );
    const goalTarget = new THREE.Vector3(
      this._base.target.x + this._followX,
      this._base.target.y,
      this._base.target.z,
    );
    // A fit scales the whole view about its target, so the angle and the
    // screen direction stay put and only the distance changes.
    goalPos.sub(goalTarget).multiplyScalar(this._fit).add(goalTarget);
    // Slide the whole view up the screen axis. The camera and its target move
    // together, so the angle never changes: only what sits in the frame.
    const lift = this._lift(goalPos, goalTarget);
    goalPos.add(lift);
    goalTarget.add(lift);

    // Land on the goal exactly, then stop touching the camera. A lerp that
    // keeps running would undo the next gesture.
    const arrived = this._settling
      && this.camera.position.distanceToSquared(goalPos) <= ARRIVE * ARRIVE
      && this.controls.target.distanceToSquared(goalTarget) <= ARRIVE * ARRIVE;
    if (arrived) {
      this.camera.position.copy(goalPos);
      this.controls.target.copy(goalTarget);
      this._settling = false;
    } else {
      this.camera.position.lerp(goalPos, k);
      this.controls.target.lerp(goalTarget, k);
    }
    this.controls.update();
  }

  /** The screen axes of the view, for a step across the picture. */
  _screenAxes(dir) {
    return screenAxes(dir);
  }

  /** The height of the window at the focus distance, in scene units. */
  _visibleHeight(distance) {
    return visibleHeight(distance, this.camera.fov);
  }

  /** The world vector that moves the view up the screen by VIEW_LIFT. */
  _lift(pos, target) {
    return viewLift(pos, target, this.camera.fov);
  }

  render(recording = false) {
    // The backdrop draws into its own target first, then the stage draws
    // over it (optionally through PostFx when enabled). A recording draws
    // the backdrop every frame.
    this.backdrop.prepare(this._lastDt, recording);
    this.postfx.render(this.scene, this.camera);
  }
}
