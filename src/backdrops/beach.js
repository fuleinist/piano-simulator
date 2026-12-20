import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, cameraPosition, clamp, cos, dot, exp, float, floor, fract, fwidth,
  length, max, min, mix, negate, normalize, positionLocal, positionView,
  positionWorld, pow, reflect, screenCoordinate, sin, smoothstep, uv, varying,
  vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  ROT, aerialPerspective, atmosphereScattering, createContext, hash12,
  keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, createSunDiscMesh, hexToSceneLinear,
  measureBuilders, setBloomEmissive,
} from './base.js';

// 3D sunlit coastal beach built inside the plate's own frame (+X across the
// keyboard, +Y toward the horizon = world -Z, +Z up = world +Y). A gently
// curving horizontal shoreline runs parallel to the piano keyboard (+X): warm
// sunlit golden sand with soft ripples in the near foreground (-Y), and
// turquoise-to-cerulean surf rolling shoreward (-Y) from the open ocean (+Y).
// Positioned so the breaking surf, lacy swash run-up, and golden sand band sit
// clearly in view from the overhead top camera as well as stage/front presets.
// The surf is animated on two scales: swell trains that shoal, steepen and
// break as they reach the beach, and a swash that runs up the sand and drains
// back with a fast uprush and a slow backwash, leaving a lacy foam residue and a
// glossy wet-sand band behind it.

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 74;

/**
 * Four shoaling swell trains rolling shoreward (-Y) with crests aligned
 * horizontally to the piano keyboard (+X). Slight directional spread keeps the
 * surf organic while preserving clean horizontal wave lines. Phase speeds follow
 * deep-water dispersion (the longest wave is the fastest), `swell` holds the
 * wave-of-translation crest sharpening, and `steep` drives the breaking-whitewater
 * mask.
 */
export const GENTLE_WAVES = Object.freeze([
  { dir: [0.00, -1.000], freq: 0.150, speed: 1.05, amp: 2.35, orbital: 0.42, swell: 0.46, steep: 0.40, weight: 0.36, fadeNear: 95, fadeFar: 310 },
  { dir: [0.08, -0.997], freq: 0.240, speed: 1.34, amp: 1.18, orbital: 0.34, swell: 0.40, steep: 0.34, weight: 0.26, fadeNear: 78, fadeFar: 245 },
  { dir: [-0.11, -0.994], freq: 0.420, speed: 1.85, amp: 0.56, orbital: 0.26, swell: 0.32, steep: 0.28, weight: 0.21, fadeNear: 58, fadeFar: 185 },
  { dir: [0.15, -0.989], freq: 0.720, speed: 2.59, amp: 0.26, orbital: 0.18, swell: 0.24, steep: 0.22, weight: 0.17, fadeNear: 45, fadeFar: 135 },
]);

/**
 * Three overlapping swash pulses. Real swash is not a sine: the uprush crosses
 * the dry sand in about a quarter of the cycle, then the backwash drains slowly
 * and thins out to nothing. Unequal periods keep the rhythm from repeating.
 */
const SWASH_PULSES = Object.freeze([
  { period: 6.4, phase: 0.00, amp: 5.6 },
  { period: 9.7, phase: 0.32, amp: 3.4 },
  { period: 13.3, phase: 0.67, amp: 2.0 },
]);

/** Peak run-up of the summed pulses, in plate units. Sizes the wet-sand band. */
const SWASH_RUN_PEAK = SWASH_PULSES.reduce((a, p) => a + p.amp, 0);

/** Resting shoreline Y position in plate space (aligned parallel to the keyboard, in front of keys in top view). */
export const SHORE_Y_OFFSET = -8.5;

/** Gentle phase skew along the keyboard so horizontal swash surges feel natural. */
const SWASH_SWEEP = 0.004;

/** Real geometry and vertex-stage wave work per quality tier. */
const BEACH_TIERS = Object.freeze([
  { segments: 180, waves: 4 },
  { segments: 128, waves: 3 },
  { segments: 80, waves: 2 },
]);

/** Fast uprush, a short hold, a quick drain, then dry sand until the next surge. */
function swashPulse(t, along, pulse) {
  const u = fract(t.div(pulse.period).add(pulse.phase).sub(along.mul(SWASH_SWEEP)));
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
 * Shore field in plate XY, shared by the vertex and fragment stages:
 *   waterDist > 0 = open water (+Y, toward horizon), < 0 = sand (-Y, foreground)
 * The shoreline runs horizontally along +X (parallel to the piano keyboard),
 * offset to plate Y ≈ -8.5 so the swash run-up (down to Y ≈ -19.5) and shoaling
 * surf remain clearly visible in front of the keyboard in top view as well as in
 * stage, front, side, and close presets.
 */
function evalShoreSigned(pXY, t) {
  // Horizontal bay axis: across = +Y (offshore ocean), along = +X (along the keyboard).
  const across = pXY.y;
  const along = pXY.x;
  const bayCurve = sin(along.mul(0.024)).mul(2.8).add(cos(along.mul(0.058).add(0.9)).mul(1.2));
  let run = swashPulse(t, along, SWASH_PULSES[0]);
  run = run.add(swashPulse(t, along, SWASH_PULSES[1]));
  run = run.add(swashPulse(t, along, SWASH_PULSES[2]));
  const tide = sin(t.mul(0.33)).mul(0.90);
  // Lapping: the waterline itself shivers a couple of units at a fast rate, which
  // is what makes a real edge look alive even between swash surges.
  const lapping = sin(t.mul(2.4).add(along.mul(0.35))).mul(0.55)
    .add(sin(t.mul(3.7).sub(along.mul(0.22))).mul(0.26));
  const restDist = across.sub(SHORE_Y_OFFSET).add(bayCurve);
  const waterDist = restDist.add(run).add(tide).add(lapping);
  return { restDist, waterDist, along, run };
}

/** Build the bright sunny coastal sky dome with Rayleigh/Mie atmospheric scattering. */
function buildBeachSky(_ctx, u) {
  const bg = BACKDROPS.beach.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const skyLin = atmosphereScattering(dir, sunDir, botLin, midLin, topLin, glowLin, 0.40);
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

/**
 * Per-cascade wave phase and warp, shared by the vertex and fragment stages so the
 * shading rides the same crests the geometry displaces.
 */
function wavePhase(pXY, t, i, phaseWarp) {
  const w = GENTLE_WAVES[i];
  const d = vec2(w.dir[0], w.dir[1]);
  const warpSign = i % 2 === 0 ? 1.0 : -0.55;
  const phase = dot(pXY, d).mul(w.freq).sub(t.mul(w.speed)).add(phaseWarp.mul(warpSign));
  return { w, d, phase };
}

/**
 * Vertex stage: gently sloped sandy beach berm on the sand side of the shoreline
 * meeting `waveCount` shoaling swell trains on the water side. Amplitude grows in
 * shallow water, crests sharpen, and the elevation collapses to zero at the run-up
 * line so the waves flatten into the swash instead of poking through the sand.
 */
function buildBeachVertex(ctx, u, waveCount, vNormal, vCoastData, vViewDepth) {
  const pos = positionLocal;
  const t = u.uTime;
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  const worldBase = vec3(pos.x, float(PLATE_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));
  const farFlat = float(1.0).sub(smoothstep(95.0, 255.0, camDist));
  const nearLift = mix(float(1.45), float(0.50), smoothstep(20.0, 115.0, camDist));

  const shore = evalShoreSigned(pos.xy, t);
  const waterMask = smoothstep(-0.4, 4.8, shore.waterDist);
  const energyScale = float(1.0).add(energy.mul(0.62));
  const openDepth = max(shore.waterDist, 0.0);
  // Shoaling: swells steepen as the bottom shallows, then die out at the run-up line.
  const shoal = mix(float(1.55), float(0.14), smoothstep(0.0, 38.0, openDepth));
  // Traveling swell sets rolling shoreward (-Y), so crest heights rise and subside in groups.
  const setEnv = sin(pos.y.negate().mul(0.034).sub(t.mul(0.30))).mul(0.30).add(0.86);

  // Gentle inland beach berm rising softly above mean sea level on the sandy half.
  const inland = max(shore.restDist.negate(), 0.0);
  const sandRise = smoothstep(0.0, 38.0, inland).mul(1.55).mul(farFlat);
  const sandUndulate = sin(pos.x.mul(0.055).add(pos.y.mul(0.042))).mul(0.24)
    .mul(smoothstep(2.0, 18.0, inland)).mul(farFlat);
  const beachH = sandRise.add(sandUndulate);

  // Subtle low-frequency dispersion warp so swells curve organically into the bay.
  const wA = pos.x.mul(0.048).add(pos.y.mul(0.036)).add(t.mul(0.14));
  const wB = pos.x.mul(0.031).sub(pos.y.mul(0.052)).sub(t.mul(0.11));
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
    const { w, d, phase } = wavePhase(pos.xy, t, i, phaseWarp);
    weightSum += w.weight;
    const bandAtten = float(1.0).sub(smoothstep(w.fadeNear, w.fadeFar, camDist));
    const amp = float(w.amp).mul(nearLift).mul(farFlat).mul(bandAtten)
      .mul(waterMask).mul(energyScale).mul(setEnv).mul(shoal);

    const s = sin(phase);
    const c = cos(phase);
    const sa = abs(s);
    // Trochoidal-ish crest sharpening: peaked crests, flatter troughs.
    const shape = s.mul(float(1.0).sub(w.swell)).add(s.mul(sa).mul(w.swell));
    const slopeShape = c.mul(float(1.0).sub(w.swell)).add(c.mul(sa).mul(w.swell * 2.0));
    const horiz = c.negate().mul(amp).mul(w.orbital).mul(bandAtten);

    dxOrb.addAssign(horiz.mul(w.dir[0]));
    dyOrb.addAssign(horiz.mul(w.dir[1]));
    waveH.addAssign(shape.mul(amp));

    const slope = slopeShape.mul(amp);
    dhdx.addAssign(slope.mul(w.freq * w.dir[0]));
    dhdy.addAssign(slope.mul(w.freq * w.dir[1]));
    crestAcc.addAssign(shape.mul(0.5).add(0.5).mul(bandAtten.mul(0.65).add(0.35)).mul(w.weight));
  }

  // Combine gentle beach slope normal (rising inland toward -Y) with the swell field normal.
  const sandSlope = float(0.042).mul(smoothstep(0.0, 22.0, inland)).mul(float(1.0).sub(waterMask)).mul(farFlat);
  const totalDhDx = dhdx;
  const totalDhDy = dhdy.sub(sandSlope);
  const normalW = normalize(vec3(totalDhDx.negate(), 1.0, totalDhDy));
  const crest = crestAcc.div(Math.max(weightSum, 1e-4));

  if (vNormal) vNormal.assign(normalW);
  if (vCoastData) vCoastData.assign(vec4(shore.waterDist, shore.restDist, crest, shore.along));
  if (vViewDepth) vViewDepth.assign(camDist);

  return vec3(pos.x.add(dxOrb), pos.y.add(dyOrb), pos.z.add(beachH).add(waveH));
}

/**
 * Fragment stage: warm sunlit dry golden sand with soft wind ripples and quartz
 * sparkle, a glossy wet-sand band that tracks the swash run-up, crystal turquoise
 * shallows with drifting caustics, Beer-Lambert depth absorption into coastal
 * cerulean, lacy swash foam with a foam residue left on the sand after the
 * backwash, breaking whitewater on shoaling crests, sun glitter, and Rayleigh/Mie
 * aerial perspective haze.
 */
function buildBeachFragment(
  ctx,
  u,
  vNormal = vec3(0, 1, 0),
  vCoastData = vec4(4.0, 4.0, 0.5, 0.0),
  vViewDepth = float(50.0),
) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vViewDepth, fogDepth);
  const px = positionWorld.x;
  const py = positionWorld.z.negate();
  const xz = positionWorld.xz;
  const t = u.uTime;
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.beach.fog));

  const nearDetail = float(1.0).sub(smoothstep(32.0, 175.0, viewDist));
  const farFade = float(1.0).sub(smoothstep(60.0, 220.0, viewDist));
  const V = normalize(positionWorld.sub(cameraPosition));
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  // Shore field at the pixel's own plate coordinate, so the waterline stays smooth
  // instead of stepping across the vertex grid.
  const shore = evalShoreSigned(vec2(px, py), t);
  // Higher-frequency lacing than the previous version: at 0.42 rad/unit the noise
  // period is about 15 plate units, which reads as bubble lace instead of clouds.
  const lace = ctx.vnoise(vec2(shore.along.mul(0.42), t.mul(0.55).add(shore.restDist.mul(0.16))));
  const waterDist = shore.waterDist.add(lace.sub(0.5).mul(1.05));
  const restDist = shore.restDist.add(lace.sub(0.5).mul(0.85));
  const openDepth = max(waterDist, 0.0);
  const inland = max(restDist.negate(), 0.0);

  // Surface detail advected shoreward (-Y) with the horizontal swell current.
  const chopWarp = vec2(sin(py.mul(0.07).add(t.mul(0.43))).mul(0.55), cos(px.mul(0.06).add(t.mul(0.31))).mul(0.48));
  const chop = ctx.fbm(ROT.mul(vec2(px.mul(0.66), py.mul(0.72).add(t.mul(0.58))).add(chopWarp)));

  // Swell field, rebuilt per fragment so foam and glitter ride the crests the
  // geometry draws. `crest` here is not the interpolated vertex attribute.
  const wA = px.mul(0.048).add(py.mul(0.036)).add(t.mul(0.14));
  const wB = px.mul(0.031).sub(py.mul(0.052)).sub(t.mul(0.11));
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
    // Leading edge of each crest: what turns white when the wave breaks.
    leadAcc = leadAcc.add(clamp(s.mul(w.steep).mul(1.6), 0.0, 1.0).mul(bandFade).mul(w.weight));
  }
  const crest = clamp(crestAcc.div(Math.max(weightSum, 1e-4)), 0.0, 1.0);
  const lead = clamp(leadAcc.div(Math.max(weightSum, 1e-4)), 0.0, 1.0);

  // MIDI key reactivity: gentle sunlit aqua sparkle beneath sounding keys.
  const keyX = keyGlow(px);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  const keyRipple = sin(waterDist.mul(1.9).sub(t.mul(4.6))).mul(keyV).mul(energy.mul(0.6).add(0.4)).mul(0.10).mul(farFade);

  // Perturbed water normal + smooth beach sand normal.
  const vN = normalize(vNormal);
  const flatN = normalize(mix(vec3(0.0, 1.0, 0.0), vN, farFade.mul(0.85).add(0.15)));
  const waterMask = smoothstep(-0.15, 0.65, waterDist);
  const N = normalize(vec3(
    flatN.x.add(chop.sub(0.5).mul(mix(0.09, 0.26, waterMask)).mul(nearDetail)).add(keyRipple.mul(waterMask)),
    flatN.y,
    flatN.z.add(chop.sub(0.5).mul(mix(0.07, 0.21, waterMask)).mul(nearDetail)).add(keyRipple.mul(waterMask)),
  ));

  // Schlick Fresnel + bright coastal sky reflection.
  const ndotv = clamp(dot(N, V.negate()), 0.0, 1.0);
  const fresnel = float(0.02).add(pow(float(1.0).sub(ndotv), 5.0).mul(0.98));
  const R = reflect(V, N);
  const horizonGlow = pow(float(1.0).sub(clamp(R.y, 0.0, 1.0)), 2.4);
  const skyRefl = mix(vec3(0.14, 0.42, 0.72), fogLin.mul(1.05), horizonGlow);

  // --- Sand half: warm dry golden sand, wind ripples, and a wet band that follows the run-up ---
  const ndl = max(dot(N, u.uSunDir), 0.0);
  const H = normalize(u.uSunDir.add(V.negate()));
  const ndh = max(dot(N, H), 0.0);

  const ripplePhase = shore.along.mul(1.85).add(chop.mul(5.2));
  const rippleAA = float(1.0).sub(smoothstep(1.2, 3.0, fwidth(ripplePhase)));
  const sandRipple = sin(ripplePhase).mul(0.5).add(0.5).mul(rippleAA).mul(nearDetail).mul(smoothstep(-0.5, -5.5, restDist));

  // Footprint-damped quartz micro-glints on dry sunlit sand.
  const qCell = floor(xz.mul(3.2));
  const qSparkle = smoothstep(0.88, 0.985, hash12(qCell.add(vec2(7.3, 19.1))))
    .mul(pow(ndh, 12.0).add(0.22)).mul(ndl.mul(0.65).add(0.35)).mul(nearDetail)
    .mul(float(1.0).sub(smoothstep(0.45, 1.35, fwidth(xz.x.mul(3.2))))).mul(2.10);

  const drySandLin = vec3(...hexToSceneLinear(0xebcc99));
  const drySand = mix(drySandLin.mul(0.88), drySandLin.mul(1.08), chop.mul(0.55).add(0.25))
    .mul(ndl.mul(0.42).add(0.62))
    .mul(float(1.0).sub(sandRipple.mul(0.08)))
    .add(u.uSunColor.mul(qSparkle));

  // Wet sand: confined to ~1.1x SWASH_RUN_PEAK so dry golden #ebcc99 sand
  // dominates inland while a glossy wet/damp band tracks the active swash zone.
  const dampMask = smoothstep(-SWASH_RUN_PEAK * 1.1, -SWASH_RUN_PEAK * 0.25, restDist).mul(smoothstep(0.0, 2.0, inland));
  const wetMask = smoothstep(-SWASH_RUN_PEAK * 0.72, -0.6, restDist).mul(smoothstep(0.0, 1.8, inland));
  const wetSandBase = mix(vec3(0.22, 0.175, 0.125), skyRefl, fresnel.mul(0.74));
  const dampSand = mix(drySand, mix(drySand.mul(0.72), wetSandBase, 0.55), dampMask);
  const sandCol = mix(dampSand, wetSandBase, wetMask);

  // --- Ocean half: Beer-Lambert absorption + drifting caustics + breaking whitewater ---
  const absorb = exp(openDepth.negate().mul(vec3(0.32, 0.095, 0.048)));
  const deepWater = vec3(0.018, 0.145, 0.305);
  const shallowAqua = vec3(0.085, 0.48, 0.54);

  // Two counter-traveling caustic grids, sharpened into bright filaments on the sand floor.
  const cA = sin(px.mul(0.92).add(chop.mul(3.4)).sub(t.mul(2.30)));
  const cB = cos(py.mul(0.84).sub(chop.mul(2.9)).add(t.mul(1.75)));
  const causticWave = clamp(cA.mul(cB), 0.0, 1.0);
  const caustics = pow(causticWave, 1.6)
    .mul(exp(openDepth.negate().mul(0.11))).mul(nearDetail).mul(0.88);

  const seabed = mix(wetSandBase.mul(0.92), shallowAqua, smoothstep(0.0, 2.2, openDepth)).add(vec3(0.45, 0.74, 0.68).mul(caustics));
  // Translucent aqua crest lift keeps horizontal wave lines crisp even from the
  // straight-down top view where Fresnel reflection is near its minimum.
  const crestBand = smoothstep(0.36, 0.84, crest).mul(farFade);
  const waterBody = mix(deepWater, seabed, clamp(absorb, 0.0, 1.0))
    .mul(crest.mul(0.34).mul(farFade).add(0.82))
    .add(vec3(0.05, 0.16, 0.18).mul(crestBand).mul(smoothstep(1.0, 6.0, openDepth)))
    .add(vec3(0.02, 0.07, 0.09).mul(chop).mul(nearDetail));
  const waterCol = mix(waterBody, skyRefl, fresnel.mul(0.76));

  // Foam: a lacy swash front at the waterline, whitewater riding the breaking
  // crests, and a residue the backwash leaves behind on the sand.
  // Foam, three parts: a bright swash front that rides the moving waterline, the
  // bubbly field it leaves behind as it drains offshore, and whitewater on the
  // breaking crests further out. A residue of fine foam stays on the sand after
  // the backwash.
  const edgeWidth = mix(0.7, 5.6, lace);
  const frontLine = float(1.0).sub(smoothstep(0.0, edgeWidth, abs(waterDist)));
  const grain = smoothstep(0.42, 0.78, chop.mul(0.55).add(lace.mul(0.45)));
  // Break the front into fingers so it reads as broken whitewater, not a drawn outline.
  const fingers = smoothstep(0.22, 0.72, lace.mul(0.55).add(chop.mul(0.45)));
  const front = max(frontLine.mul(0.95), frontLine.mul(fingers).mul(1.25));
  const freshFoam = exp(openDepth.negate().mul(0.24));
  const swashFoam = max(front.mul(0.92), grain.mul(freshFoam).mul(0.78))
    .mul(smoothstep(-0.9, 0.5, waterDist))
    .mul(float(1.0).sub(smoothstep(9.0, 30.0, openDepth)));
  const breakers = smoothstep(0.38, 0.80, lead)
    .mul(smoothstep(1.2, 6.5, openDepth))
    .mul(float(1.0).sub(smoothstep(24.0, 62.0, openDepth)))
    .mul(smoothstep(0.40, 0.80, chop.mul(0.7).add(lace.mul(0.3)))).mul(nearDetail);
  const sinceUprush = fract(t.div(SWASH_PULSES[0].period).sub(shore.along.mul(SWASH_SWEEP)));
  const residueFade = float(1.0).sub(sinceUprush).mul(float(1.0).sub(sinceUprush));
  const strands = smoothstep(0.42, 0.92, sin(shore.along.mul(1.7).add(lace.mul(4.0))).mul(0.5).add(0.5));
  const residue = residueFade
    .mul(smoothstep(-SWASH_RUN_PEAK * 1.25, -SWASH_RUN_PEAK * 0.1, restDist))
    .mul(smoothstep(0.50, 0.84, chop.mul(0.5).add(lace.mul(0.5))))
    .mul(mix(float(0.55), float(1.0), strands))
    .mul(float(1.0).sub(waterMask)).mul(nearDetail).mul(0.62);
  const foam = clamp(max(swashFoam, max(breakers.mul(0.85), residue)), 0.0, 1.0);

  // Sun glitter along uSunDir, riding the animated normal.
  const reflSun = reflect(u.uSunDir.negate(), N);
  const reflDot = max(dot(reflSun, V.negate()), 0.0);
  const glint = pow(reflDot, 120.0);
  const sheen = pow(reflDot, 16.0);
  const glintMask = smoothstep(0.5, 2.8, openDepth).mul(farFade.mul(0.75).add(0.25));

  const col = mix(sandCol, waterCol, waterMask).toVar();
  col.assign(mix(col, vec3(0.88, 0.92, 0.95), foam.mul(0.78)));
  col.addAssign(u.uSunColor.mul(glint.mul(1.05).add(sheen.mul(0.16))).mul(glintMask));
  // Subtle MIDI glitter & aqua shimmer under sounding keys.
  col.addAssign(u.uSunColor.mul(glint).mul(energy).mul(0.12).mul(glintMask));
  col.addAssign(vec3(0.18, 0.56, 0.62).mul(keyV).mul(energy.mul(0.6).add(0.4)).mul(waterMask).mul(0.14));

  // Rayleigh/Mie aerial perspective haze toward BACKDROPS.beach.fog.
  const sunAlign = max(dot(normalize(V.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  col.assign(aerialPerspective(col, fogLin, viewDist, V.y, 105.0, 310.0, sunAlign, vec3(0.95, 0.88, 0.74), 0.56));
  return ctx.finish(col);
}

/** Construct the coastal beach + gentle ocean MeshBasicNodeMaterial. */
function createCoastMaterial(u, waveCount) {
  const vNormal = varying(vec3(0, 1, 0), 'vBeachNormal');
  const vCoastData = varying(vec4(4.0, 4.0, 0.5, 0.0), 'vBeachData');
  const vViewDepth = varying(float(50.0), 'vBeachDepth');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildBeachVertex(createContext(u, false), u, waveCount, vNormal, vCoastData, vViewDepth))();
  mat.colorNode = Fn(() => buildBeachFragment(createContext(u, false), u, vNormal, vCoastData, vViewDepth))();
  // Selective MRT emissive: emits ONLY gentle sun glitter over open water when bloom is enabled.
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
    this._coastMesh = null;
    this._builtTier = -1;
  }

  /** Number of active vertex-stage gentle wave cascades for the current tier. */
  get waveCount() {
    const idx = Math.max(0, Math.min(BEACH_TIERS.length - 1, this._tier | 0));
    return BEACH_TIERS[idx].waves;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('beach:sky', SKY_RADIUS, buildBeachSky, this.uniforms));
    frame.add(createSunDiscMesh('beach:sun', BACKDROPS.beach.sun, SUN_DISTANCE, SUN_RADIUS, buildBeachSun, this.uniforms));
    this._rebuildCoast(this._tier);
  }

  _rebuildCoast(tier) {
    const clamped = Math.max(0, Math.min(BEACH_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._coastMesh) return;

    const frame = this.plateFrame();
    const halfExtent = (frame.userData.plateSize || plateSize(cameraFar())) * 0.5;
    const cfg = BEACH_TIERS[clamped];
    const nextGeo = createCoastGeometry(cfg.segments, halfExtent);
    const nextMat = createCoastMaterial(this.uniforms, cfg.waves);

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

  /** Zero-allocation per-frame hook (the swash, swell field and caustics read uTime on the GPU). */
  update(_dt, _ctx) {}

  usage() {
    const waves = this.waveCount;
    return measureBuilders([
      buildBeachSky,
      buildBeachSun,
      (ctx, u) => buildBeachVertex(ctx, u, waves, null, null, null),
      (ctx, u) => buildBeachFragment(ctx, u),
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    this._coastMesh = null;
    this._builtTier = -1;
    super.dispose();
  }
}
