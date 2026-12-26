import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, atan, cameraPosition, clamp, cos, dot, exp, float, fract, fwidth,
  length, max, min, mix, negate, normalize, positionLocal, positionView,
  positionWorld, pow, reflect, screenCoordinate, sin, smoothstep, uv, varying,
  vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  ROT, aerialPerspective, createContext, hash12,
  toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, createSunDiscMesh, hexToSceneLinear,
  measureBuilders, setBloomEmissive,
} from './base.js';

// 3D golden-hour reflective mirror lake built inside the plate's own frame
// (+X across the keyboard, +Y toward the horizon = world -Z, +Z up = world +Y).
// Inspired by shallow salt-flat mirror lakes at sunrise/sunset:
//   - Radiant cobalt-to-periwinkle-to-apricot sky dome with sweeping perspective
//     altocumulus & diagonal lenticular clouds lit warm gold/rose underneath and
//     cool slate-violet above.
//   - Low horizon sun disc with warm corona, 6-ray starburst glow, and selective
//     MRT bloom.
//   - 3D panoramic distant blue-violet mountain ridge ring along the horizon.
//   - Glass-flat mirror lake surface evaluating the synchronized sky, clouds,
//     sun reflection pillar, and mountain silhouette along the reflected ray,
//     framed by sculpted wet salt-crust shallows in the foreground and a distant
//     right-side sandbar spit. Pure ambient clock (zero MIDI reactivity).

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 82;
const MOUNTAIN_RADIUS = 455;
const MOUNTAIN_BASE_Z = -4.0;
const MOUNTAIN_HEIGHT = 52.0;

/** Slow, coherent directional water-flow parameters for the mirror lake surface. */
export const LAKE_FLOW_DIR = Object.freeze({ x: 0.82, y: 0.57 });
export const LAKE_FLOW_SPEED = 0.38;
export const LAKE_RIPPLE_SPEED = 0.62;

/** Real geometry detail per quality tier (objects stay constant; triangles scale down). */
const LAKE_TIERS = Object.freeze([
  { surfaceSegments: 160, mountainSegments: 160 },
  { surfaceSegments: 112, mountainSegments: 112 },
  { surfaceSegments: 72, mountainSegments: 64 },
]);

/**
 * Shared panoramic distant mountain ridge profile (in radians of elevation) as a
 * function of azimuth `theta = atan(worldX, -worldZ)`. Leaves a gentle low
 * saddle behind the sun (slightly left of center) with undulating blue-violet
 * peaks rising to the right and tapering low ridges across the left horizon.
 */
function ridgeProfileTSL(theta) {
  const rightRange = exp(pow(theta.sub(0.24).div(0.34), 2.0).negate());
  const leftRange = exp(pow(theta.add(0.46).div(0.38), 2.0).negate()).mul(0.55);
  const farFlanks = float(0.18).add(sin(theta.mul(3.0).add(0.7)).mul(0.08));
  const peaks = sin(theta.mul(9.0).sub(0.6)).mul(0.36)
    .add(cos(theta.mul(17.0).add(1.1)).mul(0.20))
    .add(sin(theta.mul(29.0).sub(2.2)).mul(0.09))
    .mul(0.5).add(0.5);
  // Subtle saddle around the sun azimuth (~ -0.13 rad) so the sun crests cleanly.
  const sunSaddle = float(1.0).sub(exp(pow(theta.add(0.13).div(0.12), 2.0).negate()).mul(0.55));
  const envelope = max(rightRange, leftRange).mul(0.82).add(farFlanks).mul(sunSaddle);
  return clamp(envelope.mul(peaks.mul(0.72).add(0.28)), 0.04, 1.0);
}

/** CPU mirror of `ridgeProfileTSL(theta)` so the 3D mountain ring aligns 1:1 with reflections. */
function ridgeProfileCPU(theta) {
  const rightRange = Math.exp(-Math.pow((theta - 0.24) / 0.34, 2));
  const leftRange = Math.exp(-Math.pow((theta + 0.46) / 0.38, 2)) * 0.55;
  const farFlanks = 0.18 + Math.sin(theta * 3.0 + 0.7) * 0.08;
  const peaks = (
    Math.sin(theta * 9.0 - 0.6) * 0.36
    + Math.cos(theta * 17.0 + 1.1) * 0.20
    + Math.sin(theta * 29.0 - 2.2) * 0.09
  ) * 0.5 + 0.5;
  const sunSaddle = 1.0 - Math.exp(-Math.pow((theta + 0.13) / 0.12, 2)) * 0.55;
  const envelope = (Math.max(rightRange, leftRange) * 0.82 + farFlanks) * sunSaddle;
  return Math.min(1.0, Math.max(0.04, envelope * (peaks * 0.72 + 0.28)));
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
function createMountainRingGeometry(segments) {
  const geo = new THREE.PlaneGeometry(1, 1, segments, 2);
  const pos = geo.attributes.position;
  const uvAttr = geo.attributes.uv;

  for (let i = 0; i < pos.count; i++) {
    const u = uvAttr.getX(i);
    const v = uvAttr.getY(i);
    const theta = (u - 0.5) * Math.PI * 2;
    const ridgeH = ridgeProfileCPU(theta) * MOUNTAIN_HEIGHT;
    const x = Math.sin(theta) * MOUNTAIN_RADIUS;
    const y = Math.cos(theta) * MOUNTAIN_RADIUS;
    const z = MOUNTAIN_BASE_Z + v * (ridgeH - MOUNTAIN_BASE_Z);
    pos.setXYZ(i, x, y, z);
  }
  pos.needsUpdate = true;
  return geo;
}

/**
 * Shared procedural golden-hour sky + perspective-sweeping cloud canopy in
 * scene-linear space. Evaluated by BOTH the sky dome and the mirror lake
 * reflection so every cloud wisp, sunset gold underside, violet shadow, and
 * lenticular streak reflects 1:1 across the water.
 */
function evalLakeSkyLinear(dir, ctx, u, isReflection = false) {
  const bg = BACKDROPS.lake.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);
  const sunDot = max(dot(dir, sunDir), 0.0);

  // Steep cobalt Rayleigh/zenith ramp so deep cobalt sky reads clearly at low
  // front/side elevations (elev 0.04..0.28) without washing out to pastel lavender.
  const rayleighT = float(1.0).sub(exp(elev.negate().mul(10.5)));
  const zenithT = float(1.0).sub(exp(elev.negate().mul(6.0)));
  const lo = mix(botLin, midLin, smoothstep(0.0, 0.45, rayleighT));
  const sky = mix(lo, topLin, smoothstep(0.06, 0.58, zenithT)).toVar();

  // Tight localized solar aureole + low sunset horizon glow (keeps upper cobalt clean).
  const sunAureole = pow(sunDot, 96.0).mul(0.26);
  const horizonBand = exp(elev.mul(elev).negate().mul(140.0));
  const sunSpread = pow(sunDot, 3.0).mul(0.42).add(pow(sunDot, 12.0).mul(0.52));
  sky.addAssign(glowLin.mul(sunAureole));
  sky.addAssign(vec3(0.98, 0.54, 0.28).mul(horizonBand).mul(sunSpread).mul(0.32));

  // Perspective-projected cloud canopy coordinates radiating from the horizon.
  const proj = dir.xz.div(elev.add(0.145));
  const drift = vec2(u.uTime.mul(0.024), u.uTime.mul(0.014));

  // Primary altocumulus / cirrocumulus cloud field (uses ROT + uOctaves via ctx.fbm).
  const cloudP = ROT.mul(proj.mul(0.56)).add(drift);
  const baseNoise = ctx.fbm(cloudP);

  // Secondary wispy breakup & right-side sweeping diagonal lenticular streaks.
  const streakUV = vec2(
    proj.x.mul(0.24).sub(proj.y.mul(0.46)).add(drift.x.mul(0.6)),
    proj.x.mul(0.72).add(proj.y.mul(0.32)).sub(drift.y.mul(0.5)),
  );
  const streakNoise = ctx.vnoise(streakUV);

  // Iconic wide-angle composition: luminous clear blue sky window above the sun,
  // dramatic warm-lit cloud wings sweeping left/right and overhanging overhead.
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

  // Cloud lighting: radiant apricot-gold undersides facing the sun, soft rose-pink
  // mid-edges, deeper twilight slate-violet tops, and warm backlit amber-ochre overhead.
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

  // Reflected sun disc & corona (the sky dome uses the dedicated 3D sun billboard,
  // while the mirror reflection renders the synchronized solar core and starburst).
  if (isReflection) {
    const sunCore = pow(sunDot, 420.0).mul(3.4);
    const sunHalo = pow(sunDot, 36.0).mul(0.95);
    const sunWarm = vec3(1.85, 1.18, 0.56);
    sky.addAssign(sunWarm.mul(sunHalo).add(vec3(2.4, 2.0, 1.4).mul(sunCore)));
  }

  return sky;
}

/** Build the golden-hour sky dome with sweeping perspective clouds dissolving into uFogColor. */
function buildLakeSky(ctx, u) {
  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const skyLin = evalLakeSkyLinear(dir, ctx, u, false);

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
  // Delicate 6-ray atmospheric starburst spikes matching the low horizon sun.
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

/** Build the distant blue-violet mountain silhouette ring with golden sun rim haze. */
function buildLakeMountains(_ctx, u) {
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.lake.fog));
  const dir = normalize(positionWorld.sub(cameraPosition));
  const sunDir = normalize(u.uSunDir);
  const sunAlign = max(dot(normalize(vec2(dir.x, dir.z)), normalize(vec2(sunDir.x, sunDir.z))), 0.0);

  // Cool indigo-violet distant mountain tone lifting softly into golden haze near the sun.
  const ridgeT = uv().y;
  const baseMountain = mix(vec3(0.08, 0.11, 0.26), vec3(0.14, 0.18, 0.38), ridgeT);
  const sunRim = vec3(0.95, 0.56, 0.30).mul(pow(sunAlign, 8.0)).mul(smoothstep(0.35, 1.0, ridgeT)).mul(0.38);
  const hazeCol = mix(fogLin, vec3(0.98, 0.68, 0.42), pow(sunAlign, 4.0).mul(0.45));
  const col = mix(baseMountain.add(sunRim), hazeCol, float(0.24).add(float(1.0).sub(ridgeT).mul(0.18)));

  const cBase = toSRGB(toneFit(col, u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(cBase.add(dither), 1.0);
}

/**
 * Signed shallows field in plate XY:
 *   > 0 : emergent / near-emergent textured wet salt-crust mudflat
 *   < 0 : glassy open mirror lake
 * Places textured wet salt-crust flats in the foreground (plate y < -17, visible
 * at the bottom of front/perform/top views) plus a subtle distant right-side spit.
 */
function evalSaltCrustMask(pXY) {
  const fgCurve = sin(pXY.x.mul(0.055)).mul(4.2).add(cos(pXY.x.mul(0.11).add(0.8)).mul(2.4));
  const fgCrust = smoothstep(-16.0, -34.0, pXY.y.add(fgCurve));

  // Subtle distant right-side flat saltbar spit echoing the right mid-distance shoreline.
  const spitX = smoothstep(34.0, 74.0, pXY.x);
  const spitY = smoothstep(26.0, 56.0, pXY.y).mul(float(1.0).sub(smoothstep(115.0, 195.0, pXY.y)));
  const rightSpit = spitX.mul(spitY).mul(0.75);

  return clamp(max(fgCrust, rightSpit), 0.0, 1.0);
}

/**
 * Vertex stage: glass-flat mirror lake plane with ultra-gentle micro-ripple heave
 * in open water and subtle 3D sculpted wet salt-crust relief in the foreground shallows.
 */
function buildLakeVertex(_ctx, u, vLakeNormal, vCrustMask, vViewDepth) {
  const pos = positionLocal;
  const t = u.uTime;

  const worldBase = vec3(pos.x, float(PLATE_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));
  const nearAtten = float(1.0).sub(smoothstep(35.0, 180.0, camDist));
  const flowAtten = float(1.0).sub(smoothstep(45.0, 320.0, camDist));
  const crust = evalSaltCrustMask(pos.xy);
  const openWater = float(1.0).sub(crust);

  // Coherent slowly-flowing wave trains advecting along LAKE_FLOW_DIR so the mirror lake
  // glides gently across the frame while preserving crisp sky and mountain reflections.
  const k1x = 0.085 * LAKE_FLOW_DIR.x;
  const k1y = 0.085 * LAKE_FLOW_DIR.y;
  const k2x = 0.145 * 0.94;
  const k2y = 0.145 * 0.34;
  const k3x = 0.21 * 0.56;
  const k3y = 0.21 * 0.83;

  const pA = pos.x.mul(k1x).add(pos.y.mul(k1y)).sub(t.mul(LAKE_FLOW_SPEED));
  const pB = pos.x.mul(k2x).add(pos.y.mul(k2y)).sub(t.mul(LAKE_FLOW_SPEED * 1.32)).add(1.4);
  const pC = pos.x.mul(k3x).add(pos.y.mul(k3y)).sub(t.mul(LAKE_RIPPLE_SPEED)).add(2.7);

  const waterH = sin(pA).mul(0.13)
    .add(sin(pB).mul(0.085))
    .add(cos(pC).mul(0.045))
    .mul(flowAtten).mul(openWater);
  const dWaterDx = cos(pA).mul(0.13 * k1x)
    .add(cos(pB).mul(0.085 * k2x))
    .sub(sin(pC).mul(0.045 * k3x))
    .mul(flowAtten).mul(openWater);
  const dWaterDy = cos(pA).mul(0.13 * k1y)
    .add(cos(pB).mul(0.085 * k2y))
    .sub(sin(pC).mul(0.045 * k3y))
    .mul(flowAtten).mul(openWater);

  // Low-relief 3D sculpted wet salt-crust ridges in the foreground shallows.
  const cA = pos.x.mul(0.26).add(pos.y.mul(0.34));
  const cB = pos.x.mul(0.41).sub(pos.y.mul(0.29)).add(1.3);
  const crustH = sin(cA).mul(0.18).add(cos(cB).mul(0.12)).add(0.16).mul(crust).mul(nearAtten);
  const dCrustDx = cos(cA).mul(0.18 * 0.26).sub(sin(cB).mul(0.12 * 0.41)).mul(crust).mul(nearAtten);
  const dCrustDy = cos(cA).mul(0.18 * 0.34).add(sin(cB).mul(0.12 * 0.29)).mul(crust).mul(nearAtten);

  const dhdx = dWaterDx.add(dCrustDx);
  const dhdy = dWaterDy.add(dCrustDy);
  const normalW = normalize(vec3(dhdx.negate(), 1.0, dhdy));

  if (vLakeNormal) vLakeNormal.assign(normalW);
  if (vCrustMask) vCrustMask.assign(crust);
  if (vViewDepth) vViewDepth.assign(camDist);

  return vec3(pos.x, pos.y, pos.z.add(waterH).add(crustH));
}

/**
 * Fragment stage: true mirror reflection of the synchronized golden-hour sky,
 * sweeping clouds, distant mountain silhouette, and shimmering sun pillar,
 * transitioning seamlessly into textured wet salt-crust shallows in the
 * foreground with warm golden-violet wet specular highlights.
 */
function buildLakeFragment(
  ctx,
  u,
  vLakeNormal = vec3(0, 1, 0),
  vCrustMask = float(0.0),
  vViewDepth = float(50.0),
) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vViewDepth, fogDepth);
  const px = positionWorld.x;
  const py = positionWorld.z.negate();
  const t = u.uTime;
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.lake.fog));

  const nearDetail = float(1.0).sub(smoothstep(22.0, 145.0, viewDist));
  const flowDetail = float(1.0).sub(smoothstep(30.0, 280.0, viewDist));
  const V = normalize(positionWorld.sub(cameraPosition));

  // Fine wet salt-crust granular relief (static on emergent flats).
  const crustDetail = ctx.fbm(ROT.mul(vec2(px.mul(0.46), py.mul(0.52))));
  const crustAA = float(1.0).sub(smoothstep(0.65, 2.2, fwidth(px.mul(0.46)).add(fwidth(py.mul(0.52)))));

  // Slowly advecting directional current ripples along LAKE_FLOW_DIR (zero extra noise calls).
  const flowAlong = px.mul(LAKE_FLOW_DIR.x).add(py.mul(LAKE_FLOW_DIR.y));
  const flowCross = px.mul(-LAKE_FLOW_DIR.y).add(py.mul(LAKE_FLOW_DIR.x));
  const flowAA = float(1.0).sub(smoothstep(0.85, 2.8, fwidth(flowAlong.mul(0.55)).add(fwidth(flowCross.mul(0.32)))));

  const flowPhase1 = flowAlong.mul(0.52).sub(t.mul(LAKE_RIPPLE_SPEED * 1.05))
    .add(sin(flowCross.mul(0.18).sub(t.mul(0.16))).mul(1.15));
  const flowPhase2 = flowAlong.mul(0.96).add(flowCross.mul(0.28)).sub(t.mul(LAKE_RIPPLE_SPEED * 1.48))
    .add(cos(flowCross.mul(0.24).add(t.mul(0.12))).mul(0.85));
  const flowStreak = sin(flowCross.mul(0.34).add(sin(flowAlong.mul(0.09).sub(t.mul(LAKE_FLOW_SPEED * 0.55))).mul(1.4)));

  const flowSlopeAlong = cos(flowPhase1).mul(0.028).add(cos(flowPhase2).mul(0.018)).mul(flowDetail).mul(flowAA);
  const flowSlopeCross = sin(flowPhase1).mul(0.012).add(flowStreak.mul(0.014)).mul(flowDetail).mul(flowAA);

  // Foreground wet salt-crust emergence mask (leaves glassy water puddles between crusts).
  const rawCrust = evalSaltCrustMask(vec2(px, py));
  const crustPatch = smoothstep(0.42, 0.66, crustDetail.mul(0.78).add(rawCrust.mul(0.52)));
  const emergentCrust = clamp(rawCrust.mul(crustPatch).mul(1.25), 0.0, 1.0);
  const openWater = float(1.0).sub(emergentCrust);

  // Mirror normal with slow directional water flow on open lake; crisp granular bump on emergent salt crust.
  const vN = normalize(vLakeNormal);
  const crustPerturb = float(0.28).mul(emergentCrust).mul(nearDetail).mul(crustAA);
  const flowNx = flowSlopeAlong.mul(LAKE_FLOW_DIR.x).sub(flowSlopeCross.mul(LAKE_FLOW_DIR.y)).mul(openWater);
  const flowNz = flowSlopeAlong.mul(-LAKE_FLOW_DIR.y).sub(flowSlopeCross.mul(LAKE_FLOW_DIR.x)).mul(openWater);
  const N = normalize(vec3(
    vN.x.add(crustDetail.sub(0.5).mul(crustPerturb)).add(flowNx),
    vN.y,
    vN.z.add(crustDetail.sub(0.5).mul(crustPerturb.mul(0.9))).add(flowNz),
  ));

  // Reflected ray into the synchronized golden-hour sky + clouds + sun.
  const Rraw = reflect(V, N);
  const R = normalize(vec3(Rraw.x, max(Rraw.y, 0.002), Rraw.z));
  const skyRefl = evalLakeSkyLinear(R, ctx, u, true).toVar();

  // Synchronized reflected distant mountain silhouette along the reflected horizon.
  const reflAzimuth = atan(R.x, R.z.negate());
  const mtnElev = ridgeProfileTSL(reflAzimuth).mul(MOUNTAIN_HEIGHT / MOUNTAIN_RADIUS);
  const mtnMask = float(1.0).sub(smoothstep(mtnElev.sub(0.004), mtnElev.add(0.005), R.y))
    .mul(smoothstep(0.0, 0.006, R.y));
  const sunAlignRefl = max(dot(normalize(vec2(R.x, R.z)), normalize(vec2(u.uSunDir.x, u.uSunDir.z))), 0.0);
  const mtnReflCol = mix(vec3(0.10, 0.14, 0.30), fogLin, float(0.45).add(pow(sunAlignRefl, 4.0).mul(0.28)));
  skyRefl.assign(mix(skyRefl, mtnReflCol, mtnMask.mul(0.86)));

  // Mirror lake shading: high specular reflectivity even in top-down view so the
  // sky-and-cloud mirror reads vividly across all 5 camera presets.
  const ndotv = clamp(dot(N, V.negate()), 0.0, 1.0);
  const fresnel = float(0.04).add(pow(float(1.0).sub(ndotv), 4.5).mul(0.96));
  const mirrorWeight = mix(float(0.76), float(0.97), fresnel);

  // Subtle dark wet mineral lakebed tint visible only at steep downward angles.
  const lakeBed = mix(vec3(0.06, 0.07, 0.13), vec3(0.14, 0.12, 0.16), crustDetail.mul(0.65));
  const lakeCol = mix(lakeBed, skyRefl.mul(0.96), mirrorWeight).toVar();

  // Shimmering golden sun reflection pillar stretching from the horizon sun toward the camera.
  const reflSun = reflect(u.uSunDir.negate(), N);
  const reflDot = max(dot(reflSun, V.negate()), 0.0);
  const pillarCore = pow(reflDot, 160.0).mul(1.65);
  const pillarGlow = pow(reflDot, 22.0).mul(0.32);
  const sunTrackCol = mix(u.uSunColor, vec3(1.0, 0.72, 0.34), 0.45);
  const pillarFade = float(1.0).sub(emergentCrust.mul(0.82));
  lakeCol.addAssign(sunTrackCol.mul(pillarCore.add(pillarGlow)).mul(pillarFade));

  // Textured wet salt-crust / mudflat ridges in the foreground shallows.
  const ndl = max(dot(N, u.uSunDir), 0.0);
  const H = normalize(u.uSunDir.add(V.negate()));
  const ndh = max(dot(N, H), 0.0);
  const saltRim = smoothstep(0.50, 0.86, crustDetail).mul(crustAA).mul(nearDetail);
  const wetCrustAlbedo = mix(vec3(0.11, 0.10, 0.13), vec3(0.30, 0.25, 0.24), saltRim)
    .mul(ndl.mul(0.55).add(0.45));
  const wetCrustSpec = mix(skyRefl.mul(0.42), sunTrackCol.mul(0.85), pow(ndh, 24.0))
    .mul(fresnel.mul(0.55).add(0.20));
  const crustCol = wetCrustAlbedo.add(wetCrustSpec);

  const col = mix(lakeCol, crustCol, emergentCrust).toVar();

  // Rayleigh/Mie aerial perspective dissolving the far mirror seamlessly into BACKDROPS.lake.fog.
  const sunAlign = max(dot(normalize(V.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  col.assign(aerialPerspective(col, fogLin, viewDist, V.y, 120.0, 360.0, sunAlign, vec3(1.0, 0.72, 0.44), 0.56));
  return ctx.finish(col);
}

/** Construct the mirror-lake + wet salt-crust MeshBasicNodeMaterial. */
function createLakeSurfaceMaterial(u) {
  const vLakeNormal = varying(vec3(0, 1, 0), 'vLakeNormal');
  const vCrustMask = varying(float(0.0), 'vLakeCrust');
  const vViewDepth = varying(float(50.0), 'vLakeDepth');

  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildLakeVertex(createContext(u, false), u, vLakeNormal, vCrustMask, vViewDepth))();
  mat.colorNode = Fn(() => buildLakeFragment(createContext(u, false), u, vLakeNormal, vCrustMask, vViewDepth))();

  // Selective MRT emissive: emits ONLY the crisp golden sun reflection pillar when bloom is enabled.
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

/** Construct the 3D panoramic distant mountain ring material. */
function createMountainMaterial(u) {
  const mat = new MeshBasicNodeMaterial({
    side: THREE.DoubleSide, depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.colorNode = Fn(() => buildLakeMountains(createContext(u, false), u))();
  return mat;
}

export class LakeWorld extends World {
  static id = 'lake';
  static label = BACKDROPS.lake.label;
  static budget = budgetFor('lake');
  static midiUniforms = Object.freeze([]);

  constructor(options = {}) {
    super(options);
    this._surfaceMesh = null;
    this._mountainMesh = null;
    this._builtTier = -1;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('lake:sky', SKY_RADIUS, buildLakeSky, this.uniforms));
    frame.add(createSunDiscMesh('lake:sun', BACKDROPS.lake.sun, SUN_DISTANCE, SUN_RADIUS, buildLakeSun, this.uniforms));
    this._rebuildTierMeshes(this._tier);
  }

  _rebuildTierMeshes(tier) {
    const clamped = Math.max(0, Math.min(LAKE_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._surfaceMesh && this._mountainMesh) return;

    const frame = this.plateFrame();
    const halfExtent = (frame.userData.plateSize || plateSize(cameraFar())) * 0.5;
    const cfg = LAKE_TIERS[clamped];

    const nextSurfaceGeo = createLakeSurfaceGeometry(cfg.surfaceSegments, halfExtent);
    const nextMountainGeo = createMountainRingGeometry(cfg.mountainSegments);

    if (this._surfaceMesh) {
      const oldGeo = this._surfaceMesh.geometry;
      this._surfaceMesh.geometry = nextSurfaceGeo;
      oldGeo.dispose();
    } else {
      const mesh = new THREE.Mesh(nextSurfaceGeo, createLakeSurfaceMaterial(this.uniforms));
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
      const mesh = new THREE.Mesh(nextMountainGeo, createMountainMaterial(this.uniforms));
      mesh.name = 'lake:mountains';
      mesh.renderOrder = -2;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._mountainMesh = mesh;
    }

    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(LAKE_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildTierMeshes(clamped);
  }

  /** Zero-allocation per-frame hook (sky clouds, shimmer, and micro-ripples track uTime on GPU). */
  update(_dt, _ctx) {}

  usage() {
    return measureBuilders([
      buildLakeSky,
      buildLakeSun,
      buildLakeMountains,
      (ctx, u) => buildLakeVertex(ctx, u, null, null, null),
      (ctx, u) => buildLakeFragment(ctx, u),
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    this._surfaceMesh = null;
    this._mountainMesh = null;
    this._builtTier = -1;
    super.dispose();
  }
}
