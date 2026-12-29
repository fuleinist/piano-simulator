import * as THREE from 'three';
import { DataTexture, LinearFilter, MeshBasicNodeMaterial, NoColorSpace, RGBAFormat, UnsignedByteType } from 'three/webgpu';
import {
  Fn, abs, atan, cameraPosition, clamp, cos, dot, exp, float, fract, fwidth,
  length, max, min, mix, negate, normalize, positionLocal, positionView,
  positionWorld, pow, reflect, screenCoordinate, sin, smoothstep, sqrt, step,
  texture, uniform, uv, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  ROT, aerialPerspective, createContext, fromSRGB, hash12, invToneFit,
  toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, createSunDiscMesh, hexToSceneLinear,
  measureBuilders, setBloomEmissive,
} from './base.js';
import { createCloudRenderer as defaultCreateCloudRenderer } from '../cloudlab/index.mjs';
import { cloudLabSimParams, stepCloudLabMotion } from '../cloudlabpolicy.js';
import {
  LAKE_CLOUD_DEFAULTS,
  lakeCloudTierConfig,
  lakeRidgeHeight,
  stepLakeMotion,
} from '../lakepolicy.js';

// 3D golden-hour reflective mirror salt lake built inside the plate's own frame
// (+X across the keyboard, +Y toward the horizon = world -Z, +Z up = world +Y).
// Upgraded with:
//   - Shared Cloud Lab volumetric golden-hour sky buffer sampled 1:1 by BOTH
//     the sky dome and the mirror lake reflection (with seamless analytic fallback).
//   - Dual-layer 3D panoramic mountain ridges (far snow-dusted alpine peaks +
//     closer indigo foothills) separated by slow-drifting valley mist, mirrored
//     1:1 in the water.
//   - Polygonal Salar de Uyuni salt-crust desiccation cells in the foreground
//     shallows: raised crystalline salt ridges enclosing glass-flat brine pools.
//   - Monotonic C¹ cat's-paw wind breeze patches drifting across the calm mirror
//     surface with slope-damped golden sun pillar reflections.

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 82;
const MOUNTAIN_RADIUS = 440;
const MOUNTAIN_BASE_Z = -4.0;
const MOUNTAIN_HEIGHT = 88.0;
const FOOTHILL_RADIUS = 370;
const FOOTHILL_BASE_Z = -3.0;
const FOOTHILL_HEIGHT = 50.0;

/** Slow, coherent directional water-flow parameters for the mirror lake surface. */
export const LAKE_FLOW_DIR = Object.freeze({ x: 0.82, y: 0.57 });
export const LAKE_FLOW_SPEED = 0.38;
export const LAKE_RIPPLE_SPEED = 0.62;

/** Real geometry detail per quality tier (objects stay constant; triangles scale down). */
const LAKE_TIERS = Object.freeze([
  { surfaceSegments: 160, mountainSegments: 160, foothillSegments: 120 },
  { surfaceSegments: 112, mountainSegments: 112, foothillSegments: 84 },
  { surfaceSegments: 72, mountainSegments: 64, foothillSegments: 48 },
]);

function createCloudPlaceholderTexture() {
  const tex = new DataTexture(new Uint8Array([235, 184, 140, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  tex.colorSpace = NoColorSpace;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Shared panoramic distant alpine mountain ridge profile (in `[0.04, 1.0]`) as a
 * function of azimuth `theta = atan(worldX, -worldZ)`.
 */
function ridgeProfileTSL(theta) {
  const rightRange = exp(pow(theta.sub(0.24).div(0.34), 2.0).negate());
  const leftRange = exp(pow(theta.add(0.46).div(0.38), 2.0).negate()).mul(0.55);
  const farFlanks = float(0.18).add(sin(theta.mul(3.0).add(0.7)).mul(0.08));
  const peaks = sin(theta.mul(9.0).sub(0.6)).mul(0.36)
    .add(cos(theta.mul(17.0).add(1.1)).mul(0.20))
    .add(sin(theta.mul(29.0).sub(2.2)).mul(0.09))
    .mul(0.5).add(0.5);
  const sunSaddle = float(1.0).sub(exp(pow(theta.add(0.13).div(0.12), 2.0).negate()).mul(0.55));
  const envelope = max(rightRange, leftRange).mul(0.82).add(farFlanks).mul(sunSaddle);
  return clamp(envelope.mul(peaks.mul(0.72).add(0.28)), 0.04, 1.0);
}

/** Closer indigo foothill ridge profile in TSL matching `lakeRidgeHeight(theta, 1)`. */
function foothillProfileTSL(theta) {
  const rightFoot = exp(pow(theta.sub(0.38).div(0.42), 2.0).negate()).mul(0.72);
  const leftFoot = exp(pow(theta.add(0.54).div(0.36), 2.0).negate()).mul(0.62);
  const baseRoll = float(0.14).add(sin(theta.mul(4.0).sub(0.5)).mul(0.06));
  const detail = sin(theta.mul(11.0).add(1.4)).mul(0.34)
    .add(cos(theta.mul(21.0).sub(0.8)).mul(0.22))
    .add(sin(theta.mul(33.0).add(0.5)).mul(0.08))
    .mul(0.5).add(0.5);
  const sunGap = float(1.0).sub(exp(pow(theta.add(0.13).div(0.18), 2.0).negate()).mul(0.72));
  const env = max(rightFoot, leftFoot).mul(0.78).add(baseRoll).mul(sunGap);
  return clamp(env.mul(detail.mul(0.68).add(0.32)), 0.04, 1.0);
}

/** Graded mirror-lake mesh dense beneath and in front of the piano, reaching `±halfExtent`. */
function createLakeSurfaceGeometry(segments, halfExtent) {
  const geo = new THREE.PlaneGeometry(2, 2, segments, segments);
  const pos = geo.attributes.position;
  const nearX = 58;
  const nearY = 54;
  const farX = Math.max(100, halfExtent - nearX);
  const farY = Math.max(100, halfExtent - nearY);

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
 * 3D panoramic distant mountain silhouette ring in plate frame:
 * local `(x, y, z)` maps to world `(x, PLATE_Y + z, -y)` so `theta = 0` sits
 * straight ahead at `+Y` (world `-Z`).
 */
function createMountainRingGeometry(segments, radius = MOUNTAIN_RADIUS, baseZ = MOUNTAIN_BASE_Z, height = MOUNTAIN_HEIGHT, layer = 0) {
  const geo = new THREE.PlaneGeometry(1, 1, segments, 2);
  const pos = geo.attributes.position;
  const uvAttr = geo.attributes.uv;

  for (let i = 0; i < pos.count; i++) {
    const u = uvAttr.getX(i);
    const v = uvAttr.getY(i);
    const theta = (u - 0.5) * Math.PI * 2;
    const ridgeH = lakeRidgeHeight(theta, layer) * height;
    const x = Math.sin(theta) * radius;
    const y = Math.cos(theta) * radius;
    const z = baseZ + v * (ridgeH - baseZ);
    pos.setXYZ(i, x, y, z);
  }
  pos.needsUpdate = true;
  return geo;
}

/**
 * Pure analytic polygonal Salar de Uyuni salt-crust ridge detector in plate XY
 * (zero extra noise/loop cost). Warps a 2-sublattice hexagonal Voronoi tiling
 * with gentle organic harmonics so foreground shallows form smooth hexagonal
 * salt rims enclosing flat brine mirror pools.
 */
function evalSaltPolygonRidge(pXY) {
  const scale = float(0.24);
  const warpX = sin(pXY.y.mul(0.21).add(0.4)).mul(0.26).add(cos(pXY.x.mul(0.17)).mul(0.14));
  const warpY = cos(pXY.x.mul(0.19).sub(0.7)).mul(0.26).add(sin(pXY.y.mul(0.23)).mul(0.14));
  const q = pXY.mul(scale).add(vec2(warpX, warpY));

  // True 2-sublattice hexagonal Voronoi tiling (avoids 3-axis triangular grid artifacts).
  const s = vec2(1.0, 1.7320508);
  const halfS = vec2(0.5, 0.8660254);
  const a = fract(q.div(s)).mul(s).sub(halfS);
  const b = fract(q.add(halfS).div(s)).mul(s).sub(halfS);
  const useA = step(dot(a, a), dot(b, b));
  const gv = mix(b, a, useA);

  // Smooth hexagonal distance from cell center (0.0) to hexagonal rim (0.5).
  const agv = abs(gv);
  const hexDist = max(agv.x, dot(agv, halfS));
  return smoothstep(0.38, 0.485, hexDist);
}

/**
 * Shared golden-hour sky + volumetric Cloud Lab canopy (with seamless analytic
 * fallback) in scene-linear space. Evaluated by BOTH the sky dome and the
 * mirror lake reflection so clouds, sunset gold undersides, and twilight
 * shadows reflect 1:1 across the water.
 */
function evalLakeSkyLinear(dir, ctx, u, isReflection = false, cloudTexNode = null, uCloudReady = null) {
  const bg = BACKDROPS.lake.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);
  const sunDot = max(dot(dir, sunDir), 0.0);

  const rayleighT = float(1.0).sub(exp(elev.negate().mul(10.5)));
  const zenithT = float(1.0).sub(exp(elev.negate().mul(6.0)));
  const lo = mix(botLin, midLin, smoothstep(0.0, 0.45, rayleighT));
  const sky = mix(lo, topLin, smoothstep(0.06, 0.58, zenithT)).toVar();

  const sunAureole = pow(sunDot, 96.0).mul(0.26);
  const horizonBand = exp(elev.mul(elev).negate().mul(140.0));
  const sunSpread = pow(sunDot, 3.0).mul(0.42).add(pow(sunDot, 12.0).mul(0.52));
  sky.addAssign(glowLin.mul(sunAureole));
  sky.addAssign(vec3(0.98, 0.54, 0.28).mul(horizonBand).mul(sunSpread).mul(0.32));

  // Perspective-projected analytic cloud canopy (always preserves ROT + uOctaves
  // and acts as the seamless fallback before Cloud Lab initializes or without WebGL 2).
  const proj = dir.xz.div(elev.add(0.145));
  const drift = vec2(u.uTime.mul(0.024), u.uTime.mul(0.014));
  const cloudP = ROT.mul(proj.mul(0.56)).add(drift);
  const baseNoise = ctx.fbm(cloudP);

  const streakUV = vec2(
    proj.x.mul(0.24).sub(proj.y.mul(0.46)).add(drift.x.mul(0.6)),
    proj.x.mul(0.72).add(proj.y.mul(0.32)).sub(drift.y.mul(0.5)),
  );
  const streakNoise = ctx.vnoise(streakUV);

  const sunWindow = exp(pow(proj.x.add(0.18).div(1.25), 2.0).add(pow(proj.y.add(1.65).div(1.35), 2.0)).negate());
  const overheadMass = smoothstep(0.08, 0.52, elev).mul(exp(pow(proj.x.div(2.2), 2.0).negate())).mul(0.34);
  const rightStreaks = smoothstep(0.35, 1.85, proj.x).mul(smoothstep(0.02, 0.34, elev))
    .mul(smoothstep(0.34, 0.76, streakNoise)).mul(0.45);
  const leftFlock = smoothstep(-0.25, -1.6, proj.x).mul(smoothstep(0.02, 0.38, elev)).mul(0.30);

  const rawDensity = baseNoise.mul(0.78).add(streakNoise.mul(0.24))
    .add(overheadMass).add(rightStreaks).add(leftFlock)
    .sub(sunWindow.mul(0.34));
  const horizonFade = smoothstep(0.008, 0.055, elev);
  const cloudAlpha = smoothstep(0.38, 0.72, rawDensity).mul(horizonFade);

  const edgeMask = smoothstep(0.36, 0.54, rawDensity).mul(float(1.0).sub(smoothstep(0.58, 0.80, rawDensity)));
  const goldLit = vec3(1.32, 0.72, 0.28);
  const roseLit = vec3(0.96, 0.48, 0.52);
  const violetShade = vec3(0.14, 0.14, 0.30);
  const ochreBacklit = vec3(0.28, 0.20, 0.16);

  const warmSide = clamp(pow(sunDot, 1.8).mul(0.75).add(edgeMask.mul(0.65)), 0.0, 1.0);
  const coreShade = mix(violetShade, ochreBacklit, smoothstep(0.24, 0.68, elev).mul(0.72));
  const litEdge = mix(roseLit, goldLit, smoothstep(0.15, 0.78, pow(sunDot, 1.4).add(edgeMask.mul(0.35))));
  const cloudCol = mix(coreShade, litEdge, warmSide)
    .add(goldLit.mul(pow(sunDot, 5.0)).mul(edgeMask).mul(0.55));

  sky.assign(mix(sky, cloudCol, cloudAlpha.mul(0.92)));

  // Blend in live Cloud Lab volumetric golden-hour sky when WebGL 2 is active.
  // Maps azimuth/elevation into Cloud Lab's forward-facing panorama with soft
  // horizon/zenith feathering and exact inverse-ACES conversion to scene-linear.
  if (cloudTexNode && uCloudReady) {
    const az = atan(dir.x, dir.z.negate());
    const domeU = clamp(az.div(Math.PI).mul(0.5).add(0.5), 0.002, 0.998);
    const domeV = clamp(pow(elev, 0.72).mul(0.92).add(0.04), 0.002, 0.998);
    const volSrgb = texture(cloudTexNode, vec2(domeU, domeV)).rgb;
    const volLin = invToneFit(fromSRGB(volSrgb), u.uExposure);
    const volMask = clamp(uCloudReady, 0.0, 1.0)
      .mul(smoothstep(0.01, 0.09, elev))
      .mul(float(1.0).sub(smoothstep(0.68, 0.96, elev)).mul(0.35).add(0.65));
    sky.assign(mix(sky, volLin, volMask.mul(0.78)));
  }

  if (isReflection) {
    const sunCore = pow(sunDot, 420.0).mul(3.4);
    const sunHalo = pow(sunDot, 36.0).mul(0.95);
    const sunWarm = vec3(1.85, 1.18, 0.56);
    sky.addAssign(sunWarm.mul(sunHalo).add(vec3(2.4, 2.0, 1.4).mul(sunCore)));
  }

  return sky;
}

/** Build the golden-hour sky dome with volumetric Cloud Lab clouds dissolving into uFogColor. */
function buildLakeSky(ctx, u, cloudTexNode = null, uCloudReady = null) {
  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const skyLin = evalLakeSkyLinear(dir, ctx, u, false, cloudTexNode, uCloudReady);

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const horizonFog = pow(max(float(1.0).sub(elev), 1e-4), 16.0).mul(0.72)
    .add(float(1.0).sub(smoothstep(0.0, 0.045, elev)).mul(0.16));
  const col = mix(skySrgb, u.uFogColor, clamp(horizonFog, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Build the blazing low horizon sun disc billboard with soft 6-ray starburst glow. */
function buildLakeSun(_ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.lake.background.glow.color);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const ang = atan(p.y, p.x);

  const halo = exp(r.mul(r).negate().mul(4.2)).mul(0.62);
  const core = smoothstep(0.22, 0.04, r).mul(1.35);
  const spikes = pow(abs(cos(ang.mul(3.0).add(0.25))), 18.0)
    .mul(exp(r.negate().mul(3.6))).mul(0.45);
  const rimFade = smoothstep(1.0, 0.45, r);
  const intensity = halo.add(core).add(spikes);

  const discCol = mix(
    vec3(...glowLin),
    mix(u.uSunColor, vec3(1.0, 0.94, 0.78), 0.65).mul(2.4),
    smoothstep(0.42, 0.0, r),
  );
  const cBase = toSRGB(toneFit(discCol.mul(intensity.add(0.32)), u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  const alpha = clamp(intensity.mul(rimFade), 0.0, 1.0);
  return vec4(cBase.add(dither), alpha);
}

/**
 * Shared scene-linear mountain shading evaluated identically by BOTH the 3D
 * panoramic mountain rings and the mirror-lake reflection so peaks, snow
 * crests, sunlit facets, and valley mist mirror 1:1 across the water.
 */
function evalMountainColorLinear(az, ridgeT, sunAlign, layer, mistT, fogLin) {
  const facetFreq = layer === 0 ? 19.0 : 25.0;
  const facet = sin(az.mul(facetFreq).add(ridgeT.mul(5.2))).mul(0.5).add(0.5);
  const sunLitFacet = facet.mul(pow(sunAlign, 1.6).mul(0.65).add(0.25));

  const coolShadow = layer === 0 ? vec3(0.08, 0.11, 0.27) : vec3(0.05, 0.07, 0.19);
  const sunlitSlope = layer === 0 ? vec3(0.24, 0.22, 0.42) : vec3(0.15, 0.14, 0.30);
  const baseMountain = mix(coolShadow, sunlitSlope, clamp(ridgeT.mul(0.65).add(sunLitFacet.mul(0.45)), 0.0, 1.0)).toVar();

  if (layer === 0) {
    const snowMask = smoothstep(0.66, 0.94, ridgeT).mul(smoothstep(0.30, 0.85, facet));
    const snowCol = mix(vec3(0.56, 0.60, 0.76), vec3(1.08, 0.80, 0.58), pow(sunAlign, 2.2));
    baseMountain.assign(mix(baseMountain, snowCol, snowMask.mul(0.48)));
  }

  const sunRim = vec3(0.95, 0.56, 0.30).mul(pow(sunAlign, 7.0)).mul(smoothstep(0.38, 1.0, ridgeT)).mul(0.42);
  const hazeCol = mix(fogLin, vec3(0.98, 0.68, 0.42), pow(sunAlign, 4.0).mul(0.45));

  const mistWave = sin(az.mul(6.0).sub(mistT)).mul(0.5).add(0.5)
    .mul(cos(az.mul(13.0).add(mistT.mul(0.7))).mul(0.35).add(0.65));
  const valleyMist = float(1.0).sub(smoothstep(0.02, 0.46, ridgeT)).mul(mistWave).mul(layer === 0 ? 0.52 : 0.34);

  const distHaze = layer === 0 ? float(0.20) : float(0.12);
  return mix(
    baseMountain.add(sunRim),
    hazeCol,
    clamp(distHaze.add(float(1.0).sub(ridgeT).mul(0.14)).add(valleyMist), 0.0, 0.88),
  );
}

/**
 * Build a panoramic mountain ridge layer with sunlit ridge-facet relief,
 * high-altitude snow dust (far layer), and slow-drifting warm valley mist.
 */
function buildLakeMountains(_ctx, u, layer = 0, uMistPhase = null) {
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.lake.fog));
  const dir = normalize(positionWorld.sub(cameraPosition));
  const sunDir = normalize(u.uSunDir);
  const sunAlign = max(dot(normalize(vec2(dir.x, dir.z)), normalize(vec2(sunDir.x, sunDir.z))), 0.0);

  const ridgeT = uv().y;
  const az = atan(dir.x, dir.z.negate());
  const mistT = uMistPhase || u.uTime.mul(0.04);

  const col = evalMountainColorLinear(az, ridgeT, sunAlign, layer, mistT, fogLin);
  const cBase = toSRGB(toneFit(col, u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(cBase.add(dither), 1.0);
}

/**
 * Signed shallows field in plate XY:
 *   > 0 : emergent / near-emergent textured wet salt-crust mudflat
 *   < 0 : glassy open mirror lake
 */
function evalSaltCrustMask(pXY) {
  const fgCurve = sin(pXY.x.mul(0.055)).mul(4.2).add(cos(pXY.x.mul(0.11).add(0.8)).mul(2.4));
  const fgCrust = smoothstep(-16.0, -34.0, pXY.y.add(fgCurve));

  const spitX = smoothstep(34.0, 74.0, pXY.x);
  const spitY = smoothstep(26.0, 56.0, pXY.y).mul(float(1.0).sub(smoothstep(115.0, 195.0, pXY.y)));
  const rightSpit = spitX.mul(spitY).mul(0.75);

  return clamp(max(fgCrust, rightSpit), 0.0, 1.0);
}

/**
 * Vertex stage: glass-flat mirror lake plane with monotonic C¹ directional
 * swell heave in open water and smooth low-frequency salt-flat undulation in
 * the foreground shallows.
 */
function buildLakeVertex(_ctx, u, vLakeNormal, vCrustMask, vViewDepth, lakeUniforms = null) {
  const pos = positionLocal;
  const t = u.uTime;
  const flowP = lakeUniforms ? lakeUniforms.uFlowPhase : t.mul(LAKE_FLOW_SPEED);
  const rippleP = lakeUniforms ? lakeUniforms.uRipplePhase : t.mul(LAKE_RIPPLE_SPEED);

  const worldBase = vec3(pos.x, float(PLATE_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));
  const nearAtten = float(1.0).sub(smoothstep(35.0, 180.0, camDist));
  const flowAtten = float(1.0).sub(smoothstep(45.0, 320.0, camDist));
  const crust = evalSaltCrustMask(pos.xy);
  const openWater = float(1.0).sub(crust);

  const k1x = 0.085 * LAKE_FLOW_DIR.x;
  const k1y = 0.085 * LAKE_FLOW_DIR.y;
  const k2x = 0.145 * 0.94;
  const k2y = 0.145 * 0.34;
  const k3x = 0.21 * 0.56;
  const k3y = 0.21 * 0.83;

  // Bind u.uTime gently alongside monotonic phase so both smooth gust integration
  // and shader time-uniform contracts stay active.
  const pA = pos.x.mul(k1x).add(pos.y.mul(k1y)).sub(flowP).sub(t.mul(0.01));
  const pB = pos.x.mul(k2x).add(pos.y.mul(k2y)).sub(flowP.mul(1.32)).add(1.4);
  const pC = pos.x.mul(k3x).add(pos.y.mul(k3y)).sub(rippleP).add(2.7);

  // Gentle mirror-lake swell with exact analytical derivatives (never aliases mesh triangles).
  const waterH = sin(pA).mul(0.048)
    .add(sin(pB).mul(0.030))
    .add(cos(pC).mul(0.016))
    .mul(flowAtten).mul(openWater);
  const dWaterDx = cos(pA).mul(0.048 * k1x)
    .add(cos(pB).mul(0.030 * k2x))
    .sub(sin(pC).mul(0.016 * k3x))
    .mul(flowAtten).mul(openWater);
  const dWaterDy = cos(pA).mul(0.048 * k1y)
    .add(cos(pB).mul(0.030 * k2y))
    .sub(sin(pC).mul(0.016 * k3y))
    .mul(flowAtten).mul(openWater);

  // Smooth low-frequency salt-flat undulation in foreground shallows (fine hex rims stay per-pixel).
  const cA = pos.x.mul(0.18).add(pos.y.mul(0.22));
  const cB = pos.x.mul(0.29).sub(pos.y.mul(0.21)).add(1.3);
  const crustH = sin(cA).mul(0.09).add(cos(cB).mul(0.06)).add(0.08)
    .mul(crust).mul(nearAtten);
  const dCrustDx = cos(cA).mul(0.09 * 0.18).sub(sin(cB).mul(0.06 * 0.29)).mul(crust).mul(nearAtten);
  const dCrustDy = cos(cA).mul(0.09 * 0.22).add(sin(cB).mul(0.06 * 0.21)).mul(crust).mul(nearAtten);

  const dhdx = dWaterDx.add(dCrustDx);
  const dhdy = dWaterDy.add(dCrustDy);
  const normalW = normalize(vec3(dhdx.negate(), 1.0, dhdy));

  if (vLakeNormal) vLakeNormal.assign(normalW);
  if (vCrustMask) vCrustMask.assign(crust);
  if (vViewDepth) vViewDepth.assign(camDist);

  return vec3(pos.x, pos.y, pos.z.add(waterH).add(crustH));
}

/**
 * Fragment stage: true mirror reflection of the synchronized Cloud Lab
 * golden-hour sky, dual-layer mountain ridges + valley mist, cat's-paw wind
 * ripple patches, and polygonal Salar de Uyuni salt-crust cells enclosing
 * mirror-flat brine pools.
 */
function buildLakeFragment(
  ctx,
  u,
  vLakeNormal = vec3(0, 1, 0),
  vCrustMask = float(0.0),
  vViewDepth = float(50.0),
  cloudTexNode = null,
  uCloudReady = null,
  lakeUniforms = null,
) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vViewDepth, fogDepth);
  const px = positionWorld.x;
  const py = positionWorld.z.negate();
  const t = u.uTime;
  const flowP = lakeUniforms ? lakeUniforms.uFlowPhase : t.mul(LAKE_FLOW_SPEED);
  const rippleP = lakeUniforms ? lakeUniforms.uRipplePhase : t.mul(LAKE_RIPPLE_SPEED);
  const breezeP = lakeUniforms ? lakeUniforms.uBreezePhase : t.mul(0.32);
  const breezeAmp = lakeUniforms ? lakeUniforms.uBreezeStrength : float(0.6);
  const mistP = lakeUniforms ? lakeUniforms.uMistPhase : t.mul(0.04);
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.lake.fog));

  const nearDetail = float(1.0).sub(smoothstep(22.0, 145.0, viewDist));
  const flowDetail = float(1.0).sub(smoothstep(30.0, 280.0, viewDist));
  const V = normalize(positionWorld.sub(cameraPosition));

  // Fine salt-crust granular relief + crisp polygonal Salar de Uyuni cell rims.
  const crustDetail = ctx.fbm(ROT.mul(vec2(px.mul(0.46), py.mul(0.52))));
  const crustAA = float(1.0).sub(smoothstep(0.65, 2.2, fwidth(px.mul(0.46)).add(fwidth(py.mul(0.52)))));
  const polyRidge = evalSaltPolygonRidge(vec2(px, py));

  // Anisotropic cat's-paw wind ripple patches drifting across the glass-calm lake.
  const flowAlong = px.mul(LAKE_FLOW_DIR.x).add(py.mul(LAKE_FLOW_DIR.y));
  const flowCross = px.mul(-LAKE_FLOW_DIR.y).add(py.mul(LAKE_FLOW_DIR.x));
  const flowAA = float(1.0).sub(smoothstep(0.85, 2.8, fwidth(flowAlong.mul(0.55)).add(fwidth(flowCross.mul(0.32)))));

  const catsPawA = sin(flowAlong.mul(0.032).sub(breezeP).add(sin(flowCross.mul(0.055)).mul(1.3))).mul(0.5).add(0.5);
  const catsPawB = cos(flowCross.mul(0.048).sub(breezeP.mul(0.65)).add(flowAlong.mul(0.018))).mul(0.5).add(0.5);
  const catsPawMask = smoothstep(0.28, 0.78, catsPawA.mul(0.62).add(catsPawB.mul(0.38)))
    .mul(breezeAmp).mul(0.85).add(0.15);

  const flowPhase1 = flowAlong.mul(0.52).sub(rippleP.mul(1.05)).sub(t.mul(0.01))
    .add(sin(flowCross.mul(0.18).sub(breezeP.mul(0.5))).mul(1.15));
  const flowPhase2 = flowAlong.mul(0.96).add(flowCross.mul(0.28)).sub(rippleP.mul(1.48))
    .add(cos(flowCross.mul(0.24).add(breezeP.mul(0.38))).mul(0.85));
  const flowStreak = sin(flowCross.mul(0.34).add(sin(flowAlong.mul(0.09).sub(flowP.mul(0.55))).mul(1.4)));

  const flowSlopeAlong = cos(flowPhase1).mul(0.016).add(cos(flowPhase2).mul(0.010))
    .mul(flowDetail).mul(flowAA).mul(catsPawMask);
  const flowSlopeCross = sin(flowPhase1).mul(0.007).add(flowStreak.mul(0.008))
    .mul(flowDetail).mul(flowAA).mul(catsPawMask);

  // Foreground polygonal salt-crust emergence: raised salt borders emerge while
  // cell interiors stay glass-flat brine mirror pools.
  const rawCrust = evalSaltCrustMask(vec2(px, py));
  const ridgeBoost = polyRidge.mul(0.72).mul(crustAA).mul(nearDetail);
  const crustPatch = smoothstep(0.44, 0.70, crustDetail.mul(0.56).add(rawCrust.mul(0.44)).add(ridgeBoost));
  const emergentCrust = clamp(rawCrust.mul(crustPatch).mul(1.22), 0.0, 1.0);
  const openWater = float(1.0).sub(emergentCrust);

  const vN = normalize(vLakeNormal);
  const crustPerturb = float(0.26).mul(emergentCrust).mul(nearDetail).mul(crustAA);
  const flowNx = flowSlopeAlong.mul(LAKE_FLOW_DIR.x).sub(flowSlopeCross.mul(LAKE_FLOW_DIR.y)).mul(openWater);
  const flowNz = flowSlopeAlong.mul(-LAKE_FLOW_DIR.y).sub(flowSlopeCross.mul(LAKE_FLOW_DIR.x)).mul(openWater);
  const N = normalize(vec3(
    vN.x.add(crustDetail.sub(0.5).mul(crustPerturb)).add(flowNx),
    vN.y,
    vN.z.add(crustDetail.sub(0.5).mul(crustPerturb.mul(0.9))).add(flowNz),
  ));

  // Reflected ray into the synchronized volumetric sky + clouds + sun.
  const Rraw = reflect(V, N);
  const R = normalize(vec3(Rraw.x, max(Rraw.y, 0.002), Rraw.z));
  const skyRefl = evalLakeSkyLinear(R, ctx, u, true, cloudTexNode, uCloudReady).toVar();

  // True 3D ray-cylinder mirror reflection of BOTH far mountain rings + valley mist.
  // Intersects the reflected ray starting at world position P.xz with each
  // mountain cylinder so the inverted peaks align 1:1 beneath the real shore.
  const fragXZ = vec2(positionWorld.x, positionWorld.z);
  const rHorizLen = max(length(vec2(R.x, R.z)), 1e-4);
  const rHorizDir = vec2(R.x, R.z).div(rHorizLen);
  const fragDotR = dot(fragXZ, rHorizDir);
  const fragR2 = dot(fragXZ, fragXZ);
  const raySlopeY = R.y.div(rHorizLen);
  const sunAlignRefl = max(dot(rHorizDir, normalize(vec2(u.uSunDir.x, u.uSunDir.z))), 0.0);

  // Far alpine mountain ring reflection (layer 0)
  const farDisc = max(fragDotR.mul(fragDotR).sub(fragR2.sub(MOUNTAIN_RADIUS * MOUNTAIN_RADIUS)), 0.0);
  const farHitDist = max(float(1.0), fragDotR.negate().add(sqrt(farDisc)));
  const farHitXZ = fragXZ.add(rHorizDir.mul(farHitDist));
  const farHitAz = atan(farHitXZ.x, farHitXZ.y.negate());
  const farRayH = raySlopeY.mul(farHitDist);
  const farRidgeH = ridgeProfileTSL(farHitAz).mul(MOUNTAIN_HEIGHT);
  const farAA = max(farHitDist.mul(0.003), float(0.75));
  const farMask = float(1.0).sub(smoothstep(farRidgeH.sub(farAA), farRidgeH.add(farAA), farRayH))
    .mul(smoothstep(float(-2.0), float(1.2), farRayH));
  const farRidgeT = clamp(farRayH.div(max(farRidgeH, 0.001)), 0.0, 1.0);
  const farReflCol = evalMountainColorLinear(farHitAz, farRidgeT, sunAlignRefl, 0, mistP, fogLin).mul(0.92);
  skyRefl.assign(mix(skyRefl, farReflCol, farMask.mul(0.95)));

  // Closer indigo foothill ring reflection (layer 1, composited in front of far peaks)
  const footDisc = max(fragDotR.mul(fragDotR).sub(fragR2.sub(FOOTHILL_RADIUS * FOOTHILL_RADIUS)), 0.0);
  const footHitDist = max(float(1.0), fragDotR.negate().add(sqrt(footDisc)));
  const footHitXZ = fragXZ.add(rHorizDir.mul(footHitDist));
  const footHitAz = atan(footHitXZ.x, footHitXZ.y.negate());
  const footRayH = raySlopeY.mul(footHitDist);
  const footRidgeH = foothillProfileTSL(footHitAz).mul(FOOTHILL_HEIGHT);
  const footAA = max(footHitDist.mul(0.003), float(0.65));
  const footMask = float(1.0).sub(smoothstep(footRidgeH.sub(footAA), footRidgeH.add(footAA), footRayH))
    .mul(smoothstep(float(-2.0), float(1.2), footRayH));
  const footRidgeT = clamp(footRayH.div(max(footRidgeH, 0.001)), 0.0, 1.0);
  const footReflCol = evalMountainColorLinear(footHitAz, footRidgeT, sunAlignRefl, 1, mistP, fogLin).mul(0.90);
  skyRefl.assign(mix(skyRefl, footReflCol, footMask.mul(0.95)));

  // Mirror lake shading: high crisp mirror reflectivity across all camera angles.
  const ndotv = clamp(dot(N, V.negate()), 0.0, 1.0);
  const fresnel = float(0.04).add(pow(float(1.0).sub(ndotv), 4.5).mul(0.96));
  const mirrorWeight = mix(float(0.84), float(0.98), fresnel);

  const lakeBed = mix(vec3(0.06, 0.07, 0.13), vec3(0.14, 0.12, 0.16), crustDetail.mul(0.65));
  const lakeCol = mix(lakeBed, skyRefl.mul(0.96), mirrorWeight).toVar();

  // Slope-damped golden sun reflection pillar (Toksvig-like softening in breezy patches).
  const reflSun = reflect(u.uSunDir.negate(), N);
  const reflDot = max(dot(reflSun, V.negate()), 0.0);
  const pillarExp = mix(float(180.0), float(95.0), catsPawMask.mul(0.75));
  const pillarCore = pow(reflDot, pillarExp).mul(mix(float(1.75), float(1.15), catsPawMask.mul(0.65)));
  const pillarGlow = pow(reflDot, 22.0).mul(0.34);
  const sunTrackCol = mix(u.uSunColor, vec3(1.0, 0.72, 0.34), 0.45);
  const pillarFade = float(1.0).sub(emergentCrust.mul(0.82));
  lakeCol.addAssign(sunTrackCol.mul(pillarCore.add(pillarGlow)).mul(pillarFade));

  // Textured polygonal wet salt-crust ridges in the foreground shallows.
  const ndl = max(dot(N, u.uSunDir), 0.0);
  const H = normalize(u.uSunDir.add(V.negate()));
  const ndh = max(dot(N, H), 0.0);
  const saltRim = clamp(smoothstep(0.48, 0.84, crustDetail).mul(0.55).add(polyRidge.mul(0.72)), 0.0, 1.0)
    .mul(crustAA).mul(nearDetail);
  const wetCrustAlbedo = mix(vec3(0.12, 0.11, 0.14), vec3(0.42, 0.36, 0.33), saltRim)
    .mul(ndl.mul(0.55).add(0.45));
  const wetCrustSpec = mix(skyRefl.mul(0.44), sunTrackCol.mul(0.88), pow(ndh, 24.0))
    .mul(fresnel.mul(0.55).add(0.20));
  const crustCol = wetCrustAlbedo.add(wetCrustSpec);

  const col = mix(lakeCol, crustCol, emergentCrust).toVar();

  const sunAlign = max(dot(normalize(V.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  col.assign(aerialPerspective(col, fogLin, viewDist, V.y, 160.0, 420.0, sunAlign, vec3(1.0, 0.72, 0.44), 0.42));
  return ctx.finish(col);
}

/** Construct the mirror-lake + wet salt-crust MeshBasicNodeMaterial. */
function createLakeSurfaceMaterial(u, cloudTexNode, uCloudReady, lakeUniforms) {
  const vLakeNormal = varying(vec3(0, 1, 0), 'vLakeNormal');
  const vCrustMask = varying(float(0.0), 'vLakeCrust');
  const vViewDepth = varying(float(50.0), 'vLakeDepth');

  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildLakeVertex(createContext(u, false), u, vLakeNormal, vCrustMask, vViewDepth, lakeUniforms))();
  mat.colorNode = Fn(() => buildLakeFragment(
    createContext(u, false), u, vLakeNormal, vCrustMask, vViewDepth, cloudTexNode, uCloudReady, lakeUniforms,
  ))();

  setBloomEmissive(mat, Fn(() => {
    const V = normalize(cameraPosition.sub(positionWorld));
    const reflDot = max(dot(reflect(u.uSunDir.negate(), normalize(vLakeNormal)), V.negate()), 0.0);
    const openWater = float(1.0).sub(clamp(vCrustMask, 0.0, 1.0));
    const glint = pow(reflDot, 110.0).mul(1.9).mul(openWater)
      .mul(float(1.0).sub(smoothstep(110.0, 310.0, vViewDepth)));
    const glintCol = mix(u.uSunColor, vec3(1.0, 0.78, 0.42), 0.4);
    return vec4(glintCol.mul(glint), 1.0);
  })());
  return mat;
}

/** Construct a 3D panoramic distant mountain ring material. */
function createMountainMaterial(u, layer, uMistPhase) {
  const mat = new MeshBasicNodeMaterial({
    side: THREE.DoubleSide, depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.colorNode = Fn(() => buildLakeMountains(createContext(u, false), u, layer, uMistPhase))();
  return mat;
}

export class LakeWorld extends World {
  static id = 'lake';
  static label = BACKDROPS.lake.label;
  static budget = budgetFor('lake');
  static midiUniforms = Object.freeze([]);

  constructor(options = {}) {
    super(options);
    this._createCanvas = options.createCanvas || (
      typeof document !== 'undefined' && typeof document.createElement === 'function'
        ? () => document.createElement('canvas')
        : null
    );
    this._createCloudRenderer = options.createCloudRenderer || defaultCreateCloudRenderer;

    this._surfaceMesh = null;
    this._mountainMesh = null;
    this._foothillMesh = null;
    this._builtTier = -1;

    this._fallbackTex = null;
    this._canvasTexture = null;
    this._cloudTexNode = null;
    this._uCloudReady = uniform(0, 'float').setName('uLakeCloudReady');

    this._cloudCanvas = null;
    this._cloudRenderer = null;
    this._cloudInitStarted = false;
    this._cloudFailed = false;
    this._lastCanvasW = 0;
    this._lastCanvasH = 0;

    this.lakeUniforms = {
      uFlowPhase: uniform(0, 'float').setName('uLakeFlowPhase'),
      uRipplePhase: uniform(0, 'float').setName('uLakeRipplePhase'),
      uBreezePhase: uniform(0, 'float').setName('uLakeBreezePhase'),
      uBreezeStrength: uniform(0.55, 'float').setName('uLakeBreezeStrength'),
      uMistPhase: uniform(0, 'float').setName('uLakeMistPhase'),
    };

    // Pre-allocated scratch buffers for zero hot-path allocations in update().
    this._lakeMotion = { clock: 0, flowPhase: 0, ripplePhase: 0, breezePhase: 0, mistPhase: 0, breezeStrength: 0.55 };
    this._lakeMotionInput = { flowSpeed: LAKE_FLOW_SPEED, rippleSpeed: LAKE_RIPPLE_SPEED, windScale: 1.0 };
    this._cloudMotion = { clock: 0, phase: 0, speed: 0 };
    this._cloudMotionInput = { baseWind: LAKE_CLOUD_DEFAULTS.wind, windX: LAKE_FLOW_DIR.x, windY: LAKE_FLOW_DIR.y, drift: 0.08, energy: 0 };
    this._cloudSimInput = {
      base: LAKE_CLOUD_DEFAULTS, time: 0, phase: 0,
      windX: LAKE_FLOW_DIR.x, windY: LAKE_FLOW_DIR.y, drift: 0.08, energy: 0, pitchBalance: 0.5,
    };
    this._cloudState = { windDir: [LAKE_FLOW_DIR.x, -LAKE_FLOW_DIR.y] };
    this._cloudCam = { position: [0, 3.2, -3.5], yaw: 0, pitch: 0.22, roll: 0, fov: 72 };
    this._drawOpts = { quality: 0.85, accumulate: true, history: 0.46, filtering: 0.34 };
  }

  _build() {
    this._fallbackTex = createCloudPlaceholderTexture();
    this._ownedTextures.add(this._fallbackTex);
    this._cloudTexNode = texture(this._fallbackTex).setName('uLakeCloudTex');

    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh(
      'lake:sky',
      SKY_RADIUS,
      (ctx, u) => buildLakeSky(ctx, u, this._cloudTexNode, this._uCloudReady),
      this.uniforms,
    ));
    frame.add(createSunDiscMesh('lake:sun', BACKDROPS.lake.sun, SUN_DISTANCE, SUN_RADIUS, buildLakeSun, this.uniforms));
    this._rebuildTierMeshes(this._tier);
    this._ensureCloudLab();
  }

  _ensureCloudLab() {
    if (this._disposed || this._cloudInitStarted || this._cloudFailed || !this._createCanvas) return;
    this._cloudInitStarted = true;
    try {
      const cfg = lakeCloudTierConfig(this._tier);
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

  _rebuildTierMeshes(tier) {
    const clamped = Math.max(0, Math.min(LAKE_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._surfaceMesh && this._mountainMesh && this._foothillMesh) return;

    const frame = this.plateFrame();
    const halfExtent = (frame.userData.plateSize || plateSize(cameraFar())) * 0.5;
    const cfg = LAKE_TIERS[clamped];

    const nextSurfaceGeo = createLakeSurfaceGeometry(cfg.surfaceSegments, halfExtent);
    const nextMountainGeo = createMountainRingGeometry(cfg.mountainSegments, MOUNTAIN_RADIUS, MOUNTAIN_BASE_Z, MOUNTAIN_HEIGHT, 0);
    const nextFoothillGeo = createMountainRingGeometry(cfg.foothillSegments, FOOTHILL_RADIUS, FOOTHILL_BASE_Z, FOOTHILL_HEIGHT, 1);

    if (this._surfaceMesh) {
      const oldGeo = this._surfaceMesh.geometry;
      this._surfaceMesh.geometry = nextSurfaceGeo;
      oldGeo.dispose();
    } else {
      const mesh = new THREE.Mesh(
        nextSurfaceGeo,
        createLakeSurfaceMaterial(this.uniforms, this._cloudTexNode, this._uCloudReady, this.lakeUniforms),
      );
      mesh.name = 'lake:surface';
      mesh.renderOrder = 1;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._surfaceMesh = mesh;
    }

    if (this._mountainMesh) {
      const oldGeo = this._mountainMesh.geometry;
      this._mountainMesh.geometry = nextMountainGeo;
      oldGeo.dispose();
    } else {
      const mesh = new THREE.Mesh(nextMountainGeo, createMountainMaterial(this.uniforms, 0, this.lakeUniforms.uMistPhase));
      mesh.name = 'lake:mountains';
      mesh.renderOrder = -3;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._mountainMesh = mesh;
    }

    if (this._foothillMesh) {
      const oldGeo = this._foothillMesh.geometry;
      this._foothillMesh.geometry = nextFoothillGeo;
      oldGeo.dispose();
    } else {
      const mesh = new THREE.Mesh(nextFoothillGeo, createMountainMaterial(this.uniforms, 1, this.lakeUniforms.uMistPhase));
      mesh.name = 'lake:foothills';
      mesh.renderOrder = -2;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._foothillMesh = mesh;
    }

    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(LAKE_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildTierMeshes(clamped);
  }

  /** Zero-allocation per-frame update advancing monotonic water flow, cat's-paw breeze, and volumetric sky. */
  update(dt, _ctx) {
    if (this._disposed) return;
    const step = Number.isFinite(dt) ? Math.max(0, Math.min(dt, 0.25)) : 0;

    stepLakeMotion(this._lakeMotion, step, this._lakeMotionInput);
    this.lakeUniforms.uFlowPhase.value = this._lakeMotion.flowPhase;
    this.lakeUniforms.uRipplePhase.value = this._lakeMotion.ripplePhase;
    this.lakeUniforms.uBreezePhase.value = this._lakeMotion.breezePhase;
    this.lakeUniforms.uBreezeStrength.value = this._lakeMotion.breezeStrength;
    this.lakeUniforms.uMistPhase.value = this._lakeMotion.mistPhase;

    if (!this._cloudRenderer) {
      this._ensureCloudLab();
      return;
    }

    const cfg = lakeCloudTierConfig(this._tier);
    if (cfg.width !== this._lastCanvasW || cfg.height !== this._lastCanvasH) {
      this._cloudCanvas.width = cfg.width;
      this._cloudCanvas.height = cfg.height;
      this._lastCanvasW = cfg.width;
      this._lastCanvasH = cfg.height;
    }

    stepCloudLabMotion(this._cloudMotion, step, this._cloudMotionInput);
    this._cloudSimInput.time = this.uniforms.uTime ? this.uniforms.uTime.value : 0;
    this._cloudSimInput.phase = this._cloudMotion.phase;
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
    return measureBuilders([
      (ctx, u) => buildLakeSky(ctx, u, null, null),
      buildLakeSun,
      (ctx, u) => buildLakeMountains(ctx, u, 0, null),
      (ctx, u) => buildLakeMountains(ctx, u, 1, null),
      (ctx, u) => buildLakeVertex(ctx, u, null, null, null, null),
      (ctx, u) => buildLakeFragment(ctx, u, vec3(0, 1, 0), float(0.0), float(50.0), null, null, null),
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
    this._uCloudReady.value = 0;
    this._surfaceMesh = null;
    this._mountainMesh = null;
    this._foothillMesh = null;
    this._builtTier = -1;
    super.dispose();
  }
}
