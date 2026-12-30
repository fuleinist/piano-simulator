import * as THREE from 'three';
import {
  DataTexture, LinearFilter, MeshBasicNodeMaterial, NoColorSpace,
  RepeatWrapping, RGBAFormat, UnsignedByteType,
} from 'three/webgpu';
import {
  Fn, abs, atan, cameraPosition, clamp, cos, dFdx, dFdy, dot, exp, float,
  fract, fwidth, inverseSqrt, length, max, min, mix, negate, normalize,
  positionLocal, positionView, positionWorld, pow, reflect, screenCoordinate,
  select, sin, smoothstep, sqrt, step, texture, uniform, uv, varying,
  vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  ROT, atmosphereScattering, createContext, fromSRGB, hash12, hgPhase,
  invToneFit, keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, createSunDiscMesh, hexToSceneLinear,
  measureBuilders, setBloomEmissive,
} from './base.js';
import { createCloudRenderer as defaultCreateCloudRenderer } from '../cloudlab/index.mjs';
import { cloudLabSimParams, stepCloudLabMotion } from '../cloudlabpolicy.js';
import {
  OCEAN_CLOUD_DEFAULTS,
  OCEAN_RENDER_PARAMS,
  OCEAN_SPECTRUM,
  buildOceanMicroTexture,
  oceanCloudTierConfig,
  stepOceanFoamField,
  stepOceanMotion,
} from '../oceanpolicy.js';

// 3D golden-sunset ocean built inside the plate's own frame (+X across the
// keyboard, +Y toward the horizon, +Z up out of the water surface).
// Physically grounded architecture inspired by noniv/web-ocean:
//   - 10-band JONSWAP + narrow-swell directional Gerstner cascades (10/6/3 by
//     tier) with full 2x2 horizontal displacement Jacobian (jxx, jzz, jxz) and
//     steep-crest slope normalization.
//   - Wind gusts ("cat's paws") modulating fine capillary ripples across the sea.
//   - LEAN-inspired anisotropic slope variance + screen-space dFdx/dFdy specular
//     anti-aliasing + anisotropic Gaussian sun glitter with Smith masking and
//     Schlick Fresnel (F0 = 0.02, n = 1.333) for alias-free sunset sparkles.
//   - Grazing-angle visible-facet normal tilt + roughness-filtered sky reflection.
//   - Turbid coastal teal-blue upwelling body + backlit emerald-jade crest SSS
//     + submerged turquoise bubble brightening + subtle MIDI key-wake glow.
//   - Dual-channel persistent advected foam (R = cover, G = freshness) blended
//     with instantaneous Jacobian crest folding, wind-aligned streaks, and
//     two-scale "swiss-cheese" Worley bubble-lace thresholding.
//   - Two-layer analytic sunset clouds (low backlit cumulus + high fibrous
//     altostratus) coupled into sky dome & reflections alongside Cloud Lab,
//     limb-darkened solar disc, and exponential marine aerial perspective.

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 52;
const FOAM_GRID_SIZE = 48;
const MICRO_TEX_SIZE = 128;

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

/** Schlick Fresnel for an air-water boundary (n = 1.333, F0 = 0.02). */
function fresnelWater(cosTheta) {
  const x = float(1.0).sub(clamp(cosTheta, 0.0, 1.0));
  const x2 = x.mul(x);
  return float(0.02).add(x2.mul(x2).mul(x).mul(0.98));
}

/** Smith masking/shadowing Lambda(a) for anisotropic Gaussian slope covariance. */
function lambdaSmith(w, cov) {
  const xz2 = max(dot(w.xz, w.xz), 1e-8);
  const il = inverseSqrt(xz2);
  const az = w.xz.mul(il);
  const sig2 = az.x.mul(az.x).mul(cov.x)
    .add(az.y.mul(az.y).mul(cov.y))
    .add(az.x.mul(az.y).mul(cov.z).mul(2.0));
  const cotT = w.y.mul(il);
  const a = max(cotT, 1e-3).div(sqrt(max(sig2, 1e-7).mul(2.0)));
  const a2 = a.mul(a);
  const rational = float(1.0).sub(a.mul(1.259)).add(a2.mul(0.396))
    .div(a.mul(3.535).add(a2.mul(2.181)).add(1e-6));
  return select(a.greaterThanEqual(1.6), float(0.0), rational);
}

/**
 * Shared sunset sky radiance with analytic two-layer clouds (broken low
 * cumulus with sun-side silver linings + fibrous high altostratus veil) and
 * optional Cloud Lab volumetric dusk blend. Uses the pre-baked tileable
 * micro-texture so it incurs zero extra procedural fBM/vnoise shader cost.
 */
function evalOceanSkyLinear(dir, u, cloudTexNode = null, uCloudReady = null, microTexNode = null) {
  const bg = BACKDROPS.ocean.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const skyLin = atmosphereScattering(dir, sunDir, botLin, midLin, topLin, glowLin, 0.74).toVar();

  const cosT = clamp(dot(dir, sunDir), -1.0, 1.0);
  const sunDot = max(cosT, 0.0);
  const horizonMask = exp(dir.y.mul(dir.y).mul(-14.0));
  skyLin.addAssign(
    glowLin.mul(pow(sunDot, 5.0).mul(0.34).add(pow(sunDot, 22.0).mul(0.28)))
      .mul(horizonMask)
      .mul(smoothstep(-0.06, 0.14, dir.y)),
  );

  // Two-layer sunset clouds inspired by web-ocean (low cumulus + high altostratus).
  if (microTexNode) {
    const mu = max(elev, 0.035);
    const driftT = u.uTime.mul(0.0022);
    const sunStep = sunDir.xz.div(max(length(sunDir.xz), 1e-4));

    // Low broken cumulus deck with clear horizon band where the low sun shines beneath.
    const loPlane = dir.xz.div(mu).mul(0.11).add(vec2(driftT, driftT.mul(0.35)));
    const loFar = smoothstep(0.02, 0.16, elev).mul(float(1.0).sub(smoothstep(0.75, 0.99, elev).mul(0.35)));
    const loSample = texture(microTexNode, loPlane);
    const loDetail = texture(microTexNode, loPlane.mul(2.35).add(vec2(0.31, 0.67))).r;
    const loDensity = clamp(loSample.b.mul(0.72).add(loDetail.mul(0.42)).sub(0.46).mul(2.2), 0.0, 1.0).mul(loFar);

    const loSunSample = texture(microTexNode, loPlane.add(sunStep.mul(0.024)));
    const loSunD = clamp(loSunSample.b.mul(0.85).add(loSunSample.r.mul(0.25)).sub(0.46).mul(2.1), 0.0, 1.0).mul(loFar);
    const loRim = clamp(loDensity.sub(loSunD).mul(2.8), 0.0, 1.0);
    const loTau = loDensity.mul(2.1);
    const loAlpha = float(1.0).sub(exp(loTau.negate()));
    const loTs = exp(loDensity.mul(0.6).add(loSunD.mul(1.15)).negate().mul(1.35));

    const ph = mix(hgPhase(cosT, float(0.72)), hgPhase(cosT, float(-0.2)), 0.25);
    const fwd = smoothstep(-0.2, 0.72, cosT);
    const silver = glowLin.mul(loTs).mul(ph).mul(mix(loAlpha.mul(0.45), loTau.mul(exp(loTau.negate())).mul(1.6), fwd)).mul(0.55);
    const rimLit = glowLin.mul(loRim.mul(0.48).add(0.04)).mul(mix(float(1.0), loTs, 0.5)).mul(loAlpha).mul(fwd.mul(0.75).add(0.25));
    const baseAmb = mix(botLin, topLin, 0.48).mul(loAlpha).mul(float(1.0).sub(loDensity.mul(0.38))).mul(0.62);
    const loCol = silver.add(rimLit).add(baseAmb);
    const loVis = exp(float(0.045).div(mu).negate());

    // High fibrous altostratus veil.
    const hiPlane = dir.xz.div(mu).mul(0.055).add(vec2(driftT.mul(0.45), 0.17));
    const hiFar = smoothstep(0.03, 0.20, elev);
    const hiTex = texture(microTexNode, hiPlane);
    const hiDensity = clamp(hiTex.a.mul(0.68).add(hiTex.b.mul(0.36)).sub(0.52).mul(1.9), 0.0, 1.0).mul(hiFar);
    const hiAlpha = clamp(hiDensity.mul(0.48), 0.0, 0.65);
    const hiLit = mix(midLin.mul(0.85), glowLin.mul(1.15), fwd.mul(0.65).add(0.18)).mul(hiAlpha);
    const hiVis = exp(float(0.024).div(mu).negate());

    const cloudRgb = loCol.mul(loVis).add(hiLit.mul(hiVis).mul(float(1.0).sub(loAlpha)));
    const cloudHidden = clamp(loAlpha.mul(loVis).add(hiAlpha.mul(hiVis).mul(float(1.0).sub(loAlpha))), 0.0, 0.92);
    skyLin.assign(skyLin.mul(float(1.0).sub(cloudHidden)).add(cloudRgb));
  }

  if (cloudTexNode && uCloudReady) {
    const az = atan(dir.x, dir.z.negate());
    const domeU = clamp(az.div(Math.PI).mul(0.5).add(0.5), 0.002, 0.998);
    const domeV = clamp(pow(elev, 0.72).mul(0.90).add(0.05), 0.002, 0.998);
    const volSrgb = texture(cloudTexNode, vec2(domeU, domeV)).rgb;
    const volLin = invToneFit(fromSRGB(volSrgb), u.uExposure);
    const volMask = clamp(uCloudReady, 0.0, 1.0).mul(smoothstep(0.015, 0.14, elev));
    skyLin.assign(mix(skyLin, volLin, volMask.mul(0.52)));
  }

  return skyLin;
}

/** Build the golden-sunset ocean sky dome seamlessly meeting horizon aerial haze. */
function buildOceanSky(_ctx, u, cloudTexNode = null, uCloudReady = null, microTexNode = null) {
  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const skyLin = evalOceanSkyLinear(dir, u, cloudTexNode, uCloudReady, microTexNode);

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const horizonFog = exp(elev.mul(elev).negate().mul(28.0)).mul(0.86)
    .add(float(1.0).sub(smoothstep(0.0, 0.20, elev)).mul(0.14));
  const col = mix(skySrgb, u.uFogColor, clamp(horizonFog, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Build the limb-darkened sunset solar disc billboard aligned on the glitter axis. */
function buildOceanSun(_ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.ocean.background.glow.color);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const discR = float(0.24);
  const x = min(r.div(discR), 1.0);
  const mu = sqrt(max(float(1.0).sub(x.mul(x)), 0.0));
  // Solar limb darkening matching web-ocean's sunDisk() coefficients.
  const limb = vec3(1.0, 1.0, 1.0).sub(vec3(0.397, 0.503, 0.652).mul(float(1.0).sub(mu)));
  const discEdge = smoothstep(discR.add(0.03), discR.sub(0.03), r);
  const halo = exp(r.mul(r).negate().mul(5.2)).mul(0.52);
  const rimFade = smoothstep(1.0, 0.45, r);

  const sunCore = mix(u.uSunColor, vec3(1.0, 0.88, 0.72), 0.55).mul(limb).mul(discEdge.mul(2.25));
  const sunGlow = vec3(...glowLin).mul(halo.mul(1.15));
  const cBase = toSRGB(toneFit(sunCore.add(sunGlow), u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  const alpha = clamp(discEdge.add(halo).mul(rimFade), 0.0, 1.0);
  return vec4(cBase.add(dither), alpha);
}

/**
 * Vertex stage: 3D Gerstner orbital wave displacement across `waveCount`
 * JONSWAP + narrow-swell directional cascades with full 2x2 horizontal
 * Jacobian (jxx, jzz, jxz) and steep-crest slope normalization.
 */
function buildOceanVertex(
  ctx,
  u,
  waveCount,
  vWaveNormal,
  vWaveCrest,
  vWaveHeight,
  vJacobian,
  vViewDepth,
  oceanUniforms = null,
) {
  const pos = positionLocal;
  const t = oceanUniforms ? oceanUniforms.uSwellPhase : u.uTime;
  const seaState = oceanUniforms ? oceanUniforms.uSeaState : float(1.0);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  const worldBase = vec3(pos.x, float(PLATE_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));

  const nearLift = mix(float(1.62), float(0.42), smoothstep(18.0, 115.0, camDist));
  const farFlat = float(1.0).sub(smoothstep(105.0, 265.0, camDist));
  const energyScale = seaState.mul(float(1.0).add(energy.mul(0.74)));

  // Traveling ocean swell sets (wave-group packets) so wave amplitude rises & subsides organically.
  const groupEnv = sin(dot(pos.xy, vec2(0.16, -0.987)).mul(0.038).sub(t.mul(0.40))).mul(0.26).add(0.86);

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
  const jxxAcc = float(0.0).toVar();
  const jzzAcc = float(0.0).toVar();
  const jxzAcc = float(0.0).toVar();
  const crestAcc = float(0.0).toVar();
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
    const orbAmp = amp.mul(w.orbital).mul(bandAtten);
    const horiz = c.negate().mul(orbAmp);

    dxOrb.addAssign(horiz.mul(w.dir[0]));
    dyOrb.addAssign(horiz.mul(w.dir[1]));
    h.addAssign(s.add(s2.mul(sharp)).mul(amp));

    const dPhiDx = float(w.freq * w.dir[0]).add(warpDx.mul(warpSign));
    const dPhiDy = float(w.freq * w.dir[1]).add(warpDy.mul(warpSign));
    const slope = c.add(c2.mul(sharp).mul(2.0)).mul(amp);
    dhdx.addAssign(slope.mul(dPhiDx));
    dhdy.addAssign(slope.mul(dPhiDy));

    // Full 2x2 horizontal displacement Jacobian (matching web-ocean's choppy crest folding).
    const jScale = s.negate().mul(orbAmp).mul(w.freq).mul(0.85);
    jxxAcc.addAssign(jScale.mul(w.dir[0] * w.dir[0]));
    jzzAcc.addAssign(jScale.mul(w.dir[1] * w.dir[1]));
    jxzAcc.addAssign(jScale.mul(w.dir[0] * w.dir[1]));

    crestAcc.addAssign(s.mul(0.5).add(0.5).mul(bandAtten.mul(0.65).add(0.35)).mul(w.weight));
  }

  // Divide height slopes by Jacobian diagonal terms for crisp choppy crests.
  const jx = max(float(1.0).add(jxxAcc), 0.18);
  const jz = max(float(1.0).add(jzzAcc), 0.18);
  const J = float(1.0).add(jxxAcc).mul(float(1.0).add(jzzAcc)).sub(jxzAcc.mul(jxzAcc));

  const normalW = normalize(vec3(dhdx.div(jx).negate(), 1.0, dhdy.div(jz)));
  const crest = clamp(crestAcc.div(Math.max(weightSum, 1e-4)).add(max(float(0.92).sub(J), 0.0).mul(0.65)), 0.0, 1.0);

  if (vWaveNormal) vWaveNormal.assign(normalW);
  if (vWaveCrest) vWaveCrest.assign(crest);
  if (vWaveHeight) vWaveHeight.assign(h);
  if (vJacobian) vJacobian.assign(J);
  if (vViewDepth) vViewDepth.assign(camDist);

  return vec3(pos.x.add(dxOrb), pos.y.add(dyOrb), pos.z.add(h));
}

/**
 * Fragment stage:
 *   - Wind gusts ("cat's paws") modulating short capillary ripples
 *   - LEAN-inspired anisotropic slope variance + screen-space specular AA
 *   - Anisotropic Gaussian sun glitter with Smith masking & Schlick Fresnel
 *   - Grazing-angle visible-facet sky reflection & horizon-roughness blur
 *   - Turbid coastal teal-blue body + backlit emerald-jade crest SSS
 *   - Dual-channel persistent advected foam + Jacobian folding + wind streaks
 *     + "swiss-cheese" bubble-lace thresholding & desaturated hemisphere lighting
 *   - Exponential marine aerial perspective seamlessly meeting horizon sky
 */
function buildOceanFragment(
  ctx,
  u,
  vWaveNormal = vec3(0, 1, 0),
  vWaveCrest = float(0.5),
  vWaveHeight = float(0.0),
  vJacobian = float(1.0),
  vViewDepth = float(50.0),
  cloudTexNode = null,
  uCloudReady = null,
  foamTexNode = null,
  microTexNode = null,
  oceanUniforms = null,
) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vViewDepth, fogDepth);
  const xz = positionWorld.xz;
  const t = oceanUniforms ? oceanUniforms.uChopPhase : u.uTime;
  const foamP = oceanUniforms ? oceanUniforms.uFoamPhase : u.uTime.mul(0.42);
  const windDir = vec2(OCEAN_RENDER_PARAMS.windDir[0], OCEAN_RENDER_PARAMS.windDir[1]);

  // Wind gusts ("cat's paws"): low-frequency patches calming or roughening capillary ripples.
  const gustN = microTexNode
    ? texture(microTexNode, xz.mul(0.011).add(windDir.mul(u.uTime.mul(0.004)))).b
    : float(0.55);
  const gust = mix(float(0.40), float(1.24), smoothstep(0.28, 0.74, gustN));

  const foamNoise = ctx.vnoise(vec2(xz.x.mul(0.32), xz.y.mul(0.36).add(3.7).sub(foamP)));

  const nearDetail = float(1.0).sub(smoothstep(38.0, 260.0, viewDist));
  const farBandFade = float(1.0).sub(smoothstep(68.0, 250.0, viewDist));
  const chopWarp = vec2(
    sin(xz.y.mul(0.08).sub(t.mul(0.38))).mul(0.52),
    cos(xz.x.mul(0.07).add(t.mul(0.24))).mul(0.48),
  );
  const chop = ctx.fbm(ROT.mul(vec2(xz.x.mul(0.95).sub(t.mul(0.46)), xz.y.mul(1.08).sub(t.mul(0.92))).add(chopWarp)));

  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const keyX = keyGlow(xz.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  const keyRipple = sin(xz.y.mul(3.4).sub(u.uTime.mul(5.8)))
    .mul(keyV)
    .mul(energy.mul(0.7).add(0.3))
    .mul(0.15)
    .mul(farBandFade);

  const vN = normalize(vWaveNormal);
  const flatN = normalize(mix(vec3(0.0, 1.0, 0.0), vN, farBandFade.mul(0.86).add(0.14)));
  const rippleGain = nearDetail.mul(gust);
  const chopSlopeX = chop.sub(0.5).mul(0.48).add(foamNoise.sub(0.5).mul(0.22)).mul(rippleGain);
  const chopSlopeZ = chop.sub(0.5).mul(0.42).add(foamNoise.sub(0.5).mul(0.20)).mul(rippleGain);
  const N = normalize(vec3(
    flatN.x.add(chopSlopeX).add(keyRipple.mul(0.52)),
    flatN.y,
    flatN.z.add(chopSlopeZ).add(keyRipple),
  ));

  const viewRay = normalize(positionWorld.sub(cameraPosition)); // camera -> surface
  const V = viewRay.negate();                                   // surface -> camera
  const sunDir = normalize(u.uSunDir);
  const sunE = mix(u.uSunColor, vec3(1.0, 0.78, 0.52), 0.35).mul(2.15);

  // ---- LEAN-inspired slope variance + screen-space specular AA ----
  const sl = vec2(N.x.negate(), N.z.negate()).div(max(N.y, 0.12));
  const dsx = dFdx(sl);
  const dsy = dFdy(sl);
  const aaRaw = vec3(
    dsx.x.mul(dsx.x).add(dsy.x.mul(dsy.x)),
    dsx.y.mul(dsx.y).add(dsy.y.mul(dsy.y)),
    dsx.x.mul(dsx.y).add(dsy.x.mul(dsy.y)),
  ).mul(0.5);
  const aaScale = min(float(1.0), float(0.03).div(max(max(aaRaw.x, aaRaw.y), 1e-8)));
  const unres = float(OCEAN_RENDER_PARAMS.unresolvedVariance)
    .add(float(OCEAN_RENDER_PARAMS.farSheenVariance).mul(smoothstep(28.0, 220.0, viewDist)))
    .mul(mix(float(0.75), float(1.22), smoothstep(0.3, 0.75, gustN)));
  const cov = vec3(
    unres.add(aaRaw.x.mul(aaScale)),
    unres.add(aaRaw.y.mul(aaScale)),
    aaRaw.z.mul(aaScale),
  );

  // ---- Anisotropic Gaussian sun glitter with Smith masking ----
  const Hv = normalize(V.add(sunDir));
  const hs = vec2(Hv.x.negate(), Hv.z.negate()).div(max(Hv.y, 1e-3));
  const dsl = hs.sub(sl);
  const det = max(cov.x.mul(cov.y).sub(cov.z.mul(cov.z)), 1e-10);
  const quad = dsl.x.mul(dsl.x).mul(cov.y)
    .add(dsl.y.mul(dsl.y).mul(cov.x))
    .sub(dsl.x.mul(dsl.y).mul(cov.z).mul(2.0))
    .div(det);
  const pdf = exp(quad.mul(-0.5)).div(sqrt(det).mul(Math.PI * 2.0));
  const hy2 = Hv.y.mul(Hv.y);
  const Dm = pdf.div(max(hy2.mul(hy2), 1e-6));
  const G = float(1.0).div(float(1.0).add(lambdaSmith(V, cov)).add(lambdaSmith(sunDir, cov)));
  const Fh = fresnelWater(dot(V, Hv));
  const specRaw = sunE.mul(Fh.mul(Dm).mul(G).div(max(V.y, 0.04).mul(4.0))).mul(step(0.0, sunDir.y));
  const spec = min(specRaw.mul(0.095), vec3(3.6, 3.1, 2.4));

  // ---- Grazing-angle visible-facet sky reflection ----
  const sig = sqrt(max(cov.x.add(cov.y), 1e-6).mul(0.5));
  const vh = normalize(vec3(V.x.add(1e-5), 0.0, V.z));
  const sigV = sqrt(max(
    vh.x.mul(vh.x).mul(cov.x).add(vh.z.mul(vh.z).mul(cov.y)).add(vh.x.mul(vh.z).mul(cov.z).mul(2.0)),
    1e-6,
  ));
  const aV = max(V.y, 1e-3).div(max(sqrt(max(float(1.0).sub(V.y.mul(V.y)), 0.0)), 1e-3)).div(sigV.mul(1.4142));
  const tilt = sigV.mul(0.32).mul(float(1.0).sub(smoothstep(0.0, 2.5, aV)));
  const nV = normalize(N.add(vh.mul(tilt)));
  const Rraw = reflect(viewRay, nV);
  const R = normalize(vec3(Rraw.x, abs(Rraw.y).mul(0.4).add(max(Rraw.y, 0.0).mul(0.6)).add(0.002), Rraw.z));
  const skyReflSharp = evalOceanSkyLinear(R, u, cloudTexNode, uCloudReady, microTexNode);
  const skyHz = evalOceanSkyLinear(normalize(vec3(R.x, 0.14, R.z)), u, cloudTexNode, uCloudReady, microTexNode);
  const refl = mix(skyReflSharp, skyHz, clamp(sig.mul(3.4), 0.0, 0.65));

  // Partially smoothed Fresnel normal keeps grazing facets cleanly reflective.
  const nF = normalize(mix(N, vec3(0.0, 1.0, 0.0), 0.45));
  const Fr = fresnelWater(max(dot(nF, V), 0.0));

  // ---- Water body: turbid teal-blue upwelling + backlit emerald-jade crest SSS ----
  const skyUp = evalOceanSkyLinear(vec3(0.0, 1.0, 0.0), u, null, null, null);
  const skyHemi = mix(skyUp, skyHz, 0.52);
  const waterCol = vec3(...OCEAN_RENDER_PARAMS.waterBody);
  const sssCol = vec3(...OCEAN_RENDER_PARAMS.sssColor);

  const body = waterCol.mul(skyHemi.mul(1.65).add(sunE.mul(max(sunDir.y, 0.05)).mul(0.75))).toVar();
  const crestLift = clamp(vWaveHeight.sub(0.12).div(1.45), 0.0, 1.0);
  const toSun = max(dot(sunDir, viewRay), 0.0);
  const thin = pow(clamp(float(0.5).sub(dot(sunDir, N).mul(0.5)), 0.0, 1.0), 3.0);
  const sssK = float(OCEAN_RENDER_PARAMS.sssStrength)
    .mul(crestLift.mul(crestLift))
    .mul(pow(toSun, 3.6))
    .mul(thin)
    .mul(exp(viewDist.div(190.0).negate()));
  body.addAssign(sssCol.mul(sunE).mul(sssK));
  // Subtle zenith crest variation so nearby swells read with volumetric depth.
  body.addAssign(vec3(0.012, 0.048, 0.062).mul(vWaveCrest).mul(farBandFade));

  // ---- Jacobian whitecaps + persistent advected foam + wind streaks + bubble lace ----
  const foamSample = foamTexNode
    ? texture(foamTexNode, xz.mul(0.018).add(vec2(chop.sub(0.5).mul(0.05), foamNoise.sub(0.5).mul(0.05))))
    : vec4(0.0, 0.0, 0.0, 1.0);
  const instFresh = clamp(
    float(OCEAN_RENDER_PARAMS.foamJacobianThreshold).sub(vJacobian).mul(OCEAN_RENDER_PARAMS.foamJacobianGain),
    0.0,
    1.0,
  );
  const coverBase = clamp(
    max(foamSample.r, instFresh.mul(0.82)).add(foamSample.g.mul(0.45)).mul(OCEAN_RENDER_PARAMS.foamIntensity),
    0.0,
    1.45,
  );

  // Wind-aligned streaks break aging foam into elongated windrows while fresh crests stay dense.
  const ws = vec2(dot(xz, windDir), dot(xz, vec2(windDir.y.negate(), windDir.x)));
  const streak = microTexNode
    ? texture(microTexNode, ws.mul(vec2(0.032, 0.105))).a
    : foamNoise;
  const freshK = clamp(foamSample.g.mul(1.8).add(instFresh), 0.0, 1.0);
  const cover = coverBase.mul(mix(smoothstep(0.25, 0.76, streak).mul(1.45), float(1.0), freshK)).mul(nearDetail);

  // Two-scale "swiss-cheese" bubble-lace pattern with analytic fwidth anti-aliasing.
  const patA = microTexNode ? texture(microTexNode, xz.mul(0.21).add(vec2(u.uTime.mul(0.012), 0.0))).r : chop;
  const patB = microTexNode ? texture(microTexNode, xz.mul(0.68).add(vec2(0.37, 0.71))).g : foamNoise;
  const pat = patA.mul(0.78).add(patB.mul(0.22));
  const fw = fwidth(pat).add(0.03);
  const soft = float(0.04).add(float(1.0).sub(clamp(cover, 0.0, 1.0)).mul(0.14));
  const fm = smoothstep(float(1.0).sub(cover).sub(fw).sub(soft), float(1.0).sub(cover).add(fw).add(soft), pat);
  const foamMaskBase = clamp(fm.mul(smoothstep(0.0, 0.48, cover)), 0.0, 1.0)
    .mul(float(0.68).add(smoothstep(0.3, 0.9, cover).mul(0.32)));
  const foamMask = max(
    foamMaskBase,
    smoothstep(0.38, 0.90, freshK).mul(smoothstep(0.25, 0.62, pat.add(0.24))).mul(0.92).mul(nearDetail),
  );

  // Submerged bubbles brighten and tint the water just beneath foam patches.
  body.addAssign(sssCol.mul(sunE.mul(0.05).add(skyHemi.mul(0.35))).mul(clamp(cover, 0.0, 1.0)));
  body.addAssign(vec3(0.08, 0.28, 0.26).mul(skyUp).mul(freshK).mul(0.32).mul(nearDetail));

  // Bubbly micro-albedo variation & desaturated hemisphere ambient + self-shadowed grazing sun.
  const bub = microTexNode ? texture(microTexNode, xz.mul(1.65).add(vec2(0.21, 0.53))).g : foamNoise;
  const foamAlb = vec3(0.84, 0.87, 0.91).mul(float(0.78).add(bub.mul(0.30)));
  const foamAmbLuma = dot(skyHemi, vec3(0.2126, 0.7152, 0.0722));
  const foamAmbN = mix(skyHemi, vec3(foamAmbLuma, foamAmbLuma, foamAmbLuma), 0.78);
  const foamLit = foamAlb.mul(sunE.mul(max(dot(N, sunDir), 0.0)).mul(0.16).add(foamAmbN.mul(1.38)));

  // Combine water body, Fresnel sky reflection, and Gaussian sun glitter.
  const col = body.mul(float(1.0).sub(Fr)).add(refl.mul(Fr)).add(spec).toVar();

  // Subtle MIDI bioluminescent wake & key-responsive glitter shimmer beneath active keys.
  const wakeBand = exp(xz.y.add(6.0).div(22.0).mul(xz.y.add(6.0).div(22.0)).negate());
  const bioPulse = smoothstep(0.42, 0.90, vWaveCrest.mul(0.65).add(chop.mul(0.35)));
  col.addAssign(vec3(0.04, 0.24, 0.30).mul(keyV).mul(wakeBand).mul(bioPulse).mul(energy.mul(0.65).add(0.35)).mul(0.26));
  const sheen = pow(max(dot(N, Hv), 0.0), 28.0);
  col.addAssign(sunE.mul(sheen.mul(0.08).add(spec.mul(0.12))).mul(energy.mul(0.55).add(keyV.mul(0.45))).mul(float(1.0).sub(foamMask.mul(0.7))));

  // Blend foam on top of water & glitter.
  col.assign(mix(col, foamLit, clamp(foamMask.mul(0.94), 0.0, 0.94)));

  // ---- Exponential marine aerial perspective seamlessly meeting horizon sky ----
  const fogExt = vec3(...OCEAN_RENDER_PARAMS.fogExtinction);
  const T = exp(fogExt.mul(viewDist).negate());
  const hzDir = normalize(vec3(viewRay.x, 0.004, viewRay.z));
  const fogCol = evalOceanSkyLinear(hzDir, u, null, null, null);
  col.assign(col.mul(T).add(fogCol.mul(vec3(1.0, 1.0, 1.0).sub(T))));

  return ctx.finish(col);
}

/** Construct a water MeshBasicNodeMaterial with `waveCount` summed spectral cascades. */
function createWaterMaterial(u, waveCount, cloudTexNode, uCloudReady, foamTexNode, microTexNode, oceanUniforms) {
  const vWaveNormal = varying(vec3(0, 1, 0), 'vWaveNormal');
  const vWaveCrest = varying(float(0.5), 'vWaveCrest');
  const vWaveHeight = varying(float(0.0), 'vWaveHeight');
  const vJacobian = varying(float(1.0), 'vJacobian');
  const vViewDepth = varying(float(50.0), 'vViewDepth');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildOceanVertex(
    createContext(u, false), u, waveCount, vWaveNormal, vWaveCrest, vWaveHeight, vJacobian, vViewDepth, oceanUniforms,
  ))();
  mat.colorNode = Fn(() => buildOceanFragment(
    createContext(u, false), u, vWaveNormal, vWaveCrest, vWaveHeight, vJacobian, vViewDepth,
    cloudTexNode, uCloudReady, foamTexNode, microTexNode, oceanUniforms,
  ))();

  setBloomEmissive(mat, Fn(() => {
    const V = normalize(cameraPosition.sub(positionWorld));
    const H = normalize(normalize(u.uSunDir).add(V));
    const ndoth = max(dot(normalize(vWaveNormal), H), 0.0);
    const glint = pow(ndoth, 190.0).mul(1.85).mul(float(1.0).sub(smoothstep(95.0, 270.0, vViewDepth)));
    const glintCol = mix(u.uSunColor, vec3(1.0, 0.80, 0.56), 0.35);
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

    // Pre-allocated ping-pong buffers for persistent advected foam cover & freshness (zero hot-path allocs).
    const cells = FOAM_GRID_SIZE * FOAM_GRID_SIZE;
    this._foamA = new Float32Array(cells);
    this._foamB = new Float32Array(cells);
    this._freshA = new Float32Array(cells);
    this._freshB = new Float32Array(cells);
    this._foamRgba = new Uint8Array(cells * 4);
    this._foamTex = null;
    this._foamTexNode = null;

    // Pre-baked tileable bubble-lace / gust / streak micro-texture.
    this._microTex = null;
    this._microTexNode = null;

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

    const microData = buildOceanMicroTexture(MICRO_TEX_SIZE);
    this._microTex = new DataTexture(microData, MICRO_TEX_SIZE, MICRO_TEX_SIZE, RGBAFormat, UnsignedByteType);
    this._microTex.colorSpace = NoColorSpace;
    this._microTex.wrapS = RepeatWrapping;
    this._microTex.wrapT = RepeatWrapping;
    this._microTex.magFilter = LinearFilter;
    this._microTex.minFilter = LinearFilter;
    this._microTex.generateMipmaps = false;
    this._microTex.needsUpdate = true;
    this._ownedTextures.add(this._microTex);
    this._microTexNode = texture(this._microTex).setName('uOceanMicroTex');

    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh(
      'ocean:sky',
      SKY_RADIUS,
      (ctx, u) => buildOceanSky(ctx, u, this._cloudTexNode, this._uCloudReady, this._microTexNode),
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
      this.uniforms,
      cfg.waves,
      this._cloudTexNode,
      this._uCloudReady,
      this._foamTexNode,
      this._microTexNode,
      this.oceanUniforms,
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

  /** Zero-allocation per-frame update integrating spectral swell phases, dual-channel foam, and sunset sky. */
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
        this._foamA,
        this._foamB,
        this._foamRgba,
        FOAM_GRID_SIZE,
        step,
        this._oceanMotion.swellPhase,
        this._oceanMotion.seaState,
        this._freshA,
        this._freshB,
      );
      const swap = this._foamA;
      this._foamA = this._foamB;
      this._foamB = swap;
      const swapF = this._freshA;
      this._freshA = this._freshB;
      this._freshB = swapF;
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
      (ctx, u) => buildOceanSky(ctx, u, null, null, null),
      buildOceanSun,
      (ctx, u) => buildOceanVertex(ctx, u, waves, null, null, null, null, null, null),
      (ctx, u) => buildOceanFragment(
        ctx, u, vec3(0, 1, 0), float(0.5), float(0.0), float(1.0), float(50.0), null, null, null, null, null,
      ),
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
    this._microTex = null;
    this._microTexNode = null;
    this._uCloudReady.value = 0;
    this._waterMesh = null;
    this._builtTier = -1;
    super.dispose();
  }
}
