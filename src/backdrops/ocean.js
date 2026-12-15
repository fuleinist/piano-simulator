import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, cameraPosition, clamp, cos, dot, exp, float, fract, length, max,
  mix, negate, normalize, positionLocal, positionView, positionWorld, pow,
  reflect, screenCoordinate, sin, smoothstep, uv, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  ROT, aerialPerspective, atmosphereScattering, createContext, hash12,
  keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, createSunDiscMesh, hexToSceneLinear, measureBuilders, setBloomEmissive,
} from './base.js';

// 3D blue-hour ocean built inside the plate's own frame (+X across the
// keyboard, +Y toward the dusk horizon, +Z up out of the water surface).
// Uses 6 disjoint spectral Gerstner orbital wave cascades (horizontal + vertical
// rolling motion) modulated by traveling ocean swell sets, analytical Jacobian
// crest-folding foam with trailing Langmuir windrows, surging coastal swash
// with draining wet sand, Beer-Lambert depth absorption, Schlick Fresnel sky
// coupling, Rayleigh/Mie horizon haze, and uKeyTexture bioluminescent wakes.

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 68;

/**
 * Six disjoint spectral frequency cascades in plate XY (world XZ = (x, -y)).
 * Each cascade covers an independent wavelength band with orbital Gerstner
 * horizontal heave (`orbital`) and camera-distance attenuation (`fadeNear..fadeFar`).
 */
const WAVES = Object.freeze([
  { dir: [0.18, -0.984], freq: 0.24, speed: 1.08, amp: 0.78, steep: 0.36, orbital: 0.48, weight: 0.34, fadeNear: 78, fadeFar: 255 },
  { dir: [-0.41, -0.912], freq: 0.43, speed: 1.38, amp: 0.50, steep: 0.32, orbital: 0.42, weight: 0.24, fadeNear: 60, fadeFar: 195 },
  { dir: [0.63, -0.777], freq: 0.76, speed: 1.76, amp: 0.26, steep: 0.28, orbital: 0.34, weight: 0.16, fadeNear: 42, fadeFar: 140 },
  { dir: [-0.74, -0.673], freq: 1.29, speed: 2.18, amp: 0.14, steep: 0.22, orbital: 0.26, weight: 0.11, fadeNear: 28, fadeFar: 96 },
  { dir: [0.89, -0.456], freq: 2.05, speed: 2.66, amp: 0.08, steep: 0.18, orbital: 0.18, weight: 0.08, fadeNear: 18, fadeFar: 68 },
  { dir: [-0.28, -0.960], freq: 3.18, speed: 3.14, amp: 0.045, steep: 0.14, orbital: 0.12, weight: 0.07, fadeNear: 12, fadeFar: 48 },
]);

/** Real geometry and vertex-stage spectral cascade work per quality tier. */
const OCEAN_TIERS = Object.freeze([
  { segments: 180, waves: 6 },
  { segments: 128, waves: 4 },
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

/** Build the blue-hour horizon sky dome with Rayleigh/Mie dusk scattering into uFogColor. */
function buildOceanSky(_ctx, u) {
  const bg = BACKDROPS.ocean.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const skyLin = atmosphereScattering(dir, sunDir, botLin, midLin, topLin, glowLin, 0.64).toVar();

  // Soft rose post-dusk horizon mist centred on the glitter axis (uSunDir).
  const sunDot = max(dot(dir, sunDir), 0.0);
  const horizonMask = exp(dir.y.mul(dir.y).mul(-12.0));
  skyLin.addAssign(glowLin.mul(pow(sunDot, 4.5).mul(0.22)).mul(horizonMask).mul(smoothstep(-0.08, 0.14, dir.y)));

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
 * Vertex stage: true 3D Gerstner orbital wave displacement (horizontal rolling
 * + vertical heave) across `waveCount` disjoint spectral cascades modulated by
 * traveling swell sets (`groupEnv`). Analytical normal and Jacobian crest
 * folding are derived directly from the spectral sum.
 */
function buildOceanVertex(ctx, u, waveCount, vWaveNormal, vWaveCrest, vViewDepth) {
  const pos = positionLocal;
  const t = u.uTime;
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  // True world-space distance from the active camera to this undisturbed water vertex.
  const worldBase = vec3(pos.x, float(PLATE_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));

  // Smooth perspective compression: amplify near swells, flatten distant ones into bands.
  const nearLift = mix(float(1.68), float(0.42), smoothstep(18.0, 110.0, camDist));
  const farFlat = float(1.0).sub(smoothstep(100.0, 260.0, camDist));
  const energyScale = float(1.0).add(energy.mul(0.85));

  // Traveling ocean swell sets (wave-group packets) so wave amplitude rises & subsides organically.
  const groupEnv = sin(dot(pos.xy, vec2(0.18, -0.984)).mul(0.042).sub(t.mul(0.42))).mul(0.28).add(0.86);

  // Curved organic shoreline well behind the piano so side/front views stay over open ocean.
  const shoreCurve = sin(pos.x.mul(0.032)).mul(3.2).add(cos(pos.x.mul(0.071).add(1.1)).mul(1.8));
  const approxDepth = pos.y.add(25.5).add(shoreCurve);
  const shoreMask = smoothstep(-0.5, 5.5, approxDepth);

  // Subtle low-frequency dispersion warp breaks residual periodicity across cascades.
  const wA = pos.x.mul(0.053).add(pos.y.mul(0.031)).add(t.mul(0.14));
  const wB = pos.x.mul(0.037).sub(pos.y.mul(0.061)).sub(t.mul(0.11));
  const phaseWarp = sin(wA).mul(1.15).add(cos(wB).mul(0.92));
  const warpDx = cos(wA).mul(1.15 * 0.053).sub(sin(wB).mul(0.92 * 0.037));
  const warpDy = cos(wA).mul(1.15 * 0.031).add(sin(wB).mul(0.92 * 0.061));

  const dxOrb = float(0.0).toVar();
  const dyOrb = float(0.0).toVar();
  const h = float(0.0).toVar();
  const dhdx = float(0.0).toVar();
  const dhdy = float(0.0).toVar();
  const crestAcc = float(0.0).toVar();
  const foldAcc = float(0.0).toVar();
  let weightSum = 0;

  const count = Math.max(1, Math.min(WAVES.length, waveCount | 0));
  for (let i = 0; i < count; i++) {
    const w = WAVES[i];
    weightSum += w.weight;
    const d = vec2(w.dir[0], w.dir[1]);
    const bandAtten = float(1.0).sub(smoothstep(w.fadeNear, w.fadeFar, camDist));
    const warpSign = i % 2 === 0 ? 1.0 : -0.65;
    const phase = dot(pos.xy, d).mul(w.freq).sub(t.mul(w.speed)).add(phaseWarp.mul(warpSign));
    const amp = float(w.amp).mul(nearLift).mul(farFlat).mul(bandAtten).mul(shoreMask).mul(energyScale).mul(groupEnv);

    // Gerstner orbital rolling: horizontal pinch toward crests + vertical trochoidal lift.
    const s = sin(phase);
    const c = cos(phase);
    const s2 = sin(phase.mul(2.0));
    const c2 = cos(phase.mul(2.0));
    const sharp = float(0.20).mul(bandAtten);
    const horiz = c.negate().mul(amp).mul(w.orbital).mul(bandAtten);

    dxOrb.addAssign(horiz.mul(w.dir[0]));
    dyOrb.addAssign(horiz.mul(w.dir[1]));
    h.addAssign(s.add(s2.mul(sharp)).mul(amp));

    const dPhiDx = float(w.freq * w.dir[0]).add(warpDx.mul(warpSign));
    const dPhiDy = float(w.freq * w.dir[1]).add(warpDy.mul(warpSign));
    const slope = c.add(c2.mul(sharp).mul(2.0)).mul(amp);
    dhdx.addAssign(slope.mul(dPhiDx));
    dhdy.addAssign(slope.mul(dPhiDy));

    // Analytical Jacobian compression peaks where horizontal orbital motion converges on crests.
    const jacFold = max(s.mul(w.steep).mul(bandAtten).mul(energyScale).mul(groupEnv), 0.0);
    foldAcc.addAssign(jacFold.mul(w.weight));
    crestAcc.addAssign(s.mul(0.5).add(0.5).mul(bandAtten.mul(0.65).add(0.35)).mul(w.weight));
  }

  // World (X, Y, Z) = (x, PLATE_Y + h(x, y), -y) => dY/dX = dhdx, dY/dZ = -dhdy.
  const normalW = normalize(vec3(dhdx.negate(), 1.0, dhdy));
  const crest = clamp(crestAcc.div(Math.max(weightSum, 1e-4)).add(foldAcc.mul(1.15)), 0.0, 1.0);

  if (vWaveNormal) vWaveNormal.assign(normalW);
  if (vWaveCrest) vWaveCrest.assign(crest);
  if (vViewDepth) vViewDepth.assign(camDist);

  return vec3(pos.x.add(dxOrb), pos.y.add(dyOrb), pos.z.add(h));
}

/**
 * Fragment stage: Beer-Lambert depth absorption, dynamic surging shoreline swash,
 * Jacobian breaking-crest foam with trailing wind-aligned Langmuir streaks,
 * Schlick Fresnel sky coupling, twilight glitter path along uSunDir, subtle
 * uKeyTexture bioluminescent wakes, and Rayleigh/Mie aerial horizon haze.
 */
function buildOceanFragment(ctx, u, vWaveNormal = vec3(0, 1, 0), vWaveCrest = float(0.5), vViewDepth = float(50.0)) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vViewDepth, fogDepth);
  const xz = positionWorld.xz;
  const t = u.uTime;
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.ocean.fog));

  // Dynamic surging coastal swash + receding wet-sand waterline.
  const shoreCurve = sin(xz.x.mul(0.032)).mul(3.2).add(cos(xz.x.mul(0.071).add(1.1)).mul(1.8));
  const shoreNoise = ctx.vnoise(vec2(xz.x.mul(0.045), xz.y.mul(0.035).add(3.7).sub(t.mul(0.18))));
  const swashSurge = sin(t.mul(0.72).add(xz.x.mul(0.025))).mul(1.35).add(sin(t.mul(1.24).sub(xz.x.mul(0.04))).mul(0.55));
  const shoreZ = float(25.5).add(shoreCurve).add(shoreNoise.mul(3.4)).add(swashSurge);
  const depth = shoreZ.sub(xz.y);

  // Perspective-scaled normal detail advecting briskly with the swell current.
  const nearDetail = float(1.0).sub(smoothstep(24.0, 135.0, viewDist));
  const farBandFade = float(1.0).sub(smoothstep(55.0, 210.0, viewDist));
  const chopWarp = vec2(sin(xz.y.mul(0.08).sub(t.mul(0.38))).mul(0.52), cos(xz.x.mul(0.07).add(t.mul(0.24))).mul(0.48));
  const chop = ctx.fbm(ROT.mul(vec2(xz.x.mul(0.72).sub(t.mul(0.42)), xz.y.mul(0.84).sub(t.mul(0.86))).add(chopWarp)));

  // MIDI: energy drives wave amplitude + glitter; uKeyTexture ripples glitter & wakes under sounding keys.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const keyX = keyGlow(xz.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  const keyRipple = sin(xz.y.mul(3.4).sub(t.mul(5.8)))
    .mul(keyV)
    .mul(energy.mul(0.7).add(0.3))
    .mul(0.16)
    .mul(farBandFade);

  // Soften vertex normal smoothly toward world up as view depth approaches the horizon.
  const vN = normalize(vWaveNormal);
  const flatN = normalize(mix(vec3(0.0, 1.0, 0.0), vN, farBandFade.mul(0.85).add(0.15)));
  const N = normalize(vec3(
    flatN.x.add(chop.sub(0.5).mul(0.28).mul(nearDetail)).add(keyRipple.mul(0.55)),
    flatN.y,
    flatN.z.add(chop.sub(0.5).mul(0.22).mul(nearDetail)).add(keyRipple),
  ));
  const V = normalize(positionWorld.sub(cameraPosition));

  // Schlick Fresnel (F0 = 0.02 for water) coupled to blue-hour dusk sky radiance.
  const ndotv = clamp(dot(N, V.negate()), 0.0, 1.0);
  const fresnel = float(0.02).add(pow(float(1.0).sub(ndotv), 5.0).mul(0.98));
  const R = reflect(V, N);
  const horizonGlow = pow(float(1.0).sub(clamp(R.y, 0.0, 1.0)), 2.6);
  const duskAlign = max(dot(normalize(R.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  const skyRefl = mix(vec3(0.035, 0.09, 0.22), fogLin.mul(0.95), horizonGlow)
    .add(vec3(0.30, 0.17, 0.20).mul(horizonGlow).mul(duskAlign.mul(duskAlign)));

  // Beer-Lambert exponential depth absorption (red attenuates fastest, blue deepest).
  const deep = vec3(0.010, 0.042, 0.118);
  const shallow = vec3(0.032, 0.195, 0.285);
  const overheadFactor = smoothstep(0.50, 0.86, abs(V.y));
  const openDepth = max(mix(float(30.0), depth, overheadFactor), 0.0);
  const absorb = exp(openDepth.negate().mul(vec3(0.36, 0.12, 0.055)));
  const waterBody = mix(deep, shallow, clamp(absorb, 0.0, 1.0))
    .mul(vWaveCrest.mul(0.38).mul(farBandFade).add(0.78))
    .add(vec3(0.022, 0.065, 0.095).mul(chop).mul(nearDetail));
  const water = mix(waterBody, skyRefl, fresnel.mul(0.90)).toVar();

  // Subtle bioluminescent subsurface wake beneath sounding keys (luminescent-water inspiration).
  const wakeBand = exp(xz.y.add(6.0).div(22.0).mul(xz.y.add(6.0).div(22.0)).negate());
  const bioPulse = smoothstep(0.45, 0.90, vWaveCrest.mul(0.65).add(chop.mul(0.35)));
  water.addAssign(vec3(0.04, 0.24, 0.34).mul(keyV).mul(wakeBand).mul(bioPulse).mul(energy.mul(0.65).add(0.35)).mul(0.28));

  // Jacobian breaking-crest foam + wind-aligned trailing Langmuir foam streaks + surging swash.
  const breakMask = smoothstep(0.34, 0.72, shoreNoise.mul(0.60).add(chop.mul(0.40)));
  const crestFoam = smoothstep(0.68, 0.93, vWaveCrest).mul(pow(smoothstep(0.42, 0.76, chop), 1.6)).mul(breakMask).mul(nearDetail).mul(0.66);
  const langmuir = smoothstep(0.58, 0.90, sin(xz.x.mul(0.65).add(chop.mul(3.2)).sub(t.mul(0.35)))).mul(smoothstep(0.55, 0.85, chop)).mul(nearDetail).mul(0.18);
  const swashFoam = float(1.0).sub(smoothstep(0.0, 1.8, openDepth)).mul(smoothstep(0.42, 0.72, chop)).mul(overheadFactor);
  const foam = clamp(max(crestFoam.add(langmuir), swashFoam), 0.0, 1.0);

  // Single dual-lobe twilight glitter path aligned with uSunDir.
  const reflSun = reflect(u.uSunDir.negate(), N);
  const reflDot = max(dot(reflSun, V.negate()), 0.0);
  const glint = pow(reflDot, 130.0);
  const sheen = pow(reflDot, 18.0);
  const glintCol = mix(u.uSunColor, vec3(1.0, 0.78, 0.68), 0.35);

  const wetSand = mix(vec3(0.05, 0.07, 0.12), skyRefl, fresnel.mul(0.62));
  const col = mix(wetSand, water, smoothstep(-0.8, 0.8, openDepth)).toVar();
  col.assign(mix(col, vec3(0.72, 0.80, 0.90), foam.mul(smoothstep(0.0, 0.4, openDepth))));

  // Attenuate distant glitter smoothly into horizon haze so it never creates a hard bright edge.
  const horizonHaze = clamp(smoothstep(75.0, 290.0, viewDist).add(pow(float(1.0).sub(clamp(abs(V.y), 0.0, 1.0)), 6.0).mul(0.55)), 0.0, 1.0);
  const glintMask = smoothstep(0.4, 2.2, openDepth).mul(float(1.0).sub(horizonHaze.mul(0.65)));
  col.addAssign(glintCol.mul(glint.mul(1.15).add(sheen.mul(0.22))).mul(glintMask));

  // MIDI glitter energy boost & sounding-key ripple highlight.
  col.addAssign(glintCol.mul(glint).mul(energy).mul(0.14).mul(glintMask));
  col.addAssign(glintCol.mul(sheen.add(glint.mul(0.65))).mul(keyV).mul(energy.mul(0.65).add(0.35)).mul(0.16).mul(glintMask));

  // Rayleigh/Mie aerial perspective haze toward BACKDROPS.ocean.fog.
  const sunAlign = max(dot(normalize(V.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  col.assign(aerialPerspective(col, fogLin, viewDist, V.y, 75.0, 290.0, sunAlign, vec3(0.34, 0.20, 0.24), 0.84));
  return ctx.finish(col);
}

/** Construct a water MeshBasicNodeMaterial with `waveCount` summed spectral cascades. */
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

  /** Number of active vertex-stage spectral wave cascades for the current tier. */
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
