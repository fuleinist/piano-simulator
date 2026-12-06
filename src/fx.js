import * as THREE from 'three';
import {
  FX_PARAMS, MAX_POINTS, MAX_GLOWS, LIGHT_COUNT, LIGHT_HEIGHT,
  LIGHT_DISTANCE, LIGHT_DECAY, LIGHT_MIN, FxSettings, burstFor, strikePoint, lightPeak,
} from './fxpolicy.js';

// The draw code for the key effects. src/fxpolicy.js describes a strike as a
// list of particles with no three.js, and this module integrates that list.
//
// The particles are textured point sprites after Bobby Roe's "Simple Particle
// Effects" tutorial (https://github.com/bobbyroe/Simple-Particle-Effects, MIT):
// one THREE.Points per effect, a per-particle size, spin and colour attribute,
// and a fragment shader that rotates the sprite and tints it. His fire, smoke
// and sparkle textures live in public/fx/.
//
// The tutorial rebuilds its buffers every frame, sorts every particle by camera
// distance, and allocates a Vector3 and a Color per particle per frame. This
// port keeps his look and drops that cost:
// - Every buffer is allocated once at the pool cap and written in place. The
//   frame uploads one buffer set for the active effect, through setDrawRange.
// - Particle state lives in typed arrays, not objects. The update loop makes
//   no allocations.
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
  attribute float size;
  attribute float angle;
  attribute vec4 aColor;
  uniform float pointMultiplier;
  uniform float maxPoint;
  varying vec4 vColor;
  varying vec2 vAngle;
  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    // A point covers its size in world units at its depth. The multiplier comes
    // from the camera's projection and the drawing buffer height, so the
    // sprite keeps its world size on every preset and every resize.
    gl_PointSize = clamp(size * pointMultiplier / gl_Position.w, 0.0, maxPoint);
    vAngle = vec2(cos(angle), sin(angle));
    vColor = aColor;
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

// The per-particle state, as one typed array per field. A spawn copies a
// descriptor into a free slot; the update loop reads and writes these arrays
// and nothing else.
const POINT_FIELDS = [
  'x', 'y', 'z', 'vx', 'vy', 'vz', 'drag', 'life', 'age', 'delay',
  'size', 'grow', 'angle', 'spin', 'tone0', 'tone1', 'alpha', 'alphaRise',
  'wanderAmp', 'wanderFreq', 'wanderPhase', 'blinkFreq', 'blinkPhase',
];

class PointPool {
  constructor(cap) {
    this.cap = cap;
    this.f = {};
    for (const k of POINT_FIELDS) this.f[k] = new Float32Array(cap);
    this.alive = new Uint8Array(cap);
    this.free = new Int32Array(cap);
    this.clear();
  }

  clear() {
    this.freeCount = this.cap;
    for (let i = 0; i < this.cap; i++) {
      this.free[i] = this.cap - 1 - i;
      this.alive[i] = 0;
    }
  }

  spawn(p) {
    if (!this.freeCount) return;
    const i = this.free[--this.freeCount];
    for (const k of POINT_FIELDS) this.f[k][i] = p[k] ?? 0;
    this.f.age[i] = 0;
    this.alive[i] = 1;
  }
}

/** One effect's point system: preallocated buffers, a pool, and a texture. */
function pointSystem(scene, id) {
  const geometry = new THREE.BufferGeometry();
  const position = new THREE.BufferAttribute(new Float32Array(MAX_POINTS * 3), 3);
  const size = new THREE.BufferAttribute(new Float32Array(MAX_POINTS), 1);
  const aColor = new THREE.BufferAttribute(new Float32Array(MAX_POINTS * 4), 4);
  const angle = new THREE.BufferAttribute(new Float32Array(MAX_POINTS), 1);
  for (const attr of [position, size, aColor, angle]) attr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('position', position);
  geometry.setAttribute('size', size);
  geometry.setAttribute('aColor', aColor);
  geometry.setAttribute('angle', angle);
  geometry.setDrawRange(0, 0);
  const material = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: {
      diffuseTexture: { value: null },
      pointMultiplier: { value: 600 },
      maxPoint: { value: 512 },
    },
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NormalBlending,
  });
  const points = new THREE.Points(geometry, material);
  // The buffer changes every frame; a stale bounding sphere would cull it.
  points.frustumCulled = false;
  points.renderOrder = 20;
  points.visible = false;
  scene.add(points);
  return {
    id, points, geometry, material,
    pool: new PointPool(MAX_POINTS),
    // Node has no document and no GL: the tests drive the buffers directly.
    texState: typeof document === 'undefined' ? 'ready' : 'idle',
  };
}

export class KeyFx {
  constructor(scene) {
    this.group = new THREE.Group();
    scene.add(this.group);
    this.systems = {};
    for (const id of Object.keys(FX_PARAMS)) this.systems[id] = pointSystem(this.group, id);
    this.glows = glowPool(this.group, MAX_GLOWS);
    this.settings = new FxSettings();
    this._glow = Array.from({ length: MAX_GLOWS }, () => ({ alive: false }));
    this._glowFree = this._glow.map((_, i) => i);
    this._dummy = new THREE.Object3D();
    this._main = new THREE.Color();
    this._glowTint = new THREE.Color();
    this._size = new THREE.Vector2();
    this._seed = 1;
    this._pointCount = 0;
    this._maxPoint = 0;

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
    this.setColour(this.settings.colour);
    this._sync();
  }

  get effect() { return this.settings.effect; }
  get colour() { return this.settings.colour; }

  /** The active effect's Points object, or null while off. */
  get points() { return this.systems[this.effect]?.points ?? null; }

  /** Set the effect by name. An unknown name selects `off`. */
  setEffect(id) {
    this.settings.setEffect(id);
    this.setColour(this.settings.colour);
    for (const sys of Object.values(this.systems)) {
      const active = sys.id === this.effect;
      sys.points.visible = active;
      if (!active) {
        // A switch leaves no particles waiting in another effect's pool.
        sys.pool.clear();
        sys.geometry.setDrawRange(0, 0);
      }
    }
    this._pointCount = 0;
    // A switch clears the shared glow pool too, so the last effect's glow does
    // not linger over the new one.
    for (let i = 0; i < this._glow.length; i++) this._glow[i].alive = false;
    this._glowFree = this._glow.map((_, i) => i);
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
    // The colour of `off` cannot change, but the particles still take the
    // colour the picker shows, so a switch to an effect is ready to draw.
    this._main.set(this.settings.colour);
    this._glowTint.copy(this._main).lerp(WHITE, 0.08);
    return ok;
  }

  /** The particles and lights on screen now, for a check. */
  state() {
    return {
      effect: this.effect,
      colour: this.colour,
      visible: this.group.visible,
      points: this._pointCount,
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
    for (const sys of Object.values(this.systems)) {
      sys.pool.clear();
      sys.geometry.setDrawRange(0, 0);
    }
    this._pointCount = 0;
    for (let i = 0; i < this._glow.length; i++) this._glow[i].alive = false;
    this._glowFree = this._glow.map((_, i) => i);
    this.glows.count = 0;
    for (const l of this.lights) l.intensity = 0;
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
    const { points, glows } = burstFor(this.effect, midi, velocity, this._seed++);
    const sys = this.systems[this.effect];
    // Until the texture arrives the strike still lights and glows; the points
    // join on the next strike. A local sprite loads in milliseconds.
    if (sys.texState === 'ready') for (const p of points) sys.pool.spawn(p);
    for (const g of glows) {
      if (!this._glowFree.length) break;
      Object.assign(this._glow[this._glowFree.pop()], g, { alive: true, age: 0 });
    }
    this._flash(midi, velocity);
  }

  // The strike light takes the next light of the pool, so two chords in a row
  // light from different places instead of dragging one light across.
  _flash(midi, velocity) {
    const at = strikePoint(midi);
    const light = this.lights[this._lightCursor];
    this._lightCursor = (this._lightCursor + 1) % this.lights.length;
    light.position.set(at.x, at.y + LIGHT_HEIGHT, at.z);
    light.color.copy(this._main);
    light.intensity = lightPeak(this.effect, velocity);
  }

  update(dt, camera, renderer) {
    const step = Number.isFinite(dt) ? Math.min(dt, 0.05) : 0;
    if (!this.group.visible) {
      for (const l of this.lights) l.intensity = 0;
      return;
    }
    for (const l of this.lights) {
      l.intensity *= Math.exp(-LIGHT_DECAY * step);
      if (l.intensity < LIGHT_MIN) l.intensity = 0;
    }
    const sys = this.systems[this.effect];
    if (sys && renderer) {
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
    this._updatePoints(step);
    this._updateGlows(step);
  }

  // Integrate the live particles straight into the geometry arrays. No object
  // per particle, no sort, no allocation: the loop writes and the GPU draws.
  _updatePoints(dt) {
    const sys = this.systems[this.effect];
    if (!sys) { this._pointCount = 0; return; }
    const { pool, geometry } = sys;
    const pos = geometry.attributes.position.array;
    const siz = geometry.attributes.size.array;
    const col = geometry.attributes.aColor.array;
    const ang = geometry.attributes.angle.array;
    const f = pool.f;
    const mr = this._main.r, mg = this._main.g, mb = this._main.b;
    let n = 0;
    for (let i = 0; i < pool.cap; i++) {
      if (!pool.alive[i]) continue;
      if (f.delay[i] > 0) { f.delay[i] -= dt; continue; }
      f.age[i] += dt;
      const life = f.life[i];
      if (f.age[i] >= life) {
        pool.alive[i] = 0;
        pool.free[pool.freeCount++] = i;
        continue;
      }
      const t = f.age[i] / life;
      const drag = Math.exp(-f.drag[i] * dt);
      f.vx[i] *= drag;
      f.vy[i] *= drag;
      f.vz[i] *= drag;
      f.x[i] += f.vx[i] * dt;
      f.y[i] += f.vy[i] * dt;
      f.z[i] += f.vz[i] * dt;
      f.angle[i] += f.spin[i] * dt;
      const sway = f.wanderAmp[i]
        ? Math.sin(2 * Math.PI * f.wanderFreq[i] * f.age[i] + f.wanderPhase[i]) * f.wanderAmp[i]
        : 0;
      // The alpha spline: up to the peak over alphaRise of the life, then down.
      const ar = f.alphaRise[i];
      let a = t < ar ? t / ar : 1 - (t - ar) / (1 - ar);
      a *= f.alpha[i];
      if (f.blinkFreq[i]) {
        a *= 0.3 + 0.7 * Math.abs(Math.sin(Math.PI * f.blinkFreq[i] * f.age[i] + f.blinkPhase[i]));
      }
      const tone = f.tone0[i] + (f.tone1[i] - f.tone0[i]) * t;
      pos[n * 3] = f.x[i] + sway;
      pos[n * 3 + 1] = f.y[i];
      pos[n * 3 + 2] = f.z[i];
      siz[n] = f.size[i] * (1 + (f.grow[i] - 1) * t);
      ang[n] = f.angle[i];
      col[n * 4] = mr + (1 - mr) * tone;
      col[n * 4 + 1] = mg + (1 - mg) * tone;
      col[n * 4 + 2] = mb + (1 - mb) * tone;
      col[n * 4 + 3] = a;
      n++;
    }
    geometry.setDrawRange(0, n);
    geometry.attributes.position.needsUpdate = true;
    geometry.attributes.size.needsUpdate = true;
    geometry.attributes.aColor.needsUpdate = true;
    geometry.attributes.angle.needsUpdate = true;
    this._pointCount = n;
  }

  // The glow pools on the key top and spreads over the neighbouring keys. It
  // stays near the main colour, so it tints a white key instead of washing it
  // out, and it fades over its whole life.
  _updateGlows(dt) {
    const d = this._dummy;
    const tint = this.glows.geometry.attributes.instanceTint.array;
    let idx = 0;
    for (let i = 0; i < this._glow.length; i++) {
      const p = this._glow[i];
      if (!p.alive) continue;
      p.age += dt;
      if (p.age >= p.life) {
        p.alive = false;
        this._glowFree.push(i);
        continue;
      }
      const t = p.age / p.life;
      const radius = p.r0 + (p.r1 - p.r0) * (1 - Math.pow(1 - t, 2));
      d.position.set(p.x, p.y, p.z);
      d.rotation.set(-Math.PI / 2, 0, 0);
      // A soft disc fills its quad, so the quad is twice the radius.
      d.scale.set(radius * 2, radius * 2, 1);
      d.updateMatrix();
      this.glows.setMatrixAt(idx, d.matrix);
      tint[idx * 3] = this._glowTint.r;
      tint[idx * 3 + 1] = this._glowTint.g;
      tint[idx * 3 + 2] = this._glowTint.b;
      this.glows.geometry.attributes.instanceAlpha.array[idx] = p.alpha * Math.pow(1 - t, 1.2);
      idx++;
    }
    this.glows.count = idx;
    this.glows.instanceMatrix.needsUpdate = true;
    this.glows.geometry.attributes.instanceTint.needsUpdate = true;
    this.glows.geometry.attributes.instanceAlpha.needsUpdate = true;
  }
}
