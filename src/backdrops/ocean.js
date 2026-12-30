import * as THREE from 'three';
import {
  DataTexture, LinearFilter, LinearMipmapLinearFilter, MeshBasicNodeMaterial,
  NoColorSpace, RepeatWrapping, RGBAFormat, UnsignedByteType,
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
  buildOceanSpectralMaps,
  oceanCloudTierConfig,
  stepOceanFoamField,
  stepOceanMotion,
} from '../oceanpolicy.js';

// 3D midday open ocean built inside the plate's own frame (+X across the
// keyboard, +Y toward the horizon, +Z up out of the water surface).
// Physically grounded architecture modeled on noniv/web-ocean:
//   - 10-band JONSWAP + narrow-swell directional Gerstner cascades (10/6/3 by
//     tier) with full 2x2 horizontal displacement Jacobian (jxx, jzz, jxz) and
//     steep-crest slope normalization.
//   - Three-scale drifting 2D JONSWAP/Donelan-Banner IFFT spectral slope &
//     second-moment maps with hardware mipmaps (`LinearMipmapLinearFilter`),
//     delivering true multi-directional wavelets and exact LEAN sub-pixel
//     anisotropic slope covariance at every distance.
//   - Wind gusts ("cat's paws") modulating fine capillary wavelets across the sea.
//   - Anisotropic Gaussian midday sun glitter with Smith masking & Schlick
//     Fresnel (F0 = 0.02, n = 1.333) plus grazing-angle visible-facet sky
//     reflection and roughness-filtered horizon blur.
//   - Deep sapphire upwelling body + translucent backlit & zenith-transmitted
//     turquoise crest SSS + crest-locked Jacobian/spectral whitecaps with
//     wind-aligned streaks and "swiss-cheese" Worley bubble-lace thresholding.
//   - Crisp midday azure sky with sunlit white cumulus/cirrus clouds coupled
//     with Cloud Lab (`cloud: 'cumulus', lighting: 'alpine'`), limb-darkened
//     daylight solar disc, and seamless marine horizon aerial perspective.

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 44;
const FOAM_GRID_SIZE = 48;
const MICRO_TEX_SIZE = 128;
const SPECTRAL_TEX_SIZE = 128;

/** Real geometry and vertex-stage spectral cascade work per quality tier. */
const OCEAN_TIERS = Object.freeze([
  { segments: 180, waves: 10 },
  { segments: 128, waves: 6 },
  { segments: 80, waves: 3 },
]);

function createCloudPlaceholderTexture() {
  const tex = new DataTexture(new Uint8Array([122, 168, 224, 255]), 1, 1, RGBAFormat, UnsignedByteType);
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
  const nearX = 64;
  const nearY = 108;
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
 * Shared midday sky radiance with analytic two-layer daylight clouds (bright
 * sunlit white cumulus with cool blue-grey undersides + delicate high cirrus
 * veil) and optional Cloud Lab volumetric midday cumulus blend. Uses the
 * pre-baked tileable micro-texture so it incurs zero extra fBM/vnoise cost.
 */
function evalOceanSkyLinear(dir, u, cloudTexNode = null, uCloudReady = null, microTexNode = null) {
  const bg = BACKDROPS.ocean.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const skyLin = atmosphereScattering(dir, sunDir, botLin, midLin, topLin, glowLin, 0.72).toVar();

  const cosT = clamp(dot(dir, sunDir), -1.0, 1.0);
  const sunDot = max(cosT, 0.0);
  // Crisp midday solar aureole + subtle marine horizon brightening.
  const aureole = pow(sunDot, 10.0).mul(0.22).add(pow(sunDot, 64.0).mul(0.45));
  skyLin.addAssign(glowLin.mul(aureole).mul(smoothstep(-0.04, 0.10, dir.y)));

  // Two-layer midday clouds (sunlit white cumulus + high wispy cirrus).
  if (microTexNode) {
    const mu = max(elev, 0.04);
    const driftT = u.uTime.mul(0.0018);
    const sunStep = sunDir.xz.div(max(length(sunDir.xz), 1e-4));
    const sunWhite = vec3(1.0, 0.99, 0.96);

    // Fair-weather midday cumulus puffs.
    const loPlane = dir.xz.div(mu).mul(0.095).add(vec2(driftT, driftT.mul(0.32)));
    const loFar = smoothstep(0.025, 0.18, elev).mul(float(1.0).sub(smoothstep(0.76, 0.99, elev).mul(0.30)));
    const loSample = texture(microTexNode, loPlane);
    const loDetail = texture(microTexNode, loPlane.mul(2.4).add(vec2(0.31, 0.67))).r;
    const loDensity = clamp(loSample.b.mul(0.70).add(loDetail.mul(0.40)).sub(0.50).mul(2.35), 0.0, 1.0).mul(loFar);

    const loSunSample = texture(microTexNode, loPlane.add(sunStep.mul(0.022)));
    const loSunD = clamp(loSunSample.b.mul(0.84).add(loSunSample.r.mul(0.24)).sub(0.50).mul(2.2), 0.0, 1.0).mul(loFar);
    const loRim = clamp(loDensity.sub(loSunD).mul(2.6), 0.0, 1.0);
    const loTau = loDensity.mul(2.2);
    const loAlpha = float(1.0).sub(exp(loTau.negate()));
    const loTs = exp(loDensity.mul(0.55).add(loSunD.mul(1.05)).negate().mul(1.25));

    const ph = mix(hgPhase(cosT, float(0.68)), hgPhase(cosT, float(-0.18)), 0.30);
    const fwd = smoothstep(-0.25, 0.78, cosT);
    const silver = sunWhite.mul(loTs).mul(ph).mul(mix(loAlpha.mul(0.40), loTau.mul(exp(loTau.negate())).mul(1.4), fwd)).mul(0.50);
    const topLit = sunWhite.mul(loRim.mul(0.65).add(0.42)).mul(mix(float(1.0), loTs, 0.42)).mul(loAlpha);
    const baseAmb = mix(midLin, topLin, 0.35).mul(loAlpha).mul(float(1.0).sub(loDensity.mul(0.28))).mul(0.68);
    const loCol = silver.add(topLit.mul(0.95)).add(baseAmb);
    const loVis = exp(float(0.042).div(mu).negate());

    // Delicate high-altitude midday cirrus wisps.
    const hiPlane = dir.xz.div(mu).mul(0.050).add(vec2(driftT.mul(0.40), 0.17));
    const hiFar = smoothstep(0.04, 0.22, elev);
    const hiTex = texture(microTexNode, hiPlane);
    const hiDensity = clamp(hiTex.a.mul(0.66).add(hiTex.b.mul(0.34)).sub(0.56).mul(2.0), 0.0, 1.0).mul(hiFar);
    const hiAlpha = clamp(hiDensity.mul(0.38), 0.0, 0.55);
    const hiLit = mix(botLin.mul(0.95), sunWhite.mul(1.15), fwd.mul(0.45).add(0.35)).mul(hiAlpha);
    const hiVis = exp(float(0.022).div(mu).negate());

    const cloudRgb = loCol.mul(loVis).add(hiLit.mul(hiVis).mul(float(1.0).sub(loAlpha)));
    const cloudHidden = clamp(loAlpha.mul(loVis).add(hiAlpha.mul(hiVis).mul(float(1.0).sub(loAlpha))), 0.0, 0.90);
    skyLin.assign(skyLin.mul(float(1.0).sub(cloudHidden)).add(cloudRgb));
  }

  if (cloudTexNode && uCloudReady) {
    const az = atan(dir.x, dir.z.negate());
    const domeU = clamp(az.div(Math.PI).mul(0.5).add(0.5), 0.002, 0.998);
    const domeV = clamp(pow(elev, 0.72).mul(0.90).add(0.05), 0.002, 0.998);
    const volSrgb = texture(cloudTexNode, vec2(domeU, domeV)).rgb;
    const volLin = invToneFit(fromSRGB(volSrgb), u.uExposure);
    const volMask = clamp(uCloudReady, 0.0, 1.0).mul(smoothstep(0.02, 0.16, elev));
    skyLin.assign(mix(skyLin, volLin, volMask.mul(0.48)));
  }

  return skyLin.mul(OCEAN_RENDER_PARAMS.lightScale);
}

/** The policy fog colour, dimmed in linear space by `OCEAN_RENDER_PARAMS.lightScale`. */
function oceanFogCol(u) {
  return toSRGB(fromSRGB(u.uFogColor).mul(OCEAN_RENDER_PARAMS.lightScale));
}

/** `finish` from backdropcommon with the ocean's dimmed fog colour. */
function finishOcean(linearColor, u) {
  const fogDepth = negate(positionView.z);
  const cBase = toSRGB(toneFit(linearColor, u.uExposure));
  const fogEnd = min(u.uFogFar.mul(2.4), 650.0);
  const f = smoothstep(u.uFogNear, fogEnd, fogDepth);
  const fog = f.mul(float(2.0).sub(f));
  const cFog = mix(cBase, oceanFogCol(u), fog);
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(cFog.add(dither), 1.0);
}

/** Build the crisp midday ocean sky dome seamlessly meeting horizon aerial haze. */
function buildOceanSky(_ctx, u, cloudTexNode = null, uCloudReady = null, microTexNode = null) {
  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const skyLin = evalOceanSkyLinear(dir, u, cloudTexNode, uCloudReady, microTexNode);

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const horizonFog = exp(elev.mul(elev).negate().mul(34.0)).mul(0.76)
    .add(float(1.0).sub(smoothstep(0.0, 0.16, elev)).mul(0.14));
  const fogDim = oceanFogCol(u);
  const col = mix(skySrgb, fogDim, clamp(horizonFog, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Build the limb-darkened midday solar disc billboard aligned on the glitter axis. */
function buildOceanSun(_ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.ocean.background.glow.color);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const discR = float(0.22);
  const x = min(r.div(discR), 1.0);
  const mu = sqrt(max(float(1.0).sub(x.mul(x)), 0.0));
  // Solar limb darkening matching web-ocean's sunDisk() coefficients.
  const limb = vec3(1.0, 1.0, 1.0).sub(vec3(0.397, 0.503, 0.652).mul(float(1.0).sub(mu)));
  const discEdge = smoothstep(discR.add(0.025), discR.sub(0.025), r);
  const halo = exp(r.mul(r).negate().mul(6.0)).mul(0.45);
  const rimFade = smoothstep(1.0, 0.42, r);

  const sunScale = OCEAN_RENDER_PARAMS.lightScale;
  const sunCore = vec3(1.0, 0.98, 0.93).mul(limb).mul(discEdge.mul(3.0 * sunScale));
  const sunGlow = vec3(...glowLin).mul(halo.mul(1.05 * sunScale));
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

  // Natural open-ocean amplitude envelope (no near-camera bloat or premature mid-field flattening).
  const nearLift = mix(float(1.08), float(0.72), smoothstep(25.0, 165.0, camDist));
  const farFlat = float(1.0).sub(smoothstep(180.0, 420.0, camDist));
  const energyScale = seaState.mul(float(1.0).add(energy.mul(0.65)));

  // Traveling ocean swell sets (wave-group packets) so wave amplitude rises & subsides organically.
  const groupEnv = sin(dot(pos.xy, vec2(0.16, -0.987)).mul(0.036).sub(t.mul(0.38))).mul(0.24).add(0.88);

  // Subtle low-frequency dispersion warp breaks residual periodicity across cascades.
  const wA = pos.x.mul(0.053).add(pos.y.mul(0.031)).add(t.mul(0.14));
  const wB = pos.x.mul(0.037).sub(pos.y.mul(0.061)).sub(t.mul(0.11));
  const phaseWarp = sin(wA).mul(1.08).add(cos(wB).mul(0.84));
  const warpDx = cos(wA).mul(1.08 * 0.053).sub(sin(wB).mul(0.84 * 0.037));
  const warpDy = cos(wA).mul(1.08 * 0.031).add(sin(wB).mul(0.84 * 0.061));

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
    const sharp = float(0.22).mul(bandAtten);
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
    const jScale = s.negate().mul(orbAmp).mul(w.freq).mul(0.95);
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

  return vec3(pos.x.add(dxOrb), pos.y.add(dyOrb), pos.z.add(h).sub(OCEAN_RENDER_PARAMS.waterDrop));
}

/**
 * Fragment stage:
 *   - 3-cascade drifting 2D JONSWAP IFFT spectral slopes & hardware mip-mapped
 *     LEAN second moments (zero diagonal-normal artifacts, exact sub-pixel
 *     anisotropic roughness at all distances)
 *   - Wind gusts ("cat's paws") modulating fine capillary wavelets
 *   - Full-strength midday anisotropic Gaussian sun glitter + Smith masking +
 *     Schlick Fresnel
 *   - Grazing-angle visible-facet sky reflection & roughness-filtered blur
 *   - Deep sapphire upwelling body + backlit & zenith-transmitted turquoise SSS
 *   - Crest-locked breaking whitecaps (vertex Jacobian + fragment spectral
 *     convergence) + persistent downwind trails + "swiss-cheese" bubble lace
 *   - Seamless midday marine aerial perspective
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
  derivTexNode = null,
  momentTexNode = null,
  oceanUniforms = null,
) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vViewDepth, fogDepth);
  const xz = positionWorld.xz;
  const t = oceanUniforms ? oceanUniforms.uChopPhase : u.uTime;
  const foamP = oceanUniforms ? oceanUniforms.uFoamPhase : u.uTime.mul(0.42);
  const windDir = vec2(OCEAN_RENDER_PARAMS.windDir[0], OCEAN_RENDER_PARAMS.windDir[1]);

  // Wind gusts ("cat's paws"): low-frequency patches calming or roughening capillary ripples.
  const gustWarp = vec2(
    sin(xz.y.mul(0.05).sub(t.mul(0.20))).mul(0.35),
    cos(xz.x.mul(0.045).add(t.mul(0.15))).mul(0.35),
  );
  const gustFbm = ctx.fbm(ROT.mul(vec2(xz.x.mul(0.032), xz.y.mul(0.032)).add(gustWarp).sub(windDir.mul(t.mul(0.04)))));
  const gustTex = microTexNode
    ? texture(microTexNode, xz.mul(0.010).sub(windDir.mul(u.uTime.mul(0.004)))).b
    : float(0.55);
  const gustN = gustTex.mul(0.65).add(gustFbm.mul(0.35));
  const gust = mix(float(0.45), float(1.30), smoothstep(0.26, 0.76, gustN));

  const foamNoise = ctx.vnoise(vec2(xz.x.mul(0.34), xz.y.mul(0.38).add(3.7).sub(foamP)));

  const nearDetail = float(1.0).sub(smoothstep(55.0, 340.0, viewDist));
  const farBandFade = float(1.0).sub(smoothstep(140.0, 380.0, viewDist));

  // ---- 3-cascade 2D spectral slopes & mip-mapped LEAN second moments ----
  const slopeMax = float(OCEAN_RENDER_PARAMS.slopeMax);
  const specSlX = float(0.0).toVar();
  const specSlZ = float(0.0).toVar();
  const leanVarX = float(0.0).toVar();
  const leanVarZ = float(0.0).toVar();
  const leanCovXZ = float(0.0).toVar();
  const specHeight = float(0.5).toVar();
  const specCrest = float(0.45).toVar();

  if (derivTexNode && momentTexNode) {
    // Cascade 1: Medium wind-waves (~28 u patch), aligned with wind.
    const w1 = float(0.44);
    const uv1 = xz.mul(0.036).sub(windDir.mul(t.mul(0.022)));
    const d1 = texture(derivTexNode, uv1);
    const m1 = texture(momentTexNode, uv1);
    const s1x = d1.r.mul(2.0).sub(1.0);
    const s1z = d1.g.mul(2.0).sub(1.0);
    const k1 = w1.mul(slopeMax);
    const k1sq = k1.mul(k1);
    specSlX.addAssign(s1x.mul(k1));
    specSlZ.addAssign(s1z.mul(k1));
    leanVarX.addAssign(max(m1.r.sub(s1x.mul(s1x)), 0.0).mul(k1sq));
    leanVarZ.addAssign(max(m1.g.sub(s1z.mul(s1z)), 0.0).mul(k1sq));
    leanCovXZ.addAssign(m1.b.mul(2.0).sub(1.0).sub(s1x.mul(s1z)).mul(k1sq));

    // Cascade 2: Short pyramidal chop (~9.3 u patch), rotated +90 deg to break any tiling.
    const w2 = float(0.36);
    const xzRot2 = vec2(xz.y, xz.x.negate());
    const uv2 = xzRot2.mul(0.107).sub(vec2(windDir.y, windDir.x.negate()).mul(t.mul(0.044))).add(vec2(0.37, 0.71));
    const d2 = texture(derivTexNode, uv2);
    const m2 = texture(momentTexNode, uv2);
    const s2u = d2.r.mul(2.0).sub(1.0);
    const s2v = d2.g.mul(2.0).sub(1.0);
    const k2 = w2.mul(slopeMax);
    const k2sq = k2.mul(k2);
    // Chain rule for (u, v) = (z, -x): d/dx = -d/dv, d/dz = d/du.
    specSlX.addAssign(s2v.negate().mul(k2));
    specSlZ.addAssign(s2u.mul(k2));
    const v2u = max(m2.r.sub(s2u.mul(s2u)), 0.0);
    const v2v = max(m2.g.sub(s2v.mul(s2v)), 0.0);
    const c2uv = m2.b.mul(2.0).sub(1.0).sub(s2u.mul(s2v));
    leanVarX.addAssign(v2v.mul(k2sq));
    leanVarZ.addAssign(v2u.mul(k2sq));
    leanCovXZ.addAssign(c2uv.negate().mul(k2sq));

    // Cascade 3: Fine capillary wavelets (~3.2 u patch), rotated 35 deg & gust-modulated.
    const c3 = 0.819152; // cos(35 deg)
    const s3 = 0.573576; // sin(35 deg)
    const w3 = float(0.25).mul(gust);
    const xzRot3 = vec2(xz.x.mul(c3).add(xz.y.mul(s3)), xz.x.mul(-s3).add(xz.y.mul(c3)));
    const uv3 = xzRot3.mul(0.31).sub(vec2(0.62, 0.78).mul(t.mul(0.072))).add(vec2(0.19, 0.53));
    const d3 = texture(derivTexNode, uv3);
    const m3 = texture(momentTexNode, uv3);
    const s3u = d3.r.mul(2.0).sub(1.0);
    const s3v = d3.g.mul(2.0).sub(1.0);
    const k3 = w3.mul(slopeMax);
    const k3sq = k3.mul(k3);
    // Chain rule for 35 deg rotation: d/dx = c*du - s*dv, d/dz = s*du + c*dv.
    specSlX.addAssign(s3u.mul(c3).sub(s3v.mul(s3)).mul(k3));
    specSlZ.addAssign(s3u.mul(s3).add(s3v.mul(c3)).mul(k3));
    const v3u = max(m3.r.sub(s3u.mul(s3u)), 0.0);
    const v3v = max(m3.g.sub(s3v.mul(s3v)), 0.0);
    const c3uv = m3.b.mul(2.0).sub(1.0).sub(s3u.mul(s3v));
    leanVarX.addAssign(v3u.mul(c3 * c3).add(v3v.mul(s3 * s3)).sub(c3uv.mul(2.0 * c3 * s3)).mul(k3sq));
    leanVarZ.addAssign(v3u.mul(s3 * s3).add(v3v.mul(c3 * c3)).add(c3uv.mul(2.0 * c3 * s3)).mul(k3sq));
    leanCovXZ.addAssign(v3u.sub(v3v).mul(c3 * s3).add(c3uv.mul(c3 * c3 - s3 * s3)).mul(k3sq));

    specHeight.assign(d1.b.mul(0.58).add(d2.b.mul(0.42)));
    specCrest.assign(d1.a.mul(0.55).add(d2.a.mul(0.45)));
  }

  // Subtle MIDI key-ripple wake right beneath active piano keys.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const keyX = keyGlow(xz.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  const keyRipple = sin(xz.y.mul(3.4).sub(u.uTime.mul(5.8)))
    .mul(keyV)
    .mul(energy.mul(0.7).add(0.3))
    .mul(0.14)
    .mul(farBandFade);

  // Combine macro vertex slopes with 3-cascade 2D spectral slopes.
  const vN = normalize(vWaveNormal);
  const macroN = normalize(mix(vec3(0.0, 1.0, 0.0), vN, farBandFade.mul(0.88).add(0.12)));
  const slMacro = vec2(macroN.x.negate(), macroN.z.negate()).div(max(macroN.y, 0.16));
  const sl = vec2(
    slMacro.x.add(specSlX).sub(keyRipple.mul(0.45)),
    slMacro.y.add(specSlZ).sub(keyRipple),
  );
  const N = normalize(vec3(sl.x.negate(), 1.0, sl.y.negate()));

  const viewRay = normalize(positionWorld.sub(cameraPosition)); // camera -> surface
  const V = viewRay.negate();                                   // surface -> camera
  const sunDir = normalize(u.uSunDir);
  // Bright crisp midday solar irradiance.
  const sunE = vec3(1.0, 0.97, 0.90).mul(9.2 * OCEAN_RENDER_PARAMS.lightScale);

  // ---- Hardware mip-mapped LEAN covariance + screen-space specular AA ----
  const dsx = dFdx(sl);
  const dsy = dFdy(sl);
  const aaRaw = vec3(
    dsx.x.mul(dsx.x).add(dsy.x.mul(dsy.x)),
    dsx.y.mul(dsx.y).add(dsy.y.mul(dsy.y)),
    dsx.x.mul(dsx.y).add(dsy.x.mul(dsy.y)),
  ).mul(0.5);
  const aaScale = min(float(1.0), float(0.025).div(max(max(aaRaw.x, aaRaw.y), 1e-8)));
  const unres = float(OCEAN_RENDER_PARAMS.unresolvedVariance)
    .add(float(OCEAN_RENDER_PARAMS.farSheenVariance).mul(smoothstep(45.0, 280.0, viewDist)))
    .mul(mix(float(0.75), float(1.25), smoothstep(0.28, 0.76, gustN)));
  const cov = vec3(
    unres.add(leanVarX).add(aaRaw.x.mul(aaScale)),
    unres.add(leanVarZ).add(aaRaw.y.mul(aaScale)),
    leanCovXZ.add(aaRaw.z.mul(aaScale)),
  );

  // ---- Anisotropic Gaussian midday sun glitter with Smith masking ----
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
  const spec = min(specRaw.mul(0.42), vec3(7.5, 7.2, 6.8));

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
  const R = normalize(vec3(Rraw.x, abs(Rraw.y).mul(0.38).add(max(Rraw.y, 0.0).mul(0.62)).add(0.002), Rraw.z));
  const skyReflSharp = evalOceanSkyLinear(R, u, cloudTexNode, uCloudReady, microTexNode);
  const skyHz = evalOceanSkyLinear(normalize(vec3(R.x, 0.14, R.z)), u, cloudTexNode, uCloudReady, microTexNode);
  const refl = mix(skyReflSharp, skyHz, clamp(sig.mul(3.0), 0.0, 0.62));

  // Preserve individual wave-facet Fresnel contrast (crisp dark sapphire troughs vs bright sky reflections).
  const nF = normalize(mix(N, vec3(0.0, 1.0, 0.0), 0.24));
  const Fr = fresnelWater(max(dot(nF, V), 0.0));

  // ---- Midday ocean body: deep sapphire upwelling + translucent turquoise crest SSS ----
  const skyUp = evalOceanSkyLinear(vec3(0.0, 1.0, 0.0), u, null, null, null);
  const skyHemi = mix(skyUp, skyHz, 0.48);
  const waterCol = vec3(...OCEAN_RENDER_PARAMS.waterBody);
  const sssCol = vec3(...OCEAN_RENDER_PARAMS.sssColor);

  const body = waterCol.mul(skyHemi.mul(1.75).add(sunE.mul(max(sunDir.y, 0.08)).mul(0.36))).toVar();
  const crestLift = clamp(vWaveHeight.add(specHeight.sub(0.5).mul(0.85)).sub(0.08).div(1.35), 0.0, 1.0);
  const toSun = max(dot(sunDir, viewRay), 0.0);
  const thin = pow(clamp(float(0.55).sub(dot(sunDir, N).mul(0.45)), 0.0, 1.0), 2.2);
  // Both backlit wave transmission and high-sun zenith crest translucency.
  const sunScatter = pow(toSun, 2.8).mul(0.82).add(max(sunDir.y, 0.0).mul(0.34));
  const sssK = float(OCEAN_RENDER_PARAMS.sssStrength)
    .mul(crestLift.mul(crestLift))
    .mul(sunScatter)
    .mul(thin)
    .mul(exp(viewDist.div(240.0).negate()));
  body.addAssign(sssCol.mul(sunE.mul(0.32)).mul(sssK));
  // Subtle turquoise scatter on steep sunlit spectral ridges.
  body.addAssign(vec3(0.004, 0.042, 0.068).mul(vWaveCrest.mul(0.6).add(specHeight.mul(0.4))).mul(farBandFade));

  // ---- Crest-locked whitecaps + persistent downwind trails + bubble lace ----
  const foamSample = foamTexNode
    ? texture(foamTexNode, xz.mul(0.018).add(vec2(specSlX.mul(0.03), specSlZ.mul(0.03))))
    : vec4(0.0, 0.0, 0.0, 1.0);
  const vBreak = clamp(
    float(OCEAN_RENDER_PARAMS.foamJacobianThreshold).sub(vJacobian).mul(OCEAN_RENDER_PARAMS.foamJacobianGain),
    0.0,
    1.0,
  );
  const sBreak = clamp(specCrest.sub(0.58).mul(2.8), 0.0, 1.0).mul(smoothstep(0.34, 0.78, vWaveCrest));
  const instFresh = clamp(max(vBreak, sBreak.mul(0.85)), 0.0, 1.0);
  // Gate advected persistent trails by crest proximity so foam rides swells instead of floating in troughs.
  const crestGate = smoothstep(0.28, 0.80, vWaveCrest.mul(0.62).add(specHeight.mul(0.38)));
  const advectedTrail = foamSample.r.mul(crestGate);
  const coverBase = clamp(
    max(advectedTrail.mul(0.85), instFresh.mul(0.95)).add(foamSample.g.mul(crestGate).mul(0.35)).mul(OCEAN_RENDER_PARAMS.foamIntensity),
    0.0,
    1.40,
  );

  // Wind-aligned streaks break aging foam into elongated windrows while fresh crests stay dense.
  const ws = vec2(dot(xz, windDir), dot(xz, vec2(windDir.y.negate(), windDir.x)));
  const streak = microTexNode
    ? texture(microTexNode, ws.mul(vec2(0.032, 0.105))).a
    : foamNoise;
  const freshK = clamp(foamSample.g.mul(crestGate).mul(1.2).add(instFresh), 0.0, 1.0);
  const cover = coverBase.mul(mix(smoothstep(0.26, 0.76, streak).mul(1.42), float(1.0), freshK)).mul(nearDetail);

  // Two-scale "swiss-cheese" bubble-lace pattern with analytic fwidth anti-aliasing.
  const patA = microTexNode ? texture(microTexNode, xz.mul(0.22).add(vec2(u.uTime.mul(0.012), 0.0))).r : foamNoise;
  const patB = microTexNode ? texture(microTexNode, xz.mul(0.72).add(vec2(0.37, 0.71))).g : foamNoise;
  const pat = patA.mul(0.72).add(patB.mul(0.28)).mul(float(0.88).add(foamNoise.mul(0.24)));
  const fw = fwidth(pat).add(0.03);
  const soft = float(0.04).add(float(1.0).sub(clamp(cover, 0.0, 1.0)).mul(0.14));
  const fm = smoothstep(float(1.0).sub(cover).sub(fw).sub(soft), float(1.0).sub(cover).add(fw).add(soft), pat);
  const foamMaskBase = clamp(fm.mul(smoothstep(0.0, 0.45, cover)), 0.0, 1.0)
    .mul(float(0.70).add(smoothstep(0.3, 0.9, cover).mul(0.30)));
  const foamMask = max(
    foamMaskBase,
    smoothstep(0.38, 0.90, freshK).mul(smoothstep(0.24, 0.62, pat.add(0.24))).mul(0.92).mul(nearDetail),
  );

  // Submerged aerated turquoise bubbles brighten water right beneath foam patches.
  body.addAssign(sssCol.mul(sunE.mul(0.04).add(skyHemi.mul(0.40))).mul(clamp(cover, 0.0, 1.0)));
  body.addAssign(vec3(0.06, 0.30, 0.32).mul(skyUp).mul(freshK).mul(0.30).mul(nearDetail));

  // Crisp midday whitecap albedo with bubbly micro-variation + daylight sun & sky ambient.
  const bub = microTexNode ? texture(microTexNode, xz.mul(1.70).add(vec2(0.21, 0.53))).g : foamNoise;
  const foamAlb = vec3(0.92, 0.95, 0.98).mul(float(0.80).add(bub.mul(0.26)));
  const foamAmbLuma = dot(skyHemi, vec3(0.2126, 0.7152, 0.0722));
  const foamAmbN = mix(skyHemi, vec3(foamAmbLuma, foamAmbLuma, foamAmbLuma), 0.72);
  const foamLit = foamAlb.mul(sunE.mul(max(dot(N, sunDir), 0.0)).mul(0.14).add(foamAmbN.mul(1.32)));

  // Combine water body, Fresnel sky reflection, and midday Gaussian sun glitter.
  const reflScale = OCEAN_RENDER_PARAMS.reflectionScale;
  const col = body.mul(float(1.0).sub(Fr)).add(refl.mul(Fr).mul(reflScale)).add(spec.mul(reflScale)).toVar();

  // Subtle MIDI aqua wake & key-responsive glitter shimmer beneath active keys.
  const wakeBand = exp(xz.y.add(6.0).div(22.0).mul(xz.y.add(6.0).div(22.0)).negate());
  const bioPulse = smoothstep(0.42, 0.90, vWaveCrest.mul(0.65).add(specHeight.mul(0.35)));
  col.addAssign(vec3(0.04, 0.28, 0.36).mul(keyV).mul(wakeBand).mul(bioPulse).mul(energy.mul(0.65).add(0.35)).mul(0.24));
  const sheen = pow(max(dot(N, Hv), 0.0), 32.0);
  col.addAssign(sunE.mul(0.18).mul(sheen.mul(0.12).add(spec.mul(0.08))).mul(energy.mul(0.55).add(keyV.mul(0.45))).mul(float(1.0).sub(foamMask.mul(0.7))));

  // Blend crisp whitecaps on top of water & glitter.
  col.assign(mix(col, foamLit, clamp(foamMask.mul(0.95), 0.0, 0.95)));

  // ---- Exponential midday marine aerial perspective seamlessly meeting horizon sky ----
  const fogExt = vec3(...OCEAN_RENDER_PARAMS.fogExtinction);
  const T = exp(fogExt.mul(viewDist).negate());
  const hzDir = normalize(vec3(viewRay.x, 0.004, viewRay.z));
  const fogCol = evalOceanSkyLinear(hzDir, u, null, null, null);
  col.assign(col.mul(T).add(fogCol.mul(vec3(1.0, 1.0, 1.0).sub(T))));

  return finishOcean(col, u);
}

/** Construct a water MeshBasicNodeMaterial with `waveCount` summed spectral cascades. */
function createWaterMaterial(
  u,
  waveCount,
  cloudTexNode,
  uCloudReady,
  foamTexNode,
  microTexNode,
  derivTexNode,
  momentTexNode,
  oceanUniforms,
) {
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
    cloudTexNode, uCloudReady, foamTexNode, microTexNode, derivTexNode, momentTexNode, oceanUniforms,
  ))();

  setBloomEmissive(mat, Fn(() => {
    const V = normalize(cameraPosition.sub(positionWorld));
    const H = normalize(normalize(u.uSunDir).add(V));
    const ndoth = max(dot(normalize(vWaveNormal), H), 0.0);
    const glint = pow(ndoth, 220.0).mul(1.75).mul(float(1.0).sub(smoothstep(110.0, 320.0, vViewDepth)));
    const glintCol = vec3(1.0, 0.98, 0.92);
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

    // Pre-baked hardware mip-mapped 2D JONSWAP spectral slope & LEAN moment maps.
    this._derivTex = null;
    this._derivTexNode = null;
    this._momentTex = null;
    this._momentTexNode = null;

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
    this._microTex.minFilter = LinearMipmapLinearFilter;
    this._microTex.generateMipmaps = true;
    this._microTex.needsUpdate = true;
    this._ownedTextures.add(this._microTex);
    this._microTexNode = texture(this._microTex).setName('uOceanMicroTex');

    const spectral = buildOceanSpectralMaps(SPECTRAL_TEX_SIZE);
    this._derivTex = new DataTexture(spectral.derivData, spectral.size, spectral.size, RGBAFormat, UnsignedByteType);
    this._derivTex.colorSpace = NoColorSpace;
    this._derivTex.wrapS = RepeatWrapping;
    this._derivTex.wrapT = RepeatWrapping;
    this._derivTex.magFilter = LinearFilter;
    this._derivTex.minFilter = LinearMipmapLinearFilter;
    this._derivTex.generateMipmaps = true;
    this._derivTex.needsUpdate = true;
    this._ownedTextures.add(this._derivTex);
    this._derivTexNode = texture(this._derivTex).setName('uOceanDerivTex');

    this._momentTex = new DataTexture(spectral.momentData, spectral.size, spectral.size, RGBAFormat, UnsignedByteType);
    this._momentTex.colorSpace = NoColorSpace;
    this._momentTex.wrapS = RepeatWrapping;
    this._momentTex.wrapT = RepeatWrapping;
    this._momentTex.magFilter = LinearFilter;
    this._momentTex.minFilter = LinearMipmapLinearFilter;
    this._momentTex.generateMipmaps = true;
    this._momentTex.needsUpdate = true;
    this._ownedTextures.add(this._momentTex);
    this._momentTexNode = texture(this._momentTex).setName('uOceanMomentTex');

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
      this._derivTexNode,
      this._momentTexNode,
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

  /** Zero-allocation per-frame update integrating spectral swell phases, dual-channel foam, and midday clouds. */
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
        ctx, u, vec3(0, 1, 0), float(0.5), float(0.0), float(1.0), float(50.0), null, null, null, null, null, null, null,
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
    this._derivTex = null;
    this._derivTexNode = null;
    this._momentTex = null;
    this._momentTexNode = null;
    this._uCloudReady.value = 0;
    this._waterMesh = null;
    this._builtTier = -1;
    super.dispose();
  }
}
