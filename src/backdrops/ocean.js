import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, cameraPosition, clamp, cos, dot, exp, float, fract, length, max, mix,
  negate, normalize, positionLocal, positionView, positionWorld, pow, reflect,
  screenCoordinate, sin, smoothstep, uv, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  ROT, createContext, hash12, keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, createSunDiscMesh, hexToSceneLinear, measureBuilders,
} from './base.js';

// 3D blue-hour ocean built inside the plate's own frame (+X across the
// keyboard, +Y toward the dusk horizon, +Z up out of the water surface).
// Comprises an inverted dusk sky dome matching BACKDROPS.ocean.background, a
// twilight sun disc aligned with the glitter axis (BACKDROPS.ocean.sun), and
// a non-uniformly graded displaced water plane reaching past the fog distance
// with summed directional waves and an analytical normal from the same sum.

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 68;

/** Summed directional swells in plate XY (world XZ = (x, -y)), ordered by importance. */
const WAVES = Object.freeze([
  { dir: [0.16, -0.987], freq: 0.58, speed: 1.15, amp: 0.42, weight: 0.46 },
  { dir: [-0.36, -0.933], freq: 0.40, speed: 0.82, amp: 0.30, weight: 0.30 },
  { dir: [0.58, -0.815], freq: 0.88, speed: 1.48, amp: 0.16, weight: 0.15 },
  { dir: [-0.72, -0.694], freq: 1.25, speed: 1.85, amp: 0.10, weight: 0.09 },
]);

/** Real geometry and vertex-stage wave work per quality tier. */
const OCEAN_TIERS = Object.freeze([
  { segments: 180, waves: 4 },
  { segments: 128, waves: 3 },
  { segments: 80, waves: 2 },
]);

/**
 * Build a non-uniformly graded water grid in plate XY that concentrates
 * resolution beneath the piano keys (~0.67 units/vertex at tier 0) while
 * stretching smoothly out to `±halfExtent` past the fog horizon.
 */
function createWaterGeometry(segments, halfExtent) {
  const geo = new THREE.PlaneGeometry(2, 2, segments, segments);
  const pos = geo.attributes.position;
  const nearX = 60;
  const nearY = 55;
  const farX = Math.max(100, halfExtent - nearX);
  const farY = Math.max(100, halfExtent - nearY);

  for (let i = 0; i < pos.count; i++) {
    const u = pos.getX(i);
    const v = pos.getY(i);
    const au = Math.abs(u);
    const av = Math.abs(v);
    const wx = Math.sign(u) * (au * nearX + au * au * au * farX);
    const wy = Math.sign(v) * (av * nearY + av * av * av * farY);
    pos.setXY(i, wx, wy);
  }
  pos.needsUpdate = true;
  return geo;
}

/** Build the blue-hour horizon sky dome matching BACKDROPS.ocean.background. */
function buildOceanSky(_ctx, u) {
  const bg = BACKDROPS.ocean.background;
  const topLin = hexToSceneLinear(bg.top);
  const midLin = hexToSceneLinear(bg.mid);
  const botLin = hexToSceneLinear(bg.bottom);
  const glowLin = hexToSceneLinear(bg.glow.color);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const s1 = smoothstep(0.0, 0.36, elev);
  const s2 = smoothstep(0.14, 0.88, elev);
  const lo = mix(vec3(...botLin), vec3(...midLin), s1);
  const skyLin = mix(lo, vec3(...topLin), s2).toVar();

  // Rose post-dusk horizon glow centred on the glitter axis (uSunDir).
  const sunDot = max(dot(dir, sunDir), 0.0);
  const duskMist = pow(sunDot, 5.0).mul(0.32).add(pow(sunDot, 22.0).mul(0.28));
  const horizonMask = exp(dir.y.mul(dir.y).mul(-14.0));
  skyLin.addAssign(vec3(...glowLin).mul(duskMist).mul(horizonMask.mul(0.7).add(0.3)).mul(smoothstep(-0.04, 0.12, dir.y)));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  // Anchor the horizon band directly to uFogColor so fogged water meets the sky seamlessly.
  const horizonFog = float(1.0).sub(smoothstep(0.0, 0.16, elev));
  const col = mix(skySrgb, u.uFogColor, horizonFog);
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Build the low twilight sun disc billboard aligned on the glitter axis. */
function buildOceanSun(_ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.ocean.background.glow.color);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const halo = exp(r.mul(r).negate().mul(4.8)).mul(0.45);
  const core = smoothstep(0.26, 0.06, r).mul(0.72);
  const rimFade = smoothstep(1.0, 0.52, r);
  const intensity = halo.add(core);

  const discCol = mix(vec3(...glowLin), mix(u.uSunColor, vec3(1.0, 0.78, 0.68), 0.55).mul(1.8), smoothstep(0.45, 0.0, r));
  const cBase = toSRGB(toneFit(discCol.mul(intensity.add(0.35)), u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  const alpha = clamp(intensity.mul(rimFade), 0.0, 1.0);
  return vec4(cBase.add(dither), alpha);
}

/**
 * Vertex stage: displace water along plate +Z with `waveCount` summed
 * directional swells (driven by uEnergy) and compute the exact analytical
 * world-space normal and normalized crest height from the same sum.
 */
function buildOceanVertex(ctx, u, waveCount, vWaveNormal, vWaveCrest) {
  const pos = positionLocal;
  const t = u.uTime;
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  // Plate +Y maps to world -Z, so depth from the shoreline at world z = 16.8 is (16.8 + pos.y).
  const shoreMask = smoothstep(-0.5, 4.5, pos.y.add(16.8));
  const distFade = float(1.0).sub(smoothstep(95.0, 440.0, length(pos.xy)));
  const ampScale = float(1.0).add(energy.mul(0.85)).mul(shoreMask).mul(distFade);

  const h = float(0.0).toVar();
  const dhdx = float(0.0).toVar();
  const dhdy = float(0.0).toVar();
  const crestAcc = float(0.0).toVar();
  let weightSum = 0;

  const count = Math.max(1, Math.min(WAVES.length, waveCount | 0));
  for (let i = 0; i < count; i++) {
    const w = WAVES[i];
    weightSum += w.weight;
    const d = vec2(w.dir[0], w.dir[1]);
    const phase = dot(pos.xy, d).mul(w.freq).sub(t.mul(w.speed));
    const amp = float(w.amp).mul(ampScale);
    const s = sin(phase);
    const c = cos(phase);

    h.addAssign(s.mul(amp));
    const slope = c.mul(amp).mul(w.freq);
    dhdx.addAssign(slope.mul(w.dir[0]));
    dhdy.addAssign(slope.mul(w.dir[1]));
    crestAcc.addAssign(s.mul(0.5).add(0.5).mul(w.weight));
  }

  // World (X, Y, Z) = (x, PLATE_Y + h(x, y), -y) => dY/dX = dhdx, dY/dZ = -dhdy.
  const normalW = normalize(vec3(dhdx.negate(), 1.0, dhdy));
  const crest = crestAcc.div(Math.max(weightSum, 1e-4));

  if (vWaveNormal) vWaveNormal.assign(normalW);
  if (vWaveCrest) vWaveCrest.assign(crest);

  return vec3(pos.x, pos.y, pos.z.add(h));
}

/**
 * Fragment stage: preserves the shader's deep/shallow palette, lacy foam,
 * shoreline wet sand, Fresnel reflection, dual-lobe sun glitter path, MIDI
 * glitter ripples under sounding keys, and shared display-space fog via finish().
 */
function buildOceanFragment(ctx, u, vWaveNormal = vec3(0, 1, 0), vWaveCrest = float(0.5)) {
  const fogDepth = negate(positionView.z);
  const xz = positionWorld.xz;
  const t = u.uTime;

  const shoreZ = float(16.8).add(ctx.vnoise(vec2(xz.x.mul(0.06), 3.7)).mul(2.8)).add(sin(t.mul(0.45)).mul(0.55));
  const depth = shoreZ.sub(xz.y);

  // Multi-octave rotated fine chop removes vertex-grid regularity and enriches glitter.
  const chop = ctx.fbm(ROT.mul(vec2(xz.x.mul(0.85).sub(t.mul(0.22)), xz.y.mul(0.95).sub(t.mul(0.48)))));
  const slopeFade = float(1.0).sub(smoothstep(65.0, 220.0, fogDepth));

  // MIDI: energy boosts glitter & wave amplitude; uKeyTexture ripples the glitter under sounding keys.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const keyX = keyGlow(xz.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  const keyRipple = sin(xz.y.mul(3.4).sub(t.mul(5.2)))
    .mul(keyV)
    .mul(energy.mul(0.7).add(0.3))
    .mul(0.16)
    .mul(slopeFade);

  const baseN = normalize(vWaveNormal);
  const N = normalize(vec3(
    baseN.x.add(chop.sub(0.5).mul(0.24).mul(slopeFade)).add(keyRipple.mul(0.55)),
    baseN.y,
    baseN.z.add(chop.sub(0.5).mul(0.18).mul(slopeFade)).add(keyRipple),
  ));
  const V = normalize(positionWorld.sub(cameraPosition));

  // Fresnel twilight sky reflection matched to the blue-hour horizon haze.
  const fresnel = float(0.04).add(pow(clamp(float(1.0).sub(max(dot(N, V.negate()), 0.0)), 0.0, 1.0), 4.2).mul(0.96));
  const R = reflect(V, N);
  const horizonGlow = pow(float(1.0).sub(clamp(R.y, 0.0, 1.0)), 2.8);
  const duskAlign = max(dot(normalize(R.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  const skyRefl = mix(vec3(0.04, 0.10, 0.25), vec3(0.16, 0.26, 0.44), horizonGlow)
    .add(vec3(0.36, 0.20, 0.22).mul(horizonGlow).mul(duskAlign.mul(duskAlign)));

  const deep = vec3(0.012, 0.045, 0.12);
  const shallow = vec3(0.03, 0.20, 0.30);
  const waterBody = mix(shallow, deep, smoothstep(0.0, 12.0, depth))
    .mul(vWaveCrest.mul(0.34).add(0.80))
    .add(vec3(0.025, 0.07, 0.10).mul(chop).mul(slopeFade));
  const water = mix(waterBody, skyRefl, fresnel.mul(0.86));

  // Lacy foam crests in shallow water and along the swash.
  const band = smoothstep(0.0, 3.2, depth).mul(float(1.0).sub(smoothstep(5.0, 11.0, depth)));
  const lace = pow(smoothstep(0.42, 0.76, chop), 1.5);
  const foamCrest = smoothstep(0.68, 0.94, vWaveCrest).mul(band).mul(lace);
  const foamSwash = float(1.0).sub(smoothstep(0.0, 1.4, depth)).mul(smoothstep(0.45, 0.72, chop));
  const foam = max(foamCrest, foamSwash).mul(slopeFade.mul(0.55).add(0.45));

  // Dual-lobe twilight glitter path toward the dusk sun disc.
  const reflSun = reflect(u.uSunDir.negate(), N);
  const reflDot = max(dot(reflSun, V.negate()), 0.0);
  const glint = pow(reflDot, 140.0);
  const sheen = pow(reflDot, 18.0);
  const glintCol = mix(u.uSunColor, vec3(1.0, 0.78, 0.68), 0.35);

  const sand = vec3(0.20, 0.20, 0.24).mul(chop.mul(0.24).add(0.88));
  const wetSand = mix(vec3(0.08, 0.10, 0.15), skyRefl, fresnel.mul(0.45));
  const col = mix(wetSand, sand, smoothstep(-1.6, 0.0, depth.add(0.6))).toVar();
  col.assign(mix(col, water, smoothstep(0.0, 0.6, depth)));
  col.assign(mix(col, vec3(0.72, 0.80, 0.90), foam.mul(smoothstep(0.0, 0.3, depth))));
  col.addAssign(glintCol.mul(glint.mul(1.15).add(sheen.mul(0.22))).mul(smoothstep(0.4, 2.2, depth)));

  // MIDI glitter path energy boost and shimmering key-strip highlight.
  col.addAssign(glintCol.mul(glint).mul(energy).mul(0.14));
  col.addAssign(glintCol.mul(sheen.add(glint.mul(0.65))).mul(keyV).mul(energy.mul(0.65).add(0.35)).mul(0.16));

  return ctx.finish(col);
}

/** Construct a water MeshBasicNodeMaterial with `waveCount` summed vertex waves. */
function createWaterMaterial(u, waveCount) {
  const vWaveNormal = varying(vec3(0, 1, 0), 'vWaveNormal');
  const vWaveCrest = varying(float(0.5), 'vWaveCrest');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true,
    depthTest: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => buildOceanVertex(createContext(u, false), u, waveCount, vWaveNormal, vWaveCrest))();
  mat.colorNode = Fn(() => buildOceanFragment(createContext(u, false), u, vWaveNormal, vWaveCrest))();
  return mat;
}

export class OceanWorld extends World {
  static id = 'ocean';
  static label = BACKDROPS.ocean.label;
  static budget = budgetFor('ocean');
  static midiUniforms = Object.freeze(['uEnergy', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._waterMesh = null;
    this._builtTier = -1;
  }

  /** Number of active vertex-stage wave directions for the current tier. */
  get waveCount() {
    const idx = Math.max(0, Math.min(OCEAN_TIERS.length - 1, this._tier | 0));
    return OCEAN_TIERS[idx].waves;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('ocean:sky', SKY_RADIUS, buildOceanSky, this.uniforms));
    frame.add(createSunDiscMesh('ocean:sun', BACKDROPS.ocean.sun, SUN_DISTANCE, SUN_RADIUS, buildOceanSun, this.uniforms));
    this._rebuildWater(this._tier);
  }

  _rebuildWater(tier) {
    const clamped = Math.max(0, Math.min(OCEAN_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._waterMesh) return;

    const frame = this.plateFrame();
    const halfExtent = (frame.userData.plateSize || plateSize(cameraFar())) * 0.5;
    const cfg = OCEAN_TIERS[clamped];
    const nextGeo = createWaterGeometry(cfg.segments, halfExtent);
    const nextMat = createWaterMaterial(this.uniforms, cfg.waves);

    if (this._waterMesh) {
      const oldGeo = this._waterMesh.geometry;
      const oldMat = this._waterMesh.material;
      this._waterMesh.geometry = nextGeo;
      this._waterMesh.material = nextMat;
      oldGeo.dispose();
      oldMat.dispose();
    } else {
      const mesh = new THREE.Mesh(nextGeo, nextMat);
      mesh.name = 'ocean:water';
      mesh.renderOrder = 1;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._waterMesh = mesh;
    }
    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(OCEAN_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) {
      this._rebuildWater(clamped);
    }
  }

  /** Zero-allocation per-frame hook (GPU vertex waves & chop track uTime/uEnergy directly). */
  update(_dt, _ctx) {}

  usage() {
    const waves = this.waveCount;
    return measureBuilders([
      buildOceanSky,
      buildOceanSun,
      (ctx, u) => buildOceanVertex(ctx, u, waves, null, null),
      (ctx, u) => buildOceanFragment(ctx, u),
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    this._waterMesh = null;
    this._builtTier = -1;
    super.dispose();
  }
}
