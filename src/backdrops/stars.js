import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, attribute, cameraPosition, clamp, cos, dot, exp, float, fract,
  length, max, mix, normalize, positionLocal, positionWorld, pow,
  screenCoordinate, sin, smoothstep, uv, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import {
  createContext, hash12, keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, billboardBasisPlate, createSkyDomeMesh, hexToSceneLinear,
  measureBuilders,
} from './base.js';

// 3D cosmos built inside the plate's own frame (+X across the keyboard, +Y
// toward the horizon = world -Z, +Z up = world +Y). Comprises an inverted night
// sky dome with graded horizon haze into BACKDROPS.stars.fog, 3 large soft
// nebula billboards behind the shells, a tilted instanced Milky Way ribbon of
// low-frequency FBM billboards, and 3 concentric instanced star shells (near,
// mid, far) rotating slowly at `starsSpinRate` (uSpin).

const SKY_RADIUS = 560;
const GALACTIC_TILT = 0.6; // matches shader's 0.6 rad galactic plane tilt

/** Three concentric star shells: near (few, large, bright) to far (many, small, dim). */
const SHELL_SPECS = Object.freeze([
  { id: 'near', count: 280, rMin: 145, rMax: 215, sMin: 2.6, sMax: 5.4, bMin: 1.45, bMax: 2.85, order: 5 },
  { id: 'mid', count: 1200, rMin: 240, rMax: 330, sMin: 1.7, sMax: 3.3, bMin: 0.78, bMax: 1.70, order: 4 },
  { id: 'far', count: 3600, rMin: 350, rMax: 440, sMin: 1.15, sMax: 2.15, bMin: 0.35, bMax: 0.98, order: 3 },
]);

/** Three large soft nebula billboards placed behind all star shells. */
const NEBULA_SPECS = Object.freeze([
  { id: 'sapphire', dir: [0.36, 0.78, 0.51], dist: 485, sx: 260, sy: 175, roll: 0.42, col: [0.12, 0.18, 0.42], alpha: 0.20, seed: 3.1 },
  { id: 'rose', dir: [-0.28, 0.84, 0.46], dist: 495, sx: 240, sy: 165, roll: -0.55, col: [0.30, 0.14, 0.28], alpha: 0.17, seed: 11.7 },
  { id: 'nadir', dir: [0.18, 0.24, -0.95], dist: 470, sx: 310, sy: 210, roll: 0.68, col: [0.14, 0.11, 0.30], alpha: 0.22, seed: 19.4 },
]);

/** Tier table: tier 2 drops the far star shell and all nebula billboards. */
const STAR_TIERS = Object.freeze([
  { shells: [0, 1, 2], farScale: 1.0, nebulaCount: 3, mwCount: 72 },
  { shells: [0, 1, 2], farScale: 0.65, nebulaCount: 2, mwCount: 56 },
  { shells: [0, 1], farScale: 0.0, nebulaCount: 0, mwCount: 44 },
]);

function makeRng(seed) {
  let s = seed | 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Rotate a plate-frame point around plate Z (world Y) by `angle = uTime * uSpin`. */
function spinPlatePoint(pt, angle) {
  const c = cos(angle);
  const s = sin(angle);
  return vec3(pt.x.mul(c).sub(pt.y.mul(s)), pt.x.mul(s).add(pt.y.mul(c)), pt.z);
}

/** Night sky dome with moonlight glow, MIDI key-horizon bloom, and wide haze into uFogColor. */
function buildStarSky(ctx, u) {
  const bg = BACKDROPS.stars.background;
  const topLin = hexToSceneLinear(bg.top);
  const midLin = hexToSceneLinear(bg.mid);
  const botLin = hexToSceneLinear(bg.bottom);
  const glowLin = hexToSceneLinear(bg.glow.color);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const s1 = smoothstep(0.0, 0.32, elev);
  const s2 = smoothstep(0.14, 0.85, elev);
  const lo = mix(vec3(...botLin), vec3(...midLin), s1);
  const skyLin = mix(lo, vec3(...topLin), s2).toVar();

  // Soft silver-blue moonlight halo along uSunDir.
  const moonDot = max(dot(dir, sunDir), 0.0);
  const moonHalo = pow(moonDot, 16.0).mul(0.28).add(pow(moonDot, 140.0).mul(0.55));
  skyLin.addAssign(vec3(...glowLin).mul(moonHalo).mul(smoothstep(-0.04, 0.16, dir.y)));

  // MIDI: faint cool-silver bloom above the sounding keys along the horizon band.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  const horizonBand = exp(dir.y.mul(dir.y).mul(-22.0)).mul(smoothstep(-0.15, 0.35, dir.z.negate()));
  const projX = dir.x.div(max(dir.z.negate(), 0.25)).mul(33.0);
  const inSpan = smoothstep(-28.0, -24.0, projX).mul(smoothstep(28.0, 24.0, projX));
  const keyV = clamp(ctx.sampleKey(vec2(keyGlow(projX), 0.5)).r, 0.0, 1.0);
  skyLin.addAssign(vec3(0.42, 0.62, 1.0).mul(horizonBand).mul(inSpan).mul(keyV).mul(energy.mul(0.65).add(0.35)).mul(0.24));
  skyLin.addAssign(vec3(0.14, 0.20, 0.44).mul(horizonBand).mul(sustain).mul(0.08));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  // Wide graded haze band around dir.y = 0 anchors the horizon directly to BACKDROPS.stars.fog.
  const hazeBell = exp(dir.y.mul(dir.y).negate().mul(16.0));
  const col = mix(skySrgb, u.uFogColor, hazeBell.mul(0.92));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Nebula billboard fragment shader: slow FBM motion, low opacity, faded into horizon haze. */
function buildNebulaFragment(ctx, u, vUvNode = uv(), vColorNode = vec3(0.14, 0.18, 0.38), vParamsNode = vec3(0.18, 3.1, 1.0)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  const r2 = dot(p, p);
  const env = pow(clamp(float(1.0).sub(r2), 0.0, 1.0), 2.1);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const horizonFade = smoothstep(0.02, 0.26, abs(dir.y));

  const slowDrift = vec2(u.uTime.mul(0.012), u.uTime.mul(-0.008));
  const n = ctx.fbm(vUvNode.mul(2.4).add(vec2(vParamsNode.y, vParamsNode.y.mul(0.63))).add(slowDrift));
  const wisp = smoothstep(0.26, 0.78, n).mul(env);

  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const nebLin = vColorNode.mul(wisp).mul(float(1.0).add(sustain.mul(0.32)).add(energy.mul(0.18)));
  const cBase = toSRGB(toneFit(nebLin, u.uExposure));
  const alpha = clamp(wisp.mul(vParamsNode.x).mul(horizonFade), 0.0, 1.0);
  return vec4(cBase, alpha);
}

/** Milky Way instanced ribbon fragment shader: low-frequency FBM dust lanes + warm core. */
function buildMilkyWayFragment(ctx, u, vUvNode = uv(), vMetaNode = vec4(0.5, 1.0, 0.0, 0.25)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  const r2 = dot(p, p);
  const env = pow(clamp(float(1.0).sub(r2), 0.0, 1.0), 1.85);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const horizonFade = smoothstep(0.02, 0.24, abs(dir.y));

  const coreFactor = vMetaNode.x;
  const seed = vMetaNode.y;
  const rotA = vMetaNode.z;
  const opacity = vMetaNode.w;

  const cA = cos(rotA);
  const sA = sin(rotA);
  const pRot = vec2(p.x.mul(cA).sub(p.y.mul(sA)), p.x.mul(sA).add(p.y.mul(cA)));
  const dust = smoothstep(0.28, 0.68, ctx.fbm(pRot.mul(1.6).add(vec2(seed.mul(3.7), seed.mul(2.1)))));

  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const glow = mix(vec3(0.20, 0.34, 0.72), vec3(0.95, 0.70, 0.50), coreFactor);
  const density = env.mul(float(1.0).sub(dust.mul(0.72)));
  const mwLin = glow.mul(density).mul(float(0.62).add(sustain.mul(0.22)).add(energy.mul(0.14)));
  const cBase = toSRGB(toneFit(mwLin, u.uExposure));
  const alpha = clamp(density.mul(opacity).mul(horizonFade), 0.0, 1.0);
  return vec4(cBase, alpha);
}

/** Star shell fragment shader: pinpoint core, soft halo, colour temp, sustain twinkle, energy & key bloom. */
function buildStarFragment(ctx, u, vUvNode = uv(), vLookNode = vec4(0.5, 0.0, 2.0, 1.0)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  const r = length(p);
  const core = float(1.0).sub(smoothstep(0.06, 0.26, r));
  const halo = exp(r.mul(r).negate().mul(9.0)).mul(0.45).mul(float(1.0).sub(smoothstep(0.45, 1.0, r)));

  const dir = normalize(positionWorld.sub(cameraPosition));
  const horizonFade = smoothstep(0.01, 0.18, abs(dir.y));

  const temp = vLookNode.x;
  const phase = vLookNode.y;
  const speed = vLookNode.z;
  const baseBright = vLookNode.w;

  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  const keyX = keyGlow(positionWorld.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);

  // Twinkle deepens with uSustain; overall brightness lifts with uEnergy; faint bloom above sounding keys.
  const twDepth = float(0.14).add(sustain.mul(0.24));
  const twinkle = float(1.0).sub(twDepth.mul(float(0.5).sub(sin(u.uTime.mul(speed).add(phase)).mul(0.5))));
  const bright = baseBright.mul(twinkle).mul(float(1.0).add(energy.mul(0.45)).add(keyV.mul(0.30)));

  const tint = mix(vec3(0.68, 0.82, 1.0), vec3(1.0, 0.84, 0.62), temp);
  const starLin = tint.mul(core.add(halo.mul(float(1.0).add(sustain.mul(0.35))))).mul(bright).mul(horizonFade);
  const cBase = toSRGB(toneFit(starLin, u.uExposure));
  const alpha = clamp(core.add(halo).mul(horizonFade), 0.0, 1.0);
  return vec4(cBase, alpha);
}

/** Build one large slow-drifting nebula billboard mesh rotating at uSpin. */
function createNebulaMesh(spec, u) {
  const vUv = varying(uv(), 'vNebUv');
  const mat = new MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: true, fog: false,
    toneMapped: false, lights: false, blending: THREE.AdditiveBlending,
  });
  const len = Math.hypot(...spec.dir) || 1;
  const baseCenter = vec3((spec.dir[0] / len) * spec.dist, (spec.dir[1] / len) * spec.dist, (spec.dir[2] / len) * spec.dist);
  const cR = Math.cos(spec.roll);
  const sR = Math.sin(spec.roll);

  mat.positionNode = Fn(() => {
    const angle = u.uTime.mul(u.uSpin);
    const center = spinPlatePoint(baseCenter, angle);
    const basis = billboardBasisPlate();
    const rx = positionLocal.x.mul(cR).sub(positionLocal.y.mul(sR)).mul(spec.sx);
    const ry = positionLocal.x.mul(sR).add(positionLocal.y.mul(cR)).mul(spec.sy);
    vUv.assign(uv());
    return center.add(basis.right.mul(rx)).add(basis.up.mul(ry));
  })();

  const colNode = vec3(...spec.col);
  const paramsNode = vec3(spec.alpha, spec.seed, 1.0);
  mat.colorNode = Fn(() => buildNebulaFragment(createContext(u, false), u, vUv, colNode, paramsNode))();

  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1, 2, 2), mat);
  mesh.name = `stars:nebula:${spec.id}`;
  mesh.renderOrder = -6;
  mesh.frustumCulled = false;
  return mesh;
}

/** Build the tilted Milky Way instanced billboard ribbon rotating at uSpin. */
function createMilkyWayMesh(count, u) {
  const vUv = varying(uv(), 'vMwUv');
  const vMeta = varying(vec4(0.5, 1.0, 0.0, 0.25), 'vMwMeta');
  const mat = new MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: true, fog: false,
    toneMapped: false, lights: false, blending: THREE.AdditiveBlending,
  });

  mat.positionNode = Fn(() => {
    const aPos = attribute('aMwPos', 'vec4');
    const aSize = attribute('aMwSize', 'vec4');
    const aMeta = attribute('aMwMeta', 'vec4');
    const angle = u.uTime.mul(u.uSpin);
    const center = spinPlatePoint(aPos.xyz, angle);
    const basis = billboardBasisPlate();
    const cR = cos(aSize.z);
    const sR = sin(aSize.z);
    const rx = positionLocal.x.mul(cR).sub(positionLocal.y.mul(sR)).mul(aSize.x);
    const ry = positionLocal.x.mul(sR).add(positionLocal.y.mul(cR)).mul(aSize.y);
    vUv.assign(uv());
    vMeta.assign(aMeta);
    return center.add(basis.right.mul(rx)).add(basis.up.mul(ry));
  })();

  mat.colorNode = Fn(() => buildMilkyWayFragment(createContext(u, false), u, vUv, vMeta))();

  const geo = new THREE.PlaneGeometry(1, 1);
  const posArr = new Float32Array(count * 4);
  const sizeArr = new Float32Array(count * 4);
  const metaArr = new Float32Array(count * 4);
  const rand = makeRng(4901);

  // Tilted galactic plane basis in plate frame (matches shader's 0.6 rad galactic inclination).
  const cT = Math.cos(GALACTIC_TILT);
  const sT = Math.sin(GALACTIC_TILT);
  const mesh = new THREE.InstancedMesh(geo, mat, count);
  mesh.name = 'stars:milkyway';
  mesh.renderOrder = -3;
  mesh.frustumCulled = false;

  const idMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    const lon = (i / count) * Math.PI * 2 + (rand() - 0.5) * 0.18;
    const lat = (rand() - 0.5) * 0.34;
    const cl = Math.cos(lat);
    const gx = Math.cos(lon) * cl;
    const gy = Math.sin(lon) * cl;
    const gz = Math.sin(lat);
    // Tilt galactic plane by 0.6 rad around X and yaw slightly so it sweeps across both top and front views.
    const py0 = gy * cT - gz * sT;
    const pz0 = gy * sT + gz * cT;
    const px = gx * Math.cos(0.45) - py0 * Math.sin(0.45);
    const py = gx * Math.sin(0.45) + py0 * Math.cos(0.45);
    const pz = pz0;

    const r = 395 + rand() * 45;
    const coreFactor = Math.exp(-lat * lat * 18.0) * (0.55 + 0.45 * Math.cos(lon - 1.1));
    const sx = 78 + rand() * 82;
    const sy = 50 + rand() * 54;
    const roll = (rand() - 0.5) * Math.PI * 2;
    const opacity = 0.24 + 0.24 * Math.max(0, coreFactor);

    const o = i * 4;
    posArr.set([px * r, py * r, pz * r, 0], o);
    sizeArr.set([sx, sy, roll, 0], o);
    metaArr.set([Math.max(0, Math.min(1, coreFactor)), rand() * 50, roll, opacity], o);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aMwPos', new THREE.InstancedBufferAttribute(posArr, 4));
  geo.setAttribute('aMwSize', new THREE.InstancedBufferAttribute(sizeArr, 4));
  geo.setAttribute('aMwMeta', new THREE.InstancedBufferAttribute(metaArr, 4));
  return mesh;
}

/** Shared star shell node material rotating all shells smoothly at uSpin. */
function createStarShellMaterial(u) {
  const vUv = varying(uv(), 'vStarUv');
  const vLook = varying(vec4(0.5, 0.0, 2.0, 1.0), 'vStarLook');
  const mat = new MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: true, fog: false,
    toneMapped: false, lights: false, blending: THREE.AdditiveBlending,
  });

  mat.positionNode = Fn(() => {
    const aPos = attribute('aStarPos', 'vec4');
    const aLook = attribute('aStarLook', 'vec4');
    const angle = u.uTime.mul(u.uSpin);
    const center = spinPlatePoint(aPos.xyz, angle);
    const basis = billboardBasisPlate();
    const sz = aPos.w;
    vUv.assign(uv());
    vLook.assign(aLook);
    return center.add(basis.right.mul(positionLocal.x.mul(sz))).add(basis.up.mul(positionLocal.y.mul(sz)));
  })();

  mat.colorNode = Fn(() => buildStarFragment(createContext(u, false), u, vUv, vLook))();
  return mat;
}

/** Build one concentric star shell InstancedMesh concentrated near the tilted Milky Way plane. */
function createStarShellMesh(spec, count, shellIndex, material) {
  const geo = new THREE.PlaneGeometry(1, 1);
  const posArr = new Float32Array(count * 4);
  const lookArr = new Float32Array(count * 4);
  const rand = makeRng(7307 + shellIndex * 1811);
  const cT = Math.cos(GALACTIC_TILT);
  const sT = Math.sin(GALACTIC_TILT);

  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.name = `stars:shell:${spec.id}`;
  mesh.renderOrder = spec.order;
  mesh.frustumCulled = false;

  const idMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    // 55% of stars concentrate near the galactic plane; 45% fill the full sphere.
    const inBand = rand() < 0.55;
    let dx; let dy; let dz;
    if (inBand) {
      const lon = rand() * Math.PI * 2;
      const lat = (rand() - 0.5) * 0.55 * (rand() < 0.6 ? 0.5 : 1.0);
      const cl = Math.cos(lat);
      const gx = Math.cos(lon) * cl;
      const gy = Math.sin(lon) * cl;
      const gz = Math.sin(lat);
      const py0 = gy * cT - gz * sT;
      const pz0 = gy * sT + gz * cT;
      dx = gx * Math.cos(0.45) - py0 * Math.sin(0.45);
      dy = gx * Math.sin(0.45) + py0 * Math.cos(0.45);
      dz = pz0;
    } else {
      const z = rand() * 2 - 1;
      const a = rand() * Math.PI * 2;
      const rxy = Math.sqrt(Math.max(0, 1 - z * z));
      dx = Math.cos(a) * rxy;
      dy = Math.sin(a) * rxy;
      dz = z;
    }

    const radius = spec.rMin + rand() * (spec.rMax - spec.rMin);
    const sizePow = Math.pow(rand(), 2.2);
    const size = spec.sMin + sizePow * (spec.sMax - spec.sMin);
    const bright = spec.bMin + Math.pow(rand(), 1.8) * (spec.bMax - spec.bMin);
    const temp = rand();
    const phase = rand() * 62.83;
    const speed = 1.2 + rand() * 2.8;

    const o = i * 4;
    posArr.set([dx * radius, dy * radius, dz * radius, size], o);
    lookArr.set([temp, phase, speed, bright], o);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aStarPos', new THREE.InstancedBufferAttribute(posArr, 4));
  geo.setAttribute('aStarLook', new THREE.InstancedBufferAttribute(lookArr, 4));
  return mesh;
}

export class StarsWorld extends World {
  static id = 'stars';
  static label = BACKDROPS.stars.label;
  static budget = budgetFor('stars');
  static midiUniforms = Object.freeze(['uEnergy', 'uSustain', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._starMaterial = null;
    this._tierMeshes = [];
    this._builtTier = -1;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('stars:sky', SKY_RADIUS, buildStarSky, this.uniforms));
    this._starMaterial = createStarShellMaterial(this.uniforms);
    this._rebuildTierContent(this._tier);
  }

  _rebuildTierContent(tier) {
    const clamped = Math.max(0, Math.min(STAR_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._tierMeshes.length > 0) return;
    const frame = this.plateFrame();
    for (const old of this._tierMeshes) {
      frame.remove(old);
      old.geometry.dispose();
      if (old.material && old.material !== this._starMaterial) old.material.dispose();
    }
    this._tierMeshes.length = 0;

    const cfg = STAR_TIERS[clamped];
    for (let i = 0; i < cfg.nebulaCount; i++) {
      const neb = createNebulaMesh(NEBULA_SPECS[i], this.uniforms);
      frame.add(neb); this._tierMeshes.push(neb);
    }
    const mw = createMilkyWayMesh(cfg.mwCount, this.uniforms);
    frame.add(mw); this._tierMeshes.push(mw);
    for (const sIdx of cfg.shells) {
      const spec = SHELL_SPECS[sIdx];
      const count = sIdx === 2 ? Math.max(1, Math.round(spec.count * cfg.farScale)) : spec.count;
      const shell = createStarShellMesh(spec, count, sIdx, this._starMaterial);
      frame.add(shell); this._tierMeshes.push(shell);
    }
    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(STAR_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildTierContent(clamped);
  }

  /** Zero-allocation per-frame hook (GPU celestial rotation tracks uTime * uSpin directly). */
  update(_dt, _ctx) {}
  usage() { return measureBuilders([buildStarSky, buildNebulaFragment, buildMilkyWayFragment, buildStarFragment], this.uniforms); }
  cost() { return this.usage().cost; }

  dispose() {
    this._tierMeshes.length = 0;
    this._starMaterial = null;
    this._builtTier = -1;
    super.dispose();
  }
}
