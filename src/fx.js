import * as THREE from 'three';
import {
  FX_PARAMS, MAX_POINTS, MAX_GLOWS, LIGHT_COUNT, LIGHT_HEIGHT,
  LIGHT_DISTANCE, LIGHT_DECAY, LIGHT_MIN, FxSettings, emitBurst, lightPeak,
} from './fxpolicy.js';
import { keyX, keyTopY, keyStrikeZ } from './layout.js';

// The draw code for the key effects. src/fxpolicy.js describes a strike as a
// stream of birth descriptors with no three.js, and this module writes them
// once into per-effect ring buffers for the vertex shader to evaluate on GPU.
//
// The particles are textured point sprites after Bobby Roe's "Simple Particle
// Effects" tutorial (https://github.com/bobbyroe/Simple-Particle-Effects, MIT):
// one THREE.Points per effect, per-particle size, spin and colour curves, and
// a fragment shader that rotates the sprite and tints it. His fire, smoke and
// sparkle textures live in public/fx/.
//
// The tutorial rebuilds its buffers every frame, sorts every particle by camera
// distance, and allocates a Vector3 and a Color per particle per frame. This
// port keeps his look and drops that cost:
// - Every buffer is allocated once at the pool cap and written once at spawn
//   into a ring buffer; only the written slice uploads via addUpdateRange.
// - Particle motion, growth, spin, blink and cooling are evaluated analytically
//   in the vertex shader from uTime and uMainColor: update() is O(1) for points.
// - Burst emission and effect switching make zero JS object/array allocations.
// - No per-frame sort. The sprites blend like paint at low alpha, where the
//   composite order barely shows, and a sort would cost more than it saves.
// - The point size comes from the real camera and drawing buffer, not the
//   tutorial's fixed 30 degree field of view and window height.
//
// A flat soft glow still pools on the key top: from straight above a rising
// point moves end-on and shows almost nothing, and the glow is what reads.
// Everything draws over the keys and the hands. A pool of four point lights
// carries the colour onto the keys and the hand above them.

const WHITE = new THREE.Color(0xffffff);

const VERT = /* glsl */`
  attribute vec4 aVelDrag;
  attribute vec4 aTimeLife;
  attribute vec4 aShape;
  attribute vec4 aToneCurve;
  attribute vec4 aWander;
  uniform float uTime;
  uniform vec3 uMainColor;
  uniform float pointMultiplier;
  uniform float maxPoint;
  varying vec4 vColor;
  varying vec2 vAngle;
  const float PI = 3.141592653589793;
  const float TWO_PI = 6.283185307179586;
  void main() {
    float spawnTime = aTimeLife.x;
    float life = aTimeLife.y;
    float delay = aTimeLife.z;
    float baseAlpha = aTimeLife.w;
    float age = uTime - spawnTime - delay;
    if (age < 0.0 || age >= life) {
      gl_PointSize = 0.0;
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vColor = vec4(0.0);
      vAngle = vec2(1.0, 0.0);
      return;
    }
    float t = age / life;
    float drag = aVelDrag.w;
    float disp = drag > 1e-6 ? (1.0 - exp(-drag * age)) / drag : age;
    float sway = aWander.x != 0.0
      ? aWander.x * sin(TWO_PI * aWander.y * age + aWander.z)
      : 0.0;
    vec3 worldPos = position + aVelDrag.xyz * disp + vec3(sway, 0.0, 0.0);
    vec4 mvPosition = modelViewMatrix * vec4(worldPos, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    float ptSize = aShape.x * (1.0 + (aShape.y - 1.0) * t);
    // A point covers its size in world units at its depth. The multiplier comes
    // from the camera's projection and the drawing buffer height, so the
    // sprite keeps its world size on every preset and every resize.
    gl_PointSize = clamp(ptSize * pointMultiplier / gl_Position.w, 0.0, maxPoint);
    float ang = aShape.z + aShape.w * age;
    vAngle = vec2(cos(ang), sin(ang));
    float ar = aToneCurve.z;
    float a = t < ar ? t / ar : 1.0 - (t - ar) / (1.0 - ar);
    a *= baseAlpha;
    if (aToneCurve.w > 0.0) {
      a *= 0.3 + 0.7 * abs(sin(PI * aToneCurve.w * age + aWander.w));
    }
    float tone = aToneCurve.x + (aToneCurve.y - aToneCurve.x) * t;
    vec3 col = uMainColor + (vec3(1.0) - uMainColor) * tone;
    vColor = vec4(col, a);
  }
`;

const FRAG = /* glsl */`
  uniform sampler2D diffuseTexture;
  varying vec4 vColor;
  varying vec2 vAngle;
  void main() {
    // Rotate the sprite around its centre by the particle's angle.
    vec2 coords = (gl_PointCoord - 0.5) * mat2(vAngle.x, vAngle.y, -vAngle.y, vAngle.x) + 0.5;
    gl_FragColor = texture2D(diffuseTexture, coords) * vColor;
    #include <colorspace_fragment>
  }
`;

// The glow is an instanced flat disc. The renderer owns instanceMatrix and
// instanceColor: declaring either here fails the shader compile.
const GLOW_VERT = /* glsl */`
  attribute vec3 instanceTint;
  attribute float instanceAlpha;
  varying vec2 vUv;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vUv = uv;
    vColor = instanceTint;
    vAlpha = instanceAlpha;
    gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  }
`;

const GLOW_FRAG = /* glsl */`
  uniform float uSoft;
  varying vec2 vUv;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(vUv - 0.5) * 2.0;
    float a = pow(max(0.0, 1.0 - d), uSoft);
    gl_FragColor = vec4(vColor, a * vAlpha);
    #include <colorspace_fragment>
  }
`;

/** The glow pool: an instanced quad with per-instance tint and alpha. */
function glowPool(scene, count) {
  const geo = new THREE.PlaneGeometry(1, 1);
  const tint = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3);
  tint.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('instanceTint', tint);
  const alpha = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
  alpha.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('instanceAlpha', alpha);
  const mesh = new THREE.InstancedMesh(geo, new THREE.ShaderMaterial({
    vertexShader: GLOW_VERT,
    fragmentShader: GLOW_FRAG,
    uniforms: { uSoft: { value: 1.0 } },
    transparent: true,
    // The effect draws over the keys and the hands, so a finger over the
    // strike point never hides it. Additive blending would wash out to white
    // on a white key, so the particles blend like paint.
    depthTest: false,
    depthWrite: false,
    blending: THREE.NormalBlending,
  }), count);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  // Read from instanceTint so callers still see the particle colour without
  // creating the renderer's instanceColor buffer.
  mesh.getColorAt = (index, color) => color.fromArray(tint.array, index * 3);
  mesh.frustumCulled = false;
  // The glow goes under the points, last of the transparent pass after the
  // note bars.
  mesh.renderOrder = 18;
  mesh.count = 0;
  scene.add(mesh);
  return mesh;
}

/** Parse a normalised lowercase `#rrggbb` string into a 24-bit integer without allocating. */
function hexToInt(hex) {
  let n = 0;
  for (let i = 1; i < 7; i++) {
    const c = hex.charCodeAt(i);
    n = (n << 4) | (c >= 97 ? c - 87 : c - 48);
  }
  return n;
}

/**
 * Write-once ring buffer for one effect's GPU birth attributes, plus an
 * indexed min-heap over fixed typed arrays so expiry and liveCount stay O(1)
 * amortised per frame with zero allocations.
 */
class PointRing {
  constructor(geometry, cap) {
    this.geometry = geometry;
    this.cap = cap;
    this.pos = geometry.attributes.position;
    this.velDrag = geometry.attributes.aVelDrag;
    this.timeLife = geometry.attributes.aTimeLife;
    this.shape = geometry.attributes.aShape;
    this.toneCurve = geometry.attributes.aToneCurve;
    this.wander = geometry.attributes.aWander;
    this.attrs = [
      this.pos, this.velDrag, this.timeLife,
      this.shape, this.toneCurve, this.wander,
    ];
    this.endTime = new Float32Array(cap);
    this.heapSlots = new Int32Array(cap);
    this.heapPos = new Int32Array(cap);
    this.cursor = 0;
    this.liveCount = 0;
    this._batchStart = 0;
    this._batchCount = 0;
    this.clear();
  }

  get freeCount() {
    return this.cap - this.liveCount;
  }

  clear() {
    this.cursor = 0;
    this.liveCount = 0;
    this._batchStart = 0;
    this._batchCount = 0;
    this.heapPos.fill(-1);
    this.endTime.fill(0);
    // Zeroing aTimeLife sets life = 0 for every slot, so the vertex shader
    // discards all slots (age < 0 || age >= 0) for any uTime.
    this.timeLife.array.fill(0);
    this.timeLife.clearUpdateRanges();
    this.timeLife.needsUpdate = true;
  }

  beginBatch() {
    this._batchStart = this.cursor;
    this._batchCount = 0;
  }

  spawn(p, now) {
    const slot = this.cursor;
    this.cursor = (slot + 1) % this.cap;
    this._batchCount++;

    const i3 = slot * 3;
    const pos = this.pos.array;
    pos[i3] = p.x;
    pos[i3 + 1] = p.y;
    pos[i3 + 2] = p.z;

    const i4 = slot * 4;
    const vd = this.velDrag.array;
    vd[i4] = p.vx;
    vd[i4 + 1] = p.vy;
    vd[i4 + 2] = p.vz;
    vd[i4 + 3] = p.drag;

    const tl = this.timeLife.array;
    tl[i4] = now;
    tl[i4 + 1] = p.life;
    tl[i4 + 2] = p.delay;
    tl[i4 + 3] = p.alpha;

    const sh = this.shape.array;
    sh[i4] = p.size;
    sh[i4 + 1] = p.grow;
    sh[i4 + 2] = p.angle;
    sh[i4 + 3] = p.spin;

    const tc = this.toneCurve.array;
    tc[i4] = p.tone0;
    tc[i4 + 1] = p.tone1;
    tc[i4 + 2] = p.alphaRise;
    tc[i4 + 3] = p.blinkFreq;

    const wn = this.wander.array;
    wn[i4] = p.wanderAmp;
    wn[i4 + 1] = p.wanderFreq;
    wn[i4 + 2] = p.wanderPhase;
    wn[i4 + 3] = p.blinkPhase;

    this._track(slot, now + p.delay + p.life);
  }

  endBatch() {
    const count = this._batchCount;
    if (!count) return;
    const start = this._batchStart;
    const attrs = this.attrs;
    if (count >= this.cap) {
      for (let i = 0; i < attrs.length; i++) {
        attrs[i].clearUpdateRanges();
        attrs[i].needsUpdate = true;
      }
    } else if (start + count <= this.cap) {
      for (let i = 0; i < attrs.length; i++) {
        const a = attrs[i];
        a.addUpdateRange(start * a.itemSize, count * a.itemSize);
        a.needsUpdate = true;
      }
    } else {
      const tailCount = this.cap - start;
      const headCount = count - tailCount;
      for (let i = 0; i < attrs.length; i++) {
        const a = attrs[i];
        a.addUpdateRange(start * a.itemSize, tailCount * a.itemSize);
        a.addUpdateRange(0, headCount * a.itemSize);
        a.needsUpdate = true;
      }
    }
    this._batchCount = 0;
  }

  expire(now) {
    while (this.liveCount > 0 && this.endTime[this.heapSlots[0]] <= now) {
      const dead = this.heapSlots[0];
      this.heapPos[dead] = -1;
      const last = --this.liveCount;
      if (last > 0) {
        const moved = this.heapSlots[last];
        this.heapSlots[0] = moved;
        this.heapPos[moved] = 0;
        this._siftDown(0);
      }
    }
  }

  _track(slot, end) {
    this.endTime[slot] = end;
    const existing = this.heapPos[slot];
    if (existing !== -1) {
      const moved = this._siftUp(existing);
      this._siftDown(moved);
    } else {
      const h = this.liveCount++;
      this.heapSlots[h] = slot;
      this.heapPos[slot] = h;
      this._siftUp(h);
    }
  }

  _swap(a, b) {
    const sa = this.heapSlots[a];
    const sb = this.heapSlots[b];
    this.heapSlots[a] = sb;
    this.heapSlots[b] = sa;
    this.heapPos[sb] = a;
    this.heapPos[sa] = b;
  }

  _siftUp(h) {
    while (h > 0) {
      const parent = (h - 1) >> 1;
      if (this.endTime[this.heapSlots[parent]] <= this.endTime[this.heapSlots[h]]) break;
      this._swap(parent, h);
      h = parent;
    }
    return h;
  }

  _siftDown(h) {
    const n = this.liveCount;
    while (true) {
      const left = (h << 1) + 1;
      if (left >= n) break;
      const right = left + 1;
      let smallest = left;
      if (right < n && this.endTime[this.heapSlots[right]] < this.endTime[this.heapSlots[left]]) {
        smallest = right;
      }
      if (this.endTime[this.heapSlots[h]] <= this.endTime[this.heapSlots[smallest]]) break;
      this._swap(h, smallest);
      h = smallest;
    }
  }
}

/** Flat typed-array ring buffer for the 24 CPU-integrated key-top glows. */
class GlowPool {
  constructor(cap) {
    this.cap = cap;
    this.x = new Float32Array(cap);
    this.y = new Float32Array(cap);
    this.z = new Float32Array(cap);
    this.r0 = new Float32Array(cap);
    this.r1 = new Float32Array(cap);
    this.alpha = new Float32Array(cap);
    this.life = new Float32Array(cap);
    this.age = new Float32Array(cap);
    this.alive = new Uint8Array(cap);
    this.cursor = 0;
    this.liveCount = 0;
  }

  get freeCount() {
    return this.cap - this.liveCount;
  }

  clear() {
    this.alive.fill(0);
    this.cursor = 0;
    this.liveCount = 0;
  }

  spawn(g) {
    const i = this.cursor;
    this.cursor = (i + 1) % this.cap;
    if (!this.alive[i]) this.liveCount++;
    this.x[i] = g.x;
    this.y[i] = g.y;
    this.z[i] = g.z;
    this.r0[i] = g.r0;
    this.r1[i] = g.r1;
    this.alpha[i] = g.alpha;
    this.life[i] = g.life;
    this.age[i] = 0;
    this.alive[i] = 1;
  }
}

/** One effect's point system: write-once birth buffers, a ring, and a texture. */
function pointSystem(scene, id) {
  const geometry = new THREE.BufferGeometry();
  const position = new THREE.BufferAttribute(new Float32Array(MAX_POINTS * 3), 3);
  const aVelDrag = new THREE.BufferAttribute(new Float32Array(MAX_POINTS * 4), 4);
  const aTimeLife = new THREE.BufferAttribute(new Float32Array(MAX_POINTS * 4), 4);
  const aShape = new THREE.BufferAttribute(new Float32Array(MAX_POINTS * 4), 4);
  const aToneCurve = new THREE.BufferAttribute(new Float32Array(MAX_POINTS * 4), 4);
  const aWander = new THREE.BufferAttribute(new Float32Array(MAX_POINTS * 4), 4);
  for (const attr of [position, aVelDrag, aTimeLife, aShape, aToneCurve, aWander]) {
    attr.setUsage(THREE.DynamicDrawUsage);
  }
  geometry.setAttribute('position', position);
  geometry.setAttribute('aVelDrag', aVelDrag);
  geometry.setAttribute('aTimeLife', aTimeLife);
  geometry.setAttribute('aShape', aShape);
  geometry.setAttribute('aToneCurve', aToneCurve);
  geometry.setAttribute('aWander', aWander);
  // Dead particles clip themselves in the vertex shader, so the draw range
  // stays at the full ring capacity.
  geometry.setDrawRange(0, MAX_POINTS);
  const material = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: {
      diffuseTexture: { value: null },
      pointMultiplier: { value: 600 },
      maxPoint: { value: 512 },
      uTime: { value: 0 },
      uMainColor: { value: new THREE.Color() },
    },
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NormalBlending,
  });
  const points = new THREE.Points(geometry, material);
  // The shader displaces vertices away from their birth positions.
  points.frustumCulled = false;
  points.renderOrder = 20;
  points.visible = false;
  scene.add(points);
  return {
    id, points, geometry, material,
    ring: new PointRing(geometry, MAX_POINTS),
    // Node has no document and no GL: the tests drive the buffers directly.
    texState: typeof document === 'undefined' ? 'ready' : 'idle',
  };
}

export class KeyFx {
  constructor(scene) {
    this.group = new THREE.Group();
    scene.add(this.group);
    this.systems = {};
    this._systemList = [];
    for (const id of Object.keys(FX_PARAMS)) {
      const sys = pointSystem(this.group, id);
      this.systems[id] = sys;
      this._systemList.push(sys);
    }
    this.glows = glowPool(this.group, MAX_GLOWS);
    this.settings = new FxSettings();
    this._glow = new GlowPool(MAX_GLOWS);
    this._dummy = new THREE.Object3D();
    this._main = new THREE.Color();
    this._glowTint = new THREE.Color();
    this._size = new THREE.Vector2();
    this._seed = 1;
    this._time = 0;
    this._maxPoint = 0;
    this._activeSys = null;
    // Preallocated callbacks so burst() allocates zero closures.
    this._onPoint = (p) => { this._activeSys.ring.spawn(p, this._time); };
    this._onGlow = (g) => { this._glow.spawn(g); };

    // One light per simultaneous strike, up to the pool size. The lights sit
    // in the scene from the start at zero intensity, so a strike never
    // changes the light count and the materials keep their program.
    this.lights = [];
    for (let i = 0; i < LIGHT_COUNT; i++) {
      const light = new THREE.PointLight(0xffffff, 0, LIGHT_DISTANCE, 2);
      light.position.set(0, LIGHT_HEIGHT, 0);
      scene.add(light);
      this.lights.push(light);
    }
    this._lightCursor = 0;
    this._applyColour();
    this._sync();
  }

  get effect() { return this.settings.effect; }
  get colour() { return this.settings.colour; }

  /** The active effect's Points object, or null while off. */
  get points() { return this.systems[this.effect]?.points ?? null; }

  /** Set the effect by name. An unknown name selects `off`. */
  setEffect(id) {
    this.settings.setEffect(id);
    this._applyColour();
    for (let i = 0; i < this._systemList.length; i++) {
      const sys = this._systemList[i];
      const active = sys.id === this.effect;
      sys.points.visible = active;
      if (active) {
        sys.material.uniforms.uTime.value = this._time;
      } else {
        // A switch leaves no particles waiting in another effect's ring.
        sys.ring.clear();
      }
    }
    // A switch clears the shared glow pool too, so the last effect's glow does
    // not linger over the new one.
    this._glow.clear();
    this.glows.count = 0;
    if (this.effect !== 'off') this._ensureTexture(this.effect);
    this._sync();
    return this.effect;
  }

  /**
   * Set the main colour of the current effect. The colour of `off` cannot be
   * set, and the call returns false.
   */
  setColour(hex) {
    const ok = this.settings.setColour(hex);
    this._applyColour();
    return ok;
  }

  /** Push the current colour to the CPU tints and every point shader uniform. */
  _applyColour() {
    // The colour of `off` cannot change, but the particles still take the
    // colour the picker shows, so a switch to an effect is ready to draw.
    this._main.setHex(hexToInt(this.settings.colour));
    this._glowTint.copy(this._main).lerp(WHITE, 0.08);
    for (let i = 0; i < this._systemList.length; i++) {
      this._systemList[i].material.uniforms.uMainColor.value.copy(this._main);
    }
  }

  /** The particles and lights on screen now, for a check. */
  state() {
    const sys = this.systems[this.effect];
    return {
      effect: this.effect,
      colour: this.colour,
      visible: this.group.visible,
      points: sys ? sys.ring.liveCount : 0,
      glows: this.glows.count,
      lights: this.lights.map((l) => Math.round(l.intensity * 1000) / 1000),
    };
  }

  /** Hide or show every particle. The lights go dark while hidden. */
  _sync() {
    const on = this.effect !== 'off';
    this.group.visible = on;
    if (on) return;
    // Off clears the pools, so nothing waits inside them for the next effect.
    for (let i = 0; i < this._systemList.length; i++) {
      this._systemList[i].ring.clear();
    }
    this._glow.clear();
    this.glows.count = 0;
    for (let i = 0; i < this.lights.length; i++) this.lights[i].intensity = 0;
  }

  /**
   * Load an effect's texture once, on first selection. The three sprites total
   * under 150 KB, and an effect the player never picks never downloads.
   */
  _ensureTexture(id) {
    const sys = this.systems[id];
    if (!sys || sys.texState !== 'idle') return;
    sys.texState = 'loading';
    const base = import.meta.env?.BASE_URL ?? '/';
    new THREE.TextureLoader().load(`${base}fx/${FX_PARAMS[id].texture}`, (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      sys.material.uniforms.diffuseTexture.value = tex;
      sys.texState = 'ready';
    }, undefined, () => { sys.texState = 'failed'; });
  }

  /** A key was struck at this velocity (0 to 1). */
  burst(midi, velocity = 0.8) {
    if (this.effect === 'off') return;
    const sys = this.systems[this.effect];
    // Until the texture arrives the strike still lights and glows; the points
    // join on the next strike. A local sprite loads in milliseconds.
    const emitPoints = sys.texState === 'ready';
    if (emitPoints) {
      this._activeSys = sys;
      sys.ring.beginBatch();
    }
    emitBurst(
      this.effect, midi, velocity, this._seed++,
      emitPoints ? this._onPoint : null,
      this._onGlow,
    );
    if (emitPoints) {
      sys.ring.endBatch();
      this._activeSys = null;
    }
    this._flash(midi, velocity);
  }

  // The strike light takes the next light of the pool, so two chords in a row
  // light from different places instead of dragging one light across.
  _flash(midi, velocity) {
    const light = this.lights[this._lightCursor];
    this._lightCursor = (this._lightCursor + 1) % this.lights.length;
    light.position.set(keyX(midi), keyTopY(midi) + LIGHT_HEIGHT, keyStrikeZ(midi));
    light.color.copy(this._main);
    light.intensity = lightPeak(this.effect, velocity);
  }

  update(dt, camera, renderer) {
    const step = Number.isFinite(dt) ? Math.min(Math.max(dt, 0), 0.05) : 0;
    if (!this.group.visible) {
      for (let i = 0; i < this.lights.length; i++) this.lights[i].intensity = 0;
      return;
    }
    this._time += step;
    for (let i = 0; i < this.lights.length; i++) {
      const l = this.lights[i];
      l.intensity *= Math.exp(-LIGHT_DECAY * step);
      if (l.intensity < LIGHT_MIN) l.intensity = 0;
    }
    const sys = this.systems[this.effect];
    if (sys) {
      sys.material.uniforms.uTime.value = this._time;
      sys.ring.expire(this._time);
      if (renderer) {
        // projectionMatrix[5] is 1/tan(fov/2): the multiplier tracks the real
        // camera, and the drawing buffer height tracks the resize and the
        // recorder's pixel ratio.
        const h = renderer.getDrawingBufferSize(this._size).y;
        sys.material.uniforms.pointMultiplier.value = h * 0.5 * camera.projectionMatrix.elements[5];
        if (!this._maxPoint) {
          const gl = renderer.getContext();
          const range = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE);
          this._maxPoint = Math.max(64, Math.min(range ? range[1] : 512, 1024));
        }
        sys.material.uniforms.maxPoint.value = this._maxPoint;
      }
    }
    this._updateGlows(step);
  }

  // The glow pools on the key top and spreads over the neighbouring keys. It
  // stays near the main colour, so it tints a white key instead of washing it
  // out, and it fades over its whole life.
  _updateGlows(dt) {
    const g = this._glow;
    if (g.liveCount === 0 && this.glows.count === 0) return;
    const d = this._dummy;
    const tint = this.glows.geometry.attributes.instanceTint.array;
    const alphaAttr = this.glows.geometry.attributes.instanceAlpha.array;
    let idx = 0;
    for (let i = 0; i < g.cap; i++) {
      if (!g.alive[i]) continue;
      g.age[i] += dt;
      if (g.age[i] >= g.life[i]) {
        g.alive[i] = 0;
        g.liveCount--;
        continue;
      }
      const t = g.age[i] / g.life[i];
      const radius = g.r0[i] + (g.r1[i] - g.r0[i]) * (1 - Math.pow(1 - t, 2));
      d.position.set(g.x[i], g.y[i], g.z[i]);
      d.rotation.set(-Math.PI / 2, 0, 0);
      // A soft disc fills its quad, so the quad is twice the radius.
      d.scale.set(radius * 2, radius * 2, 1);
      d.updateMatrix();
      this.glows.setMatrixAt(idx, d.matrix);
      tint[idx * 3] = this._glowTint.r;
      tint[idx * 3 + 1] = this._glowTint.g;
      tint[idx * 3 + 2] = this._glowTint.b;
      alphaAttr[idx] = g.alpha[i] * Math.pow(1 - t, 1.2);
      idx++;
    }
    this.glows.count = idx;
    this.glows.instanceMatrix.needsUpdate = true;
    this.glows.geometry.attributes.instanceTint.needsUpdate = true;
    this.glows.geometry.attributes.instanceAlpha.needsUpdate = true;
  }
}
