import * as THREE from 'three';
import {
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
} from 'three/webgpu';
import {
  PI,
  abs,
  attribute,
  clamp,
  cos,
  exp,
  float,
  length,
  max,
  mix,
  positionLocal,
  pow,
  select,
  sin,
  smoothstep,
  uniform,
  uv,
  varying,
  vec3,
  vec4,
} from 'three/tsl';
import {
  FX_PARAMS, MAX_POINTS, MAX_GLOWS, MAX_LINKS, LIGHT_COUNT, LIGHT_HEIGHT,
  LIGHT_DISTANCE, LIGHT_DECAY, LIGHT_MIN, FxSettings,
  emitBurst, emitLink, isHarmonicInterval, lightPeak,
} from './fxpolicy.js';
import { keyX, keyTopY, keyStrikeZ } from './layout.js';

// True-3D draw layer for the key-touch effects using Three.js r187 WebGPU/TSL.
//
// src/fxpolicy.js describes each strike as zero-allocation birth descriptors
// (no three.js imports). This module writes them once into per-effect ring
// buffers and evaluates motion, 3D tumble rotation, curl/electric displacement,
// impasto sheen, and quantum entanglement bridges analytically on the GPU.
//
// Performance & compatibility:
// - 100% procedural 3D geometry + TSL node materials: zero PNG fetches,
//   compiles cleanly to both WGSL (WebGPU) and GLSL (WebGL 2 fallback).
// - Every buffer is preallocated at its cap and written once at spawn into a
//   ring buffer; only the written slice uploads via addUpdateRange.
// - update() is O(1) for 3D particles and 3D links; burst() and setEffect()
//   make zero JS object/array allocations.
// - Emissive outputs feed selective MRT bloom when PostFx bloom is enabled.
// - A soft radial glow still pools on the key top so every effect reads from
//   the overhead `top` camera as well as `perform`, `front`, `side`, and `close`.

const WHITE = new THREE.Color(0xffffff);
const TWO_PI = Math.PI * 2;
const RECENT_CAP = 8;

/** Parse a normalised lowercase `#rrggbb` string into a 24-bit integer without allocating. */
function hexToInt(hex) {
  let n = 0;
  for (let i = 1; i < 7; i++) {
    const c = hex.charCodeAt(i);
    n = (n << 4) | (c >= 97 ? c - 87 : c - 48);
  }
  return n;
}

/** Build the base 3D mesh geometry for one effect kind. */
function buildEffectGeometry(kind) {
  switch (kind) {
    case 'flame':
      // Elongated 3D flame tongue / ember diamond with volume from all angles.
      return new THREE.OctahedronGeometry(0.5, 1);
    case 'crystal':
      // Sharp faceted 3D diamond star for Sparkle.
      return new THREE.OctahedronGeometry(0.5, 0);
    case 'bolt':
      // Tapered 3D lightning prism shard for Lighting.
      return new THREE.ConeGeometry(0.42, 1.0, 5, 2);
    case 'impasto':
      // Sculpted 3D brushstroke slab with subdivision for TSL curl bending.
      return new THREE.BoxGeometry(1.0, 0.35, 0.55, 6, 2, 2);
    case 'orbital':
      // 3D quantum orbital ring with true depth parallax.
      return new THREE.TorusGeometry(0.45, 0.11, 8, 18);
    default:
      return new THREE.OctahedronGeometry(0.5, 0);
  }
}

/** Build the segmented 3D tube geometry shared by chord arcs & quantum filaments. */
function buildLinkGeometry() {
  // Cylinder along Y in [-0.5, 0.5] rotated so its axis lies along X in [-0.5, 0.5].
  const geo = new THREE.CylinderGeometry(1.0, 1.0, 1.0, 6, 20, true);
  geo.rotateZ(-Math.PI / 2);
  return geo;
}

/** The glow pool: an instanced flat disc on the key top with per-instance tint and alpha. */
function glowPool(scene, count) {
  const geo = new THREE.PlaneGeometry(1, 1);
  const tint = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3);
  tint.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('instanceTint', tint);
  const alpha = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
  alpha.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('instanceAlpha', alpha);

  const uSoft = uniform(1.0, 'float').setName('uSoft');
  const vTint = varying(attribute('instanceTint', 'vec3'), 'vTint');
  const vAlpha = varying(attribute('instanceAlpha', 'float'), 'vAlpha');
  const d = length(uv().sub(0.5)).mul(2.0);
  const falloff = pow(max(float(0.0), float(1.0).sub(d)), uSoft);

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NormalBlending,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  material.colorNode = vTint;
  material.opacityNode = falloff.mul(vAlpha);
  material.userData.uniforms = { uSoft };

  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.getColorAt = (index, color) => color.fromArray(tint.array, index * 3);
  mesh.frustumCulled = false;
  mesh.renderOrder = 18;
  mesh.count = 0;
  scene.add(mesh);
  return mesh;
}

/**
 * Write-once ring buffer for one effect's 3D GPU birth attributes, plus an
 * indexed min-heap over fixed typed arrays so expiry and liveCount stay O(1)
 * amortised per frame with zero allocations.
 */
class PointRing {
  constructor(geometry, cap) {
    this.geometry = geometry;
    this.cap = cap;
    this.pos = geometry.attributes.aPosition;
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

/**
 * Write-once ring buffer for 3D key-to-key energy bridges (`lighting` electric
 * arcs and `quantum` entanglement filaments).
 */
class LinkRing {
  constructor(geometry, cap) {
    this.geometry = geometry;
    this.cap = cap;
    this.startAttr = geometry.attributes.aStart;
    this.endAttr = geometry.attributes.aEnd;
    this.timeAttr = geometry.attributes.aLinkTime;
    this.styleAttr = geometry.attributes.aLinkStyle;
    this.attrs = [this.startAttr, this.endAttr, this.timeAttr, this.styleAttr];
    this.endTime = new Float32Array(cap);
    this.alive = new Uint8Array(cap);
    this.cursor = 0;
    this.liveCount = 0;
    this.clear();
  }

  get freeCount() {
    return this.cap - this.liveCount;
  }

  clear() {
    this.cursor = 0;
    this.liveCount = 0;
    this.alive.fill(0);
    this.endTime.fill(0);
    this.timeAttr.array.fill(0);
    this.timeAttr.clearUpdateRanges();
    this.timeAttr.needsUpdate = true;
  }

  spawn(l, now) {
    const slot = this.cursor;
    this.cursor = (slot + 1) % this.cap;
    if (!this.alive[slot]) {
      this.alive[slot] = 1;
      this.liveCount++;
    }
    this.endTime[slot] = now + l.life;

    const i3 = slot * 3;
    const s = this.startAttr.array;
    s[i3] = l.x0;
    s[i3 + 1] = l.y0;
    s[i3 + 2] = l.z0;

    const e = this.endAttr.array;
    e[i3] = l.x1;
    e[i3 + 1] = l.y1;
    e[i3 + 2] = l.z1;

    const i4 = slot * 4;
    const lt = this.timeAttr.array;
    lt[i4] = now;
    lt[i4 + 1] = l.life;
    lt[i4 + 2] = l.arch;
    lt[i4 + 3] = l.phase;

    const ls = this.styleAttr.array;
    ls[i4] = l.radius;
    ls[i4 + 1] = l.jitterAmp;
    ls[i4 + 2] = l.jitterFreq;
    ls[i4 + 3] = l.alpha;

    for (let i = 0; i < this.attrs.length; i++) {
      const a = this.attrs[i];
      a.addUpdateRange(slot * a.itemSize, a.itemSize);
      a.needsUpdate = true;
    }
  }

  expire(now) {
    if (this.liveCount === 0) return;
    for (let i = 0; i < this.cap; i++) {
      if (this.alive[i] && this.endTime[i] <= now) {
        this.alive[i] = 0;
        this.liveCount--;
      }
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

/**
 * One effect's true-3D instanced mesh system: write-once birth buffers,
 * procedural 3D geometry, and a TSL node material tailored to the effect.
 */
function pointSystem(scene, id) {
  const params = FX_PARAMS[id];
  const baseGeo = buildEffectGeometry(params.geometry);
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.index = baseGeo.index;
  geometry.setAttribute('position', baseGeo.attributes.position);
  if (baseGeo.attributes.normal) geometry.setAttribute('normal', baseGeo.attributes.normal);
  if (baseGeo.attributes.uv) geometry.setAttribute('uv', baseGeo.attributes.uv);

  const aPosition = new THREE.InstancedBufferAttribute(new Float32Array(MAX_POINTS * 3), 3);
  const aVelDrag = new THREE.InstancedBufferAttribute(new Float32Array(MAX_POINTS * 4), 4);
  const aTimeLife = new THREE.InstancedBufferAttribute(new Float32Array(MAX_POINTS * 4), 4);
  const aShape = new THREE.InstancedBufferAttribute(new Float32Array(MAX_POINTS * 4), 4);
  const aToneCurve = new THREE.InstancedBufferAttribute(new Float32Array(MAX_POINTS * 4), 4);
  const aWander = new THREE.InstancedBufferAttribute(new Float32Array(MAX_POINTS * 4), 4);
  for (const attr of [aPosition, aVelDrag, aTimeLife, aShape, aToneCurve, aWander]) {
    attr.setUsage(THREE.DynamicDrawUsage);
  }
  geometry.setAttribute('aPosition', aPosition);
  geometry.setAttribute('aVelDrag', aVelDrag);
  geometry.setAttribute('aTimeLife', aTimeLife);
  geometry.setAttribute('aShape', aShape);
  geometry.setAttribute('aToneCurve', aToneCurve);
  geometry.setAttribute('aWander', aWander);
  geometry.instanceCount = MAX_POINTS;

  const uTime = uniform(0, 'float').setName('uTime');
  const uMainColor = uniform(new THREE.Color()).setName('uMainColor');
  const uniforms = { uTime, uMainColor };

  const posAttr = attribute('aPosition', 'vec3');
  const velDrag = attribute('aVelDrag', 'vec4');
  const timeLife = attribute('aTimeLife', 'vec4');
  const shape = attribute('aShape', 'vec4');
  const toneCurve = attribute('aToneCurve', 'vec4');
  const wander = attribute('aWander', 'vec4');

  const spawnTime = timeLife.x;
  const life = timeLife.y;
  const delay = timeLife.z;
  const baseAlpha = timeLife.w;
  const age = uTime.sub(spawnTime).sub(delay);
  const alive = age.greaterThanEqual(0.0).and(age.lessThan(life));
  const safeAge = max(age, 0.0);
  const safeLife = max(life, 1e-6);
  const t = clamp(safeAge.div(safeLife), 0.0, 1.0);

  const drag = velDrag.w;
  const safeDrag = max(drag, 1e-6);
  const disp = select(
    drag.greaterThan(1e-6),
    float(1.0).sub(exp(safeDrag.negate().mul(safeAge))).div(safeDrag),
    safeAge,
  );
  const sway = select(
    wander.x.notEqual(0.0),
    wander.x.mul(sin(float(TWO_PI).mul(wander.y).mul(safeAge).add(wander.z))),
    float(0.0),
  );
  const worldPos = posAttr.add(velDrag.xyz.mul(disp)).add(vec3(sway, 0.0, 0.0));

  const ptSize = select(alive, shape.x.mul(float(1.0).add(shape.y.sub(1.0).mul(t))), float(0.0));
  const ang = shape.z.add(shape.w.mul(safeAge));
  const tilt = shape.z.mul(0.7).add(safeAge.mul(1.6));

  // Scale local 3D mesh by effect proportions and collapse dead slots to 0.
  const [ax, ay, az] = params.aspect;
  let local = vec3(
    positionLocal.x.mul(ax),
    positionLocal.y.mul(ay),
    positionLocal.z.mul(az),
  );

  // Per-effect 3D vertex sculpting in TSL.
  if (id === 'fire') {
    // Flame flicker sway along vertical axis.
    const flick = sin(safeAge.mul(14.0).add(shape.z).add(local.y.mul(5.0))).mul(0.14).mul(max(local.y.add(0.5), 0.0));
    local = local.add(vec3(flick, 0.0, flick.mul(0.6)));
  } else if (id === 'lighting') {
    // Jagged electric kink along the bolt's length.
    const kink = sin(local.y.mul(18.0).add(uTime.mul(42.0)).add(shape.z.mul(7.0))).mul(0.18);
    local = local.add(vec3(kink, 0.0, cos(local.y.mul(15.0).add(shape.z)).mul(0.12)));
  } else if (id === 'oil') {
    // Curved painterly impasto brushstroke ribbon with curl-wave arch.
    const bend = sin(local.x.mul(3.14159).add(safeAge.mul(1.8)).add(wander.z)).mul(0.22);
    local = local.add(vec3(0.0, bend, cos(local.x.mul(2.4).add(shape.z)).mul(0.14)));
  } else if (id === 'quantum') {
    // Breathing quantum orbital torus wave.
    const pulse = float(1.0).add(sin(safeAge.mul(9.0).add(shape.z.mul(3.0))).mul(0.16));
    local = local.mul(pulse);
  }

  // 3D Y-axis spin then X-axis tilt so every particle tumbles in 3D space.
  const cy = cos(ang);
  const sy = sin(ang);
  const rx = local.x.mul(cy).sub(local.z.mul(sy));
  const rz = local.x.mul(sy).add(local.z.mul(cy));
  const cx = cos(tilt);
  const sx = sin(tilt);
  const ry = local.y.mul(cx).sub(rz.mul(sx));
  const rz2 = local.y.mul(sx).add(rz.mul(cx));

  const ar = clamp(toneCurve.z, 1e-6, 1.0 - 1e-6);
  const env = select(
    t.lessThan(ar),
    t.div(ar),
    float(1.0).sub(t.sub(ar).div(float(1.0).sub(ar))),
  );
  const blink = select(
    toneCurve.w.greaterThan(0.0),
    float(0.3).add(float(0.7).mul(abs(sin(PI.mul(toneCurve.w).mul(safeAge).add(wander.w))))),
    float(1.0),
  );
  const alpha = select(alive, env.mul(baseAlpha).mul(blink), float(0.0));
  const tone = toneCurve.x.add(toneCurve.y.sub(toneCurve.x).mul(t));

  // Oil painting blends warm/cool pigment modulation across the stroke;
  // emissive effects cool from hot core toward uMainColor.
  let col = uMainColor.add(vec3(1.0).sub(uMainColor).mul(tone));
  if (id === 'oil') {
    const strokeAccent = mix(vec3(0.95, 0.78, 0.55), vec3(0.45, 0.68, 0.96), sin(shape.z).mul(0.5).add(0.5));
    col = mix(col, strokeAccent, float(0.24));
  }
  const vColor = varying(vec4(col, alpha), 'vColor');

  let material;
  if (id === 'oil') {
    material = new MeshPhysicalNodeMaterial({
      transparent: true,
      depthTest: true,
      depthWrite: false,
      roughness: 0.34,
      metalness: 0.04,
      clearcoat: 0.85,
      clearcoatRoughness: 0.22,
      fog: false,
    });
    // Bristle ridge shading across the 3D oil brushstroke surface.
    const bristle = sin(uv().y.mul(28.0).add(sin(uv().x.mul(10.0)).mul(1.8))).mul(0.14).add(0.92);
    material.colorNode = vColor.rgb.mul(bristle);
    material.opacityNode = vColor.a;
    material.emissiveNode = vColor.rgb.mul(float(params.emissive)).mul(vColor.a);
  } else {
    material = new MeshStandardNodeMaterial({
      transparent: true,
      depthTest: true,
      depthWrite: false,
      roughness: id === 'sparkle' ? 0.14 : 0.32,
      metalness: id === 'sparkle' ? 0.65 : 0.12,
      fog: false,
    });
    material.colorNode = vColor.rgb;
    material.opacityNode = vColor.a;
    material.emissiveNode = vColor.rgb.mul(float(params.emissive)).mul(vColor.a);
  }

  material.positionNode = worldPos.add(vec3(rx, ry, rz2).mul(ptSize));
  material.userData.uniforms = uniforms;

  const points = new THREE.Mesh(geometry, material);
  points.frustumCulled = false;
  points.renderOrder = 20;
  points.visible = false;
  scene.add(points);

  return {
    id, points, geometry, baseGeo, material, uniforms,
    ring: new PointRing(geometry, MAX_POINTS),
  };
}

/**
 * Shared 3D bridge mesh for key-to-key electric arcs (`lighting`) and
 * non-local harmonic filaments (`quantum`).
 */
function linkSystem(scene) {
  const baseGeo = buildLinkGeometry();
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.index = baseGeo.index;
  geometry.setAttribute('position', baseGeo.attributes.position);
  if (baseGeo.attributes.normal) geometry.setAttribute('normal', baseGeo.attributes.normal);
  if (baseGeo.attributes.uv) geometry.setAttribute('uv', baseGeo.attributes.uv);

  const aStart = new THREE.InstancedBufferAttribute(new Float32Array(MAX_LINKS * 3), 3);
  const aEnd = new THREE.InstancedBufferAttribute(new Float32Array(MAX_LINKS * 3), 3);
  const aLinkTime = new THREE.InstancedBufferAttribute(new Float32Array(MAX_LINKS * 4), 4);
  const aLinkStyle = new THREE.InstancedBufferAttribute(new Float32Array(MAX_LINKS * 4), 4);
  for (const attr of [aStart, aEnd, aLinkTime, aLinkStyle]) {
    attr.setUsage(THREE.DynamicDrawUsage);
  }
  geometry.setAttribute('aStart', aStart);
  geometry.setAttribute('aEnd', aEnd);
  geometry.setAttribute('aLinkTime', aLinkTime);
  geometry.setAttribute('aLinkStyle', aLinkStyle);
  geometry.instanceCount = MAX_LINKS;

  const uTime = uniform(0, 'float').setName('uTime');
  const uMainColor = uniform(new THREE.Color()).setName('uMainColor');
  const uMode = uniform(0, 'float').setName('uMode');
  const uniforms = { uTime, uMainColor, uMode };

  const startPos = attribute('aStart', 'vec3');
  const endPos = attribute('aEnd', 'vec3');
  const linkTime = attribute('aLinkTime', 'vec4');
  const linkStyle = attribute('aLinkStyle', 'vec4');

  const spawnTime = linkTime.x;
  const life = linkTime.y;
  const archHeight = linkTime.z;
  const phase = linkTime.w;

  const radius = linkStyle.x;
  const jitterAmp = linkStyle.y;
  const jitterFreq = linkStyle.z;
  const baseAlpha = linkStyle.w;

  const age = uTime.sub(spawnTime);
  const alive = age.greaterThanEqual(0.0).and(age.lessThan(life));
  const safeAge = max(age, 0.0);
  const safeLife = max(life, 1e-6);
  const t = clamp(safeAge.div(safeLife), 0.0, 1.0);

  // u runs 0..1 from key A to key B.
  const u = clamp(positionLocal.x.add(0.5), 0.0, 1.0);
  const envelope = sin(u.mul(PI));
  const center = mix(startPos, endPos, u).add(vec3(0.0, envelope.mul(archHeight), 0.0));

  // Mode 0 (lighting): rapid jagged 3D electric arc jitter.
  // Mode 1 (quantum): smooth helical phase-synced orbital wave.
  const waveArg = u.mul(jitterFreq).add(phase).sub(safeAge.mul(select(uMode.greaterThan(0.5), float(8.0), float(28.0))));
  const dispY = sin(waveArg).mul(jitterAmp).mul(envelope);
  const dispZ = cos(waveArg.mul(1.3)).mul(jitterAmp).mul(envelope);
  const displacedCenter = center.add(vec3(0.0, dispY, dispZ));

  // Fade thickness smoothly at birth/death and collapse dead slots to 0.
  const lifeEnv = smoothstep(0.0, 0.12, t).mul(float(1.0).sub(smoothstep(0.55, 1.0, t)));
  const r = select(alive, radius.mul(lifeEnv).mul(float(0.4).add(envelope.mul(0.6))), float(0.0));
  const radial = vec3(float(0.0), positionLocal.y.mul(r), positionLocal.z.mul(r));

  const coreTint = mix(uMainColor, vec3(1.0, 1.0, 1.0), float(0.55));
  const linkAlpha = select(alive, baseAlpha.mul(lifeEnv), float(0.0));
  const vLinkColor = varying(vec4(coreTint, linkAlpha), 'vLinkColor');

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthTest: true,
    depthWrite: false,
    fog: false,
  });
  material.positionNode = displacedCenter.add(radial);
  material.colorNode = vLinkColor.rgb.mul(float(1.6));
  material.opacityNode = vLinkColor.a;
  material.userData.uniforms = uniforms;

  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 21;
  mesh.visible = false;
  scene.add(mesh);

  return {
    mesh, geometry, baseGeo, material, uniforms,
    ring: new LinkRing(geometry, MAX_LINKS),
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
    this.linkSys = linkSystem(this.group);
    this.glows = glowPool(this.group, MAX_GLOWS);
    this.settings = new FxSettings();
    this._glow = new GlowPool(MAX_GLOWS);
    this._dummy = new THREE.Object3D();
    this._main = new THREE.Color();
    this._glowTint = new THREE.Color();
    this._seed = 1;
    this._time = 0;
    this._activeSys = null;

    // Fixed ring of recent strikes for zero-allocation chord / harmonic links.
    this._recentMidi = new Int16Array(RECENT_CAP);
    this._recentTime = new Float32Array(RECENT_CAP);
    this._recentMidi.fill(-1);
    this._recentCursor = 0;

    // Preallocated callbacks so burst() allocates zero closures.
    this._onPoint = (p) => { this._activeSys.ring.spawn(p, this._time); };
    this._onGlow = (g) => { this._glow.spawn(g); };
    this._onLink = (l) => { this.linkSys.ring.spawn(l, this._time); };

    // One light per simultaneous strike, up to the pool size.
    this.lights = [];
    for (let i = 0; i < LIGHT_COUNT; i++) {
      const light = new THREE.PointLight(0xffffff, 0, LIGHT_DISTANCE, 2);
      light.castShadow = false;
      scene.add(light);
      this.lights.push(light);
    }
    this._lightCursor = 0;
    this._applyColour();
    this._sync();
  }

  get effect() { return this.settings.effect; }
  get colour() { return this.settings.colour; }

  /** The active effect's 3D instanced mesh, or null while off. */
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
        sys.uniforms.uTime.value = this._time;
      } else {
        sys.ring.clear();
      }
    }
    const spec = FX_PARAMS[this.effect]?.link ?? null;
    this.linkSys.ring.clear();
    this.linkSys.mesh.visible = Boolean(spec);
    if (spec) {
      this.linkSys.uniforms.uTime.value = this._time;
      this.linkSys.uniforms.uMode.value = spec.mode;
    }
    this._recentMidi.fill(-1);
    this._glow.clear();
    this.glows.count = 0;
    this._sync();
    return this.effect;
  }

  /** Set the main colour of the active effect (`#rrggbb`). */
  setColour(hex) {
    const ok = this.settings.setColour(hex);
    this._applyColour();
    return ok;
  }

  /** Push the current colour to CPU tints and every TSL node uniform. */
  _applyColour() {
    this._main.setHex(hexToInt(this.settings.colour));
    this._glowTint.copy(this._main).lerp(WHITE, 0.08);
    for (let i = 0; i < this._systemList.length; i++) {
      this._systemList[i].uniforms.uMainColor.value.copy(this._main);
    }
    this.linkSys.uniforms.uMainColor.value.copy(this._main);
  }

  /** The particles, links, glows, and lights on screen now, for a check. */
  state() {
    const sys = this.systems[this.effect];
    return {
      effect: this.effect,
      colour: this.colour,
      visible: this.group.visible,
      points: sys ? sys.ring.liveCount : 0,
      links: this.linkSys.ring.liveCount,
      glows: this.glows.count,
      lights: this.lights.map((l) => Math.round(l.intensity * 1000) / 1000),
    };
  }

  _sync() {
    const on = this.effect !== 'off';
    this.group.visible = on;
    if (on) return;
    for (let i = 0; i < this._systemList.length; i++) {
      this._systemList[i].ring.clear();
    }
    this.linkSys.ring.clear();
    this.linkSys.mesh.visible = false;
    this._recentMidi.fill(-1);
    this._glow.clear();
    this.glows.count = 0;
    for (let i = 0; i < this.lights.length; i++) this.lights[i].intensity = 0;
  }

  /** A key was struck at this velocity (0 to 1). */
  burst(midi, velocity = 0.8) {
    if (this.effect === 'off') return;
    const sys = this.systems[this.effect];
    this._activeSys = sys;
    sys.ring.beginBatch();
    emitBurst(
      this.effect, midi, velocity, this._seed++,
      this._onPoint,
      this._onGlow,
    );
    sys.ring.endBatch();
    this._activeSys = null;

    // Connect simultaneous or harmonically related keys for Lighting & Quantum.
    const linkSpec = FX_PARAMS[this.effect]?.link;
    if (linkSpec) {
      let emitted = 0;
      for (let i = 0; i < RECENT_CAP && emitted < 2; i++) {
        const other = this._recentMidi[i];
        if (other < 0 || other === midi) continue;
        const dt = this._time - this._recentTime[i];
        if (dt < 0 || dt > linkSpec.window) continue;
        if (linkSpec.harmonicOnly && dt > 0.08 && !isHarmonicInterval(midi, other)) continue;
        emitLink(this.effect, other, midi, velocity, this._seed++, this._onLink);
        emitted++;
      }
      this._recentMidi[this._recentCursor] = midi;
      this._recentTime[this._recentCursor] = this._time;
      this._recentCursor = (this._recentCursor + 1) % RECENT_CAP;
    }

    this._flash(midi, velocity);
  }

  _flash(midi, velocity) {
    const light = this.lights[this._lightCursor];
    this._lightCursor = (this._lightCursor + 1) % this.lights.length;
    light.position.set(keyX(midi), keyTopY(midi) + LIGHT_HEIGHT, keyStrikeZ(midi));
    light.color.copy(this._main);
    light.intensity = lightPeak(this.effect, velocity);
  }

  update(dt, _camera, _renderer) {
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
      sys.uniforms.uTime.value = this._time;
      sys.ring.expire(this._time);
    }
    if (this.linkSys.mesh.visible) {
      this.linkSys.uniforms.uTime.value = this._time;
      this.linkSys.ring.expire(this._time);
    }
    this._updateGlows(step);
  }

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

  /** Release all owned GPU geometries, materials, and lights cleanly. */
  dispose() {
    for (let i = 0; i < this._systemList.length; i++) {
      const sys = this._systemList[i];
      sys.geometry.dispose();
      sys.baseGeo.dispose();
      sys.material.dispose();
    }
    this.linkSys.geometry.dispose();
    this.linkSys.baseGeo.dispose();
    this.linkSys.material.dispose();
    this.glows.geometry.dispose();
    this.glows.material.dispose();
    if (this.group.parent) this.group.parent.remove(this.group);
    for (let i = 0; i < this.lights.length; i++) {
      const l = this.lights[i];
      if (l.parent) l.parent.remove(l);
    }
  }
}
