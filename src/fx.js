import * as THREE from 'three';
import {
  FX_ORDER, FX_PARAMS, MAX_SPRITES, MAX_RINGS, LIGHT_COUNT, LIGHT_HEIGHT,
  LIGHT_DISTANCE, LIGHT_DECAY, LIGHT_MIN, FxSettings, burstFor, strikePoint, lightPeak,
} from './fxpolicy.js';

// The draw code for the key effects. src/fxpolicy.js describes a strike as a
// list of particles with no three.js, and this module integrates that list.
//
// Two instanced quads draw every particle: a billboard sprite for sparks,
// droplets, and fireflies, and a flat ring for the flash and the ripple. Both
// draw over the keys and the hands, so the effect stays visible where a finger
// covers the key. A pool of four point lights carries the colour onto the keys
// and the hand above them.

const VERT = /* glsl */`
  attribute vec3 instanceTint;
  attribute float instanceAlpha;
  varying vec2 vUv;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vUv = uv;
    vColor = instanceTint;
    vAlpha = instanceAlpha;
    #ifdef BILLBOARD
      // The quad faces the camera: the instance matrix gives the centre and
      // the size, and the quad's own corners hang off that centre in view
      // space. A particle is the same shape from every preset.
      vec4 centre = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
      float sx = length(instanceMatrix[0].xyz);
      float sy = length(instanceMatrix[1].xyz);
      gl_Position = projectionMatrix * (centre + vec4(position.x * sx, position.y * sy, 0.0, 0.0));
    #else
      gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
    #endif
  }
`;

const FRAG = /* glsl */`
  uniform float uSoft;
  uniform float uBand;
  varying vec2 vUv;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(vUv - 0.5) * 2.0;
    float a;
    if (uBand > 0.0) {
      // A ring: a band at 0.8 of the quad's half size, so the ring radius
      // is 0.8 of the instance scale.
      a = 1.0 - smoothstep(0.0, uBand, abs(d - 0.8));
    } else {
      // A soft disc, brighter at the centre.
      a = pow(max(0.0, 1.0 - d), uSoft);
    }
    gl_FragColor = vec4(vColor, a * vAlpha);
    #include <colorspace_fragment>
  }
`;

function material(band) {
  return new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: { uSoft: { value: 1.4 }, uBand: { value: band } },
    defines: band ? {} : { BILLBOARD: 1 },
    transparent: true,
    // The effect draws over the keys and the hands, so a finger over the
    // strike point never hides it. Additive blending would wash out to white
    // on a white key, so the particles blend like paint.
    depthTest: false,
    depthWrite: false,
    blending: THREE.NormalBlending,
  });
}

/** An instanced quad with per-instance tint and alpha attributes. */
function pool(scene, count, band) {
  const geo = new THREE.PlaneGeometry(1, 1);
  const tint = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3);
  tint.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('instanceTint', tint);
  const alpha = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
  alpha.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('instanceAlpha', alpha);
  const mesh = new THREE.InstancedMesh(geo, material(band), count);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  // Read from instanceTint so callers still see the particle colour without
  // creating the renderer's instanceColor buffer.
  mesh.getColorAt = (index, color) => color.fromArray(tint.array, index * 3);
  mesh.frustumCulled = false;
  // Last of the transparent pass, after the note bars.
  mesh.renderOrder = 20;
  mesh.count = 0;
  scene.add(mesh);
  return mesh;
}

export class KeyFx {
  constructor(scene) {
    this.group = new THREE.Group();
    scene.add(this.group);
    // Sprites face the camera; rings lie flat on the key. A ring takes a band
    // width, a sprite takes none.
    this.sprites = pool(this.group, MAX_SPRITES, 0);
    this.rings = pool(this.group, MAX_RINGS, 0.26);
    this.settings = new FxSettings();
    this._sprite = Array.from({ length: MAX_SPRITES }, () => ({ alive: false }));
    this._free = this._sprite.map((_, i) => i);
    this._ring = Array.from({ length: MAX_RINGS }, () => ({ alive: false }));
    this._ringFree = this._ring.map((_, i) => i);
    this._dummy = new THREE.Object3D();
    this._white = new THREE.Color(0xffffff);
    this._main = new THREE.Color();
    this._tint = new THREE.Color();
    this._seed = 1;
    this._clock = 0;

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

  /** Set the effect by name. An unknown name selects `off`. */
  setEffect(id) {
    this.settings.setEffect(id);
    this.setColour(this.settings.colour);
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
    return ok;
  }

  /** The particles and lights on screen now, for a check. */
  state() {
    return {
      effect: this.effect,
      colour: this.colour,
      visible: this.group.visible,
      sprites: this.sprites.count,
      rings: this.rings.count,
      lights: this.lights.map((l) => Math.round(l.intensity * 1000) / 1000),
    };
  }

  /** Hide or show every particle. The lights go dark while hidden. */
  _sync() {
    const on = this.effect !== 'off';
    this.group.visible = on;
    if (on) return;
    // Off clears the pools, so nothing waits inside them for the next effect.
    for (let i = 0; i < this._sprite.length; i++) this._sprite[i].alive = false;
    for (let i = 0; i < this._ring.length; i++) this._ring[i].alive = false;
    this._free = this._sprite.map((_, i) => i);
    this._ringFree = this._ring.map((_, i) => i);
    this.sprites.count = 0;
    this.rings.count = 0;
    for (const l of this.lights) l.intensity = 0;
  }

  /** A key was struck at this velocity (0 to 1). */
  burst(midi, velocity = 0.8) {
    if (this.effect === 'off') return;
    const { sprites, rings } = burstFor(this.effect, midi, velocity, this._seed++);
    for (const s of sprites) {
      if (!this._free.length) break;
      Object.assign(this._sprite[this._free.pop()], s, { alive: true, age: 0 });
    }
    for (const r of rings) {
      if (!this._ringFree.length) break;
      Object.assign(this._ring[this._ringFree.pop()], r, { alive: true, age: 0 });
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

  update(dt, camera) {
    const step = Number.isFinite(dt) ? Math.min(dt, 0.05) : 0;
    if (!this.group.visible) {
      for (const l of this.lights) l.intensity = 0;
      return;
    }
    this._clock += step;
    for (const l of this.lights) {
      l.intensity *= Math.exp(-LIGHT_DECAY * step);
      if (l.intensity < LIGHT_MIN) l.intensity = 0;
    }
    this._updateSprites(step, camera);
    this._updateRings(step);
  }

  // A particle in its age: the eased position, the size, the tone towards
  // white, and the alpha over the lifetime. Shared by both pools.
  _fade(p, t) {
    const tone = p.tone0 + (p.tone1 - p.tone0) * t;
    this._tint.copy(this._main).lerp(this._white, tone);
    let alpha = Math.pow(1 - t, 1.3);
    if (p.blinkFreq) alpha *= 0.3 + 0.7 * Math.abs(Math.sin(Math.PI * p.blinkFreq * p.age + p.blinkPhase));
    return { tone: this._tint, alpha };
  }

  _updateSprites(dt, camera) {
    const d = this._dummy;
    const tint = this.sprites.geometry.attributes.instanceTint.array;
    let idx = 0;
    for (let i = 0; i < this._sprite.length; i++) {
      const p = this._sprite[i];
      if (!p.alive) continue;
      if (p.delay > 0) { p.delay -= dt; continue; }
      p.age += dt;
      if (p.age >= p.life) {
        p.alive = false;
        this._free.push(i);
        continue;
      }
      const drag = Math.exp(-p.drag * dt);
      p.vx *= drag;
      p.vz *= drag;
      p.vy = p.vy * drag - p.gravity * dt;
      p.x += p.vx * dt;
      p.z += p.vz * dt;
      p.y += p.vy * dt;
      const t = p.age / p.life;
      const sway = p.wanderAmp ? Math.sin(2 * Math.PI * p.wanderFreq * p.age + p.wanderPhase) * p.wanderAmp : 0;
      const size = p.size0 + (p.size1 - p.size0) * t;
      d.position.set(p.x + sway, p.y, p.z);
      d.quaternion.copy(camera.quaternion);
      d.scale.set(size, size, 1);
      d.updateMatrix();
      this.sprites.setMatrixAt(idx, d.matrix);
      const { tone, alpha } = this._fade(p, t);
      tint[idx * 3] = tone.r;
      tint[idx * 3 + 1] = tone.g;
      tint[idx * 3 + 2] = tone.b;
      this.sprites.geometry.attributes.instanceAlpha.array[idx] = alpha;
      idx++;
    }
    this.sprites.count = idx;
    this.sprites.instanceMatrix.needsUpdate = true;
    this.sprites.geometry.attributes.instanceTint.needsUpdate = true;
    this.sprites.geometry.attributes.instanceAlpha.needsUpdate = true;
  }

  _updateRings(dt) {
    const d = this._dummy;
    const tint = this.rings.geometry.attributes.instanceTint.array;
    let idx = 0;
    for (let i = 0; i < this._ring.length; i++) {
      const p = this._ring[i];
      if (!p.alive) continue;
      if (p.delay > 0) { p.delay -= dt; continue; }
      p.age += dt;
      if (p.age >= p.life) {
        p.alive = false;
        this._ringFree.push(i);
        continue;
      }
      const t = p.age / p.life;
      // The ring opens fast and slows, like a wave on water.
      const radius = p.r0 + (p.r1 - p.r0) * (1 - Math.pow(1 - t, 2));
      d.position.set(p.x, p.y, p.z);
      d.rotation.set(-Math.PI / 2, 0, 0);
      // The band sits at 0.8 of the half size, so the quad is wider than
      // twice the radius.
      const side = (radius / 0.8) * 2;
      d.scale.set(side, side, 1);
      d.updateMatrix();
      this.rings.setMatrixAt(idx, d.matrix);
      this._tint.copy(this._main).lerp(this._white, p.tone);
      tint[idx * 3] = this._tint.r;
      tint[idx * 3 + 1] = this._tint.g;
      tint[idx * 3 + 2] = this._tint.b;
      this.rings.geometry.attributes.instanceAlpha.array[idx] = Math.pow(1 - t, 1.5);
      idx++;
    }
    this.rings.count = idx;
    this.rings.instanceMatrix.needsUpdate = true;
    this.rings.geometry.attributes.instanceTint.needsUpdate = true;
    this.rings.geometry.attributes.instanceAlpha.needsUpdate = true;
  }
}
