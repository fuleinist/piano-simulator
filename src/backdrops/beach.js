import * as THREE from 'three';
import {
  ClampToEdgeWrapping, DataTexture, LinearFilter, MeshBasicNodeMaterial,
  NoColorSpace, RGBAFormat, UnsignedByteType,
} from 'three/webgpu';
import {
  Fn, abs, atan, cameraPosition, clamp, cos, dot, exp, float, floor, fract,
  fwidth, length, max, min, mix, negate, normalize, positionLocal, positionView,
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
  BEACH_CLOUD_DEFAULTS,
  BEACH_SWASH_PULSES,
  BEACH_SWASH_RUN_PEAK,
  BEACH_SWASH_SWEEP,
  beachCloudTierConfig,
  stepBeachMotion,
  stepBeachWetnessField,
} from '../beachpolicy.js';

// 3D sunlit coastal beach built inside the plate's own frame (+X across the
// keyboard, +Y toward the horizon = world -Z, +Z up = world +Y).
// Upgraded with:
//   - Stateful 2D shallow-water wetness & drainage texture (zero-alloc CPU/GPU
//     simulation) so sand dynamically darkens and turns mirror-glossy where the
//     last swash actually reached, then drains back to dry golden quartz.
//   - Dual-layer animated cellular/Voronoi refracted caustics on the shallow
//     turquoise sand seabed.
//   - Dual-phase flowmap-advected lacy whitewater foam & curling shorebreak crests.
//   - GGX + Toksvig anti-aliased afternoon sun glitter.
//   - Shared Cloud Lab coastal cumulus sky reflected in both surf and wet sand
//     (with seamless analytic fallback).

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 74;
const WET_GRID_W = 64;
const WET_GRID_H = 32;

/**
 * Four shoaling swell trains rolling shoreward (-Y) with crests aligned
 * horizontally to the piano keyboard (+X).
 */
export const GENTLE_WAVES = Object.freeze([
  { dir: [0.00, -1.000], freq: 0.150, speed: 2.10, amp: 2.35, orbital: 0.42, swell: 0.46, steep: 0.40, weight: 0.36, fadeNear: 95, fadeFar: 310 },
  { dir: [0.08, -0.997], freq: 0.240, speed: 2.68, amp: 1.18, orbital: 0.34, swell: 0.40, steep: 0.34, weight: 0.26, fadeNear: 78, fadeFar: 245 },
  { dir: [-0.11, -0.994], freq: 0.420, speed: 3.70, amp: 0.56, orbital: 0.26, swell: 0.32, steep: 0.28, weight: 0.21, fadeNear: 58, fadeFar: 185 },
  { dir: [0.15, -0.989], freq: 0.720, speed: 5.18, amp: 0.26, orbital: 0.18, swell: 0.24, steep: 0.22, weight: 0.17, fadeNear: 45, fadeFar: 135 },
]);

/** Resting shoreline Y position in plate space (aligned parallel to the keyboard, in front of keys in top view). */
export const SHORE_Y_OFFSET = -8.5;

/** Real geometry and vertex-stage wave work per quality tier. */
const BEACH_TIERS = Object.freeze([
  { segments: 180, waves: 4 },
  { segments: 128, waves: 3 },
  { segments: 80, waves: 2 },
]);

function createCloudPlaceholderTexture() {
  const tex = new DataTexture(new Uint8Array([184, 220, 232, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  tex.colorSpace = NoColorSpace;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/** Fast uprush, a short hold, a quick drain, then dry sand until the next surge. */
function swashPulse(t, along, pulse) {
  const u = fract(t.div(pulse.period).add(pulse.phase).sub(along.mul(BEACH_SWASH_SWEEP)));
  const uprush = smoothstep(0.0, 0.16, u);
  const drain = smoothstep(0.62, 0.26, u);
  return uprush.mul(drain).mul(pulse.amp);
}

/** Graded coastal mesh dense under the piano and reaching `±halfExtent`. */
function createCoastGeometry(segments, halfExtent) {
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
 * Pure analytic dual-layer cellular/Voronoi caustic filament field (zero extra
 * noise/loop cost). Two counter-drifting warped 3-axis hexagonal lattices
 * interfere to produce bright refracted light webs across the shallow sand floor.
 */
function evalCellularCaustics(pXY, t, chop) {
  const warp = vec2(chop.sub(0.5).mul(1.8), chop.sub(0.5).mul(-1.5));

  const q1 = pXY.mul(0.38).add(warp).add(vec2(t.mul(0.32), t.mul(-0.46)));
  const a1 = abs(fract(q1.x).sub(0.5)).mul(2.0);
  const b1 = abs(fract(q1.x.mul(0.5).add(q1.y.mul(0.8660254))).sub(0.5)).mul(2.0);
  const c1 = abs(fract(q1.x.mul(-0.5).add(q1.y.mul(0.8660254))).sub(0.5)).mul(2.0);
  const web1 = smoothstep(0.68, 0.98, max(a1, max(b1, c1)));

  const q2 = vec2(
    pXY.x.mul(0.31).sub(pXY.y.mul(0.24)),
    pXY.x.mul(0.24).add(pXY.y.mul(0.31)),
  ).sub(warp.mul(0.85)).add(vec2(t.mul(-0.27), t.mul(0.38)));
  const a2 = abs(fract(q2.x).sub(0.5)).mul(2.0);
  const b2 = abs(fract(q2.x.mul(0.5).add(q2.y.mul(0.8660254))).sub(0.5)).mul(2.0);
  const c2 = abs(fract(q2.x.mul(-0.5).add(q2.y.mul(0.8660254))).sub(0.5)).mul(2.0);
  const web2 = smoothstep(0.68, 0.98, max(a2, max(b2, c2)));

  return clamp(web1.mul(0.58).add(web2.mul(0.58)).add(web1.mul(web2).mul(0.95)), 0.0, 1.4);
}

/** Shore field in plate XY shared by vertex and fragment stages. */
function evalShoreSigned(pXY, t) {
  const across = pXY.y;
  const along = pXY.x;
  const bayCurve = sin(along.mul(0.024)).mul(2.8).add(cos(along.mul(0.058).add(0.9)).mul(1.2));
  let run = swashPulse(t, along, BEACH_SWASH_PULSES[0]);
  run = run.add(swashPulse(t, along, BEACH_SWASH_PULSES[1]));
  run = run.add(swashPulse(t, along, BEACH_SWASH_PULSES[2]));
  const tide = sin(t.mul(0.66)).mul(1.80);
  const lapping = sin(t.mul(4.8).add(along.mul(0.35))).mul(0.55)
    .add(sin(t.mul(7.4).sub(along.mul(0.22))).mul(0.26));
  const restDist = across.sub(SHORE_Y_OFFSET).add(bayCurve);
  const waterDist = restDist.add(run).add(tide).add(lapping);
  return { restDist, waterDist, along, run };
}

/** Shared sunny coastal sky radiance with optional Cloud Lab cumulus blend. */
function evalBeachSkyLinear(dir, u, cloudTexNode = null, uCloudReady = null) {
  const bg = BACKDROPS.beach.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);
  const skyLin = atmosphereScattering(dir, sunDir, botLin, midLin, topLin, glowLin, 0.40).toVar();

  if (cloudTexNode && uCloudReady) {
    const az = atan(dir.x, dir.z.negate());
    const domeU = clamp(az.div(Math.PI).mul(0.5).add(0.5), 0.002, 0.998);
    const domeV = clamp(pow(elev, 0.72).mul(0.90).add(0.05), 0.002, 0.998);
    const volSrgb = texture(cloudTexNode, vec2(domeU, domeV)).rgb;
    const volLin = invToneFit(fromSRGB(volSrgb), u.uExposure);
    const volMask = clamp(uCloudReady, 0.0, 1.0).mul(smoothstep(0.02, 0.14, elev));
    skyLin.assign(mix(skyLin, volLin, volMask.mul(0.62)));
  }

  return skyLin;
}

/** Build the bright sunny coastal sky dome with Cloud Lab coastal cumulus. */
function buildBeachSky(_ctx, u, cloudTexNode = null, uCloudReady = null) {
  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const skyLin = evalBeachSkyLinear(dir, u, cloudTexNode, uCloudReady);

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const hazeBell = exp(elev.mul(elev).negate().mul(52.0)).mul(0.60).add(float(1.0).sub(smoothstep(0.0, 0.10, elev)).mul(0.12));
  const col = mix(skySrgb, u.uFogColor, clamp(hazeBell, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Build the warm afternoon coastal sun disc billboard along BACKDROPS.beach.sun. */
function buildBeachSun(_ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.beach.background.glow.color);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const halo = exp(r.mul(r).negate().mul(4.4)).mul(0.58);
  const core = smoothstep(0.28, 0.08, r).mul(1.08);
  const rimFade = smoothstep(1.0, 0.50, r);
  const intensity = halo.add(core);

  const discCol = mix(vec3(...glowLin), u.uSunColor.mul(2.35), smoothstep(0.46, 0.0, r));
  const cBase = toSRGB(toneFit(discCol.mul(intensity.add(0.40)), u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  const alpha = clamp(intensity.mul(rimFade), 0.0, 1.0);
  return vec4(cBase.add(dither), alpha);
}

function wavePhase(pXY, t, i, phaseWarp) {
  const w = GENTLE_WAVES[i];
  const d = vec2(w.dir[0], w.dir[1]);
  const warpSign = i % 2 === 0 ? 1.0 : -0.55;
  const phase = dot(pXY, d).mul(w.freq).sub(t.mul(w.speed)).add(phaseWarp.mul(warpSign));
  return { w, d, phase };
}

/**
 * Vertex stage: gently sloped sandy beach berm meeting `waveCount` shoaling
 * swell trains with subtle curling shorebreak pitch in the surf zone.
 */
function buildBeachVertex(ctx, u, waveCount, vNormal, vCoastData, vViewDepth, beachUniforms = null) {
  const pos = positionLocal;
  const t = u.uTime;
  const swellSet = beachUniforms ? beachUniforms.uSwellSet : float(1.0);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  const worldBase = vec3(pos.x, float(PLATE_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));
  const farFlat = float(1.0).sub(smoothstep(95.0, 255.0, camDist));
  const nearLift = mix(float(1.45), float(0.50), smoothstep(20.0, 115.0, camDist));

  const shore = evalShoreSigned(pos.xy, t);
  const waterMask = smoothstep(-0.4, 4.8, shore.waterDist);
  const energyScale = swellSet.mul(float(1.0).add(energy.mul(0.52)));
  const openDepth = max(shore.waterDist, 0.0);
  const shoal = mix(float(1.58), float(0.14), smoothstep(0.0, 38.0, openDepth));
  // Shallow shorebreak curl boost right before the wave spills onto the swash.
  const breakZone = smoothstep(1.2, 5.5, openDepth).mul(float(1.0).sub(smoothstep(8.0, 22.0, openDepth)));
  const setEnv = sin(pos.y.negate().mul(0.034).sub(t.mul(0.60))).mul(0.28).add(0.86);

  const inland = max(shore.restDist.negate(), 0.0);
  const sandRise = smoothstep(0.0, 38.0, inland).mul(1.55).mul(farFlat);
  const sandUndulate = sin(pos.x.mul(0.055).add(pos.y.mul(0.042))).mul(0.24)
    .mul(smoothstep(2.0, 18.0, inland)).mul(farFlat);
  const beachH = sandRise.add(sandUndulate);

  const wA = pos.x.mul(0.048).add(pos.y.mul(0.036)).add(t.mul(0.28));
  const wB = pos.x.mul(0.031).sub(pos.y.mul(0.052)).sub(t.mul(0.22));
  const phaseWarp = sin(wA).mul(0.95).add(cos(wB).mul(0.65));

  const dxOrb = float(0.0).toVar();
  const dyOrb = float(0.0).toVar();
  const waveH = float(0.0).toVar();
  const dhdx = float(0.0).toVar();
  const dhdy = float(0.0).toVar();
  const crestAcc = float(0.0).toVar();
  let weightSum = 0;

  const count = Math.max(1, Math.min(GENTLE_WAVES.length, waveCount | 0));
  for (let i = 0; i < count; i++) {
    const { w, phase } = wavePhase(pos.xy, t, i, phaseWarp);
    weightSum += w.weight;
    const bandAtten = float(1.0).sub(smoothstep(w.fadeNear, w.fadeFar, camDist));
    const amp = float(w.amp).mul(nearLift).mul(farFlat).mul(bandAtten)
      .mul(waterMask).mul(energyScale).mul(setEnv).mul(shoal);

    const s = sin(phase);
    const c = cos(phase);
    const sa = abs(s);
    const shape = s.mul(float(1.0).sub(w.swell)).add(s.mul(sa).mul(w.swell));
    const slopeShape = c.mul(float(1.0).sub(w.swell)).add(c.mul(sa).mul(w.swell * 2.0));
    // Extra shoreward curl pitch on crests inside the breaking zone.
    const curlShift = max(s, 0.0).mul(amp).mul(breakZone).mul(0.32);
    const horiz = c.negate().mul(amp).mul(w.orbital).mul(bandAtten).add(curlShift);

    dxOrb.addAssign(horiz.mul(w.dir[0]));
    dyOrb.addAssign(horiz.mul(w.dir[1]));
    waveH.addAssign(shape.mul(amp));

    const slope = slopeShape.mul(amp);
    dhdx.addAssign(slope.mul(w.freq * w.dir[0]));
    dhdy.addAssign(slope.mul(w.freq * w.dir[1]));
    crestAcc.addAssign(shape.mul(0.5).add(0.5).mul(bandAtten.mul(0.65).add(0.35)).mul(w.weight));
  }

  const sandSlope = float(0.042).mul(smoothstep(0.0, 22.0, inland)).mul(float(1.0).sub(waterMask)).mul(farFlat);
  const normalW = normalize(vec3(dhdx.negate(), 1.0, dhdy.sub(sandSlope)));
  const crest = crestAcc.div(Math.max(weightSum, 1e-4));

  if (vNormal) vNormal.assign(normalW);
  if (vCoastData) vCoastData.assign(vec4(shore.waterDist, shore.restDist, crest, shore.along));
  if (vViewDepth) vViewDepth.assign(camDist);

  return vec3(pos.x.add(dxOrb), pos.y.add(dyOrb), pos.z.add(beachH).add(waveH));
}

/**
 * Fragment stage: stateful dynamic wet-sand drainage + glossy coastal cloud
 * reflections, dual-layer animated Voronoi caustics, flowmap-advected lacy
 * shorebreak foam, wind-rippled golden quartz sand, and GGX+Toksvig sun glitter.
 */
function buildBeachFragment(
  ctx,
  u,
  vNormal = vec3(0, 1, 0),
  vCoastData = vec4(4.0, 4.0, 0.5, 0.0),
  vViewDepth = float(50.0),
  cloudTexNode = null,
  uCloudReady = null,
  wetTexNode = null,
  beachUniforms = null,
) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vViewDepth, fogDepth);
  const px = positionWorld.x;
  const py = positionWorld.z.negate();
  const xz = positionWorld.xz;
  const t = u.uTime;
  const causticT = beachUniforms ? beachUniforms.uCausticPhase : t;
  const foamFlowT = beachUniforms ? beachUniforms.uFoamFlowPhase : t.mul(0.45);
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.beach.fog));

  const nearDetail = float(1.0).sub(smoothstep(32.0, 175.0, viewDist));
  const farFade = float(1.0).sub(smoothstep(60.0, 220.0, viewDist));
  const V = normalize(positionWorld.sub(cameraPosition));
  const viewToCam = V.negate();
  const sunDir = normalize(u.uSunDir);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  const shore = evalShoreSigned(vec2(px, py), t);
  const lace = ctx.vnoise(vec2(shore.along.mul(0.42), foamFlowT.mul(1.15).add(shore.restDist.mul(0.16))));
  const waterDist = shore.waterDist.add(lace.sub(0.5).mul(1.05));
  const restDist = shore.restDist.add(lace.sub(0.5).mul(0.85));
  const openDepth = max(waterDist, 0.0);
  const inland = max(restDist.negate(), 0.0);

  const chopWarp = vec2(sin(py.mul(0.07).add(t.mul(0.86))).mul(0.55), cos(px.mul(0.06).add(t.mul(0.62))).mul(0.48));
  const chop = ctx.fbm(ROT.mul(vec2(px.mul(0.66), py.mul(0.72).add(t.mul(1.16))).add(chopWarp)));

  // Sample stateful 2D wetness & foam-residue simulation map over the swash band.
  const wetU = clamp(shore.along.add(90.0).div(180.0), 0.004, 0.996);
  const wetV = clamp(restDist.add(32.0).div(40.0), 0.004, 0.996);
  const wetSample = wetTexNode ? texture(wetTexNode, vec2(wetU, wetV)).rgb : vec3(0.0, 0.0, 0.0);
  const simWetness = wetSample.r;
  const simResidue = wetSample.g;
  const simFilm = wetSample.b;

  const wA = px.mul(0.048).add(py.mul(0.036)).add(t.mul(0.28));
  const wB = px.mul(0.031).sub(py.mul(0.052)).sub(t.mul(0.22));
  const phaseWarp = sin(wA).mul(0.95).add(cos(wB).mul(0.65));
  let crestAcc = float(0.0);
  let leadAcc = float(0.0);
  let weightSum = 0;
  for (let i = 0; i < GENTLE_WAVES.length; i++) {
    const { w, phase } = wavePhase(vec2(px, py), t, i, phaseWarp);
    weightSum += w.weight;
    const s = sin(phase);
    const shape = s.mul(float(1.0).sub(w.swell)).add(s.mul(abs(s)).mul(w.swell)).mul(0.5).add(0.5);
    const bandFade = float(1.0).sub(smoothstep(w.fadeNear * 1.3, w.fadeFar * 1.3, viewDist));
    crestAcc = crestAcc.add(shape.mul(bandFade).mul(w.weight));
    leadAcc = leadAcc.add(clamp(s.mul(w.steep).mul(1.6), 0.0, 1.0).mul(bandFade).mul(w.weight));
  }
  const crest = clamp(crestAcc.div(Math.max(weightSum, 1e-4)), 0.0, 1.0);
  const lead = clamp(leadAcc.div(Math.max(weightSum, 1e-4)), 0.0, 1.0);

  const keyX = keyGlow(px);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  const keyRipple = sin(waterDist.mul(1.9).sub(t.mul(4.6))).mul(keyV).mul(energy.mul(0.6).add(0.4)).mul(0.10).mul(farFade);

  // Micro-normal wind ripples on dry sand + smooth glossy mirror normal on wet film.
  const ripplePhase = shore.along.mul(1.85).add(chop.mul(5.2));
  const rippleAA = float(1.0).sub(smoothstep(1.2, 3.0, fwidth(ripplePhase)));
  const dryMask = float(1.0).sub(clamp(simWetness.mul(1.2), 0.0, 1.0)).mul(smoothstep(-0.5, -5.5, restDist));
  const sandRipple = sin(ripplePhase).mul(0.5).add(0.5).mul(rippleAA).mul(nearDetail).mul(dryMask);
  const sandRippleSlope = cos(ripplePhase).mul(0.065).mul(rippleAA).mul(nearDetail).mul(dryMask);

  const vN = normalize(vNormal);
  const flatN = normalize(mix(vec3(0.0, 1.0, 0.0), vN, farFade.mul(0.85).add(0.15)));
  const waterMask = smoothstep(-0.15, 0.65, waterDist);
  const filmSmooth = float(1.0).sub(simFilm.mul(0.75).mul(float(1.0).sub(waterMask)));
  const N = normalize(vec3(
    flatN.x.add(chop.sub(0.5).mul(mix(0.09, 0.26, waterMask)).mul(nearDetail).mul(filmSmooth)).add(sandRippleSlope).add(keyRipple.mul(waterMask)),
    flatN.y,
    flatN.z.add(chop.sub(0.5).mul(mix(0.07, 0.21, waterMask)).mul(nearDetail).mul(filmSmooth)).add(keyRipple.mul(waterMask)),
  ));

  // Schlick Fresnel + Cloud Lab coastal cumulus reflection (shared by surf AND glossy wet sand!).
  const ndotv = clamp(dot(N, viewToCam), 0.0, 1.0);
  const fresnel = float(0.02).add(pow(float(1.0).sub(ndotv), 5.0).mul(0.98));
  const Rraw = reflect(V, N);
  const R = normalize(vec3(Rraw.x, max(Rraw.y, 0.005), Rraw.z));
  const skyRefl = evalBeachSkyLinear(R, u, cloudTexNode, uCloudReady);

  // --- Sand half: warm dry golden sand + stateful draining wet-sand mirror sheet ---
  const ndl = max(dot(N, sunDir), 0.0);
  const H = normalize(sunDir.add(viewToCam));
  const ndh = max(dot(N, H), 0.0);

  const qCell = floor(xz.mul(3.2));
  const qSparkle = smoothstep(0.88, 0.985, hash12(qCell.add(vec2(7.3, 19.1))))
    .mul(pow(ndh, 12.0).add(0.22)).mul(ndl.mul(0.65).add(0.35)).mul(nearDetail)
    .mul(float(1.0).sub(smoothstep(0.45, 1.35, fwidth(xz.x.mul(3.2))))).mul(2.10).mul(dryMask.mul(0.85).add(0.15));

  const drySandLin = vec3(...hexToSceneLinear(0xebcc99));
  const drySand = mix(drySandLin.mul(0.88), drySandLin.mul(1.08), chop.mul(0.55).add(0.25))
    .mul(ndl.mul(0.42).add(0.62))
    .mul(float(1.0).sub(sandRipple.mul(0.09)))
    .add(u.uSunColor.mul(qSparkle));

  // Combine stateful drainage wetness with analytic fallback so the band stays valid even on frame 0.
  const analyticDamp = smoothstep(-BEACH_SWASH_RUN_PEAK * 1.1, -BEACH_SWASH_RUN_PEAK * 0.25, restDist).mul(smoothstep(0.0, 2.0, inland));
  const analyticWet = smoothstep(-BEACH_SWASH_RUN_PEAK * 0.65, -0.6, restDist).mul(smoothstep(0.0, 1.8, inland));
  const dynamicWet = clamp(max(simWetness, analyticWet.mul(0.65)), 0.0, 1.0).mul(smoothstep(0.0, 1.4, inland));
  const dynamicDamp = clamp(max(smoothstep(0.08, 0.65, simWetness), analyticDamp.mul(0.75)), 0.0, 1.0);

  const filmSheen = clamp(fresnel.mul(mix(float(0.68), float(0.92), simFilm)), 0.0, 0.95);
  const wetSandBase = mix(vec3(0.21, 0.165, 0.118), skyRefl.mul(0.92), filmSheen);
  const dampSand = mix(drySand, mix(drySand.mul(0.70), wetSandBase, 0.56), dynamicDamp);
  const sandCol = mix(dampSand, wetSandBase, dynamicWet);

  // --- Ocean half: Beer-Lambert absorption + dual-layer Voronoi caustics ---
  const absorb = exp(openDepth.negate().mul(vec3(0.32, 0.095, 0.048)));
  const deepWater = vec3(0.018, 0.145, 0.305);
  const shallowAqua = vec3(0.085, 0.48, 0.54);

  // Dual-layer animated cellular caustics with subtle R/G/B chromatic dispersion.
  const cR = evalCellularCaustics(vec2(px.add(0.14), py), causticT, chop);
  const cG = evalCellularCaustics(vec2(px, py), causticT, chop);
  const cB = evalCellularCaustics(vec2(px.sub(0.14), py.add(0.08)), causticT, chop);
  const causticFade = exp(openDepth.negate().mul(0.105)).mul(nearDetail).mul(0.78);
  const causticRgb = vec3(cR.mul(0.46), cG.mul(0.76), cB.mul(0.72)).mul(causticFade);

  const seabed = mix(wetSandBase.mul(0.92), shallowAqua, smoothstep(0.0, 2.2, openDepth)).add(causticRgb);
  const crestBand = smoothstep(0.36, 0.84, crest).mul(farFade);
  const waterBody = mix(deepWater, seabed, clamp(absorb, 0.0, 1.0))
    .mul(crest.mul(0.34).mul(farFade).add(0.82))
    .add(vec3(0.05, 0.16, 0.18).mul(crestBand).mul(smoothstep(1.0, 6.0, openDepth)))
    .add(vec3(0.02, 0.07, 0.09).mul(chop).mul(nearDetail));
  const waterCol = mix(waterBody, skyRefl, fresnel.mul(0.76));

  // --- Flowmap-advected lacy whitewater foam + stateful receding swash residue ---
  const flowPhaseA = fract(foamFlowT);
  const flowPhaseB = fract(foamFlowT.add(0.5));
  const flowBlend = abs(flowPhaseA.mul(2.0).sub(1.0));
  const bubbleA = sin(shore.along.mul(1.9).add(flowPhaseA.mul(4.2)).add(chop.mul(4.5))).mul(0.5).add(0.5);
  const bubbleB = sin(shore.along.mul(1.9).add(flowPhaseB.mul(4.2)).add(chop.mul(4.5)).add(1.8)).mul(0.5).add(0.5);
  const flowBubbles = mix(bubbleA, bubbleB, flowBlend);

  const edgeWidth = mix(0.7, 5.4, lace);
  const frontLine = float(1.0).sub(smoothstep(0.0, edgeWidth, abs(waterDist)));
  const grain = smoothstep(0.38, 0.78, chop.mul(0.45).add(lace.mul(0.30)).add(flowBubbles.mul(0.25)));
  const fingers = smoothstep(0.22, 0.72, lace.mul(0.52).add(chop.mul(0.48)));
  const front = max(frontLine.mul(0.95), frontLine.mul(fingers).mul(1.25));
  const freshFoam = exp(openDepth.negate().mul(0.24));
  const swashFoam = max(front.mul(0.92), grain.mul(freshFoam).mul(0.80))
    .mul(smoothstep(-0.9, 0.5, waterDist))
    .mul(float(1.0).sub(smoothstep(9.0, 30.0, openDepth)));

  const breakers = smoothstep(0.36, 0.78, lead)
    .mul(smoothstep(1.2, 6.5, openDepth))
    .mul(float(1.0).sub(smoothstep(24.0, 62.0, openDepth)))
    .mul(smoothstep(0.38, 0.78, chop.mul(0.55).add(flowBubbles.mul(0.25)).add(lace.mul(0.20)))).mul(nearDetail);

  const sinceUprush = fract(t.div(BEACH_SWASH_PULSES[0].period).sub(shore.along.mul(BEACH_SWASH_SWEEP)));
  const analyticResidue = float(1.0).sub(sinceUprush).mul(float(1.0).sub(sinceUprush))
    .mul(smoothstep(-BEACH_SWASH_RUN_PEAK * 1.25, -BEACH_SWASH_RUN_PEAK * 0.1, restDist));
  const residueWeight = max(simResidue, analyticResidue.mul(0.55));
  const residue = residueWeight
    .mul(smoothstep(0.46, 0.84, chop.mul(0.45).add(lace.mul(0.30)).add(flowBubbles.mul(0.25))))
    .mul(float(1.0).sub(waterMask)).mul(nearDetail).mul(0.68);

  const foam = clamp(max(swashFoam, max(breakers.mul(0.88), residue)), 0.0, 1.0);

  // GGX + Toksvig anti-aliased afternoon sun glitter.
  const normalVar = clamp(length(fwidth(N)), 0.0, 1.0);
  const alpha = clamp(float(0.055).add(normalVar.mul(0.20)).add(smoothstep(50.0, 240.0, viewDist).mul(0.12)), 0.05, 0.34);
  const a2 = alpha.mul(alpha);
  const denom = ndh.mul(ndh).mul(a2.sub(1.0)).add(1.0);
  const glint = clamp(a2.div(denom.mul(denom).mul(Math.PI).add(1e-4)).mul(0.026), 0.0, 1.8);
  const sheen = pow(ndh, 18.0);
  const glintMask = smoothstep(0.5, 2.8, openDepth).mul(farFade.mul(0.75).add(0.25)).mul(float(1.0).sub(foam.mul(0.72)));

  const col = mix(sandCol, waterCol, waterMask).toVar();
  col.assign(mix(col, vec3(0.89, 0.93, 0.96), foam.mul(0.80)));
  col.addAssign(u.uSunColor.mul(glint.mul(1.05).add(sheen.mul(0.16))).mul(glintMask));
  col.addAssign(u.uSunColor.mul(glint).mul(energy).mul(0.12).mul(glintMask));
  col.addAssign(vec3(0.18, 0.56, 0.62).mul(keyV).mul(energy.mul(0.6).add(0.4)).mul(waterMask).mul(0.14));

  const sunAlign = max(dot(normalize(V.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  col.assign(aerialPerspective(col, fogLin, viewDist, V.y, 105.0, 310.0, sunAlign, vec3(0.95, 0.88, 0.74), 0.56));
  return ctx.finish(col);
}

/** Construct the coastal beach + gentle ocean MeshBasicNodeMaterial. */
function createCoastMaterial(u, waveCount, cloudTexNode, uCloudReady, wetTexNode, beachUniforms) {
  const vNormal = varying(vec3(0, 1, 0), 'vBeachNormal');
  const vCoastData = varying(vec4(4.0, 4.0, 0.5, 0.0), 'vBeachData');
  const vViewDepth = varying(float(50.0), 'vBeachDepth');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildBeachVertex(
    createContext(u, false), u, waveCount, vNormal, vCoastData, vViewDepth, beachUniforms,
  ))();
  mat.colorNode = Fn(() => buildBeachFragment(
    createContext(u, false), u, vNormal, vCoastData, vViewDepth,
    cloudTexNode, uCloudReady, wetTexNode, beachUniforms,
  ))();

  setBloomEmissive(mat, Fn(() => {
    const V = normalize(cameraPosition.sub(positionWorld));
    const reflDot = max(dot(reflect(u.uSunDir.negate(), normalize(vNormal)), V.negate()), 0.0);
    const inWater = smoothstep(0.6, 2.5, vCoastData.x);
    const glint = pow(reflDot, 95.0).mul(1.55).mul(inWater).mul(float(1.0).sub(smoothstep(90.0, 255.0, vViewDepth)));
    return vec4(u.uSunColor.mul(glint), 1.0);
  })());
  return mat;
}

export class BeachWorld extends World {
  static id = 'beach';
  static label = BACKDROPS.beach.label;
  static budget = budgetFor('beach');
  static midiUniforms = Object.freeze(['uEnergy', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._createCanvas = options.createCanvas || (
      typeof document !== 'undefined' && typeof document.createElement === 'function'
        ? () => document.createElement('canvas')
        : null
    );
    this._createCloudRenderer = options.createCloudRenderer || defaultCreateCloudRenderer;

    this._coastMesh = null;
    this._builtTier = -1;

    this._fallbackTex = null;
    this._canvasTexture = null;
    this._cloudTexNode = null;
    this._uCloudReady = uniform(0, 'float').setName('uBeachCloudReady');

    this._cloudCanvas = null;
    this._cloudRenderer = null;
    this._cloudInitStarted = false;
    this._cloudFailed = false;
    this._lastCanvasW = 0;
    this._lastCanvasH = 0;

    // Pre-allocated stateful 2D wetness & drainage buffers (zero hot-path allocations).
    const cells = WET_GRID_W * WET_GRID_H;
    this._wetBuf = new Float32Array(cells);
    this._residueBuf = new Float32Array(cells);
    this._wetRgba = new Uint8Array(cells * 4);
    this._wetTex = null;
    this._wetTexNode = null;

    this.beachUniforms = {
      uCausticPhase: uniform(0, 'float').setName('uBeachCausticPhase'),
      uFoamFlowPhase: uniform(0, 'float').setName('uBeachFoamFlowPhase'),
      uSwellSet: uniform(1.0, 'float').setName('uBeachSwellSet'),
    };

    this._beachMotion = { clock: 0, causticPhase: 0, foamFlowPhase: 0, swellSet: 1.0 };
    this._beachMotionInput = { energy: 0 };
    this._cloudMotion = { clock: 0, phase: 0, speed: 0 };
    this._cloudMotionInput = { baseWind: BEACH_CLOUD_DEFAULTS.wind, windX: 0.85, windY: -0.52, drift: 0.09, energy: 0 };
    this._cloudSimInput = {
      base: BEACH_CLOUD_DEFAULTS, time: 0, phase: 0,
      windX: 0.85, windY: -0.52, drift: 0.09, energy: 0, pitchBalance: 0.5,
    };
    this._cloudState = { windDir: [0.85, 0.52] };
    this._cloudCam = { position: [0, 3.2, -3.5], yaw: 0, pitch: 0.24, roll: 0, fov: 72 };
    this._drawOpts = { quality: 0.80, accumulate: true, history: 0.44, filtering: 0.36 };
  }

  /** Number of active vertex-stage gentle wave cascades for the current tier. */
  get waveCount() {
    const idx = Math.max(0, Math.min(BEACH_TIERS.length - 1, this._tier | 0));
    return BEACH_TIERS[idx].waves;
  }

  _build() {
    this._fallbackTex = createCloudPlaceholderTexture();
    this._ownedTextures.add(this._fallbackTex);
    this._cloudTexNode = texture(this._fallbackTex).setName('uBeachCloudTex');

    this._wetTex = new DataTexture(this._wetRgba, WET_GRID_W, WET_GRID_H, RGBAFormat, UnsignedByteType);
    this._wetTex.colorSpace = NoColorSpace;
    this._wetTex.wrapS = ClampToEdgeWrapping;
    this._wetTex.wrapT = ClampToEdgeWrapping;
    this._wetTex.magFilter = LinearFilter;
    this._wetTex.minFilter = LinearFilter;
    this._wetTex.generateMipmaps = false;
    this._wetTex.needsUpdate = true;
    this._ownedTextures.add(this._wetTex);
    this._wetTexNode = texture(this._wetTex).setName('uBeachWetTex');

    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh(
      'beach:sky',
      SKY_RADIUS,
      (ctx, u) => buildBeachSky(ctx, u, this._cloudTexNode, this._uCloudReady),
      this.uniforms,
    ));
    frame.add(createSunDiscMesh('beach:sun', BACKDROPS.beach.sun, SUN_DISTANCE, SUN_RADIUS, buildBeachSun, this.uniforms));
    this._rebuildCoast(this._tier);
    this._ensureCloudLab();
  }

  _ensureCloudLab() {
    if (this._disposed || this._cloudInitStarted || this._cloudFailed || !this._createCanvas) return;
    this._cloudInitStarted = true;
    try {
      const cfg = beachCloudTierConfig(this._tier);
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

  _rebuildCoast(tier) {
    const clamped = Math.max(0, Math.min(BEACH_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._coastMesh) return;

    const frame = this.plateFrame();
    const halfExtent = (frame.userData.plateSize || plateSize(cameraFar())) * 0.5;
    const cfg = BEACH_TIERS[clamped];
    const nextGeo = createCoastGeometry(cfg.segments, halfExtent);
    const nextMat = createCoastMaterial(
      this.uniforms, cfg.waves, this._cloudTexNode, this._uCloudReady, this._wetTexNode, this.beachUniforms,
    );

    if (this._coastMesh) {
      const oldGeo = this._coastMesh.geometry;
      const oldMat = this._coastMesh.material;
      this._coastMesh.geometry = nextGeo;
      this._coastMesh.material = nextMat;
      oldGeo.dispose();
      oldMat.dispose();
    } else {
      const mesh = new THREE.Mesh(nextGeo, nextMat);
      mesh.name = 'beach:coast';
      mesh.renderOrder = 1;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._coastMesh = mesh;
    }
    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(BEACH_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildCoast(clamped);
  }

  /** Zero-allocation per-frame update advancing stateful wetness/drainage, caustics, and cumulus sky. */
  update(dt, _ctx) {
    if (this._disposed) return;
    const step = Number.isFinite(dt) ? Math.max(0, Math.min(dt, 0.25)) : 0;
    const energy = this.uniforms.uEnergy ? this.uniforms.uEnergy.value : 0;

    this._beachMotionInput.energy = energy;
    stepBeachMotion(this._beachMotion, step, this._beachMotionInput);
    this.beachUniforms.uCausticPhase.value = this._beachMotion.causticPhase;
    this.beachUniforms.uFoamFlowPhase.value = this._beachMotion.foamFlowPhase;
    this.beachUniforms.uSwellSet.value = this._beachMotion.swellSet;

    if (this._wetTex) {
      const swashTime = this.uniforms.uTime ? this.uniforms.uTime.value : this._beachMotion.clock;
      stepBeachWetnessField(this._wetBuf, this._residueBuf, this._wetRgba, WET_GRID_W, WET_GRID_H, step, swashTime);
      this._wetTex.needsUpdate = true;
    }

    if (!this._cloudRenderer) {
      this._ensureCloudLab();
      return;
    }

    const cfg = beachCloudTierConfig(this._tier);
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
      (ctx, u) => buildBeachSky(ctx, u, null, null),
      buildBeachSun,
      (ctx, u) => buildBeachVertex(ctx, u, waves, null, null, null, null),
      (ctx, u) => buildBeachFragment(ctx, u, vec3(0, 1, 0), vec4(4.0, 4.0, 0.5, 0.0), float(50.0), null, null, null, null),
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
    this._wetTex = null;
    this._wetTexNode = null;
    this._uCloudReady.value = 0;
    this._coastMesh = null;
    this._builtTier = -1;
    super.dispose();
  }
}
