import * as THREE from 'three';
import {
  DataTexture, LinearFilter, MeshBasicNodeMaterial, NoColorSpace,
  RepeatWrapping, RGBAFormat, UnsignedByteType,
} from 'three/webgpu';
import {
  Fn, abs, atan, cameraPosition, clamp, cos, dot, exp, float, fract, fwidth,
  length, max, mix, negate, normalize, positionLocal, positionView,
  positionWorld, pow, reflect, screenCoordinate, sin, smoothstep, texture,
  uniform, uv, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  ROT, aerialPerspective, atmosphereScattering, createContext, fromSRGB,
  hash12, invToneFit, keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, createSunDiscMesh, hexToSceneLinear,
  measureBuilders, setBloomEmissive,
} from './base.js';
import { createCloudRenderer as defaultCreateCloudRenderer } from '../cloudlab/index.mjs';
import { cloudLabSimParams, stepCloudLabMotion } from '../cloudlabpolicy.js';
import {
  OCEAN_CLOUD_DEFAULTS,
  OCEAN_SPECTRUM,
  oceanCloudTierConfig,
  stepOceanFoamField,
  stepOceanMotion,
} from '../oceanpolicy.js';

// 3D blue-hour ocean built inside the plate's own frame (+X across the
// keyboard, +Y toward the dusk horizon, +Z up out of the water surface).
// Upgraded with:
//   - 10-band JONSWAP-inspired directional spectral Gerstner cascades (10/6/3
//     by tier) driven by monotonic C¹ sea-state & swell phase integration.
//   - Persistent advected 2D foam trail texture (zero-alloc semi-Lagrangian
//     advection + decay) blended with instantaneous Jacobian crest folding and
//     wind-aligned Langmuir streaks.
//   - Backlit wave-crest subsurface scattering (emerald/cyan transmission).
//   - GGX microfacet BRDF with Toksvig slope-variance anti-aliasing for silky,
//     alias-free dusk glitter across all 5 camera presets.
//   - Shared Cloud Lab volumetric dusk sky coupled into both sky dome and
//     Schlick Fresnel water reflections (with seamless analytic fallback).

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 54;
const FOAM_GRID_SIZE = 48;

/** Real geometry and vertex-stage spectral cascade work per quality tier. */
const OCEAN_TIERS = Object.freeze([
  { segments: 180, waves: 10 },
  { segments: 128, waves: 6 },
  { segments: 80, waves: 3 },
]);

function createCloudPlaceholderTexture() {
  const tex = new DataTexture(new Uint8Array([92, 117, 154, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  tex.colorSpace = NoColorSpace;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Build a non-uniformly graded water grid in plate XY that packs vertices
 * tightly beneath and in front of the piano while reaching `±halfExtent`
 * well past the fog horizon so no plane boundary ever appears.
 */
function createWaterGeometry(segments, halfExtent) {
  const geo = new THREE.PlaneGeometry(2, 2, segments, segments);
  const pos = geo.attributes.position;
  const nearX = 56;
  const nearY = 96;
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

/** Shared blue-hour sky radiance with optional Cloud Lab volumetric dusk blend. */
function evalOceanSkyLinear(dir, u, cloudTexNode = null, uCloudReady = null) {
  const bg = BACKDROPS.ocean.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const skyLin = atmosphereScattering(dir, sunDir, botLin, midLin, topLin, glowLin, 0.64).toVar();

  const sunDot = max(dot(dir, sunDir), 0.0);
  const horizonMask = exp(dir.y.mul(dir.y).mul(-12.0));
  skyLin.addAssign(glowLin.mul(pow(sunDot, 4.5).mul(0.22)).mul(horizonMask).mul(smoothstep(-0.08, 0.14, dir.y)));

  if (cloudTexNode && uCloudReady) {
    const az = atan(dir.x, dir.z.negate());
    const domeU = clamp(az.div(Math.PI).mul(0.5).add(0.5), 0.002, 0.998);
    const domeV = clamp(pow(elev, 0.72).mul(0.90).add(0.05), 0.002, 0.998);
    const volSrgb = texture(cloudTexNode, vec2(domeU, domeV)).rgb;
    const volLin = invToneFit(fromSRGB(volSrgb), u.uExposure);
    const volMask = clamp(uCloudReady, 0.0, 1.0).mul(smoothstep(0.015, 0.12, elev));
    skyLin.assign(mix(skyLin, volLin, volMask.mul(0.68)));
  }

  return skyLin;
}

/** Build the blue-hour horizon sky dome with Rayleigh/Mie dusk scattering into uFogColor. */
function buildOceanSky(_ctx, u, cloudTexNode = null, uCloudReady = null) {
  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const skyLin = evalOceanSkyLinear(dir, u, cloudTexNode, uCloudReady);

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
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
 * Vertex stage: 3D Gerstner orbital wave displacement across `waveCount`
 * JONSWAP-weighted directional spectral cascades modulated by traveling swell
 * sets (`groupEnv`) and monotonic C¹ sea-state breathing.
 */
function buildOceanVertex(ctx, u, waveCount, vWaveNormal, vWaveCrest, vViewDepth, oceanUniforms = null) {
  const pos = positionLocal;
  const t = oceanUniforms ? oceanUniforms.uSwellPhase : u.uTime;
  const seaState = oceanUniforms ? oceanUniforms.uSeaState : float(1.0);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  const worldBase = vec3(pos.x, float(PLATE_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));

  const nearLift = mix(float(1.62), float(0.42), smoothstep(18.0, 115.0, camDist));
  const farFlat = float(1.0).sub(smoothstep(105.0, 265.0, camDist));
  const energyScale = seaState.mul(float(1.0).add(energy.mul(0.78)));

  // Traveling ocean swell sets (wave-group packets) so wave amplitude rises & subsides organically.
  const groupEnv = sin(dot(pos.xy, vec2(0.18, -0.984)).mul(0.040).sub(t.mul(0.42))).mul(0.26).add(0.86);

  // Subtle low-frequency dispersion warp breaks residual periodicity across cascades.
  const wA = pos.x.mul(0.053).add(pos.y.mul(0.031)).add(t.mul(0.14));
  const wB = pos.x.mul(0.037).sub(pos.y.mul(0.061)).sub(t.mul(0.11));
  const phaseWarp = sin(wA).mul(1.12).add(cos(wB).mul(0.88));
  const warpDx = cos(wA).mul(1.12 * 0.053).sub(sin(wB).mul(0.88 * 0.037));
  const warpDy = cos(wA).mul(1.12 * 0.031).add(sin(wB).mul(0.88 * 0.061));

  const dxOrb = float(0.0).toVar();
  const dyOrb = float(0.0).toVar();
  const h = float(0.0).toVar();
  const dhdx = float(0.0).toVar();
  const dhdy = float(0.0).toVar();
  const crestAcc = float(0.0).toVar();
  const foldAcc = float(0.0).toVar();
  let weightSum = 0;

  const count = Math.max(1, Math.min(OCEAN_SPECTRUM.length, waveCount | 0));
  for (let i = 0; i < count; i++) {
    const w = OCEAN_SPECTRUM[i];
    weightSum += w.weight;
    const d = vec2(w.dir[0], w.dir[1]);
    const bandAtten = float(1.0).sub(smoothstep(w.fadeNear, w.fadeFar, camDist));
    const warpSign = i % 2 === 0 ? 1.0 : -0.65;
    const phase = dot(pos.xy, d).mul(w.freq).sub(t.mul(w.speed)).add(phaseWarp.mul(warpSign));
    const amp = float(w.amp).mul(nearLift).mul(farFlat).mul(bandAtten).mul(energyScale).mul(groupEnv);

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

    const jacFold = max(s.mul(w.steep).mul(bandAtten).mul(energyScale).mul(groupEnv), 0.0);
    foldAcc.addAssign(jacFold.mul(w.weight));
    crestAcc.addAssign(s.mul(0.5).add(0.5).mul(bandAtten.mul(0.65).add(0.35)).mul(w.weight));
  }

  const normalW = normalize(vec3(dhdx.negate(), 1.0, dhdy));
  const crest = clamp(crestAcc.div(Math.max(weightSum, 1e-4)).add(foldAcc.mul(1.18)), 0.0, 1.0);

  if (vWaveNormal) vWaveNormal.assign(normalW);
  if (vWaveCrest) vWaveCrest.assign(crest);
  if (vViewDepth) vViewDepth.assign(camDist);

  return vec3(pos.x.add(dxOrb), pos.y.add(dyOrb), pos.z.add(h));
}

/**
 * Fragment stage: open-ocean cobalt body, backlit wave-crest subsurface
 * scattering (SSS), persistent advected foam trails + Jacobian whitecaps,
 * GGX + Toksvig anti-aliased sun glitter, Cloud Lab dusk sky Fresnel coupling,
 * uKeyTexture bioluminescent wakes, and Rayleigh/Mie aerial horizon haze.
 */
function buildOceanFragment(
  ctx,
  u,
  vWaveNormal = vec3(0, 1, 0),
  vWaveCrest = float(0.5),
  vViewDepth = float(50.0),
  cloudTexNode = null,
  uCloudReady = null,
  foamTexNode = null,
  oceanUniforms = null,
) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vViewDepth, fogDepth);
  const xz = positionWorld.xz;
  const t = oceanUniforms ? oceanUniforms.uChopPhase : u.uTime;
  const foamP = oceanUniforms ? oceanUniforms.uFoamPhase : u.uTime.mul(0.42);
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.ocean.fog));

  const foamNoise = ctx.vnoise(vec2(xz.x.mul(0.32), xz.y.mul(0.36).add(3.7).sub(foamP)));

  const nearDetail = float(1.0).sub(smoothstep(40.0, 260.0, viewDist));
  const farBandFade = float(1.0).sub(smoothstep(65.0, 240.0, viewDist));
  const chopWarp = vec2(sin(xz.y.mul(0.08).sub(t.mul(0.38))).mul(0.52), cos(xz.x.mul(0.07).add(t.mul(0.24))).mul(0.48));
  const chop = ctx.fbm(ROT.mul(vec2(xz.x.mul(0.95).sub(t.mul(0.46)), xz.y.mul(1.08).sub(t.mul(0.92))).add(chopWarp)));

  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const keyX = keyGlow(xz.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  const keyRipple = sin(xz.y.mul(3.4).sub(u.uTime.mul(5.8)))
    .mul(keyV)
    .mul(energy.mul(0.7).add(0.3))
    .mul(0.16)
    .mul(farBandFade);

  const vN = normalize(vWaveNormal);
  const flatN = normalize(mix(vec3(0.0, 1.0, 0.0), vN, farBandFade.mul(0.85).add(0.15)));
  const chopSlopeX = chop.sub(0.5).mul(0.50).add(foamNoise.sub(0.5).mul(0.24)).mul(nearDetail);
  const chopSlopeZ = chop.sub(0.5).mul(0.44).add(foamNoise.sub(0.5).mul(0.22)).mul(nearDetail);
  const N = normalize(vec3(
    flatN.x.add(chopSlopeX).add(keyRipple.mul(0.55)),
    flatN.y,
    flatN.z.add(chopSlopeZ).add(keyRipple),
  ));
  const V = normalize(positionWorld.sub(cameraPosition));
  const viewToCam = V.negate();
  const sunDir = normalize(u.uSunDir);

  // Schlick Fresnel (F0 = 0.02 for water) coupled to volumetric dusk sky radiance.
  const ndotv = clamp(dot(N, viewToCam), 0.0, 1.0);
  const fresnel = float(0.02).add(pow(float(1.0).sub(ndotv), 5.0).mul(0.98));
  const Rraw = reflect(V, N);
  const R = normalize(vec3(Rraw.x, max(Rraw.y, 0.004), Rraw.z));
  const skyRefl = evalOceanSkyLinear(R, u, cloudTexNode, uCloudReady);

  // Deep cobalt ocean body + physically inspired backlit crest subsurface scattering (SSS).
  const deep = vec3(0.014, 0.055, 0.145);
  const crestTint = vec3(0.032, 0.155, 0.245);
  const sssDir = normalize(sunDir.add(N.mul(0.42)));
  const sssBacklit = pow(clamp(dot(V, sssDir), 0.0, 1.0), 3.6);
  const sssThickness = smoothstep(0.42, 0.94, vWaveCrest).mul(farBandFade);
  const sssScatter = vec3(0.03, 0.28, 0.34).mul(sssBacklit).mul(sssThickness).mul(0.72);

  const waterBody = mix(deep, crestTint, smoothstep(0.45, 0.92, vWaveCrest).mul(0.36))
    .mul(vWaveCrest.mul(0.36).mul(farBandFade).add(0.82))
    .add(vec3(0.024, 0.070, 0.105).mul(chop).mul(nearDetail))
    .add(sssScatter);
  const water = mix(waterBody, skyRefl, fresnel.mul(0.90)).toVar();

  // Subtle bioluminescent subsurface wake beneath sounding keys.
  const wakeBand = exp(xz.y.add(6.0).div(22.0).mul(xz.y.add(6.0).div(22.0)).negate());
  const bioPulse = smoothstep(0.45, 0.90, vWaveCrest.mul(0.65).add(chop.mul(0.35)));
  water.addAssign(vec3(0.04, 0.24, 0.34).mul(keyV).mul(wakeBand).mul(bioPulse).mul(energy.mul(0.65).add(0.35)).mul(0.28));

  // Persistent advected foam trails blended with instantaneous Jacobian crest foam & Langmuir windrows.
  const persistentTrail = foamTexNode
    ? texture(foamTexNode, vec2(xz.x.mul(0.018), xz.y.mul(0.018)).add(vec2(chop.sub(0.5).mul(0.06), foamNoise.sub(0.5).mul(0.06)))).r
    : float(0.0);
  const breakMask = smoothstep(0.32, 0.72, foamNoise.mul(0.58).add(chop.mul(0.42)));
  const crestFoam = smoothstep(0.66, 0.92, vWaveCrest).mul(pow(smoothstep(0.40, 0.76, chop), 1.5)).mul(breakMask).mul(nearDetail).mul(0.64);
  const advectedLace = smoothstep(0.18, 0.72, persistentTrail).mul(smoothstep(0.36, 0.78, chop.mul(0.7).add(foamNoise.mul(0.3))))
    .mul(nearDetail).mul(0.42);
  const langmuir = smoothstep(0.58, 0.90, sin(xz.x.mul(0.65).add(chop.mul(3.2)).sub(foamP.mul(0.85)))).mul(smoothstep(0.55, 0.85, chop)).mul(nearDetail).mul(0.16);
  const foam = clamp(crestFoam.add(advectedLace).add(langmuir), 0.0, 1.0);

  // GGX microfacet BRDF with Toksvig slope-variance anti-aliasing (eliminates distant sparkle aliasing).
  const H = normalize(sunDir.add(viewToCam));
  const ndoth = max(dot(N, H), 0.0);
  const normalVar = clamp(length(fwidth(N)), 0.0, 1.0);
  const distRough = smoothstep(45.0, 260.0, viewDist).mul(0.14);
  const alpha = clamp(float(0.042).add(normalVar.mul(0.22)).add(distRough), 0.038, 0.34);
  const a2 = alpha.mul(alpha);
  const denom = ndoth.mul(ndoth).mul(a2.sub(1.0)).add(1.0);
  const ggxD = a2.div(denom.mul(denom).mul(Math.PI).add(1e-4));
  const glint = clamp(ggxD.mul(0.022), 0.0, 2.2);
  const sheen = pow(ndoth, 28.0);
  const glintCol = mix(u.uSunColor, vec3(1.0, 0.78, 0.68), 0.35);

  const col = mix(water, vec3(0.72, 0.80, 0.90), foam).toVar();

  const horizonHaze = clamp(smoothstep(75.0, 290.0, viewDist).add(pow(float(1.0).sub(clamp(abs(V.y), 0.0, 1.0)), 6.0).mul(0.55)), 0.0, 1.0);
  const glintMask = float(1.0).sub(horizonHaze.mul(0.62)).mul(float(1.0).sub(foam.mul(0.65)));
  col.addAssign(glintCol.mul(glint.mul(1.35).add(sheen.mul(0.11))).mul(glintMask));

  col.addAssign(glintCol.mul(glint).mul(energy).mul(0.14).mul(glintMask));
  col.addAssign(glintCol.mul(sheen.add(glint.mul(0.62))).mul(keyV).mul(energy.mul(0.65).add(0.35)).mul(0.16).mul(glintMask));

  const sunAlign = max(dot(normalize(V.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  col.assign(aerialPerspective(col, fogLin, viewDist, V.y, 75.0, 290.0, sunAlign, vec3(0.34, 0.20, 0.24), 0.84));
  return ctx.finish(col);
}

/** Construct a water MeshBasicNodeMaterial with `waveCount` summed spectral cascades. */
function createWaterMaterial(u, waveCount, cloudTexNode, uCloudReady, foamTexNode, oceanUniforms) {
  const vWaveNormal = varying(vec3(0, 1, 0), 'vWaveNormal');
  const vWaveCrest = varying(float(0.5), 'vWaveCrest');
  const vViewDepth = varying(float(50.0), 'vViewDepth');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildOceanVertex(
    createContext(u, false), u, waveCount, vWaveNormal, vWaveCrest, vViewDepth, oceanUniforms,
  ))();
  mat.colorNode = Fn(() => buildOceanFragment(
    createContext(u, false), u, vWaveNormal, vWaveCrest, vViewDepth,
    cloudTexNode, uCloudReady, foamTexNode, oceanUniforms,
  ))();

  setBloomEmissive(mat, Fn(() => {
    const V = normalize(cameraPosition.sub(positionWorld));
    const H = normalize(normalize(u.uSunDir).add(V));
    const ndoth = max(dot(normalize(vWaveNormal), H), 0.0);
    const glint = pow(ndoth, 180.0).mul(1.75).mul(float(1.0).sub(smoothstep(90.0, 260.0, vViewDepth)));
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
    this._createCanvas = options.createCanvas || (
      typeof document !== 'undefined' && typeof document.createElement === 'function'
        ? () => document.createElement('canvas')
        : null
    );
    this._createCloudRenderer = options.createCloudRenderer || defaultCreateCloudRenderer;

    this._waterMesh = null;
    this._builtTier = -1;

    this._fallbackTex = null;
    this._canvasTexture = null;
    this._cloudTexNode = null;
    this._uCloudReady = uniform(0, 'float').setName('uOceanCloudReady');

    this._cloudCanvas = null;
    this._cloudRenderer = null;
    this._cloudInitStarted = false;
    this._cloudFailed = false;
    this._lastCanvasW = 0;
    this._lastCanvasH = 0;

    // Pre-allocated ping-pong buffers for persistent advected foam texture (zero hot-path allocs).
    const cells = FOAM_GRID_SIZE * FOAM_GRID_SIZE;
    this._foamA = new Float32Array(cells);
    this._foamB = new Float32Array(cells);
    this._foamRgba = new Uint8Array(cells * 4);
    this._foamTex = null;
    this._foamTexNode = null;

    this.oceanUniforms = {
      uSwellPhase: uniform(0, 'float').setName('uOceanSwellPhase'),
      uChopPhase: uniform(0, 'float').setName('uOceanChopPhase'),
      uFoamPhase: uniform(0, 'float').setName('uOceanFoamPhase'),
      uSeaState: uniform(1.0, 'float').setName('uOceanSeaState'),
    };

    this._oceanMotion = { clock: 0, swellPhase: 0, chopPhase: 0, foamPhase: 0, seaState: 1.0 };
    this._oceanMotionInput = { energy: 0, windScale: 1.0 };
    this._cloudMotion = { clock: 0, phase: 0, speed: 0 };
    this._cloudMotionInput = { baseWind: OCEAN_CLOUD_DEFAULTS.wind, windX: 0.18, windY: -0.984, drift: 0.10, energy: 0 };
    this._cloudSimInput = {
      base: OCEAN_CLOUD_DEFAULTS, time: 0, phase: 0,
      windX: 0.18, windY: -0.984, drift: 0.10, energy: 0, pitchBalance: 0.5,
    };
    this._cloudState = { windDir: [0.18, 0.984] };
    this._cloudCam = { position: [0, 3.0, -3.5], yaw: 0, pitch: 0.20, roll: 0, fov: 72 };
    this._drawOpts = { quality: 0.82, accumulate: true, history: 0.44, filtering: 0.36 };
  }

  /** Number of active vertex-stage spectral wave cascades for the current tier. */
  get waveCount() {
    const idx = Math.max(0, Math.min(OCEAN_TIERS.length - 1, this._tier | 0));
    return OCEAN_TIERS[idx].waves;
  }

  _build() {
    this._fallbackTex = createCloudPlaceholderTexture();
    this._ownedTextures.add(this._fallbackTex);
    this._cloudTexNode = texture(this._fallbackTex).setName('uOceanCloudTex');

    this._foamTex = new DataTexture(this._foamRgba, FOAM_GRID_SIZE, FOAM_GRID_SIZE, RGBAFormat, UnsignedByteType);
    this._foamTex.colorSpace = NoColorSpace;
    this._foamTex.wrapS = RepeatWrapping;
    this._foamTex.wrapT = RepeatWrapping;
    this._foamTex.magFilter = LinearFilter;
    this._foamTex.minFilter = LinearFilter;
    this._foamTex.generateMipmaps = false;
    this._foamTex.needsUpdate = true;
    this._ownedTextures.add(this._foamTex);
    this._foamTexNode = texture(this._foamTex).setName('uOceanFoamTex');

    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh(
      'ocean:sky',
      SKY_RADIUS,
      (ctx, u) => buildOceanSky(ctx, u, this._cloudTexNode, this._uCloudReady),
      this.uniforms,
    ));
    frame.add(createSunDiscMesh('ocean:sun', BACKDROPS.ocean.sun, SUN_DISTANCE, SUN_RADIUS, buildOceanSun, this.uniforms));
    this._rebuildWater(this._tier);
    this._ensureCloudLab();
  }

  _ensureCloudLab() {
    if (this._disposed || this._cloudInitStarted || this._cloudFailed || !this._createCanvas) return;
    this._cloudInitStarted = true;
    try {
      const cfg = oceanCloudTierConfig(this._tier);
      const canvas = this._createCanvas();
      canvas.width = cfg.width;
      canvas.height = cfg.height;
      this._cloudCanvas = canvas;
      this._lastCanvasW = cfg.width;
      this._lastCanvasH = cfg.height;

      Promise.resolve(this._createCloudRenderer(canvas)).then((renderer) => {
        if (this._disposed) {
          if (renderer && typeof renderer.dispose === 'function') renderer.dispose();
          return;
        }
        this._cloudRenderer = renderer;
        const canvasTex = new THREE.CanvasTexture(canvas);
        canvasTex.colorSpace = NoColorSpace;
        canvasTex.minFilter = LinearFilter;
        canvasTex.magFilter = LinearFilter;
        canvasTex.generateMipmaps = false;
        this._canvasTexture = canvasTex;
        this._ownedTextures.add(canvasTex);
        if (this._cloudTexNode) this._cloudTexNode.value = canvasTex;
      }).catch(() => {
        this._cloudFailed = true;
      });
    } catch {
      this._cloudFailed = true;
    }
  }

  _rebuildWater(tier) {
    const clamped = Math.max(0, Math.min(OCEAN_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._waterMesh) return;

    const frame = this.plateFrame();
    const halfExtent = (frame.userData.plateSize || plateSize(cameraFar())) * 0.5;
    const cfg = OCEAN_TIERS[clamped];
    const nextGeo = createWaterGeometry(cfg.segments, halfExtent);
    const nextMat = createWaterMaterial(
      this.uniforms, cfg.waves, this._cloudTexNode, this._uCloudReady, this._foamTexNode, this.oceanUniforms,
    );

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

  /** Zero-allocation per-frame update integrating spectral swell phases, persistent foam, and dusk sky. */
  update(dt, _ctx) {
    if (this._disposed) return;
    const step = Number.isFinite(dt) ? Math.max(0, Math.min(dt, 0.25)) : 0;
    const energy = this.uniforms.uEnergy ? this.uniforms.uEnergy.value : 0;

    this._oceanMotionInput.energy = energy;
    stepOceanMotion(this._oceanMotion, step, this._oceanMotionInput);
    this.oceanUniforms.uSwellPhase.value = this._oceanMotion.swellPhase;
    this.oceanUniforms.uChopPhase.value = this._oceanMotion.chopPhase;
    this.oceanUniforms.uFoamPhase.value = this._oceanMotion.foamPhase;
    this.oceanUniforms.uSeaState.value = this._oceanMotion.seaState;

    if (this._foamTex) {
      stepOceanFoamField(
        this._foamA, this._foamB, this._foamRgba, FOAM_GRID_SIZE, step,
        this._oceanMotion.swellPhase, this._oceanMotion.seaState,
      );
      const swap = this._foamA;
      this._foamA = this._foamB;
      this._foamB = swap;
      this._foamTex.needsUpdate = true;
    }

    if (!this._cloudRenderer) {
      this._ensureCloudLab();
      return;
    }

    const cfg = oceanCloudTierConfig(this._tier);
    if (cfg.width !== this._lastCanvasW || cfg.height !== this._lastCanvasH) {
      this._cloudCanvas.width = cfg.width;
      this._cloudCanvas.height = cfg.height;
      this._lastCanvasW = cfg.width;
      this._lastCanvasH = cfg.height;
    }

    this._cloudMotionInput.energy = energy;
    stepCloudLabMotion(this._cloudMotion, step, this._cloudMotionInput);
    this._cloudSimInput.time = this.uniforms.uTime ? this.uniforms.uTime.value : 0;
    this._cloudSimInput.phase = this._cloudMotion.phase;
    this._cloudSimInput.energy = energy;
    cloudLabSimParams(this._cloudSimInput, this._cloudState);

    this._drawOpts.quality = cfg.quality;
    this._drawOpts.accumulate = cfg.accumulate;
    this._drawOpts.history = cfg.history;
    this._drawOpts.filtering = cfg.filtering;
    this._cloudRenderer.draw(this._cloudState, this._cloudCam, this._cloudState.seconds, this._drawOpts);
    if (this._canvasTexture) this._canvasTexture.needsUpdate = true;
    this._uCloudReady.value = 1;
  }

  usage() {
    const waves = this.waveCount;
    return measureBuilders([
      (ctx, u) => buildOceanSky(ctx, u, null, null),
      buildOceanSun,
      (ctx, u) => buildOceanVertex(ctx, u, waves, null, null, null, null),
      (ctx, u) => buildOceanFragment(ctx, u, vec3(0, 1, 0), float(0.5), float(50.0), null, null, null, null),
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    if (this._disposed) return;
    if (this._cloudRenderer && typeof this._cloudRenderer.dispose === 'function') {
      this._cloudRenderer.dispose();
    }
    this._cloudRenderer = null;
    if (this._cloudCanvas) {
      this._cloudCanvas.width = 0;
      this._cloudCanvas.height = 0;
      this._cloudCanvas = null;
    }
    this._canvasTexture = null;
    this._fallbackTex = null;
    this._cloudTexNode = null;
    this._foamTex = null;
    this._foamTexNode = null;
    this._uCloudReady.value = 0;
    this._waterMesh = null;
    this._builtTier = -1;
    super.dispose();
  }
}
