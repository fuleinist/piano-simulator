import * as THREE from 'three';
import {
  ClampToEdgeWrapping,
  Data3DTexture,
  DataTexture,
  HalfFloatType,
  LinearFilter,
  MeshBasicNodeMaterial,
  NoBlending,
  NoColorSpace,
  RenderTarget,
  RepeatWrapping,
  RGBAFormat,
  UnsignedByteType,
} from 'three/webgpu';
import {
  Break, Fn, If, Loop, abs, asin, atan, cameraPosition, clamp, cos, dot, exp,
  float, floor, fract, length, max, min, mix, negate, normalWorld, normalize,
  positionLocal, positionView, positionWorld, pow, reflect, round,
  screenCoordinate, screenUV, select, sin, smoothstep, sqrt, texture, texture3D,
  uniform, uv, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  ROT, createContext, fromSRGB, hash12, invToneFit, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, createSunDiscMesh, hexToSceneLinear,
  measureBuilders, setBloomEmissive,
} from './base.js';
import {
  UYUNI_CLOUD,
  UYUNI_MOUNTAIN_RANGE,
  UYUNI_PALETTE,
  UYUNI_SKY,
  buildUyuniVapourData,
  computeMirrorCameraBasis,
  lakeTierConfig,
  stepLakeMotion,
  uyuniMountainElevation,
  uyuniRidgeSeedOffset,
} from '../lakepolicy.js';

// Salar de Uyuni flooded mirror salt flat ported from uyuni-webgpu-world into
// Three.js r187 TSL (WebGPU + WebGL 2 fallback) inside the plate's own frame
// (+X across the keyboard, +Y toward the horizon = world -Z, +Z up = world +Y).
//
// Phase 1 architecture:
//   - One-shot baked volumetric cloud panorama (equirectangular 2π × π/2) baked
//     directly against UYUNI_PALETTE.sunDir (immune to hover-prewarm sun drift),
//     cached per renderer/tier (with seamless analytic TSL fallback).
//   - One-shot baked 2D procedural detail texture (8-octave periodic fbm, ridged
//     fbm, fine salt grain, and 3×3 periodic Voronoi edge distance).
//   - Per-frame 10-wave directional capillary ripple slope map (tileable RG).
//   - Per-frame right-handed planar mirror reflection pass (`mirrorRT`) at
//     tier-scaled resolution (1/2, 1/3, 1/4) reflecting the 3D Tunupa volcano,
//     radial horizon ridges, baked clouds, sunset sky, and the stage piano 1:1.
//   - 3D panoramic Uyuni radial ridge mesh with eroded Tunupa volcano cone,
//     broken summit crater, face-normal fluting, snowline, and dust haze.
//   - Clean mirror water surface with 3-layer scrolling wave distortion,
//     3-tap reflection micro-blur, grazing Fresnel, wave-crest highlights,
//     and anisotropic sunset glitter + selective MRT bloom.

const SKY_RADIUS = 3600;
const RENDER_FAR = 4200;
const SUN_DISTANCE = 2400;
const SUN_RADIUS = 305;

// Local test: float the piano one piano height (floor -31 u -> key top 0) above the lake.
const LAKE_WATER_DROP = 31;
const LAKE_WATER_Y = PLATE_Y - LAKE_WATER_DROP;

/** Slow, coherent directional water-flow parameters for the mirror lake surface. */
export const LAKE_FLOW_DIR = Object.freeze({ x: 0.82, y: 0.57 });
export const LAKE_FLOW_SPEED = 0.38;
export const LAKE_RIPPLE_SPEED = 0.62;

/**
 * Per-renderer cache of one-shot baked GPU RenderTargets (`detail` & `panorama`)
 * and the shared periodic 3D `gas` vapour texture keyed by renderer WeakMap, so
 * switching away and back or across tiers is instant.
 */
const BAKE_CACHE = new WeakMap();
let VAPOUR_DATA_CACHE = null;

function getRendererBakeCache(renderer) {
  let state = BAKE_CACHE.get(renderer);
  if (!state) {
    state = { tiers: new Map(), gasTex: null };
    BAKE_CACHE.set(renderer, state);
  }
  return state;
}

function getUyuniVapourTexture(cacheState) {
  if (cacheState.gasTex) return cacheState.gasTex;
  const size = UYUNI_CLOUD.vapourSize;
  if (!VAPOUR_DATA_CACHE) VAPOUR_DATA_CACHE = buildUyuniVapourData(size);
  const tex = new Data3DTexture(VAPOUR_DATA_CACHE, size, size, size);
  tex.format = RGBAFormat;
  tex.type = UnsignedByteType;
  tex.colorSpace = NoColorSpace;
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.wrapR = RepeatWrapping;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  cacheState.gasTex = tex;
  return tex;
}

function createPlaceholderTexture(r, g, b, a, repeat = false) {
  const tex = new DataTexture(new Uint8Array([r, g, b, a]), 1, 1, RGBAFormat, UnsignedByteType);
  tex.colorSpace = NoColorSpace;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.wrapS = repeat ? RepeatWrapping : ClampToEdgeWrapping;
  tex.wrapT = repeat ? RepeatWrapping : ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

// ---------------------------------------------------------------------------
// Shared TSL procedural noise helpers
// ---------------------------------------------------------------------------

/** Deterministic periodic 3D hash matching Uyuni's integer hash feel in float TSL. */
const uyuniHash3 = Fn(([p]) => {
  const q = fract(p.mul(vec3(0.1031, 0.1030, 0.0973))).toVar();
  q.addAssign(dot(q, q.yxz.add(33.33)));
  return fract(q.x.add(q.y).mul(q.z));
}).setLayout({
  name: 'uyuniHash3',
  type: 'float',
  inputs: [{ name: 'p', type: 'vec3' }],
});

/** Periodic 3D smooth value noise wrapping seamlessly at period `s`. */
const uyuniPeriodicNoise3 = Fn(([p, s]) => {
  const i = floor(p);
  const f = fract(p);
  const h = f.mul(f).mul(float(3.0).sub(f.mul(2.0)));
  const a = i.sub(s.mul(floor(i.div(s))));
  const b = i.add(1.0).sub(s.mul(floor(i.add(1.0).div(s))));

  const n000 = uyuniHash3(a);
  const n100 = uyuniHash3(vec3(b.x, a.y, a.z));
  const n010 = uyuniHash3(vec3(a.x, b.y, a.z));
  const n110 = uyuniHash3(vec3(b.x, b.y, a.z));
  const n001 = uyuniHash3(vec3(a.x, a.y, b.z));
  const n101 = uyuniHash3(vec3(b.x, a.y, b.z));
  const n011 = uyuniHash3(vec3(a.x, b.y, b.z));
  const n111 = uyuniHash3(b);

  const z0 = mix(mix(n000, n100, h.x), mix(n010, n110, h.x), h.y);
  const z1 = mix(mix(n001, n101, h.x), mix(n011, n111, h.x), h.y);
  return mix(z0, z1, h.z);
}).setLayout({
  name: 'uyuniPeriodicNoise3',
  type: 'float',
  inputs: [
    { name: 'p', type: 'vec3' },
    { name: 's', type: 'float' },
  ],
});

// ---------------------------------------------------------------------------
// Offscreen TSL bake shaders (WebGPU + WebGL 2 compatible RenderTarget passes)
// ---------------------------------------------------------------------------

/**
 * One-shot bake of Uyuni's 2D detail texture:
 *   R = 8-octave periodic fbm
 *   G = 8-octave ridged fbm
 *   B = high-frequency granular noise
 *   A = 3×3 periodic Voronoi edge distance (`sqrt(next) - sqrt(near)`)
 */
function createDetailBakeMaterial() {
  const mat = new MeshBasicNodeMaterial({
    depthWrite: false, depthTest: false, fog: false, toneMapped: false, lights: false,
  });
  mat.colorNode = Fn(() => {
    const p = vec3(uv(), 0.5417);
    const f = float(0.0).toVar();
    const g = float(0.0).toVar();
    const amp = float(0.46).toVar();
    const freq = float(4.0).toVar();
    Loop(8, () => {
      const h = uyuniPeriodicNoise3(p.mul(freq).add(vec3(1.17, 2.37, 3.91)), freq);
      f.addAssign(amp.mul(h));
      g.addAssign(amp.mul(float(1.0).sub(abs(h.mul(2.0).sub(1.0)))));
      freq.mulAssign(2.0);
      amp.mulAssign(0.64);
    });

    const q = p.xy.mul(18.0);
    const near = float(10.0).toVar();
    const next = float(10.0).toVar();
    Loop({ start: -1, end: 2, type: 'int', name: 'jy' }, ({ jy }) => {
      Loop({ start: -1, end: 2, type: 'int', name: 'ix' }, ({ ix }) => {
        const cell = floor(q).add(vec2(float(ix), float(jy)));
        const c = cell.sub(floor(cell.div(18.0)).mul(18.0));
        const jitter = vec2(
          uyuniHash3(vec3(c.x, c.y, 4.0)),
          uyuniHash3(vec3(c.x, c.y, 73.0)),
        );
        const delta = cell.add(jitter).sub(q);
        const d2 = dot(delta, delta);
        next.assign(min(next, max(d2, near)));
        near.assign(min(near, d2));
      });
    });

    const grain = uyuniPeriodicNoise3(p.mul(128.0), float(128.0));
    const edge = clamp(sqrt(next).sub(sqrt(near)), 0.0, 1.0);
    return vec4(f.mul(0.82), g.mul(0.81), grain, edge);
  })();
  return mat;
}

/** Interleaved Gradient Noise (`ign` in uyuni-webgpu-world `shaders.js` line 52). */
const uyuniIgn = Fn(([p]) => fract(float(52.982).mul(fract(dot(p, vec2(0.06711056, 0.00583715))))))
  .setLayout({
    name: 'uyuniIgn',
    type: 'float',
    inputs: [{ name: 'p', type: 'vec2' }],
  });

/**
 * Evaluate continuous 3D volumetric cloud density from the pre-baked periodic
 * 5-octave `gas` 3D texture, porting uyuni-webgpu-world's `cloud(p)` (`shaders.js`
 * lines 103-109) with 2 hardware trilinear 3D texture reads per sample.
 */
function createCloudDensitySampler(gasTex) {
  const baseOff = vec3(...UYUNI_CLOUD.baseOffset);
  return (p) => {
    const a = texture3D(gasTex, p.mul(UYUNI_CLOUD.baseScale).add(baseOff), 0);
    const f = texture3D(gasTex, p.mul(UYUNI_CLOUD.detailScale).add(a.g.mul(UYUNI_CLOUD.detailWarp)), 0);
    const distFade = smoothstep(UYUNI_CLOUD.distFadeNear, UYUNI_CLOUD.distFadeFar, length(p))
      .mul(UYUNI_CLOUD.distFadeStrength);
    const b = mix(f, vec4(0.5), distFade);
    const h = abs(p.y.sub(UYUNI_CLOUD.slabCenterY));
    const raw = a.r
      .add(b.r.mul(0.27))
      .add(b.g.mul(0.12))
      .add(a.b.mul(0.026))
      .sub(UYUNI_CLOUD.densityThreshold)
      .sub(h.mul(h).mul(0.16))
      .sub(smoothstep(0.38, 0.76, h).mul(0.24));
    return clamp(raw.mul(UYUNI_CLOUD.densityGain), 0.0, 1.0);
  };
}

/**
 * One-shot equirectangular volumetric cloud panorama bake (`phi ∈ [0, 2π]`,
 * `alt ∈ [0, π/2]`) porting uyuni-webgpu-world's `atmosphere`/`clouds` raymarcher
 * (`shaders.js` lines 100-137) against the periodic 3D `gas` vapour texture.
 *
 * Uses `mat.fragmentNode` + `NoBlending` so baked cloud opacity (`1 - trans`)
 * is preserved verbatim in `.a` (opaque `colorNode` would overwrite alpha to 1).
 * Maps `alt = (1 - uv.y) * π/2` matching upstream's `full()` vertex UV so
 * `v = 0` at top of `panoramaRT` is horizon (`alt = 0`) and `v = 1` at bottom
 * is zenith (`alt = π/2`) on both WebGPU and WebGL 2.
 * Uses `UYUNI_PALETTE.sunDir` directly instead of shared `uniforms.uSunDir`
 * so hover `warmUp()` always bakes Uyuni's golden-hour sun.
 */
function createCloudPanoramaBakeMaterial(stepCount, gasTex) {
  const mat = new MeshBasicNodeMaterial({
    depthWrite: false, depthTest: false, fog: false, toneMapped: false, lights: false,
    blending: NoBlending,
  });
  const sampleCloud = createCloudDensitySampler(gasTex);
  const [sunOff0, sunOff1, sunOff2] = UYUNI_CLOUD.sunStepOffsets;
  const [sunW0, sunW1, sunW2] = UYUNI_CLOUD.sunStepWeights;

  mat.fragmentNode = Fn(() => {
    const pUv = uv();
    const phi = pUv.x.mul(6.2831853);
    const alt = float(1.0).sub(pUv.y).mul(1.5707963);
    const v = vec3(sin(phi).mul(cos(alt)), sin(alt), cos(phi).mul(cos(alt)).negate());
    const sun = normalize(vec3(...UYUNI_PALETTE.sunDir));
    const ds = float(UYUNI_CLOUD.stepScaleBase * (UYUNI_CLOUD.referenceSteps / stepCount))
      .div(max(v.y, UYUNI_CLOUD.minRayYStep));
    const fragPx = screenCoordinate.xy;
    const pos = v.mul(
      float(UYUNI_CLOUD.slabStartY).div(max(v.y, UYUNI_CLOUD.minRayYStart)).add(uyuniIgn(fragPx).mul(ds)),
    ).toVar();

    const colAcc = vec3(0.0).toVar();
    const trans = float(1.0).toVar();
    const rim = pow(max(0.0, dot(v, sun)), UYUNI_CLOUD.rimPower);
    const shadowBase = vec3(...UYUNI_CLOUD.shadowBase);
    const topBase = vec3(...UYUNI_CLOUD.topBase);
    const sunScatter = vec3(...UYUNI_CLOUD.sunScatter);

    Loop(stepCount, ({ i }) => {
      const jStep = uyuniIgn(fragPx.add(float(i).mul(23.0))).sub(0.5).mul(ds).mul(0.83);
      const d = sampleCloud(pos.add(v.mul(jStep)));
      If(d.greaterThan(0.001), () => {
        const s1 = sampleCloud(pos.add(sun.mul(sunOff0)));
        const s2 = sampleCloud(pos.add(sun.mul(sunOff1)));
        const s3 = sampleCloud(pos.add(sun.mul(sunOff2)));
        const light = exp(s1.mul(-sunW0).sub(s2.mul(sunW1)).sub(s3.mul(sunW2)));
        const base = mix(shadowBase, topBase, smoothstep(UYUNI_CLOUD.heightFadeLow, UYUNI_CLOUD.heightFadeHigh, pos.y));
        const litCol = base.add(
          sunScatter.mul(light).mul(float(UYUNI_CLOUD.scatterAmbient).add(rim.mul(UYUNI_CLOUD.rimGain))),
        );
        const alpha = float(1.0).sub(exp(d.negate().mul(ds).mul(UYUNI_CLOUD.extinction)));
        colAcc.addAssign(litCol.mul(alpha.mul(trans)));
        trans.mulAssign(float(1.0).sub(alpha));
        If(trans.lessThan(UYUNI_CLOUD.transCutoff), () => {
          Break();
        });
      });
      pos.addAssign(v.mul(ds));
    });

    return vec4(colAcc, float(1.0).sub(trans));
  })();
  return mat;
}

/**
 * Per-frame tileable 10-wave directional water slope map (`waves`/`wave` in Uyuni).
 * Outputs RG slopes centered at `0.5` into an RGBA8 `RepeatWrapping` RenderTarget.
 */
function createWaveBakeMaterial(uWaveTime, uWaveSpeed) {
  const mat = new MeshBasicNodeMaterial({
    depthWrite: false, depthTest: false, fog: false, toneMapped: false, lights: false,
  });
  mat.colorNode = Fn(() => {
    const pUv = uv();
    const spd = float(0.88).add(uWaveSpeed.mul(0.44));
    const slope = vec2(0.0).toVar();
    Loop(10, ({ i }) => {
      const k = float(i);
      const ang = k.mul(2.399).add(0.3);
      const amp = float(2.0).add(k.mul(1.9)).add(k.mul(k).mul(0.55));
      const v = round(vec2(cos(ang), sin(ang)).mul(amp));
      const phase = dot(pUv, v).mul(6.2831853).add(uWaveTime.mul(spd).mul(float(0.95).add(k.mul(0.62))));
      slope.addAssign(normalize(v).mul(cos(phase)).mul(0.078));
    });
    return vec4(slope.add(0.5), 0.0, 1.0);
  })();
  return mat;
}

// ---------------------------------------------------------------------------
// Geometry builders (Uyuni radial Tunupa mountains + graded lake plane)
// ---------------------------------------------------------------------------

/** Graded lake surface mesh dense beneath/around the piano, reaching `±halfExtent`. */
function createLakeSurfaceGeometry(segments, halfExtent) {
  const geo = new THREE.PlaneGeometry(2, 2, segments, segments);
  const pos = geo.attributes.position;
  const nearX = 72;
  const nearY = 68;
  const farX = Math.max(120, halfExtent - nearX);
  const farY = Math.max(120, halfExtent - nearY);

  for (let i = 0; i < pos.count; i++) {
    const u = pos.getX(i);
    const v = pos.getY(i);
    const au = Math.abs(u);
    const av = Math.abs(v);
    pos.setXY(
      i,
      Math.sign(u) * (au * nearX + au * au * au * farX),
      Math.sign(v) * (av * nearY + av * av * av * farY),
    );
  }
  pos.needsUpdate = true;
  return geo;
}

/**
 * 3D panoramic Uyuni radial ridge & Tunupa volcano annulus in plate frame:
 * local `(x, y, z)` maps to world `(x, PLATE_Y + z, -y)` so azimuth `0`
 * points along `+Y` (world `-Z`) and Tunupa rises to the right of the sun.
 * Computes crisp face-derived ridge normals preserving eroded flank fluting.
 */
function createUyuniMountainGeometry(cols, rows) {
  const seedOffset = uyuniRidgeSeedOffset(71);
  const vertCount = (rows + 1) * (cols + 1);
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const indices = new Uint32Array(rows * cols * 6);

  const rIn = UYUNI_MOUNTAIN_RANGE.innerRadius;
  const rSpan = UYUNI_MOUNTAIN_RANGE.outerRadius - rIn;

  for (let j = 0; j <= rows; j++) {
    const t = j / rows;
    const rStage = rIn + rSpan * t;
    for (let k = 0; k <= cols; k++) {
      const ang = (Math.PI * 2 * (k % cols)) / cols;
      const x = Math.sin(ang) * rStage;
      const y = Math.cos(ang) * rStage; // plate +Y = world -Z
      const z = uyuniMountainElevation(t, ang, seedOffset); // plate +Z = world +Y
      const idx = (j * (cols + 1) + k) * 3;
      positions[idx] = x;
      positions[idx + 1] = y;
      positions[idx + 2] = z;
      normals[idx + 2] = 1;
    }
  }

  let ptr = 0;
  for (let j = 1; j <= rows; j++) {
    for (let k = 1; k <= cols; k++) {
      const i0 = j * (cols + 1) + k;
      const i1 = i0 - 1;
      const i2 = i0 - cols - 2;
      const i3 = i0 - cols - 1;
      indices[ptr++] = i0;
      indices[ptr++] = i1;
      indices[ptr++] = i2;
      indices[ptr++] = i0;
      indices[ptr++] = i2;
      indices[ptr++] = i3;
    }
  }

  // Face-derived normals (matching uyuni-webgpu-world/source/src/world.js) in
  // plate-frame space, pointing upward/inward toward the lake.
  const stride = cols + 1;
  for (let j = 0; j < rows; j++) {
    for (let k = 0; k < cols; k++) {
      const p = (j * stride + k) * 3;
      const a = p + 3;
      const b = p + stride * 3;
      const ax = positions[a] - positions[p];
      const ay = positions[a + 1] - positions[p + 1];
      const az = positions[a + 2] - positions[p + 2];
      const bx = positions[b] - positions[p];
      const by = positions[b + 1] - positions[p + 1];
      const bz = positions[b + 2] - positions[p + 2];
      // Cross product oriented so plate +Z (world +Y) is positive.
      let nx = by * az - bz * ay;
      let ny = bz * ax - bx * az;
      let nz = bx * ay - by * ax;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;
      nz /= len;
      if (nz < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }
      normals[p] = nx;
      normals[p + 1] = ny;
      normals[p + 2] = nz;
    }
    // Seam column matches column 0.
    const dst = (j * stride + cols) * 3;
    const src = (j * stride) * 3;
    normals[dst] = normals[src];
    normals[dst + 1] = normals[src + 1];
    normals[dst + 2] = normals[src + 2];
  }
  // Outer rim row copies previous row normals.
  for (let k = 0; k <= cols; k++) {
    const dst = (rows * stride + k) * 3;
    const src = ((rows - 1) * stride + k) * 3;
    normals[dst] = normals[src];
    normals[dst + 1] = normals[src + 1];
    normals[dst + 2] = normals[src + 2];
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  return geo;
}

// ---------------------------------------------------------------------------
// Uyuni Sky, Sun, Tunupa Mountains & Dynamic Mirror Lake TSL Shaders
// ---------------------------------------------------------------------------

/**
 * Uyuni golden-hour sunset sky (`dome` in `shaders.js` lines 138-156) blending
 * the one-shot baked volumetric cloud panorama (with slow drift) over Rayleigh
 * zenith-to-horizon haze, dawn glow, solar glare, and HDR sun disc. Evaluates a
 * zenith-continuous planar analytic TSL cloud fallback when `uPanoramaReady < 1`.
 */
function evalUyuniSkyLinear(dir, ctx, u, isReflection = false, panoramaTexNode = null, uPanoramaReady = null) {
  const h = max(float(0.0), dir.y);
  const sunDir = normalize(u.uSunDir);
  const r = length(dir.sub(sunDir));
  const dawn = exp(r.mul(-UYUNI_SKY.dawnDecay));

  const skyZen = vec3(...UYUNI_PALETTE.skyZen);
  const skyHor = vec3(...UYUNI_PALETTE.skyHor);
  const hor = mix(vec3(...UYUNI_SKY.horNeutral), skyHor, sqrt(dawn));
  const haze = exp(h.mul(-UYUNI_SKY.hazeDecay));
  const base = mix(skyZen, vec3(...UYUNI_SKY.midSky), exp(h.mul(-UYUNI_SKY.zenithDecay))).toVar();
  base.assign(mix(base, hor, haze).add(vec3(...UYUNI_SKY.dawnGlow).mul(dawn).mul(dawn)));

  // Analytic cloud canopy fallback (preserves ROT + uOctaves and renders
  // seamlessly before warmUp finishes or in headless/fallback paths). Projects
  // onto the cloud slab plane `dir.xz / max(h, 0.14)` with a non-zero world
  // phase offset so `dir.y = 1` never hits `hash12(0, 0) = 0`.
  const cloudPlane = dir.xz.div(max(h, 0.14));
  const drift = vec2(u.uTime.mul(0.016), u.uTime.mul(0.008));
  const offset = vec2(...UYUNI_CLOUD.analyticOffset);
  const cloudP = ROT.mul(cloudPlane.mul(0.42)).add(offset).add(drift);
  const analyticNoise = ctx.fbm(cloudP);
  const fineNoise = ctx.vnoise(cloudPlane.mul(0.72).add(offset.mul(1.3)).sub(drift.mul(0.6)));
  const cover = smoothstep(UYUNI_CLOUD.coverMinH, UYUNI_CLOUD.coverMaxH, h);
  const analyticAlpha = smoothstep(0.42, 0.72, analyticNoise.mul(0.74).add(fineNoise.mul(0.26))).mul(cover);
  const sunDot = max(dot(dir, sunDir), 0.0);
  const rim = pow(sunDot, UYUNI_CLOUD.rimPower);
  const cloudLight = exp(analyticNoise.mul(-1.8).sub(fineNoise.mul(0.75)));
  const cloudBase = mix(
    vec3(...UYUNI_CLOUD.shadowBase),
    vec3(...UYUNI_CLOUD.topBase),
    clamp(analyticNoise.mul(0.7).add(0.2), 0.0, 1.0),
  );
  const analyticCol = cloudBase.add(
    vec3(...UYUNI_CLOUD.sunScatter)
      .mul(cloudLight)
      .mul(float(UYUNI_CLOUD.scatterAmbient).add(rim.mul(UYUNI_CLOUD.rimGain))),
  );
  const skyCol = mix(base, analyticCol, analyticAlpha).toVar();

  // Sample the one-shot baked Uyuni volumetric cloud panorama when ready.
  // Fade only near the horizon (no radial sun hole) and guard `atan(0, 0)` at
  // the exact zenith so clouds stay continuous across sky and mirror reflection.
  if (panoramaTexNode && uPanoramaReady) {
    const drifted = normalize(dir.add(vec3(...UYUNI_CLOUD.driftVel).mul(u.uTime).mul(h)));
    const horizSq = drifted.x.mul(drifted.x).add(drifted.z.mul(drifted.z));
    const azim = select(horizSq.lessThan(1e-8), float(0.0), atan(drifted.x, drifted.z.negate()));
    const panoU = fract(azim.mul(0.15915494));
    const panoV = clamp(asin(clamp(drifted.y, 0.0, 1.0)).mul(0.6366198), 0.001, 0.999);
    const pano = texture(panoramaTexNode, vec2(panoU, panoV));
    const bakedSky = base.mul(float(1.0).sub(pano.a.mul(cover))).add(pano.rgb.mul(cover));
    skyCol.assign(mix(skyCol, bakedSky, clamp(uPanoramaReady, 0.0, 1.0)));
  }

  const glare = vec3(...UYUNI_SKY.glareCol).mul(
    float(UYUNI_SKY.glareCoreGain)
      .div(float(UYUNI_SKY.glareCoreBias).add(r.mul(r)))
      .add(exp(r.mul(-UYUNI_SKY.glareHaloDecay)).mul(UYUNI_SKY.glareHaloGain)),
  );
  const discMult = isReflection ? float(UYUNI_SKY.discMultReflection) : float(UYUNI_SKY.discMultSky);
  const disc = vec3(...UYUNI_SKY.discCol)
    .mul(discMult)
    .mul(float(1.0).sub(smoothstep(UYUNI_SKY.discInnerR, UYUNI_SKY.discOuterR, r)));
  return skyCol.add(glare).add(disc);
}

/** Build the Uyuni golden-hour sky dome dissolving cleanly into horizon haze. */
function buildLakeSky(ctx, u, panoramaTexNode = null, uPanoramaReady = null) {
  const dir = normalize(positionWorld.sub(cameraPosition));
  const skyLin = evalUyuniSkyLinear(dir, ctx, u, false, panoramaTexNode, uPanoramaReady);
  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(skySrgb.add(dither), 1.0);
}

/** Build the low sunset solar glow billboard for selective MRT bloom accent. */
function buildLakeSun(_ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.lake.background.glow.color);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const halo = exp(r.mul(r).negate().mul(4.6)).mul(0.58);
  const core = smoothstep(0.20, 0.03, r).mul(1.25);
  const rimFade = smoothstep(1.0, 0.42, r);
  const intensity = halo.add(core);

  const discCol = mix(
    vec3(...glowLin),
    mix(u.uSunColor, vec3(1.0, 0.90, 0.72), 0.60).mul(2.2),
    smoothstep(0.40, 0.0, r),
  );
  const cBase = toSRGB(toneFit(discCol.mul(intensity.add(0.28)), u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(cBase.add(dither), clamp(intensity.mul(rimFade), 0.0, 1.0));
}

/**
 * Uyuni distant ridge & Tunupa volcano fragment shader (`id == 2u` in shaders.js):
 * warm/cool slope shading, `detailTex` relief, high-altitude snowline on
 * Tunupa's upper flanks, and distance + altitude atmospheric dust haze.
 */
function buildUyuniMountains(_ctx, u, detailTexNode = null) {
  const worldP = positionWorld;
  const v = normalize(worldP.sub(cameraPosition));
  const d = length(worldP.sub(cameraPosition));
  const n = normalize(normalWorld);
  const sun = normalize(u.uSunDir);

  // Convert stage coordinates back to Uyuni metre scale for matching detail/snowline.
  const metersXZ = worldP.xz.mul(UYUNI_MOUNTAIN_RANGE.scaleToUyuniMeters);
  const heightMeters = max(worldP.y.sub(LAKE_WATER_Y).sub(UYUNI_MOUNTAIN_RANGE.baseOffset), 0.0)
    .div(UYUNI_MOUNTAIN_RANGE.heightScale);
  const distMeters = d.mul(UYUNI_MOUNTAIN_RANGE.scaleToUyuniMeters);

  const detail = detailTexNode
    ? texture(detailTexNode, metersXZ.mul(0.0022))
    : vec4(0.5, 0.5, 0.5, 0.5);

  const lit = clamp(dot(n, sun).add(0.1), 0.0, 1.0);
  const ridge = mix(vec3(0.055, 0.045, 0.089), vec3(0.50, 0.166, 0.061), lit)
    .mul(float(0.42).add(detail.r)).toVar();
  const snow = smoothstep(394.0, 512.0, heightMeters.add(detail.g.mul(100.0)))
    .mul(smoothstep(0.35, 0.85, n.y));
  ridge.addAssign(vec3(0.46, 0.32, 0.24).mul(snow));

  const dust = mix(vec3(0.38, 0.245, 0.272), vec3(0.84, 0.35, 0.12), exp(length(v.sub(sun)).mul(-4.0)));
  const haze = mix(float(0.14), float(0.49), smoothstep(2000.0, 4200.0, distMeters));
  const colLin = mix(ridge, dust, mix(haze, float(0.86), exp(heightMeters.mul(-0.014))));

  const cBase = toSRGB(toneFit(colLin, u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(cBase.add(dither), 1.0);
}

/**
 * Vertex stage: dynamic 3-train directional lake swell (`sin`/`cos` binding
 * `uTime` + monotonic `uFlowPhase`/`uRipplePhase`) with exact derived normals.
 */
function buildLakeVertex(_ctx, u, vLakeNormal, vViewDepth, lakeUniforms = null) {
  const pos = positionLocal;
  const t = u.uTime;
  const flowP = lakeUniforms ? lakeUniforms.uFlowPhase : t.mul(LAKE_FLOW_SPEED);
  const rippleP = lakeUniforms ? lakeUniforms.uRipplePhase : t.mul(LAKE_RIPPLE_SPEED);

  const worldBase = vec3(pos.x, float(LAKE_WATER_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));
  const flowAtten = float(1.0).sub(smoothstep(95.0, 420.0, camDist));

  const k1x = 0.072 * LAKE_FLOW_DIR.x;
  const k1y = 0.072 * LAKE_FLOW_DIR.y;
  const k2x = 0.124 * 0.94;
  const k2y = -0.124 * 0.34;
  const k3x = -0.092 * 0.45;
  const k3y = 0.092 * 0.89;

  const pA = pos.x.mul(k1x).add(pos.y.mul(k1y)).sub(flowP.mul(1.85)).sub(t.mul(0.28));
  const pB = pos.x.mul(k2x).add(pos.y.mul(k2y)).sub(rippleP.mul(1.55)).add(1.3);
  const pC = pos.x.mul(k3x).add(pos.y.mul(k3y)).sub(flowP.mul(1.20)).add(2.7);

  const waterH = sin(pA).mul(0.16)
    .add(cos(pB).mul(0.10))
    .add(sin(pC).mul(0.065))
    .mul(flowAtten);

  const dDx = cos(pA).mul(0.16 * k1x)
    .sub(sin(pB).mul(0.10 * k2x))
    .add(cos(pC).mul(0.065 * k3x))
    .mul(flowAtten);
  const dDy = cos(pA).mul(0.16 * k1y)
    .sub(sin(pB).mul(0.10 * k2y))
    .add(cos(pC).mul(0.065 * k3y))
    .mul(flowAtten);
  const normalW = normalize(vec3(dDx.negate(), 1.0, dDy));

  if (vLakeNormal) vLakeNormal.assign(normalW);
  if (vViewDepth) vViewDepth.assign(camDist);

  return vec3(pos.x, pos.y, pos.z.add(waterH));
}

/**
 * Fragment stage: clean dynamic mirror lake — planar reflection (sky, clouds,
 * Tunupa mountains, and stage piano) perturbed by 3 scrolling wave layers so
 * reflections visibly undulate across tens of pixels, with 3-tap micro-blur,
 * grazing Fresnel, sun-catching wave-crest highlights, and sunset glitter.
 */
function buildLakeFragment(
  ctx,
  u,
  vLakeNormal = vec3(0, 1, 0),
  vViewDepth = float(50.0),
  panoramaTexNode = null,
  uPanoramaReady = null,
  detailTexNode = null,
  waveTexNode = null,
  mirrorTexNode = null,
  lakeUniforms = null,
) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vViewDepth, fogDepth);
  const worldP = positionWorld;
  const pM = worldP.xz.mul(0.28); // stage units -> Uyuni ripple metre scale
  const t = u.uTime;
  const flowP = lakeUniforms ? lakeUniforms.uFlowPhase : t.mul(LAKE_FLOW_SPEED);
  const rippleP = lakeUniforms ? lakeUniforms.uRipplePhase : t.mul(LAKE_RIPPLE_SPEED);
  const breezeAmp = lakeUniforms ? lakeUniforms.uBreezeStrength : float(0.55);
  const mirrorReady = lakeUniforms ? lakeUniforms.uMirrorReady : float(0.0);
  const mirrorInvW = lakeUniforms ? lakeUniforms.uMirrorInvW : float(1.0 / 512.0);
  const detailReady = lakeUniforms ? lakeUniforms.uDetailReady : float(0.0);

  const V = normalize(worldP.sub(cameraPosition));

  // Wind gust envelope + 3 scrolling directional wave layers (with analytic fallback).
  const windSample = detailTexNode
    ? texture(detailTexNode, pM.mul(0.014).add(vec2(t.mul(0.018), t.mul(0.009)))).r
    : float(0.55);
  const wind = mix(float(0.52).add(sin(pM.x.mul(0.12).add(t.mul(0.32))).mul(0.22)), windSample, detailReady);
  const gust = smoothstep(0.32, 0.76, wind).mul(clamp(breezeAmp, 0.35, 1.35));

  const analyticL1 = vec2(
    cos(pM.x.mul(0.46).add(pM.y.mul(0.34)).sub(flowP.mul(2.1)).sub(t.mul(0.45))).mul(0.36),
    sin(pM.x.mul(0.38).sub(pM.y.mul(0.52)).sub(flowP.mul(1.75)).sub(t.mul(0.35))).mul(0.36),
  );
  const analyticL2 = vec2(
    sin(pM.x.mul(0.84).sub(pM.y.mul(0.62)).add(rippleP.mul(2.4)).add(t.mul(0.65))).mul(0.28),
    cos(pM.x.mul(0.68).add(pM.y.mul(0.88)).sub(rippleP.mul(2.1)).sub(t.mul(0.55))).mul(0.28),
  );
  const analyticL3 = vec2(
    cos(pM.x.mul(1.55).add(pM.y.mul(1.18)).sub(rippleP.mul(3.1)).sub(t.mul(0.85))).mul(0.18),
    sin(pM.x.mul(1.22).sub(pM.y.mul(1.62)).add(rippleP.mul(2.8)).add(t.mul(0.75))).mul(0.18),
  );

  const uvL1 = pM.mul(vec2(0.085, 0.16)).add(vec2(flowP.mul(0.068).add(t.mul(0.018)), flowP.mul(0.046)));
  const uvL2 = pM.mul(vec2(0.19, 0.27)).add(vec2(rippleP.mul(-0.082), rippleP.mul(0.058).add(t.mul(0.022))));
  const uvL3 = pM.mul(0.46).add(vec2(rippleP.mul(0.125), rippleP.mul(-0.095).sub(t.mul(0.032))));

  const layer1 = waveTexNode
    ? mix(analyticL1, texture(waveTexNode, uvL1).rg.sub(0.5).mul(1.45), detailReady)
    : analyticL1;
  const layer2 = waveTexNode
    ? mix(analyticL2, texture(waveTexNode, uvL2).rg.sub(0.5).mul(1.25), detailReady)
    : analyticL2;
  const layer3 = waveTexNode
    ? mix(analyticL3, texture(waveTexNode, uvL3).rg.sub(0.5).mul(0.95), detailReady)
    : analyticL3;

  const waveSlope = layer1.mul(0.56).add(layer2.mul(0.42)).add(layer3.mul(0.28));

  // Screen-space reflection ripple offset (visible tens of pixels near/mid-field,
  // tapering cleanly at the far horizon so the horizon seam stays sharp).
  const distScale = float(1.0).div(float(1.0).add(viewDist.mul(0.0055)));
  const rippleAmp = float(0.006).add(gust.mul(0.010));
  const rippleSlope = layer1.mul(0.56).add(layer2.mul(0.42)).add(layer3.mul(0.16));
  const waveUvOffset = rippleSlope.mul(rippleAmp).mul(distScale);

  // Analytic reflected sky (always available, used when mirrorRT is warming up).
  const vN = normalize(vLakeNormal);
  const N = normalize(vec3(
    vN.x.add(waveSlope.x.mul(0.16)),
    vN.y,
    vN.z.add(waveSlope.y.mul(0.16)),
  ));
  const Rraw = reflect(V, N);
  const R = normalize(vec3(Rraw.x, max(Rraw.y, 0.002), Rraw.z));
  const analyticRefl = evalUyuniSkyLinear(R, ctx, u, true, panoramaTexNode, uPanoramaReady);

  // Planar mirror reflection sample with Uyuni's 3-tap horizontal micro-blur.
  const reflCol = analyticRefl.toVar();
  if (mirrorTexNode) {
    const baseMirrorUV = clamp(
      vec2(screenUV.x, float(1.0).sub(screenUV.y)).add(waveUvOffset),
      vec2(0.002, 0.002),
      vec2(0.998, 0.998),
    );
    const dx = vec2(mirrorInvW.mul(0.47), 0.0);
    const mC = texture(mirrorTexNode, baseMirrorUV).rgb;
    const mL = texture(mirrorTexNode, clamp(baseMirrorUV.sub(dx), vec2(0.002), vec2(0.998))).rgb;
    const mR = texture(mirrorTexNode, clamp(baseMirrorUV.add(dx), vec2(0.002), vec2(0.998))).rgb;
    const mirrorSrgb = mC.mul(0.5).add(mL.add(mR).mul(0.25));
    const mirrorLin = invToneFit(fromSRGB(mirrorSrgb), u.uExposure);
    reflCol.assign(mix(analyticRefl, mirrorLin, clamp(mirrorReady, 0.0, 1.0)));
  }

  // Uyuni grazing Fresnel & subtle shallow brine depth tint.
  const fresnel = float(0.88).add(pow(clamp(float(1.0).add(V.y), 0.0, 1.0), 4.0).mul(0.105));
  const col = reflCol.mul(vec3(0.964, 0.987, 1.0)).mul(fresnel)
    .add(vec3(0.009, 0.016, 0.025).mul(max(V.y.negate(), 0.0))).toVar();

  // Dynamic wave-crest highlight catching sunset sky & solar rim along moving ridges.
  const sunDir = normalize(u.uSunDir);
  const sunDirXZ = normalize(vec2(sunDir.x, sunDir.z));
  const crestCatch = smoothstep(0.06, 0.36, dot(waveSlope, sunDirXZ));
  const ridgeSharp = smoothstep(0.16, 0.48, length(layer2.add(layer3)));
  const crestFade = float(1.0).sub(smoothstep(180.0, 520.0, viewDist));
  const viewGrazing = pow(clamp(float(1.0).add(V.y), 0.0, 1.0), 1.6);
  const crestTint = mix(
    vec3(0.46, 0.56, 0.74),
    vec3(1.65, 0.96, 0.48),
    clamp(dot(R, sunDir).mul(0.65).add(0.35), 0.0, 1.0),
  );
  col.addAssign(
    crestTint.mul(crestCatch.mul(0.75).add(crestCatch.mul(ridgeSharp).mul(0.85)))
      .mul(float(0.14).add(viewGrazing.mul(0.24)))
      .mul(crestFade),
  );

  // Uyuni anisotropic sunset sun glitter & wave-crest sparkle.
  const halfDir = normalize(sunDir.sub(V));
  const glint = smoothstep(0.005, 0.04, V.y.negate())
    .mul(exp(abs(halfDir.x).mul(-34.0).sub(abs(halfDir.z).mul(5.8))));
  const sparkle = smoothstep(0.15, 0.38, abs(waveSlope.x.add(layer3.y.mul(0.95))));
  col.addAssign(vec3(3.6, 1.37, 0.29).mul(glint).mul(float(0.16).add(sparkle.mul(3.1))));

  return ctx.finish(col);
}

/** Construct the dynamic Uyuni mirror-lake MeshBasicNodeMaterial. */
function createLakeSurfaceMaterial(
  u,
  panoramaTexNode,
  uPanoramaReady,
  detailTexNode,
  waveTexNode,
  mirrorTexNode,
  lakeUniforms,
) {
  const vLakeNormal = varying(vec3(0, 1, 0), 'vLakeNormal');
  const vViewDepth = varying(float(50.0), 'vLakeDepth');

  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildLakeVertex(
    createContext(u, false), u, vLakeNormal, vViewDepth, lakeUniforms,
  ))();
  mat.colorNode = Fn(() => buildLakeFragment(
    createContext(u, false),
    u,
    vLakeNormal,
    vViewDepth,
    panoramaTexNode,
    uPanoramaReady,
    detailTexNode,
    waveTexNode,
    mirrorTexNode,
    lakeUniforms,
  ))();

  setBloomEmissive(mat, Fn(() => {
    const V = normalize(positionWorld.sub(cameraPosition));
    const sunDir = normalize(u.uSunDir);
    const halfDir = normalize(sunDir.sub(V));
    const glint = smoothstep(0.005, 0.04, V.y.negate())
      .mul(exp(abs(halfDir.x).mul(-34.0).sub(abs(halfDir.z).mul(5.8))))
      .mul(1.85)
      .mul(float(1.0).sub(smoothstep(140.0, 380.0, vViewDepth)));
    const glintCol = mix(u.uSunColor, vec3(1.0, 0.68, 0.30), 0.45);
    return vec4(glintCol.mul(glint), 1.0);
  })());
  return mat;
}

/** Construct the 3D Uyuni panoramic ridge & Tunupa volcano material. */
function createUyuniMountainMaterial(u, detailTexNode) {
  const mat = new MeshBasicNodeMaterial({
    side: THREE.FrontSide, depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.colorNode = Fn(() => buildUyuniMountains(createContext(u, false), u, detailTexNode))();
  return mat;
}

export class LakeWorld extends World {
  static id = 'lake';
  static label = BACKDROPS.lake.label;
  static budget = budgetFor('lake');
  static midiUniforms = Object.freeze([]);
  /**
   * Skip boot precompilation so the one-shot volumetric cloud panorama and
   * detail texture bake on hover/focus (`warmUp()`) or first activation without
   * extending page load.
   */
  static prewarm = false;

  constructor(options = {}) {
    super(options);
    this.renderFar = RENDER_FAR;

    this._surfaceMesh = null;
    this._mountainMesh = null;
    this._builtTier = -1;

    // Placeholder textures so headless Node tests & frame-0 bind cleanly.
    this._placeholderPano = null;
    this._placeholderDetail = null;
    this._placeholderWave = null;
    this._placeholderMirror = null;

    this._panoramaTexNode = null;
    this._detailTexNode = null;
    this._waveTexNode = null;
    this._mirrorTexNode = null;

    // Offscreen RenderTarget bake & planar reflection state.
    this._bakedEntry = null;
    this._waveRT = null;
    this._waveSize = 0;
    this._mirrorRT = null;
    this._mirrorW = 0;
    this._mirrorH = 0;

    this._bakeQuadScene = null;
    this._bakeQuadCam = null;
    this._bakeQuadMesh = null;
    this._waveMat = null;

    this.lakeUniforms = {
      uFlowPhase: uniform(0, 'float').setName('uLakeFlowPhase'),
      uRipplePhase: uniform(0, 'float').setName('uLakeRipplePhase'),
      uBreezePhase: uniform(0, 'float').setName('uLakeBreezePhase'),
      uBreezeStrength: uniform(0.55, 'float').setName('uLakeBreezeStrength'),
      uMistPhase: uniform(0, 'float').setName('uLakeMistPhase'),
      uPanoramaReady: uniform(0, 'float').setName('uLakePanoramaReady'),
      uDetailReady: uniform(0, 'float').setName('uLakeDetailReady'),
      uMirrorReady: uniform(0, 'float').setName('uLakeMirrorReady'),
      uMirrorInvW: uniform(1 / 512, 'float').setName('uLakeMirrorInvW'),
      uWaveTime: uniform(0, 'float').setName('uLakeWaveTime'),
      uWaveSpeed: uniform(0.55, 'float').setName('uLakeWaveSpeed'),
    };

    // Pre-allocated scratch buffers for zero hot-path allocations in update().
    this._lakeMotion = { clock: 0, flowPhase: 0, ripplePhase: 0, breezePhase: 0, mistPhase: 0, breezeStrength: 0.55 };
    this._lakeMotionInput = { flowSpeed: LAKE_FLOW_SPEED, rippleSpeed: LAKE_RIPPLE_SPEED, windScale: 1.0 };
    this._bufSize = new THREE.Vector2();
    this._mirrorCam = new THREE.PerspectiveCamera(45, 1, 0.5, RENDER_FAR);
    this._camPosArr = [0, 0, 0];
    this._camRightArr = [1, 0, 0];
    this._camFwdArr = [0, 0, -1];
    this._mirrorBasis = { pos: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1] };
    this._mirrorMat4 = new THREE.Matrix4();
    this._vPos = new THREE.Vector3();
    this._vRight = new THREE.Vector3();
    this._vUp = new THREE.Vector3();
    this._vFwd = new THREE.Vector3();
    this._savedVis = [];
    this._stageSavedVis = [];
  }

  _build() {
    this._placeholderPano = createPlaceholderTexture(0, 0, 0, 0, false);
    this._placeholderDetail = createPlaceholderTexture(128, 128, 128, 128, true);
    this._placeholderWave = createPlaceholderTexture(128, 128, 0, 255, true);
    this._placeholderMirror = createPlaceholderTexture(128, 128, 148, 255, false);
    this._ownedTextures.add(this._placeholderPano);
    this._ownedTextures.add(this._placeholderDetail);
    this._ownedTextures.add(this._placeholderWave);
    this._ownedTextures.add(this._placeholderMirror);

    this._panoramaTexNode = texture(this._placeholderPano).setName('uLakePanoramaTex');
    this._detailTexNode = texture(this._placeholderDetail).setName('uLakeDetailTex');
    this._waveTexNode = texture(this._placeholderWave).setName('uLakeWaveTex');
    this._mirrorTexNode = texture(this._placeholderMirror).setName('uLakeMirrorTex');

    const frame = this.plateFrame();
    this._group.add(frame);
    this._waterGroup = new THREE.Group();
    this._waterGroup.name = 'lake:waterFrame';
    this._waterGroup.position.z = -LAKE_WATER_DROP;
    frame.add(this._waterGroup);
    this._waterGroup.add(createSkyDomeMesh(
      'lake:sky',
      SKY_RADIUS,
      (ctx, u) => buildLakeSky(ctx, u, this._panoramaTexNode, this.lakeUniforms.uPanoramaReady),
      this.uniforms,
    ));
    this._waterGroup.add(createSunDiscMesh(
      'lake:sun',
      BACKDROPS.lake.sun,
      SUN_DISTANCE,
      SUN_RADIUS,
      buildLakeSun,
      this.uniforms,
    ));
    this._rebuildTierMeshes(this._tier);
  }

  _ensureBakeQuad() {
    if (this._bakeQuadScene) return;
    this._bakeQuadScene = new THREE.Scene();
    this._bakeQuadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this._bakeQuadMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this._bakeQuadMesh.frustumCulled = false;
    this._bakeQuadScene.add(this._bakeQuadMesh);
  }

  /** Run one-shot procedural bakes (detail texture + volumetric cloud panorama) cached per renderer/tier. */
  _ensureStaticBakes() {
    const r = this.renderer;
    if (!r || typeof r.render !== 'function' || this._disposed) return;

    const cfg = lakeTierConfig(this._tier);
    const cacheState = getRendererBakeCache(r);
    let entry = cacheState.tiers.get(this._tier);

    if (!entry) {
      this._ensureBakeQuad();
      const prevTarget = r.getRenderTarget();

      const detailRT = new RenderTarget(cfg.detailSize, cfg.detailSize, {
        minFilter: LinearFilter,
        magFilter: LinearFilter,
        wrapS: RepeatWrapping,
        wrapT: RepeatWrapping,
        depthBuffer: false,
        stencilBuffer: false,
        type: UnsignedByteType,
      });
      detailRT.texture.colorSpace = NoColorSpace;

      const panoType = r.backend && r.backend.isWebGPUBackend === true ? HalfFloatType : UnsignedByteType;
      const panoramaRT = new RenderTarget(cfg.panoramaWidth, cfg.panoramaHeight, {
        minFilter: LinearFilter,
        magFilter: LinearFilter,
        wrapS: RepeatWrapping,
        wrapT: ClampToEdgeWrapping,
        depthBuffer: false,
        stencilBuffer: false,
        type: panoType,
      });
      panoramaRT.texture.colorSpace = NoColorSpace;

      const gasTex = getUyuniVapourTexture(cacheState);
      const detailMat = createDetailBakeMaterial();
      const panoMat = createCloudPanoramaBakeMaterial(cfg.cloudSteps, gasTex);

      try {
        this._bakeQuadMesh.material = detailMat;
        r.setRenderTarget(detailRT);
        r.render(this._bakeQuadScene, this._bakeQuadCam);

        this._bakeQuadMesh.material = panoMat;
        r.setRenderTarget(panoramaRT);
        r.render(this._bakeQuadScene, this._bakeQuadCam);
      } finally {
        r.setRenderTarget(prevTarget);
        this._bakeQuadMesh.material = null;
        detailMat.dispose();
        panoMat.dispose();
      }

      entry = { detailRT, panoramaRT };
      cacheState.tiers.set(this._tier, entry);
    }

    this._bakedEntry = entry;
    if (this._detailTexNode) this._detailTexNode.value = entry.detailRT.texture;
    if (this._panoramaTexNode) this._panoramaTexNode.value = entry.panoramaRT.texture;
    this.lakeUniforms.uDetailReady.value = 1;
    this.lakeUniforms.uPanoramaReady.value = 1;
  }

  /** Update the per-frame tileable 10-wave capillary slope map. */
  _renderWavePass() {
    const r = this.renderer;
    if (!r || typeof r.render !== 'function' || this._disposed) return;

    const cfg = lakeTierConfig(this._tier);
    if (!this._waveRT || this._waveSize !== cfg.waveSize) {
      if (this._waveRT) this._waveRT.dispose();
      this._waveRT = new RenderTarget(cfg.waveSize, cfg.waveSize, {
        minFilter: LinearFilter,
        magFilter: LinearFilter,
        wrapS: RepeatWrapping,
        wrapT: RepeatWrapping,
        depthBuffer: false,
        stencilBuffer: false,
        type: UnsignedByteType,
      });
      this._waveRT.texture.colorSpace = NoColorSpace;
      this._waveSize = cfg.waveSize;
      if (this._waveTexNode) this._waveTexNode.value = this._waveRT.texture;
    }

    this._ensureBakeQuad();
    if (!this._waveMat) {
      this._waveMat = createWaveBakeMaterial(this.lakeUniforms.uWaveTime, this.lakeUniforms.uWaveSpeed);
    }

    const prevTarget = r.getRenderTarget();
    try {
      this._bakeQuadMesh.material = this._waveMat;
      r.setRenderTarget(this._waveRT);
      r.render(this._bakeQuadScene, this._bakeQuadCam);
    } finally {
      r.setRenderTarget(prevTarget);
      this._bakeQuadMesh.material = null;
    }
  }

  /**
   * Render the sky dome, sun, 3D Tunupa mountain ring, and the stage piano from
   * a right-handed Y-mirrored camera across `y = PLATE_Y` into `this._mirrorRT`.
   */
  _renderMirrorPass() {
    const r = this.renderer;
    const cam = this.camera;
    const hostScene = this.scene;
    if (!r || !cam || !hostScene || typeof r.render !== 'function' || this._disposed) return;
    if (typeof r.getDrawingBufferSize !== 'function') return;

    r.getDrawingBufferSize(this._bufSize);
    const cfg = lakeTierConfig(this._tier);
    const mw = Math.max(1, Math.floor(this._bufSize.x / cfg.mirrorDivisor));
    const mh = Math.max(1, Math.floor(this._bufSize.y / cfg.mirrorDivisor));

    if (!this._mirrorRT || this._mirrorW !== mw || this._mirrorH !== mh) {
      if (this._mirrorRT) this._mirrorRT.dispose();
      this._mirrorRT = new RenderTarget(mw, mh, {
        minFilter: LinearFilter,
        magFilter: LinearFilter,
        wrapS: ClampToEdgeWrapping,
        wrapT: ClampToEdgeWrapping,
        depthBuffer: true,
        stencilBuffer: false,
        type: UnsignedByteType,
      });
      this._mirrorRT.texture.colorSpace = NoColorSpace;
      this._mirrorW = mw;
      this._mirrorH = mh;
      this.lakeUniforms.uMirrorInvW.value = 1 / mw;
      if (this._mirrorTexNode) this._mirrorTexNode.value = this._mirrorRT.texture;
    }

    // Build exact right-handed mirrored camera across y = PLATE_Y.
    cam.updateMatrixWorld();
    cam.matrixWorld.extractBasis(this._vRight, this._vUp, this._vFwd);
    this._vFwd.negate(); // Three.js camera looks down -Z
    this._vPos.setFromMatrixPosition(cam.matrixWorld);

    this._camPosArr[0] = this._vPos.x;
    this._camPosArr[1] = this._vPos.y;
    this._camPosArr[2] = this._vPos.z;
    this._camRightArr[0] = this._vRight.x;
    this._camRightArr[1] = this._vRight.y;
    this._camRightArr[2] = this._vRight.z;
    this._camFwdArr[0] = this._vFwd.x;
    this._camFwdArr[1] = this._vFwd.y;
    this._camFwdArr[2] = this._vFwd.z;

    const planeY = LAKE_WATER_Y;
    const basis = computeMirrorCameraBasis(
      this._camPosArr, this._camRightArr, this._camFwdArr, planeY, this._mirrorBasis,
    );

    const mCam = this._mirrorCam;
    mCam.fov = cam.fov;
    mCam.aspect = cam.aspect;
    mCam.near = cam.near;
    mCam.far = RENDER_FAR;
    mCam.updateProjectionMatrix();

    this._vRight.set(basis.right[0], basis.right[1], basis.right[2]);
    this._vUp.set(basis.up[0], basis.up[1], basis.up[2]);
    this._vFwd.set(-basis.forward[0], -basis.forward[1], -basis.forward[2]); // +Z back axis
    this._mirrorMat4.makeBasis(this._vRight, this._vUp, this._vFwd);
    this._mirrorMat4.setPosition(basis.pos[0], basis.pos[1], basis.pos[2]);
    mCam.position.set(basis.pos[0], basis.pos[1], basis.pos[2]);
    mCam.matrixAutoUpdate = false;
    mCam.matrixWorld.copy(this._mirrorMat4);
    mCam.matrixWorldInverse.copy(this._mirrorMat4).invert();

    // Pass 1: render this world's non-water geometry (sky + sun + Tunupa mountains).
    const prevTarget = r.getRenderTarget();
    const prevSurfVis = this._surfaceMesh ? this._surfaceMesh.visible : true;
    const children = hostScene.children;
    this._savedVis.length = children.length;
    for (let i = 0; i < children.length; i++) {
      this._savedVis[i] = children[i].visible;
      children[i].visible = children[i] === this._group;
    }
    if (this._surfaceMesh) this._surfaceMesh.visible = false;

    try {
      r.setRenderTarget(this._mirrorRT);
      r.render(hostScene, mCam);

      // Pass 2: composite the stage piano (and stage lights) onto the same
      // mirror target without clearing Pass 1's sky/mountains.
      const stageScene = this.policy && this.policy.stageScene ? this.policy.stageScene : null;
      if (stageScene && stageScene !== hostScene && Array.isArray(stageScene.children)) {
        const sChildren = stageScene.children;
        const prevAutoClear = r.autoClear;
        const prevShadowAuto = r.shadowMap ? r.shadowMap.autoUpdate : null;
        const prevBg = stageScene.background;
        const prevBgNode = stageScene.backgroundNode;
        const prevFog = stageScene.fog;
        let hasSubject = false;
        this._stageSavedVis.length = sChildren.length;
        for (let i = 0; i < sChildren.length; i++) {
          const child = sChildren[i];
          this._stageSavedVis[i] = child.visible;
          // Reflect the piano, the loaded VRM character rig and its bench the same way.
          const name = child.name || '';
          const attached = name === 'piano' || name.startsWith('character-rig-');
          const keep = Boolean(child.isLight || attached);
          if (attached && child.visible) hasSubject = true;
          child.visible = keep && child.visible;
        }
        try {
          if (hasSubject) {
            r.autoClear = false;
            if (r.shadowMap) r.shadowMap.autoUpdate = false;
            stageScene.background = null;
            stageScene.backgroundNode = null;
            stageScene.fog = null;
            r.render(stageScene, mCam);
          }
        } finally {
          stageScene.background = prevBg;
          stageScene.backgroundNode = prevBgNode;
          stageScene.fog = prevFog;
          r.autoClear = prevAutoClear;
          if (r.shadowMap && prevShadowAuto !== null) r.shadowMap.autoUpdate = prevShadowAuto;
          for (let i = 0; i < sChildren.length; i++) {
            sChildren[i].visible = this._stageSavedVis[i];
          }
        }
      }

      this.lakeUniforms.uMirrorReady.value = 1;
    } finally {
      if (this._surfaceMesh) this._surfaceMesh.visible = prevSurfVis;
      for (let i = 0; i < children.length; i++) {
        children[i].visible = this._savedVis[i];
      }
      r.setRenderTarget(prevTarget);
    }
  }

  /** Called by Backdrop.prewarm() on hover/focus to finish one-off GPU bakes ahead of switch. */
  warmUp() {
    this._ensureStaticBakes();
  }

  _rebuildTierMeshes(tier) {
    const clamped = Math.max(0, Math.min(2, tier | 0));
    if (this._builtTier === clamped && this._surfaceMesh && this._mountainMesh) return;

    const frame = this.plateFrame();
    const halfExtent = (frame.userData.plateSize || plateSize(cameraFar())) * 0.5;
    const cfg = lakeTierConfig(clamped);

    const nextSurfaceGeo = createLakeSurfaceGeometry(cfg.surfaceSegments, halfExtent);
    const nextMountainGeo = createUyuniMountainGeometry(cfg.mountainCols, cfg.mountainRows);

    if (this._surfaceMesh) {
      const oldGeo = this._surfaceMesh.geometry;
      this._surfaceMesh.geometry = nextSurfaceGeo;
      oldGeo.dispose();
    } else {
      const mesh = new THREE.Mesh(
        nextSurfaceGeo,
        createLakeSurfaceMaterial(
          this.uniforms,
          this._panoramaTexNode,
          this.lakeUniforms.uPanoramaReady,
          this._detailTexNode,
          this._waveTexNode,
          this._mirrorTexNode,
          this.lakeUniforms,
        ),
      );
      mesh.name = 'lake:surface';
      mesh.renderOrder = 1;
      mesh.frustumCulled = false;
      this._waterGroup.add(mesh);
      this._surfaceMesh = mesh;
    }

    if (this._mountainMesh) {
      const oldGeo = this._mountainMesh.geometry;
      this._mountainMesh.geometry = nextMountainGeo;
      oldGeo.dispose();
    } else {
      const mesh = new THREE.Mesh(nextMountainGeo, createUyuniMountainMaterial(this.uniforms, this._detailTexNode));
      mesh.name = 'lake:mountains';
      mesh.renderOrder = -3;
      mesh.frustumCulled = false;
      this._waterGroup.add(mesh);
      this._mountainMesh = mesh;
    }

    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(2, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) {
      this._rebuildTierMeshes(clamped);
      this._ensureStaticBakes();
    }
  }

  /** Zero-allocation per-frame update advancing water flow, wave slope map, and planar mirror pass. */
  update(dt, _ctx) {
    if (this._disposed) return;
    const step = Number.isFinite(dt) ? Math.max(0, Math.min(dt, 0.25)) : 0;

    stepLakeMotion(this._lakeMotion, step, this._lakeMotionInput);
    this.lakeUniforms.uFlowPhase.value = this._lakeMotion.flowPhase;
    this.lakeUniforms.uRipplePhase.value = this._lakeMotion.ripplePhase;
    this.lakeUniforms.uBreezePhase.value = this._lakeMotion.breezePhase;
    this.lakeUniforms.uBreezeStrength.value = this._lakeMotion.breezeStrength;
    this.lakeUniforms.uMistPhase.value = this._lakeMotion.mistPhase;
    this.lakeUniforms.uWaveTime.value = this._lakeMotion.clock;
    this.lakeUniforms.uWaveSpeed.value = this._lakeMotion.breezeStrength;

    if (!this.renderer) return;
    this._ensureStaticBakes();
    this._renderWavePass();
    this._renderMirrorPass();
  }

  usage() {
    return measureBuilders([
      (ctx, u) => buildLakeSky(ctx, u, null, null),
      buildLakeSun,
      (ctx, u) => buildUyuniMountains(ctx, u, null),
      (ctx, u) => buildLakeVertex(ctx, u, null, null, null),
      (ctx, u) => buildLakeFragment(
        ctx, u, vec3(0, 1, 0), float(50.0), null, null, null, null, null, null,
      ),
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    if (this._disposed) return;
    if (this._waveRT) {
      this._waveRT.dispose();
      this._waveRT = null;
    }
    if (this._mirrorRT) {
      this._mirrorRT.dispose();
      this._mirrorRT = null;
    }
    if (this._waveMat) {
      this._waveMat.dispose();
      this._waveMat = null;
    }
    if (this._bakeQuadMesh) {
      if (this._bakeQuadMesh.geometry) this._bakeQuadMesh.geometry.dispose();
      this._bakeQuadMesh = null;
    }
    this._bakeQuadScene = null;
    this._bakeQuadCam = null;
    this._bakedEntry = null;
    this._placeholderPano = null;
    this._placeholderDetail = null;
    this._placeholderWave = null;
    this._placeholderMirror = null;
    this._panoramaTexNode = null;
    this._detailTexNode = null;
    this._waveTexNode = null;
    this._mirrorTexNode = null;
    this._surfaceMesh = null;
    this._mountainMesh = null;
    this._builtTier = -1;
    this._mirrorW = 0;
    this._mirrorH = 0;
    this._waveSize = 0;
    this.lakeUniforms.uPanoramaReady.value = 0;
    this.lakeUniforms.uDetailReady.value = 0;
    this.lakeUniforms.uMirrorReady.value = 0;
    super.dispose();
  }
}
