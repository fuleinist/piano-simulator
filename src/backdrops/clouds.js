import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, attribute, cameraPosition, clamp, cos, dot, exp, float, fract,
  length, max, mix, mod, negate, normalize, positionLocal, positionView,
  positionWorld, pow, screenCoordinate, sin, smoothstep, uv, varying, vec2,
  vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, CLOUD_SCALE, budgetFor } from '../backdroppolicy.js';
import {
  createContext, hash12, keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, billboardBasisPlate, createSkyDomeMesh, createSunDiscMesh,
  hexToSceneLinear, measureBuilders,
} from './base.js';

// 3D golden-hour cloudscape built inside the plate's own frame (+X across the
// keyboard, +Y toward the horizon, +Z up out of the plate). Comprises an
// inverted sky dome matching BACKDROPS.clouds.background and the lower twilight
// valley gaps, a warm sun disc along BACKDROPS.clouds.sun, and 4–6 instanced
// layers of soft billowy billboards drifting along WIND at cloudDrift().

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 96;

/** Six cloud layers terraced in depth and distance below the horizon sky. */
const LAYER_SPECS = Object.freeze([
  { id: 'near', count: 44, spanX: 180, spanY: 140, centerY: 12, z: -1.6, zJitter: 1.2, sx: [18, 30], sy: [10, 17], speed: 1.45, density: 0.78, order: 6 },
  { id: 'upper-mid', count: 56, spanX: 260, spanY: 210, centerY: 42, z: -4.2, zJitter: 1.6, sx: [24, 40], sy: [13, 22], speed: 1.20, density: 0.86, order: 5 },
  { id: 'mid', count: 68, spanX: 360, spanY: 280, centerY: 85, z: -7.4, zJitter: 2.0, sx: [34, 54], sy: [17, 28], speed: 1.00, density: 0.92, order: 4 },
  { id: 'mid-far', count: 72, spanX: 480, spanY: 320, centerY: 155, z: -5.5, zJitter: 2.4, sx: [46, 72], sy: [22, 34], speed: 0.80, density: 0.90, order: 3 },
  { id: 'horizon', count: 64, spanX: 620, spanY: 300, centerY: 250, z: -2.0, zJitter: 2.8, sx: [60, 92], sy: [26, 40], speed: 0.62, density: 0.88, order: 2 },
  { id: 'high-far', count: 52, spanX: 760, spanY: 280, centerY: 350, z: 2.5, zJitter: 3.0, sx: [74, 114], sy: [28, 44], speed: 0.45, density: 0.80, order: 1 },
]);

/** Real geometry work per quality tier: active layer indices and billboard mesh resolution. */
const CLOUD_TIERS = Object.freeze([
  { layers: [0, 1, 2, 3, 4, 5], radialSegs: 16, rings: 4 },
  { layers: [0, 1, 2, 3, 4], radialSegs: 12, rings: 3 },
  { layers: [0, 1, 2, 4], radialSegs: 8, rings: 2 },
]);

/** Deterministic PRNG so headless builds and repeated tier swaps match verbatim. */
function makeRng(seed) {
  let s = seed | 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Build a soft concentric-ring cloud puff disc with organic lobed rim and
 * slight dome curvature along +Z (toward the camera). Triangles:
 * `radialSegs * (2 * rings - 1)`.
 */
function createCloudPuffGeometry(radialSegs, rings) {
  const verts = [0, 0, 0.35];
  const uvs = [0.5, 0.5];
  const indices = [];

  for (let ring = 1; ring <= rings; ring++) {
    const t = ring / rings;
    const z = Math.cos(t * Math.PI * 0.5) * 0.35;
    for (let seg = 0; seg < radialSegs; seg++) {
      const a = (seg / radialSegs) * Math.PI * 2;
      const lobe = 1.0 + 0.11 * Math.sin(3 * a) + 0.07 * Math.cos(5 * a + 0.6);
      const r = 0.5 * t * (1.0 + (lobe - 1.0) * t);
      const x = Math.cos(a) * r;
      const y = Math.sin(a) * r;
      verts.push(x, y, z);
      uvs.push(0.5 + x, 0.5 + y);
    }
  }

  for (let seg = 0; seg < radialSegs; seg++) {
    const next = (seg + 1) % radialSegs;
    indices.push(0, 1 + seg, 1 + next);
  }
  for (let ring = 1; ring < rings; ring++) {
    const innerStart = 1 + (ring - 1) * radialSegs;
    const outerStart = 1 + ring * radialSegs;
    for (let seg = 0; seg < radialSegs; seg++) {
      const next = (seg + 1) % radialSegs;
      const a = innerStart + seg;
      const b = innerStart + next;
      const c = outerStart + seg;
      const d = outerStart + next;
      indices.push(a, c, d, a, d, b);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

/** Build the inverted sky dome fragment body matching BACKDROPS.clouds.background. */
function buildCloudSky(ctx, u) {
  const bg = BACKDROPS.clouds.background;
  const topLin = hexToSceneLinear(bg.top);
  const midLin = hexToSceneLinear(bg.mid);
  const botLin = hexToSceneLinear(bg.bottom);
  const glowLin = hexToSceneLinear(bg.glow.color);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const down = clamp(dir.y.negate(), 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);
  const sun2 = normalize(u.uSunDir.xz);
  const ray2 = normalize(dir.xz.add(1e-5));
  const sunAlign = max(dot(ray2, sun2).mul(0.5).add(0.5), 0.0);

  // Upper hemisphere: smooth bottom -> mid -> top gradient + broad sun halo.
  const s1 = smoothstep(0.0, 0.16, elev);
  const s2 = smoothstep(0.06, 0.44, elev);
  const lo = mix(vec3(...botLin), vec3(...midLin), s1);
  const skyLin = mix(lo, vec3(...topLin), s2).toVar();

  const sunDot = max(dot(dir, sunDir), 0.0);
  const sunHalo = pow(sunDot, 7.0).mul(0.45).add(pow(sunDot, 28.0).mul(0.55));
  skyLin.addAssign(vec3(...glowLin).mul(sunHalo).mul(smoothstep(-0.04, 0.14, dir.y)));

  // MIDI horizon warming above the sounding keys along the horizon band.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const horizonBand = exp(dir.y.mul(dir.y).mul(-38.0)).mul(smoothstep(-0.15, 0.35, dir.z.negate()));
  const projX = dir.x.div(max(dir.z.negate(), 0.25)).mul(33.0);
  const inSpan = smoothstep(-28.0, -24.0, projX).mul(smoothstep(28.0, 24.0, projX));
  const keyV = clamp(ctx.sampleKey(vec2(keyGlow(projX), 0.5)).r, 0.0, 1.0);
  skyLin.addAssign(vec3(1.1, 0.72, 0.42).mul(horizonBand).mul(inSpan).mul(keyV).mul(energy.mul(0.75).add(0.25)).mul(0.38));
  skyLin.addAssign(vec3(...glowLin).mul(horizonBand).mul(energy).mul(0.10));

  // Lower hemisphere: twilight valley gap colour visible beneath cloud gaps in top view.
  const gapLin = mix(vec3(0.06, 0.06, 0.16), vec3(1.15, 0.50, 0.22), pow(sunAlign, 1.5).mul(0.88));
  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const gapSrgb = toSRGB(toneFit(gapLin, u.uExposure));

  // Anchor the horizon band directly to uFogColor so fogged clouds meet the sky seamlessly.
  const upperFog = float(1.0).sub(smoothstep(0.0, 0.14, elev));
  const upper = mix(skySrgb, u.uFogColor, upperFog);
  const lower = mix(u.uFogColor, gapSrgb, smoothstep(0.0, 0.28, down));
  const col = mix(lower, upper, smoothstep(-0.01, 0.01, dir.y));

  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Build the warm sun disc billboard material along BACKDROPS.clouds.sun. */
function buildCloudSun(ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.clouds.background.glow.color);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const corona = exp(r.mul(r).negate().mul(5.2)).mul(0.65);
  const core = smoothstep(0.28, 0.08, r).mul(0.95);
  const rimFade = smoothstep(1.0, 0.55, r);
  const intensity = corona.add(core).mul(float(1.0).add(energy.mul(0.18)));

  const sunLin = mix(vec3(...glowLin), u.uSunColor.mul(2.2), smoothstep(0.45, 0.0, r)).mul(intensity.add(0.45));
  const cBase = toSRGB(toneFit(sunLin, u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  const alpha = clamp(intensity.mul(rimFade), 0.0, 1.0);
  return vec4(cBase.add(dither), alpha);
}

/** Build the instanced cloud billboard vertex & fragment nodes. */
function createCloudLayerMaterial(u) {
  const vUv = varying(uv(), 'vCloudUv');
  const vMeta = varying(vec4(0, 1, 1, 0), 'vCloudMeta');

  const mat = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });

  mat.positionNode = Fn(() => {
    const aPos = attribute('aCloudPos', 'vec4');
    const aSize = attribute('aCloudSize', 'vec4');
    const aBounds = attribute('aCloudBounds', 'vec4');

    const spanX = aBounds.x;
    const spanY = aBounds.y;
    const centerY = aBounds.z;
    const speed = aBounds.w;
    const halfX = spanX.mul(0.5);
    const halfY = spanY.mul(0.5);

    const driftScene = u.uDrift.div(CLOUD_SCALE).mul(u.uTime).mul(speed);
    const wx = mod(aPos.x.add(driftScene.mul(u.uWind.x)).add(halfX), spanX).sub(halfX);
    const wy = mod(aPos.y.add(driftScene.mul(u.uWind.y)).add(halfY), spanY).sub(halfY);
    const wrapFade = smoothstep(halfX, halfX.mul(0.76), abs(wx))
      .mul(smoothstep(halfY, halfY.mul(0.76), abs(wy)));

    const center = vec3(wx, wy.add(centerY), aPos.z);
    const basis = billboardBasisPlate();
    const cR = cos(aSize.z);
    const sR = sin(aSize.z);
    const rx = positionLocal.x.mul(cR).sub(positionLocal.y.mul(sR)).mul(aSize.x);
    const ry = positionLocal.x.mul(sR).add(positionLocal.y.mul(cR)).mul(aSize.y);
    const rz = positionLocal.z.mul(aSize.y).mul(0.45);

    vUv.assign(uv());
    vMeta.assign(vec4(aPos.w, aSize.w, wrapFade, speed));

    return center
      .add(basis.right.mul(rx))
      .add(basis.up.mul(ry))
      .add(basis.towardCam.mul(rz));
  })();

  mat.colorNode = Fn(() => buildCloudFragment(createContext(u, false), u, vUv, vMeta))();
  return mat;
}

/** Fragment body for instanced cloud puffs (measured directly by `usage()` / `cost()`). */
function buildCloudFragment(ctx, u, vUvNode = uv(), vMetaNode = vec4(0, 1, 1, 1)) {
  const fogDepth = negate(positionView.z);
  const seed = vMetaNode.x;
  const layerDensity = vMetaNode.y;
  const wrapFade = vMetaNode.z;
  const layerSpeed = vMetaNode.w;

  const p = vUvNode.sub(0.5).mul(2.0);
  const r2 = dot(p, p);
  const sun2 = normalize(u.uSunDir.xz);
  const drift = u.uWind.mul(u.uDrift).mul(u.uTime);

  // Cohesive 3D world-space cloud field (including world Y so vertical
  // camera-facing billboards in front/side views stay fluffy with no streaking).
  const layerOffset = vec2(layerSpeed.mul(11.3), layerSpeed.mul(6.7)).add(seed.mul(0.015));
  const ySkew = vec2(positionWorld.y.mul(0.09), positionWorld.y.mul(0.14));
  const pc = positionWorld.xz.mul(0.085).add(ySkew).add(drift.mul(layerSpeed)).add(layerOffset);
  const d = ctx.fbm(pc);
  const toward = ctx.fbm(pc.add(sun2.mul(0.28)));

  // Soft radial puff envelope feathered to zero at the disc rim + world cloud cover.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const thinShift = energy.mul(0.08);
  const puffEnv = pow(clamp(float(1.0).sub(r2), 0.0, 1.0), 1.65);
  const cover = smoothstep(float(0.30).add(thinShift), float(0.66).add(thinShift.mul(0.5)), d.mul(0.86).add(puffEnv.mul(0.28)));

  // Golden-hour shading: violet shade -> rose-plum midtone -> warm sunlit crests.
  const puffTop = clamp(vUvNode.y, 0.0, 1.0);
  const lit = clamp(
    float(1.24).sub(toward.mul(1.85)).add(d.sub(toward).mul(1.45)).add(puffTop.sub(0.45).mul(0.32)),
    0.0,
    1.0,
  );
  const crest = smoothstep(0.46, 0.80, d);
  const toPoint = normalize(positionWorld.xz.sub(cameraPosition.xz).add(1e-5));
  const sunAlign = max(dot(toPoint, sun2).mul(0.5).add(0.5), 0.0);
  const sunAlign2 = sunAlign.mul(sunAlign);

  const sunLit = u.uSunColor.mul(crest.mul(0.68).add(1.42));
  const midTone = vec3(0.56, 0.33, 0.43);
  const shade = vec3(0.11, 0.09, 0.23);
  const cloud = mix(shade, midTone, smoothstep(0.0, 0.55, lit)).toVar();
  cloud.assign(mix(cloud, sunLit, smoothstep(0.35, 1.0, lit)));

  // Thin backlit cloud edges driven by the world cloud field (not puff perimeter).
  const edge = smoothstep(0.34, 0.46, d).mul(float(1.0).sub(smoothstep(0.46, 0.64, d)));
  cloud.addAssign(u.uSunColor.mul(edge).mul(sunAlign2.mul(0.85).add(0.35)));

  // MIDI reactions: energy brightens crests (weighted by pitch balance) and sounding keys warm thin rims.
  const keyX = keyGlow(positionWorld.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  cloud.addAssign(u.uSunColor.mul(smoothstep(0.35, 1.0, lit)).mul(energy).mul(balance.mul(0.4).add(0.6)).mul(0.14));
  cloud.addAssign(vec3(1.0, 0.72, 0.45).mul(edge).mul(keyV).mul(energy).mul(0.16));

  // Distant banks warm softly toward the setting sun before entering display-space fog.
  const out = mix(cloud, vec3(1.05, 0.56, 0.30), smoothstep(24.0, 140.0, fogDepth).mul(sunAlign2).mul(0.26));
  const fin = ctx.finish(out);
  const alpha = clamp(puffEnv.mul(cover).mul(layerDensity).mul(wrapFade).mul(float(1.0).sub(energy.mul(0.10))), 0.0, 1.0);
  return vec4(fin.rgb, alpha);
}

/** Populate one instanced cloud layer inside the plate frame. */
function buildCloudLayerMesh(spec, layerIndex, radialSegs, rings, material) {
  const geo = createCloudPuffGeometry(radialSegs, rings);
  const count = spec.count;
  const posArr = new Float32Array(count * 4);
  const sizeArr = new Float32Array(count * 4);
  const boundsArr = new Float32Array(count * 4);

  const rand = makeRng(1709 + layerIndex * 997);
  const cols = Math.max(1, Math.round(Math.sqrt(count * (spec.spanX / spec.spanY))));
  const rows = Math.max(1, Math.ceil(count / cols));
  const cellX = spec.spanX / cols;
  const cellY = spec.spanY / rows;

  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.name = `clouds:layer:${spec.id}`;
  mesh.frustumCulled = false;
  mesh.renderOrder = spec.order;

  const idMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const lx = ((col + 0.15 + rand() * 0.7) / cols - 0.5) * spec.spanX;
    const ly = ((row + 0.15 + rand() * 0.7) / rows - 0.5) * spec.spanY;
    const jx = (rand() - 0.5) * cellX * 0.25;
    const jy = (rand() - 0.5) * cellY * 0.25;
    const lz = spec.z + (rand() - 0.5) * 2 * spec.zJitter;
    const seed = rand() * 100.0;

    const sx = spec.sx[0] + rand() * (spec.sx[1] - spec.sx[0]);
    const sy = spec.sy[0] + rand() * (spec.sy[1] - spec.sy[0]);
    const roll = (rand() - 0.5) * 0.65;
    const dens = spec.density * (0.82 + rand() * 0.28);

    const o = i * 4;
    posArr[o] = lx + jx;
    posArr[o + 1] = ly + jy;
    posArr[o + 2] = lz;
    posArr[o + 3] = seed;

    sizeArr[o] = sx;
    sizeArr[o + 1] = sy;
    sizeArr[o + 2] = roll;
    sizeArr[o + 3] = dens;

    boundsArr[o] = spec.spanX;
    boundsArr[o + 1] = spec.spanY;
    boundsArr[o + 2] = spec.centerY;
    boundsArr[o + 3] = spec.speed;

    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;

  geo.setAttribute('aCloudPos', new THREE.InstancedBufferAttribute(posArr, 4));
  geo.setAttribute('aCloudSize', new THREE.InstancedBufferAttribute(sizeArr, 4));
  geo.setAttribute('aCloudBounds', new THREE.InstancedBufferAttribute(boundsArr, 4));
  return mesh;
}

export class CloudsWorld extends World {
  static id = 'clouds';
  static label = BACKDROPS.clouds.label;
  static budget = budgetFor('clouds');
  static midiUniforms = Object.freeze(['uEnergy', 'uPitchBalance', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._cloudMaterial = null;
    this._layerMeshes = [];
    this._builtTier = -1;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('clouds:sky', SKY_RADIUS, buildCloudSky, this.uniforms));
    frame.add(createSunDiscMesh('clouds:sun', BACKDROPS.clouds.sun, SUN_DISTANCE, SUN_RADIUS, buildCloudSun, this.uniforms));
    this._cloudMaterial = createCloudLayerMaterial(this.uniforms);
    this._rebuildCloudLayers(this._tier);
  }

  _rebuildCloudLayers(tier) {
    const clamped = Math.max(0, Math.min(CLOUD_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._layerMeshes.length > 0) return;

    const frame = this.plateFrame();
    for (const old of this._layerMeshes) {
      frame.remove(old);
      old.geometry.dispose();
    }
    this._layerMeshes.length = 0;

    const cfg = CLOUD_TIERS[clamped];
    for (const layerIdx of cfg.layers) {
      const mesh = buildCloudLayerMesh(
        LAYER_SPECS[layerIdx],
        layerIdx,
        cfg.radialSegs,
        cfg.rings,
        this._cloudMaterial,
      );
      frame.add(mesh);
      this._layerMeshes.push(mesh);
    }
    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(CLOUD_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) {
      this._rebuildCloudLayers(clamped);
    }
  }

  /** Zero-allocation per-frame hook (GPU vertex drift tracks uTime/uWind/uDrift directly). */
  update(_dt, _ctx) {}

  usage() {
    return measureBuilders([buildCloudSky, buildCloudSun, buildCloudFragment], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    this._layerMeshes.length = 0;
    this._cloudMaterial = null;
    this._builtTier = -1;
    super.dispose();
  }
}
