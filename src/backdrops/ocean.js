import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, cameraPosition, clamp, cos, dot, exp, float, fract, length, max,
  mix, negate, normalize, positionLocal, positionView, positionWorld, pow,
  reflect, screenCoordinate, sin, smoothstep, uv, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  ROT, createContext, hash12, keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, createSunDiscMesh, hexToSceneLinear, measureBuilders, setBloomEmissive,
} from './base.js';

// 3D blue-hour ocean built inside the plate's own frame (+X across the
// keyboard, +Y toward the dusk horizon, +Z up out of the water surface).
// Perspective compression happens in the vertex stage from true view distance
// to the camera: near swells carry large sculpted crests while far water
// flattens smoothly into glassy bands dissolving into BACKDROPS.ocean.fog.

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 68;

/**
 * Incommensurate directional swells in plate XY (world XZ = (x, -y)).
 * Higher-frequency swells attenuate at shorter camera distances (`fadeNear..fadeFar`)
 * so near water shows rich steep crests while distant water compresses into long bands.
 */
const WAVES = Object.freeze([
  { dir: [0.18, -0.984], freq: 0.31, speed: 0.92, amp: 0.68, weight: 0.44, fadeNear: 68, fadeFar: 245 },
  { dir: [-0.41, -0.912], freq: 0.47, speed: 1.18, amp: 0.44, weight: 0.28, fadeNear: 52, fadeFar: 185 },
  { dir: [0.63, -0.777], freq: 0.83, speed: 1.54, amp: 0.22, weight: 0.17, fadeNear: 36, fadeFar: 130 },
  { dir: [-0.74, -0.673], freq: 1.37, speed: 1.96, amp: 0.12, weight: 0.11, fadeNear: 24, fadeFar: 88 },
]);

/** Real geometry and vertex-stage wave work per quality tier. */
const OCEAN_TIERS = Object.freeze([
  { segments: 180, waves: 4 },
  { segments: 128, waves: 3 },
  { segments: 80, waves: 2 },
]);

/**
 * Build a non-uniformly graded water grid in plate XY that packs vertices
 * tightly beneath and in front of the piano while reaching `±halfExtent`
 * well past the fog horizon so no plane boundary ever appears.
 */
function createWaterGeometry(segments, halfExtent) {
  const geo = new THREE.PlaneGeometry(2, 2, segments, segments);
  const pos = geo.attributes.position;
  const nearX = 56;
  const nearY = 52;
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

/** Build the blue-hour horizon sky dome with a wide graded haze band into uFogColor. */
function buildOceanSky(_ctx, u) {
  const bg = BACKDROPS.ocean.background;
  const topLin = hexToSceneLinear(bg.top);
  const midLin = hexToSceneLinear(bg.mid);
  const botLin = hexToSceneLinear(bg.bottom);
  const glowLin = hexToSceneLinear(bg.glow.color);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const s1 = smoothstep(0.0, 0.30, elev);
  const s2 = smoothstep(0.10, 0.72, elev);
  const lo = mix(vec3(...botLin), vec3(...midLin), s1);
  const skyLin = mix(lo, vec3(...topLin), s2).toVar();

  // Soft rose post-dusk horizon mist centred on the glitter axis (uSunDir).
  const sunDot = max(dot(dir, sunDir), 0.0);
  const duskMist = pow(sunDot, 4.5).mul(0.28).add(pow(sunDot, 18.0).mul(0.24));
  const horizonMask = exp(dir.y.mul(dir.y).mul(-12.0));
  skyLin.addAssign(vec3(...glowLin).mul(duskMist).mul(horizonMask.mul(0.75).add(0.25)).mul(smoothstep(-0.08, 0.14, dir.y)));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  // Wide smooth haze band spanning the horizon so fogged water dissolves into sky with no seam.
  const horizonFog = exp(elev.mul(elev).negate().mul(22.0)).mul(0.92).add(float(1.0).sub(smoothstep(0.0, 0.24, elev)).mul(0.08));
  const col = mix(skySrgb, u.uFogColor, clamp(horizonFog, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Build the low twilight sun disc billboard aligned on the glitter axis. */
function buildOceanSun(_ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.ocean.background.glow.color);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const halo = exp(r.mul(r).negate().mul(4.5)).mul(0.45);
  const core = smoothstep(0.25, 0.06, r).mul(0.70);
  const rimFade = smoothstep(1.0, 0.50, r);
  const intensity = halo.add(core);

  const discCol = mix(vec3(...glowLin), mix(u.uSunColor, vec3(1.0, 0.78, 0.68), 0.55).mul(1.75), smoothstep(0.45, 0.0, r));
  const cBase = toSRGB(toneFit(discCol.mul(intensity.add(0.35)), u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  const alpha = clamp(intensity.mul(rimFade), 0.0, 1.0);
  return vec4(cBase.add(dither), alpha);
}

/**
 * Vertex stage: displace water along plate +Z using `waveCount` summed
 * incommensurate directional swells whose amplitude and slope scale directly
 * with view depth (`camDist`) so near water has large crests and far water
 * flattens into horizon bands. Analytical normal is derived from the same sum.
 */
function buildOceanVertex(ctx, u, waveCount, vWaveNormal, vWaveCrest, vViewDepth) {
  const pos = positionLocal;
  const t = u.uTime;
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  // True world-space distance from the active camera to this undisturbed water vertex.
  const worldBase = vec3(pos.x, float(PLATE_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));

  // Smooth perspective compression: amplify near swells, flatten distant ones into bands.
  const nearLift = mix(float(1.65), float(0.42), smoothstep(18.0, 110.0, camDist));
  const farFlat = float(1.0).sub(smoothstep(100.0, 260.0, camDist));
  const energyScale = float(1.0).add(energy.mul(0.85));

  // Curved organic shoreline well behind the piano so side/front views stay over open ocean.
  const shoreCurve = sin(pos.x.mul(0.032)).mul(3.2).add(cos(pos.x.mul(0.071).add(1.1)).mul(1.8));
  const approxDepth = pos.y.add(25.5).add(shoreCurve);
  const shoreMask = smoothstep(-0.5, 5.5, approxDepth);

  // Non-periodic low-frequency phase warp breaks parallel stripe repetition across swells.
  const wA = pos.x.mul(0.053).add(pos.y.mul(0.031)).add(t.mul(0.09));
  const wB = pos.x.mul(0.037).sub(pos.y.mul(0.061)).sub(t.mul(0.07));
  const phaseWarp = sin(wA).mul(1.35).add(cos(wB).mul(1.05));
  const warpDx = cos(wA).mul(1.35 * 0.053).sub(sin(wB).mul(1.05 * 0.037));
  const warpDy = cos(wA).mul(1.35 * 0.031).add(sin(wB).mul(1.05 * 0.061));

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
    const bandAtten = float(1.0).sub(smoothstep(w.fadeNear, w.fadeFar, camDist));
    const warpSign = i % 2 === 0 ? 1.0 : -0.65;
    const phase = dot(pos.xy, d).mul(w.freq).sub(t.mul(w.speed)).add(phaseWarp.mul(warpSign));
    const amp = float(w.amp).mul(nearLift).mul(farFlat).mul(bandAtten).mul(shoreMask).mul(energyScale);

    // Slightly sharpened trochoid-like crests (`sin + 0.18*sin(2p)`) give sculpted near relief.
    const s = sin(phase);
    const c = cos(phase);
    const s2 = sin(phase.mul(2.0));
    const c2 = cos(phase.mul(2.0));
    const sharp = float(0.18).mul(bandAtten);

    h.addAssign(s.add(s2.mul(sharp)).mul(amp));
    const dPhiDx = float(w.freq * w.dir[0]).add(warpDx.mul(warpSign));
    const dPhiDy = float(w.freq * w.dir[1]).add(warpDy.mul(warpSign));
    const slope = c.add(c2.mul(sharp).mul(2.0)).mul(amp);
    dhdx.addAssign(slope.mul(dPhiDx));
    dhdy.addAssign(slope.mul(dPhiDy));
    crestAcc.addAssign(s.mul(0.5).add(0.5).mul(bandAtten.mul(0.65).add(0.35)).mul(w.weight));
  }

  // World (X, Y, Z) = (x, PLATE_Y + h(x, y), -y) => dY/dX = dhdx, dY/dZ = -dhdy.
  const normalW = normalize(vec3(dhdx.negate(), 1.0, dhdy));
  const crest = crestAcc.div(Math.max(weightSum, 1e-4));

  if (vWaveNormal) vWaveNormal.assign(normalW);
  if (vWaveCrest) vWaveCrest.assign(crest);
  if (vViewDepth) vViewDepth.assign(camDist);

  return vec3(pos.x, pos.y, pos.z.add(h));
}

/**
 * Fragment stage: perspective-compressed micro-chop, irregular breaking foam,
 * grazing Fresnel matched to BACKDROPS.ocean.fog, single sun glitter path along
 * uSunDir, MIDI glitter ripples under sounding keys, and graded horizon haze.
 */
function buildOceanFragment(ctx, u, vWaveNormal = vec3(0, 1, 0), vWaveCrest = float(0.5), vViewDepth = float(50.0)) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vViewDepth, fogDepth);
  const xz = positionWorld.xz;
  const t = u.uTime;
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.ocean.fog));

  // Curved organic shoreline (pushed back so side/front views read as open 3D ocean).
  const shoreCurve = sin(xz.x.mul(0.032)).mul(3.2).add(cos(xz.x.mul(0.071).add(1.1)).mul(1.8));
  const shoreNoise = ctx.vnoise(vec2(xz.x.mul(0.045), xz.y.mul(0.035).add(3.7)));
  const shoreZ = float(25.5).add(shoreCurve).add(shoreNoise.mul(3.4)).add(sin(t.mul(0.42)).mul(0.55));
  const depth = shoreZ.sub(xz.y);

  // Perspective-scaled normal detail: crisp near camera, flattened into smooth bands afar.
  const nearDetail = float(1.0).sub(smoothstep(24.0, 135.0, viewDist));
  const farBandFade = float(1.0).sub(smoothstep(55.0, 210.0, viewDist));
  const chopWarp = vec2(sin(xz.y.mul(0.08).add(t.mul(0.15))).mul(0.45), cos(xz.x.mul(0.07)).mul(0.45));
  const chop = ctx.fbm(ROT.mul(vec2(xz.x.mul(0.72).sub(t.mul(0.20)), xz.y.mul(0.84).sub(t.mul(0.44))).add(chopWarp)));

  // MIDI: energy drives wave amplitude + glitter; uKeyTexture ripples glitter under sounding keys.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const keyX = keyGlow(xz.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  const keyRipple = sin(xz.y.mul(3.4).sub(t.mul(5.2)))
    .mul(keyV)
    .mul(energy.mul(0.7).add(0.3))
    .mul(0.16)
    .mul(farBandFade);

  // Soften vertex normal smoothly toward world up as view depth approaches the horizon.
  const vN = normalize(vWaveNormal);
  const flatN = normalize(mix(vec3(0.0, 1.0, 0.0), vN, farBandFade.mul(0.85).add(0.15)));
  const N = normalize(vec3(
    flatN.x.add(chop.sub(0.5).mul(0.26).mul(nearDetail)).add(keyRipple.mul(0.55)),
    flatN.y,
    flatN.z.add(chop.sub(0.5).mul(0.20).mul(nearDetail)).add(keyRipple),
  ));
  const V = normalize(positionWorld.sub(cameraPosition));

  // Fresnel sky reflection matched to the blue-hour dusk sky & horizon fog colour.
  const ndotv = clamp(dot(N, V.negate()), 0.0, 1.0);
  const fresnel = float(0.04).add(pow(float(1.0).sub(ndotv), 4.0).mul(0.96));
  const R = reflect(V, N);
  const horizonGlow = pow(float(1.0).sub(clamp(R.y, 0.0, 1.0)), 2.6);
  const duskAlign = max(dot(normalize(R.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  const skyRefl = mix(vec3(0.035, 0.09, 0.22), fogLin.mul(0.95), horizonGlow)
    .add(vec3(0.30, 0.17, 0.20).mul(horizonGlow).mul(duskAlign.mul(duskAlign)));

  const deep = vec3(0.012, 0.045, 0.12);
  const shallow = vec3(0.028, 0.17, 0.26);
  // Keep coastal beach/swash strictly for overhead views so front/side read as open deep ocean.
  const overheadFactor = smoothstep(0.50, 0.86, abs(V.y));
  const openDepth = mix(float(30.0), depth, overheadFactor);
  const waterBody = mix(shallow, deep, smoothstep(0.0, 14.0, openDepth))
    .mul(vWaveCrest.mul(0.38).mul(farBandFade).add(0.78))
    .add(vec3(0.022, 0.065, 0.095).mul(chop).mul(nearDetail));
  const water = mix(waterBody, skyRefl, fresnel.mul(0.88));

  // Irregular non-repeating foam: modulated by low-frequency break noise so streaks never repeat evenly.
  const breakMask = smoothstep(0.36, 0.74, shoreNoise.mul(0.65).add(chop.mul(0.35)));
  const crestFoam = smoothstep(0.74, 0.96, vWaveCrest).mul(pow(smoothstep(0.46, 0.78, chop), 1.7)).mul(breakMask).mul(nearDetail).mul(0.55);
  const swashFoam = float(1.0).sub(smoothstep(0.0, 1.6, openDepth)).mul(smoothstep(0.46, 0.74, chop)).mul(overheadFactor);
  const foam = max(crestFoam, swashFoam);

  // Single dual-lobe twilight glitter path aligned with uSunDir.
  const reflSun = reflect(u.uSunDir.negate(), N);
  const reflDot = max(dot(reflSun, V.negate()), 0.0);
  const glint = pow(reflDot, 130.0);
  const sheen = pow(reflDot, 18.0);
  const glintCol = mix(u.uSunColor, vec3(1.0, 0.78, 0.68), 0.35);

  const wetSand = mix(vec3(0.05, 0.07, 0.12), skyRefl, fresnel.mul(0.55));
  const col = mix(wetSand, water, smoothstep(-0.8, 0.8, openDepth)).toVar();
  col.assign(mix(col, vec3(0.70, 0.78, 0.88), foam.mul(smoothstep(0.0, 0.4, openDepth))));

  // Attenuate distant glitter smoothly into horizon haze so it never creates a hard bright edge.
  const horizonHaze = clamp(smoothstep(75.0, 290.0, viewDist).add(pow(float(1.0).sub(clamp(abs(V.y), 0.0, 1.0)), 6.0).mul(0.55)), 0.0, 1.0);
  const glintMask = smoothstep(0.4, 2.2, openDepth).mul(float(1.0).sub(horizonHaze.mul(0.65)));
  col.addAssign(glintCol.mul(glint.mul(1.15).add(sheen.mul(0.22))).mul(glintMask));

  // MIDI glitter energy boost & sounding-key ripple highlight.
  col.addAssign(glintCol.mul(glint).mul(energy).mul(0.14).mul(glintMask));
  col.addAssign(glintCol.mul(sheen.add(glint.mul(0.65))).mul(keyV).mul(energy.mul(0.65).add(0.35)).mul(0.16).mul(glintMask));

  // Pre-blend graded atmospheric haze toward BACKDROPS.ocean.fog before finish() so water meets sky seamlessly.
  col.assign(mix(col, fogLin, horizonHaze.mul(0.82)));
  return ctx.finish(col);
}

/** Construct a water MeshBasicNodeMaterial with `waveCount` summed vertex waves. */
function createWaterMaterial(u, waveCount) {
  const vWaveNormal = varying(vec3(0, 1, 0), 'vWaveNormal');
  const vWaveCrest = varying(float(0.5), 'vWaveCrest');
  const vViewDepth = varying(float(50.0), 'vViewDepth');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildOceanVertex(createContext(u, false), u, waveCount, vWaveNormal, vWaveCrest, vViewDepth))();
  mat.colorNode = Fn(() => buildOceanFragment(createContext(u, false), u, vWaveNormal, vWaveCrest, vViewDepth))();
  // Selective MRT emissive: emits ONLY crisp sun-glitter highlights along uSunDir when bloom is enabled.
  setBloomEmissive(mat, Fn(() => {
    const V = normalize(cameraPosition.sub(positionWorld));
    const reflDot = max(dot(reflect(u.uSunDir.negate(), normalize(vWaveNormal)), V.negate()), 0.0);
    const glint = pow(reflDot, 90.0).mul(1.85).mul(float(1.0).sub(smoothstep(90.0, 260.0, vViewDepth)));
    const glintCol = mix(u.uSunColor, vec3(1.0, 0.80, 0.70), 0.35);
    return vec4(glintCol.mul(glint), 1.0);
  })());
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
    if (this._built && !this._disposed) this._rebuildWater(clamped);
  }

  /** Zero-allocation per-frame hook (GPU vertex waves & chop track uTime/uEnergy directly). */
  update(_dt, _ctx) {}

  usage() {
    const waves = this.waveCount;
    return measureBuilders([
      buildOceanSky,
      buildOceanSun,
      (ctx, u) => buildOceanVertex(ctx, u, waves, null, null, null),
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
