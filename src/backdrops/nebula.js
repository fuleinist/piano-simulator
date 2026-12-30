import * as THREE from 'three';
import {
  Data3DTexture,
  LinearFilter,
  MeshBasicNodeMaterial,
  NoColorSpace,
  RepeatWrapping,
  RGBAFormat,
  Storage3DTexture,
  UnsignedByteType,
} from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  abs,
  clamp,
  cos,
  dot,
  exp,
  float,
  floor,
  fract,
  globalId,
  int,
  length,
  max,
  min,
  mix,
  mod,
  normalize,
  positionLocal,
  pow,
  screenCoordinate,
  screenSize,
  sin,
  smoothstep,
  storageTexture3D,
  texture3D,
  uint,
  uniform,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import { createContext, hash12, toSRGB, toneFit } from '../backdropcommon.js';
import { World, hexToSceneLinear, measureBuilders, setBloomEmissive } from './base.js';
import {
  NEBULA_DEFAULTS,
  nebulaFlythroughPose,
  nebulaNoiseShift,
  nebulaSimParams,
  nebulaTierConfig,
  stageCameraToNebulaPose,
  stepNebulaMotion,
} from '../nebulapolicy.js';

// Clean-room volumetric Stellar Nursery Nebula backdrop (#191) in Three.js r187 TSL.
//
// Architecture:
//   - Slow cinematic flythrough *inside* a sculpted 3D cosmic stellar-nursery
//     cavern that fills the full frame:
//       * Luminous sapphire-indigo, electric O-III cyan-teal, and rose-magenta
//         H-alpha ionized gas curtains filling the enveloping cavity.
//       * Sculpted molecular dust cliffs, dark lanes, and protruding pillars
//         wrapping the lower-right and foreground flanks, backlit with blazing
//         gold-amber-orange photo-ionization crests.
//       * Multi-source pre-baked volumetric lighting: 4-sun dual-direction
//         self-shadowing (20 taps Tier 0 / 14 Tier 1), octahedral indirect
//         scattered echo glow, and 3 embedded ruby-amber protostar point lights.
//       * Volumetric 3D starfield (4 hero O/B suns with chromatic 4-point
//         diffraction glints, 3D mid-tier blackbody stars with micro-glints,
//         and a faint cluster) attenuated directly through the density volume's
//         integrated transmittance at near/mid/far depths (zero dot confetti).
//   - On native WebGPU (Tier 0/1), incrementally bakes two seamless periodic
//     RGBA8 Storage3DTexture volumes (~13.5 MB Tier 0 at 192x96x96, 8.0 MB
//     Tier 1 at 128x64x64) cached per renderer/tier in VOLUME_CACHE:
//       1) densityTex: (billow, ridgeFilament, fineWisp, erosionCarve)
//       2) illumTex:   (directMultiSun, photoIonSkin, echoScatter, pointLights)
//     Allocated before material creation so WGSL binds the Storage3DTextures
//     natively from frame 0 with RepeatWrapping for infinite seamless flight.
//   - Raymarches 112 adaptive steps (Tier 0) / 68 (Tier 1) with Interleaved
//     Gradient Noise + R2 per-frame temporal noiseShift and 2-frame temporal
//     accumulation via Backdrop's composite quad, finished with iris-linked
//     exposure, dual-radius glow clamped at 2.5, and triangular-PDF dither.
//   - On WebGL 2, Tier 2, headless Node, or during the 16-frame bake, renders
//     a full-frame multi-layer parallax analytical stellar-nursery flythrough
//     with matching palette, pillars, quartet glints, and zero 3D VRAM.

function createPlaceholderVolume() {
  const data = new Uint8Array([0, 0, 0, 0]);
  const tex = new Data3DTexture(data, 1, 1, 1);
  tex.format = RGBAFormat;
  tex.type = UnsignedByteType;
  tex.colorSpace = NoColorSpace;
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.wrapR = RepeatWrapping;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/** Seamless periodic 3D value noise so baked 3D volumes tile infinitely. */
const hash31 = Fn(([p]) => {
  const q = fract(p.mul(0.1031));
  const d = dot(q, q.yzx.add(33.33));
  const r = q.add(d);
  return fract(r.x.add(r.y).mul(r.z));
});

/** Interleaved Gradient Noise (Jimenez) for low-discrepancy per-pixel ray jitter. */
const interleavedGradientNoise = Fn(([px]) => {
  const magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z.mul(fract(dot(px, magic.xy))));
});

const pnoise3 = Fn(([p, period]) => {
  const i = floor(p);
  const f = fract(p);
  const u = f.mul(f).mul(float(3.0).sub(f.mul(2.0)));

  const i0 = mod(i, period);
  const i1 = mod(i.add(1.0), period);

  const n000 = hash31(vec3(i0.x, i0.y, i0.z));
  const n100 = hash31(vec3(i1.x, i0.y, i0.z));
  const n010 = hash31(vec3(i0.x, i1.y, i0.z));
  const n110 = hash31(vec3(i1.x, i1.y, i0.z));
  const n001 = hash31(vec3(i0.x, i0.y, i1.z));
  const n101 = hash31(vec3(i1.x, i0.y, i1.z));
  const n011 = hash31(vec3(i0.x, i1.y, i1.z));
  const n111 = hash31(vec3(i1.x, i1.y, i1.z));

  const nx00 = mix(n000, n100, u.x);
  const nx10 = mix(n010, n110, u.x);
  const nx01 = mix(n001, n101, u.x);
  const nx11 = mix(n011, n111, u.x);
  const nxy0 = mix(nx00, nx10, u.y);
  const nxy1 = mix(nx01, nx11, u.y);
  return mix(nxy0, nxy1, u.z);
});

const periodicFbm3 = Fn(([uvw, basePeriod]) => {
  const p1 = basePeriod;
  const p2 = basePeriod.mul(2.0);
  const p3 = basePeriod.mul(4.0);
  const p4 = basePeriod.mul(8.0);
  const n1 = pnoise3(uvw.mul(p1), p1).mul(0.44);
  const n2 = pnoise3(uvw.mul(p2).add(vec3(3.1, 1.7, 5.3)), p2).mul(0.28);
  const n3 = pnoise3(uvw.mul(p3).add(vec3(7.4, 2.9, 1.2)), p3).mul(0.17);
  const n4 = pnoise3(uvw.mul(p4).add(vec3(2.3, 6.1, 4.7)), p4).mul(0.11);
  return n1.add(n2).add(n3).add(n4);
});

/**
 * High-resolution seamless 3D stellar-nursery micro-structure field evaluated
 * on `uvw in [0,1)^3`. Designed for 192x96x96 (Tier 0) / 128x64x64 (Tier 1)
 * to resolve crisp filaments, dark dust lanes, and billowing pillars.
 * Returns vec4(billow, ridgeFilament, fineWisp, erosionCarve).
 */
const evaluateNurseryTile = Fn(([uvw]) => {
  const pBase = vec3(4.0, 4.0, 4.0);
  // Multi-octave turbulent domain warp for folded dust walls & swept pillars.
  const wx = periodicFbm3(uvw.add(vec3(0.13, 0.29, 0.07)), pBase).sub(0.5);
  const wy = periodicFbm3(uvw.add(vec3(0.61, 0.11, 0.43)), pBase).sub(0.5);
  const wz = periodicFbm3(uvw.add(vec3(0.37, 0.73, 0.19)), pBase).sub(0.5);
  const warped = fract(uvw.add(vec3(wx, wy, wz).mul(0.24)));

  // High-contrast billowing molecular cloud mass (crisp dark/light separation).
  const billow = smoothstep(0.40, 0.74, periodicFbm3(warped, pBase));

  // Sharp multi-frequency ridged filaments for luminous cyan/rose gas curtains.
  const r1 = float(1.0).sub(abs(periodicFbm3(warped, vec3(6.0, 6.0, 6.0)).mul(2.0).sub(1.0)));
  const r2 = float(1.0).sub(abs(periodicFbm3(fract(warped.mul(2.0).add(vec3(0.19, 0.41, 0.27))), vec3(8.0, 8.0, 8.0)).mul(2.0).sub(1.0)));
  const ridge = pow(clamp(r1.mul(0.55).add(r2.mul(0.52)), 0.0, 1.0), 2.4);

  // Fine lifted wisps stretched along diagonal stellar-wind outflow.
  const wispUvw = fract(vec3(warped.x.add(warped.y.mul(0.55)), warped.y.sub(warped.z.mul(0.35)), warped.z));
  const wispRaw = float(1.0).sub(abs(periodicFbm3(wispUvw, vec3(10.0, 10.0, 10.0)).mul(2.0).sub(1.0)));
  const wisp = pow(clamp(wispRaw, 0.0, 1.0), 2.6);

  // Sculptural cavity & dark dust lane erosion modulator.
  const erosion = smoothstep(0.30, 0.75, periodicFbm3(warped.add(vec3(0.47, 0.08, 0.63)), pBase));

  return vec4(clamp(billow, 0.0, 1.0), clamp(ridge, 0.0, 1.0), clamp(wisp, 0.0, 1.0), clamp(erosion, 0.0, 1.0));
});

/** Rotate a 3D ray by flythrough yaw, pitch, and subtle cinema roll. */
const applyFlythroughRotation = Fn(([dir, yaw, pitch, roll]) => {
  const cr = cos(roll);
  const sr = sin(roll);
  const d0 = vec3(dir.x.mul(cr).sub(dir.y.mul(sr)), dir.x.mul(sr).add(dir.y.mul(cr)), dir.z);
  const cp = cos(pitch);
  const sp = sin(pitch);
  const d1 = vec3(d0.x, d0.y.mul(cp).sub(d0.z.mul(sp)), d0.y.mul(sp).add(d0.z.mul(cp)));
  const cy = cos(yaw);
  const sy = sin(yaw);
  return vec3(d1.x.mul(cy).sub(d1.z.mul(sy)), d1.y, d1.x.mul(sy).add(d1.z.mul(cy)));
});

/**
 * Evaluate the 4 hero O/B suns in the ionized stellar-nursery cavity with
 * crisp 4-point + diagonal chromatic diffraction glints and scattering halos.
 * Each sun is attenuated by volumetric dust transmittance (`transHero`) so
 * foreground dust pillars physically eclipse them.
 */
function buildHeroQuartet(rd, uNeb, energy, balance, transHero, transFar) {
  const qx = float(-0.26).add(uNeb.uDrift.x.mul(0.55));
  const qy = float(0.16).add(uNeb.uCoreOffsetY.mul(0.42)).add(uNeb.uDrift.y.mul(0.45));
  const dx = rd.x.sub(qx);
  const dy = rd.y.sub(qy);
  const r0 = length(vec2(dx, dy));

  // Primary blue-white O-star with chromatic 4-point + diagonal diffraction glints.
  const core0 = exp(r0.mul(r0).mul(-1250.0)).mul(4.8);
  const haloTight = exp(r0.mul(-13.0)).mul(0.68);
  const haloWide = exp(r0.mul(-3.6)).mul(0.22);
  const spikeH = exp(abs(dy).mul(-155.0)).mul(exp(abs(dx).mul(-6.8)));
  const spikeV = exp(abs(dx).mul(-155.0)).mul(exp(abs(dy).mul(-6.8)));
  const dA = dx.add(dy).mul(0.7071);
  const dB = dx.sub(dy).mul(0.7071);
  const spikeD = exp(abs(dA).mul(-185.0)).mul(exp(abs(dB).mul(-14.0)))
    .add(exp(abs(dB).mul(-185.0)).mul(exp(abs(dA).mul(-14.0)))).mul(0.38);
  // Subtle chromatic dispersion along the diffraction arms (cyan inner -> rose-gold tip).
  const glintTint = mix(vec3(0.72, 0.94, 1.0), vec3(1.0, 0.78, 0.62), smoothstep(0.02, 0.24, r0));
  const star0Core = vec3(0.96, 0.98, 1.0).mul(core0)
    .add(glintTint.mul(spikeH.add(spikeV).mul(0.95).add(spikeD)))
    .mul(transHero);
  const star0Halo = vec3(0.30, 0.64, 1.0).mul(haloTight.mul(transHero.mul(0.72).add(0.28)).add(haloWide.mul(transFar.mul(0.55).add(0.45))));
  const star0 = star0Core.add(star0Halo);

  // Companion 1: vivid cyan-blue B-star slightly upper-left with micro-spikes.
  const dx1 = dx.add(0.092);
  const dy1 = dy.sub(0.058);
  const r1 = length(vec2(dx1, dy1));
  const sp1 = exp(abs(dy1).mul(-240.0)).mul(exp(abs(dx1).mul(-16.0)))
    .add(exp(abs(dx1).mul(-240.0)).mul(exp(abs(dy1).mul(-16.0)))).mul(0.45);
  const star1 = vec3(0.48, 0.86, 1.0)
    .mul(exp(r1.mul(r1).mul(-2000.0)).mul(3.2).add(sp1).add(exp(r1.mul(-19.0)).mul(0.38)))
    .mul(transHero.mul(0.85).add(0.15));

  // Companion 2: warm gold-white young giant upper-right of primary.
  const dx2 = dx.sub(0.072);
  const dy2 = dy.sub(0.074);
  const r2 = length(vec2(dx2, dy2));
  const sp2 = exp(abs(dy2).mul(-260.0)).mul(exp(abs(dx2).mul(-18.0)))
    .add(exp(abs(dx2).mul(-260.0)).mul(exp(abs(dy2).mul(-18.0)))).mul(0.35);
  const star2 = mix(vec3(1.0, 0.82, 0.52), vec3(1.0, 0.68, 0.36), balance)
    .mul(exp(r2.mul(r2).mul(-2400.0)).mul(2.6).add(sp2).add(exp(r2.mul(-23.0)).mul(0.28)))
    .mul(transHero.mul(0.82).add(0.18));

  // Companion 3: sapphire-violet spark lower-right.
  const r3 = length(vec2(dx.sub(0.084), dy.add(0.022)));
  const star3 = vec3(0.64, 0.74, 1.0)
    .mul(exp(r3.mul(r3).mul(-3200.0)).mul(2.0).add(exp(r3.mul(-28.0)).mul(0.20)))
    .mul(transFar.mul(0.85).add(0.15));

  const boost = float(1.0).add(energy.mul(0.42));
  const total = star0.add(star1).add(star2).add(star3).mul(boost);
  const bloom = min(star0.mul(0.85).add(star1.mul(0.72)).add(star2.mul(0.68)).mul(boost), vec3(2.5));
  return { color: total, bloom };
}

/**
 * Volumetric 3D starfield placed in directional world space across 3 depth
 * shells (near-cavern mid-stars with micro-glints, mid-cavern blackbody stars,
 * and a deep faint cluster), each attenuated by the real density-volume
 * transmittance at its depth (`transNear`, `transMid`, `transFar`) so dust
 * cliffs cleanly occlude stars instead of pasting screen-space dots on top.
 */
function buildVolumetricStars(rd, u, uNeb, transNear, transMid, transFar) {
  const starsAccum = vec3(0.0).toVar();

  // Shell 0 (near-cavern bright mid-stars with subtle 4-point micro-glints).
  const p0 = rd.mul(44.0).add(uNeb.uEye.mul(0.65));
  const id0 = floor(p0);
  const f0 = fract(p0).sub(0.5);
  const h0 = hash31(id0);
  const off0 = vec3(fract(h0.mul(13.7)).sub(0.5), fract(h0.mul(29.3)).sub(0.5), fract(h0.mul(53.1)).sub(0.5)).mul(0.55);
  const d0v = f0.sub(off0);
  const d0 = length(d0v);
  const gate0 = smoothstep(0.925, 0.996, h0);
  const core0 = exp(d0.mul(d0).mul(-165.0)).mul(2.8);
  const glint0 = exp(abs(d0v.x).mul(-42.0)).mul(exp(abs(d0v.y).mul(-11.0)))
    .add(exp(abs(d0v.y).mul(-42.0)).mul(exp(abs(d0v.x).mul(-11.0)))).mul(0.32);
  const temp0 = fract(h0.mul(41.7));
  const col0 = mix(vec3(0.56, 0.80, 1.0), vec3(1.0, 0.78, 0.48), temp0);
  starsAccum.addAssign(col0.mul(core0.add(glint0)).mul(gate0).mul(transNear));

  // Shell 1 (mid-cavern rich blackbody population, radial flythrough drift).
  const p1 = rd.mul(78.0).add(uNeb.uEye.mul(0.30)).add(vec3(11.3, 7.1, 19.7));
  const id1 = floor(p1);
  const f1 = fract(p1).sub(0.5);
  const h1 = hash31(id1);
  const off1 = vec3(fract(h1.mul(19.1)).sub(0.5), fract(h1.mul(37.7)).sub(0.5), fract(h1.mul(61.3)).sub(0.5)).mul(0.52);
  const d1 = length(f1.sub(off1));
  const gate1 = smoothstep(0.895, 0.995, h1);
  const tw1 = sin(u.uTime.mul(1.6).add(h1.mul(62.8))).mul(0.18).add(0.82);
  const core1 = exp(d1.mul(d1).mul(-190.0)).mul(2.1);
  const temp1 = fract(h1.mul(73.9));
  const col1 = mix(vec3(0.62, 0.84, 1.0), vec3(1.0, 0.82, 0.56), temp1);
  starsAccum.addAssign(col1.mul(core1).mul(gate1).mul(tw1).mul(transMid));

  // Shell 2 (deep background faint cluster population, occluded by full volume).
  const p2 = rd.mul(135.0).add(vec3(29.7, 43.1, 13.9));
  const id2 = floor(p2);
  const f2 = fract(p2).sub(0.5);
  const h2 = hash31(id2);
  const off2 = vec3(fract(h2.mul(23.3)).sub(0.5), fract(h2.mul(47.9)).sub(0.5), fract(h2.mul(83.1)).sub(0.5)).mul(0.48);
  const d2 = length(f2.sub(off2));
  const gate2 = smoothstep(0.86, 0.995, h2);
  const core2 = exp(d2.mul(d2).mul(-210.0)).mul(1.35);
  const temp2 = fract(h2.mul(59.3));
  const col2 = mix(vec3(0.66, 0.82, 1.0), vec3(1.0, 0.86, 0.66), temp2);
  starsAccum.addAssign(col2.mul(core2).mul(gate2).mul(transFar));

  return starsAccum.mul(uNeb.uStarDensity);
}

/**
 * Full-frame multi-layer depth-parallax analytical stellar-nursery flythrough.
 * Used on WebGL 2, Tier 2, headless Node tests, and seamlessly while the
 * 16-frame WebGPU 3D volume compute bake finishes. Keeps cost at <= 3 fbm.
 */
function buildAnalyticalNursery(ctx, rd, uNeb, energy, balance) {
  const baseUv = rd.xy.div(max(rd.z.negate(), float(0.28)));
  const px = baseUv.x;
  const py = baseUv.y.sub(uNeb.uCoreOffsetY.mul(0.35));

  // Smoothly cycling depth-slice coordinates for continuous slow flythrough.
  const fA = fract(uNeb.uPhase.mul(0.11));
  const fB = fract(uNeb.uPhase.mul(0.11).add(0.5));
  const zoomA = mix(float(1.26), float(0.72), fA);
  const zoomB = mix(float(1.26), float(0.72), fB);
  const weightA = sin(fA.mul(3.14159));
  const weightB = sin(fB.mul(3.14159));

  // Three organic FBM fields (stays at exact cost { fbm: 3, vnoise: 0, loops: 0, textures: 1 }).
  const nBroad = ctx.fbm(vec2(px.mul(1.95).mul(zoomA).add(uNeb.uPhase.mul(0.18)), py.mul(2.05).mul(zoomA).sub(uNeb.uPhase.mul(0.09))));
  const nWisp = ctx.fbm(vec2(px.mul(3.9).mul(zoomB).sub(uNeb.uPhase.mul(0.22)).add(nBroad.mul(0.72)), py.mul(4.1).mul(zoomB).add(nBroad.mul(0.62))));
  const nRidge = ctx.fbm(vec2(px.mul(2.8).add(nWisp.mul(0.95)).add(uNeb.uDrift.x.mul(1.8)), py.mul(3.1).sub(nBroad.mul(0.85))));

  // Enveloping 3D-feel cavern: luminous sapphire/teal cavity upper-left through center,
  // sculpted molecular dust pillars & backlit rims curving across lower-right and flanks.
  const rCav = length(vec2(px.add(0.22).mul(0.82), py.sub(0.14).mul(1.05)));
  const cliffWall = smoothstep(0.32, 1.18, rCav.add(px.mul(0.32).sub(py.mul(0.54))).add(nBroad.sub(0.5).mul(0.88)));

  const dustMask = cliffWall.mul(smoothstep(0.26, 0.80, nBroad.mul(0.58).add(nRidge.mul(0.42))));
  const crestMask = exp(pow(cliffWall.sub(0.44).mul(4.8), 2.0).negate()).mul(smoothstep(0.22, 0.78, nRidge));

  const filSharp = pow(clamp(float(1.0).sub(abs(nWisp.mul(2.0).sub(1.0))), 0.0, 1.0), 2.2);
  const filLayer = filSharp.mul(weightA.mul(0.58).add(weightB.mul(0.58)).add(0.28));
  const cavityMask = float(1.0).sub(cliffWall.mul(0.68));

  const roseRegion = smoothstep(0.38, -0.58, px).mul(smoothstep(-0.18, 0.62, py));
  const cyanRegion = smoothstep(-0.48, 0.56, px).mul(smoothstep(-0.45, 0.52, py))
    .add(smoothstep(0.18, -0.68, px).mul(smoothstep(0.18, -0.58, py)).mul(0.85));

  // Saturated Vesper stellar-nursery palette.
  const sapphire = vec3(0.03, 0.17, 0.82);
  const iceCyan = vec3(0.05, 0.74, 0.96);
  const roseMag = vec3(0.94, 0.12, 0.42);
  const goldRim = mix(vec3(1.0, 0.50, 0.10), vec3(1.0, 0.72, 0.30), uNeb.uWarmth.mul(0.45));
  const copperEcho = vec3(0.44, 0.16, 0.06);
  const deepUmber = vec3(0.025, 0.014, 0.022);

  // Embedded ruby-amber protostars inside dust pockets.
  const e1 = length(vec2(px.sub(0.20).sub(uNeb.uDrift.x.mul(0.6)), py.add(0.22)));
  const e2 = length(vec2(px.sub(0.50).sub(uNeb.uDrift.x.mul(0.8)), py.add(0.36)));
  const e3 = length(vec2(px.sub(-0.34).sub(uNeb.uDrift.x.mul(0.5)), py.add(0.40)));
  const emberGlow = exp(e1.mul(e1).mul(-95.0)).mul(1.1)
    .add(exp(e2.mul(e2).mul(-125.0)).mul(0.92))
    .add(exp(e3.mul(e3).mul(-140.0)).mul(0.75));
  const emberCol = vec3(1.0, 0.24, 0.05).mul(emberGlow).mul(dustMask.mul(0.72).add(0.28)).mul(float(1.0).add(energy.mul(0.55)));

  const cavityGas = sapphire.mul(smoothstep(0.16, 0.86, nBroad)).mul(0.34)
    .add(iceCyan.mul(filLayer).mul(cyanRegion).mul(0.68))
    .add(roseMag.mul(filLayer.mul(0.72).add(nRidge.mul(0.28))).mul(roseRegion).mul(0.62));

  const dustTrans = exp(dustMask.mul(-2.15).mul(uNeb.uDustContrast));
  const dustBody = mix(deepUmber, copperEcho, smoothstep(0.32, 0.84, nRidge).mul(0.62)).mul(dustMask).mul(0.55);
  const rimLight = goldRim.mul(crestMask).mul(float(1.15).add(energy.mul(0.42)));

  const color = cavityGas.mul(cavityMask.mul(0.85).add(0.15)).mul(dustTrans.mul(0.82).add(0.18))
    .add(dustBody)
    .add(rimLight)
    .add(emberCol)
    .mul(uNeb.uExcitation);

  const bloom = min(rimLight.mul(0.45).add(emberCol.mul(0.65)).add(iceCyan.mul(filLayer).mul(0.12)), vec3(2.5));
  return { color, bloom, trans: clamp(dustTrans, 0.06, 1.0) };
}

/**
 * Fullscreen TSL fragment builder for NebulaWorld.
 * Executes a continuous slow flythrough *inside* the pre-baked 192x96x96
 * (Tier 0) / 128x64x64 (Tier 1) seamless 3D stellar-nursery volume with
 * 112/68 adaptive steps, IGN + R2 temporal jitter, multi-light + echo
 * scattering, volumetric dust-occluded stars, iris-linked exposure,
 * dual-radius clamped bloom glow, and TPDF dither.
 */
function buildNebulaFragment(ctx, u, uNeb, densityTexNode, illumTexNode, vUvNode) {
  const bg = BACKDROPS.nebula.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));

  const uvCoord = clamp(vUvNode, 0.0, 1.0);
  const y = uvCoord.y;
  const lo = mix(botLin, midLin, smoothstep(0.04, 0.48, y));
  const skyBase = mix(lo, topLin, smoothstep(0.42, 0.96, y));

  // Build perspective ray and apply slow-flythrough camera rotation (yaw, pitch, roll).
  const ndc = uvCoord.mul(2.0).sub(1.0);
  const aspect = screenSize.x.div(max(screenSize.y, 1.0));
  const rawRay = normalize(vec3(ndc.x.mul(aspect).mul(uNeb.uTanHalfFov), ndc.y.mul(uNeb.uTanHalfFov), float(-1.0)));
  const rd = applyFlythroughRotation(rawRay, uNeb.uYaw, uNeb.uPitch, uNeb.uRoll);

  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const keyV = clamp(ctx.sampleKey(vec2(uvCoord.x, 0.5)).r, 0.0, 1.0);

  const analytical = buildAnalyticalNursery(ctx, rd, uNeb, energy, balance);

  const nebulaLin = analytical.color.toVar();
  const transNear = analytical.trans.mul(0.55).add(0.45).toVar();
  const transMid = analytical.trans.mul(0.82).add(0.18).toVar();
  const transFar = analytical.trans.toVar();

  // Volumetric slow-flythrough raymarch through seamless periodic Storage3DTextures.
  if (densityTexNode && illumTexNode) {
    const volReady = clamp(uNeb.uVolumeReady, 0.0, 1.0);
    If(volReady.greaterThan(0.001).and(uNeb.uSteps.greaterThan(0.5)), () => {
      const ro = uNeb.uEye;
      const stepCount = max(uNeb.uSteps, float(1.0));
      const maxSteps = int(uNeb.uSteps);

      // Spatio-temporal blue-noise-like jitter (IGN + R2 per-frame noiseShift).
      const ign = interleavedGradientNoise(screenCoordinate.xy.add(uNeb.uNoiseShift.mul(64.0)));
      const jitter = fract(ign.add(uNeb.uNoiseShift.x));

      // Forward-scattering phase boost toward the upper-left O/B quartet.
      const quartetDir = normalize(vec3(-0.34, 0.22, -0.91));
      const cosTheta = dot(rd, quartetDir);
      const hgPhase = float(0.72).add(pow(clamp(cosTheta.mul(0.5).add(0.5), 0.0, 1.0), 3.0).mul(0.85));

      const trans = float(1.0).toVar();
      const tNearV = float(1.0).toVar();
      const tMidV = float(1.0).toVar();
      const accum = vec3(0.0).toVar();

      // High-saturation Vesper stellar-nursery palette.
      const sapphire = vec3(0.02, 0.16, 0.84);
      const iceCyan = vec3(0.04, 0.74, 0.98);
      const roseMag = vec3(0.96, 0.09, 0.34);
      const violet = vec3(0.38, 0.05, 0.62);
      const goldFront = mix(vec3(1.0, 0.44, 0.08), vec3(1.0, 0.68, 0.24), uNeb.uWarmth.mul(0.45));
      const copperEcho = vec3(0.085, 0.028, 0.016);
      const deepUmber = vec3(0.004, 0.0025, 0.007);
      const emberRed = vec3(1.0, 0.24, 0.04);

      Loop(maxSteps, ({ i }) => {
        If(trans.lessThan(0.02), () => {
          // Early-out skip when ray is optically saturated in dense molecular dust.
        }).Else(() => {
          // Quasi-quadratic step progression: fine foreground filament detail + deep
          // cavern reach across 112 (Tier 0) / 68 (Tier 1) steps.
          const u0 = float(i).add(jitter).div(stepCount);
          const u1 = float(i).add(1.0).add(jitter).div(stepCount);
          const t0 = float(0.14).add(u0.mul(0.22).add(u0.mul(u0).mul(0.78)).mul(4.5));
          const t1 = float(0.14).add(u1.mul(0.22).add(u1.mul(u1).mul(0.78)).mul(4.5));
          const dt = t1.sub(t0);
          const tMid = t0.add(t1).mul(0.5);
          const pos = ro.add(rd.mul(tMid));

          // Higher spatial frequency tiling so 192x96x96 resolves crisp filaments & lanes.
          const uvw = fract(pos.mul(vec3(0.62, 0.66, 0.52)).add(vec3(0.5, 0.5, 0.5)));
          const sD = densityTexNode.sample(uvw).level(0);
          const billow = sD.x;
          const ridge = sD.y;
          const wisp = sD.z;
          const erosion = sD.w;

          // Enveloping 3D stellar-nursery cavern: open glowing ionized core slightly
          // upper-left, sculpted dark dust cliffs & pillars curving around lower-right,
          // bottom, and outer flanks so rich gas and rims fill the entire frame.
          const cavX = float(-0.22).add(sin(pos.z.mul(0.72)).mul(0.24));
          const cavY = float(0.18).add(cos(pos.z.mul(0.55)).mul(0.16));
          const rCav = length(vec2(pos.x.sub(cavX).mul(0.78), pos.y.sub(cavY).mul(1.05)));
          const cliffWall = smoothstep(
            0.45,
            1.38,
            rCav.add(pos.x.mul(0.38).sub(pos.y.mul(0.68))).add(erosion.sub(0.5).mul(1.15)),
          );

          const nearFade = smoothstep(0.14, 0.50, tMid);
          const farFade = smoothstep(4.65, 3.20, tMid);
          const envFade = nearFade.mul(farFade);

          const dustBody = cliffWall.mul(smoothstep(0.18, 0.85, billow)).mul(envFade);
          const frontBand = exp(pow(cliffWall.sub(0.44).mul(5.2), 2.0).negate())
            .mul(billow.mul(0.35).add(ridge.mul(0.92))).mul(envFade);
          const gasVeil = float(1.0).sub(cliffWall.mul(0.75))
            .mul(ridge.mul(0.85).add(wisp.mul(0.78))).mul(envFade);

          const ext = dustBody.mul(3.45).mul(uNeb.uDustContrast)
            .add(frontBand.mul(1.45))
            .add(gasVeil.mul(0.55));

          If(ext.greaterThan(0.01), () => {
            const sL = illumTexNode.sample(uvw).level(0);
            const directL = sL.x;
            const skinL = sL.y;
            const echoL = sL.z;
            const pointL = sL.w;

            // Spatial ionization zoning: upper-left rose/violet H-alpha curtains,
            // mid/right & lower-left electric O-III cyan sheets, deep sapphire core.
            const roseZone = smoothstep(0.42, -0.78, pos.x).mul(smoothstep(-0.22, 0.68, pos.y));
            const cyanZone = smoothstep(-0.62, 0.72, pos.x).mul(smoothstep(-0.50, 0.55, pos.y))
              .add(smoothstep(0.22, -0.82, pos.x).mul(smoothstep(0.12, -0.72, pos.y)).mul(0.80));

            const gasCol = mix(sapphire, iceCyan, clamp(cyanZone.mul(0.80).add(wisp.mul(0.35)), 0.0, 1.0));
            const gasCol2 = mix(gasCol, mix(violet, roseMag, ridge), clamp(roseZone.mul(0.82), 0.0, 1.0));
            const gasEmit = gasCol2.mul(gasVeil).mul(directL.mul(0.60).add(echoL.mul(0.14))).mul(hgPhase);

            // Incandescent golden-orange photo-ionization rims hugging sunlit ridges.
            const rimEmit = goldFront.mul(frontBand).mul(directL.mul(0.85).add(skinL.mul(1.48)).add(0.035));

            // Sculpted dark molecular dust interior with indirect scattered echo bounce.
            const dustEmit = mix(deepUmber, copperEcho, clamp(echoL.mul(0.55).add(directL.mul(0.25)), 0.0, 1.0))
              .mul(dustBody).mul(0.42);

            // Embedded ruby-orange protostar point lights glowing inside dust pillars.
            const pointEmit = emberRed.mul(pointL).mul(dustBody.mul(0.70).add(frontBand.mul(0.55)))
              .mul(float(0.68).add(energy.mul(0.45)));

            const stepLight = gasEmit.add(rimEmit).add(dustEmit).add(pointEmit);
            const stepAlpha = float(1.0).sub(exp(ext.negate().mul(dt).mul(1.45)));
            accum.addAssign(stepLight.mul(trans).mul(stepAlpha).mul(uNeb.uExcitation));
            trans.mulAssign(float(1.0).sub(stepAlpha));
          });

          // Record exact density-volume optical depth at near & mid star-shell depths.
          If(tMid.lessThan(1.35), () => { tNearV.assign(trans); });
          If(tMid.lessThan(2.65), () => { tMidV.assign(trans); });
        });
      });

      const volColor = accum.mul(uNeb.uWingGlow);
      nebulaLin.assign(mix(nebulaLin, volColor, volReady));
      transNear.assign(mix(transNear, clamp(tNearV, 0.02, 1.0), volReady));
      transMid.assign(mix(transMid, clamp(tMidV, 0.02, 1.0), volReady));
      transFar.assign(mix(transFar, clamp(trans, 0.02, 1.0), volReady));
    });
  }

  // Volumetric 3D stars + 4-star hero quartet attenuated through real density transmittance.
  const stars = buildVolumetricStars(rd, u, uNeb, transNear, transMid, transFar);
  const quartet = buildHeroQuartet(rd, uNeb, energy, balance, transMid.mul(0.78).add(0.22), transFar);

  // Subtle MIDI-reactive ionized aurora shimmer along the lower horizon behind active keys.
  const horizonDist = y.sub(0.28);
  const horizonBand = exp(horizonDist.mul(horizonDist).mul(-22.0));
  const midiTint = mix(vec3(0.18, 0.72, 0.96), vec3(1.0, 0.56, 0.24), balance);
  const midiGlow = midiTint.mul(horizonBand).mul(keyV.mul(0.68).add(0.32)).mul(energy).mul(0.14);

  // Dual-radius highlight glow (tight core + wide scatter halo) clamped at 2.5 before tone fit.
  const rawLin = skyBase.add(stars).add(nebulaLin).add(quartet.color).add(midiGlow);
  const highlightExcess = max(rawLin.sub(vec3(0.62)), vec3(0.0));
  const dualBloom = min(highlightExcess.mul(0.22).add(quartet.bloom.mul(0.18)), vec3(2.5));
  const sceneLin = rawLin.add(dualBloom);

  // Iris-linked exposure: lifts lush mid-tone gas & crevices while protecting peak highlights.
  const lumaLin = dot(sceneLin, vec3(0.2126, 0.7152, 0.0722));
  const irisExp = u.uExposure.mul(mix(float(1.24), float(0.98), clamp(lumaLin.div(1.2), 0.0, 1.0)));

  const srgb = toSRGB(toneFit(sceneLin, irisExp));

  // Triangular-PDF (TPDF) dither eliminates 8-bit mid-tone banding completely.
  const d1 = interleavedGradientNoise(screenCoordinate.xy.add(uNeb.uNoiseShift.mul(37.0)));
  const d2 = hash12(screenCoordinate.xy.add(uNeb.uNoiseShift.yx.mul(53.0)));
  const tpdfDither = d1.add(d2).sub(1.0).mul(1.25 / 255.0);
  return vec4(clamp(srgb.add(tpdfDither), 0.0, 1.0), 1.0);
}

/**
 * Selective MRT bloom emissive node for NebulaWorld (clamped at 2.5).
 * Emits only the 4-star quartet cores/glints, incandescent golden ridge crests,
 * and embedded protostar embers so PostFx foreground depth occlusion (#177)
 * keeps the piano and VRM silhouette crisp.
 */
function buildNebulaBloomEmissive(ctx, u, uNeb, vUvNode) {
  const uvCoord = clamp(vUvNode, 0.0, 1.0);
  const ndc = uvCoord.mul(2.0).sub(1.0);
  const aspect = screenSize.x.div(max(screenSize.y, 1.0));
  const rawRay = normalize(vec3(ndc.x.mul(aspect).mul(uNeb.uTanHalfFov), ndc.y.mul(uNeb.uTanHalfFov), float(-1.0)));
  const rd = applyFlythroughRotation(rawRay, uNeb.uYaw, uNeb.uPitch, uNeb.uRoll);

  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const analytical = buildAnalyticalNursery(ctx, rd, uNeb, energy, balance);
  const quartet = buildHeroQuartet(rd, uNeb, energy, balance, analytical.trans.mul(0.75).add(0.25), analytical.trans);
  return vec4(min(quartet.bloom.mul(0.58).add(analytical.bloom.mul(0.52)), vec3(2.5)), 1.0);
}

/**
 * One baked volume per renderer, reused across mounts. The density and
 * multi-light/echo illumination fields are static, so a world that mounts again
 * (switching back to Nebula from another world) adopts the textures, the
 * z-offset uniform and the two compute kernels instead of allocating 13.5 MB,
 * rebuilding both kernels and re-running the 16-frame bake. The bundle is
 * owned by this cache, not by a world, and dies with the renderer.
 */
const VOLUME_CACHE = new WeakMap(); // renderer -> Map<tier, volume>

function volumeFor(renderer, tier, create) {
  let byTier = VOLUME_CACHE.get(renderer);
  if (!byTier) { byTier = new Map(); VOLUME_CACHE.set(renderer, byTier); }
  let volume = byTier.get(tier);
  if (!volume) { volume = create(); byTier.set(tier, volume); }
  return volume;
}

function storage3DVolume(w, h, d) {
  const tex = new Storage3DTexture(w, h, d);
  tex.format = RGBAFormat;
  tex.type = UnsignedByteType;
  tex.colorSpace = NoColorSpace;
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.wrapR = RepeatWrapping;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = false;
  return tex;
}

/** Create the RGBA8 texture pair, the shared z-offset uniform and both compute kernels. */
function createVolume(cfg) {
  const [w, h, d] = cfg.grid;
  const densityTex = storage3DVolume(w, h, d);
  const illumTex = storage3DVolume(w, h, d);
  const zOffset = uniform(0, 'uint').setName('uNebulaBakeZOffset');
  const invDims = vec3(1.0 / w, 1.0 / h, 1.0 / d);

  // Compute Pass 1: seamless periodic 3D billowing dust, sharp ridged filaments,
  // lifted wisps, and cavern/lane erosion sculpture.
  const densityOut = storageTexture3D(densityTex).toWriteOnly();
  const densityCompute = Fn(() => {
    const id = globalId.toVar();
    id.z.addAssign(zOffset);
    If(id.x.lessThan(uint(w)).and(id.y.lessThan(uint(h))).and(id.z.lessThan(uint(d))), () => {
      const uvw = vec3(id).add(0.5).mul(invDims);
      const val = evaluateNurseryTile(uvw);
      densityOut.store(id, val);
    });
  })().computeKernel([4, 4, 4]);

  // Compute Pass 2: multi-source directional self-shadowing (primary + companion
  // O/B suns), thin photo-ionization skin, 6-direction octahedral indirect echo
  // scattering, and 3 embedded protostar point lights with local dust attenuation.
  const primarySteps = Math.max(8, Math.round(cfg.lightSteps * 0.6));
  const secondarySteps = Math.max(4, cfg.lightSteps - primarySteps);
  const illumOut = storageTexture3D(illumTex).toWriteOnly();
  const illumCompute = Fn(() => {
    const id = globalId.toVar();
    id.z.addAssign(zOffset);
    If(id.x.lessThan(uint(w)).and(id.y.lessThan(uint(h))).and(id.z.lessThan(uint(d))), () => {
      const uvw = vec3(id).add(0.5).mul(invDims);

      // Direct shadow march toward primary O-star cluster (upper-left).
      const lightDir0 = normalize(vec3(-0.48, 0.42, -0.52));
      const opt0 = float(0.0).toVar();
      Loop(primarySteps, ({ i }) => {
        const frac = float(i).add(0.5).div(float(primarySteps));
        const sampleUvw = fract(uvw.add(lightDir0.mul(frac.mul(0.44))));
        const s = texture3D(densityTex, sampleUvw).level(0);
        opt0.addAssign(s.x.mul(1.45).add(s.y.mul(0.35)));
      });

      // Secondary shadow march toward companion cyan B-star (upper-right).
      const lightDir1 = normalize(vec3(0.34, 0.56, -0.45));
      const opt1 = float(0.0).toVar();
      Loop(secondarySteps, ({ i }) => {
        const frac = float(i).add(0.5).div(float(secondarySteps));
        const sampleUvw = fract(uvw.add(lightDir1.mul(frac.mul(0.36))));
        const s = texture3D(densityTex, sampleUvw).level(0);
        opt1.addAssign(s.x.mul(1.20).add(s.y.mul(0.30)));
      });

      const tau0 = opt0.div(float(primarySteps)).mul(5.2);
      const tau1 = opt1.div(float(secondarySteps)).mul(4.2);
      const directTrans = clamp(exp(tau0.negate()).mul(0.74).add(exp(tau1.negate()).mul(0.26)), 0.0, 1.0);

      // Sharp photo-dissociation skin peaking along backlit dust cliff crests.
      const skin0 = exp(tau0.negate()).mul(float(1.0).sub(exp(tau0.negate().mul(7.5)))).mul(3.2);
      const skin1 = exp(tau1.negate().mul(1.1)).mul(float(1.0).sub(exp(tau1.negate().mul(6.0)))).mul(1.1);
      const skinGlow = clamp(skin0.add(skin1), 0.0, 1.0);

      // 6-direction octahedral indirect scattered echo pass (cavity bounce light).
      const rEcho = float(0.08);
      const occ = texture3D(densityTex, fract(uvw.add(vec3(rEcho, 0.0, 0.0)))).level(0).x
        .add(texture3D(densityTex, fract(uvw.sub(vec3(rEcho, 0.0, 0.0)))).level(0).x)
        .add(texture3D(densityTex, fract(uvw.add(vec3(0.0, rEcho, 0.0)))).level(0).x)
        .add(texture3D(densityTex, fract(uvw.sub(vec3(0.0, rEcho, 0.0)))).level(0).x)
        .add(texture3D(densityTex, fract(uvw.add(vec3(0.0, 0.0, rEcho)))).level(0).x)
        .add(texture3D(densityTex, fract(uvw.sub(vec3(0.0, 0.0, rEcho)))).level(0).x);
      const echoScatter = clamp(exp(occ.div(6.0).mul(-2.1)).mul(0.85).add(0.10), 0.0, 1.0);

      // 3 periodic embedded protostar point lights with inverse-square falloff.
      const dP0 = abs(fract(uvw.sub(vec3(0.28, 0.34, 0.42)).add(0.5)).sub(0.5));
      const dP1 = abs(fract(uvw.sub(vec3(0.72, 0.26, 0.76)).add(0.5)).sub(0.5));
      const dP2 = abs(fract(uvw.sub(vec3(0.60, 0.62, 0.22)).add(0.5)).sub(0.5));
      const p0 = float(0.015).div(dot(dP0, dP0).add(0.012));
      const p1 = float(0.015).div(dot(dP1, dP1).add(0.012));
      const p2 = float(0.015).div(dot(dP2, dP2).add(0.012));
      const pointLights = clamp(p0.add(p1).add(p2).mul(0.35), 0.0, 1.0);

      illumOut.store(id, vec4(directTrans, skinGlow, echoScatter, pointLights));
    });
  })().computeKernel([4, 4, 4]);

  return { grid: [w, h, d], densityTex, illumTex, zOffset, densityCompute, illumCompute, baked: false };
}

export class NebulaWorld extends World {
  static id = 'nebula';
  static label = BACKDROPS.nebula.label;
  static budget = budgetFor('nebula');
  static midiUniforms = Object.freeze(['uEnergy', 'uPitchBalance', 'uKeyTexture']);
  /**
   * Nebula's shader and the two volume-bake kernels are the heaviest GPU
   * set-up in the app. Compiled at page load they lengthen the boot stall, so
   * Backdrop skips boot precompilation and warms on hover/focus instead while
   * the first real mount adopts the baked volume from VOLUME_CACHE.
   */
  static prewarm = false;
  /**
   * Opt in to Backdrop's 2-frame temporal accumulation once fade reaches 1,
   * paired with per-frame R2 `uNoiseShift` jitter for band-free raymarching.
   */
  static temporalAccum = true;

  constructor(options = {}) {
    super(options);
    this._tierCfg = nebulaTierConfig(this._tier);

    // Per-world TSL uniforms (updated in place with zero allocations).
    this._uNeb = {
      uEye: uniform(new THREE.Vector3(0, 0.02, 0), 'vec3').setName('uNebulaEye'),
      uYaw: uniform(0, 'float').setName('uNebulaYaw'),
      uPitch: uniform(0.04, 'float').setName('uNebulaPitch'),
      uRoll: uniform(0, 'float').setName('uNebulaRoll'),
      uTanHalfFov: uniform(Math.tan(THREE.MathUtils.degToRad(50) * 0.5), 'float').setName('uNebulaTanHalfFov'),
      uCoreOffsetY: uniform(0.10, 'float').setName('uNebulaCoreOffsetY'),
      uDrift: uniform(new THREE.Vector2(0, 0), 'vec2').setName('uNebulaDrift'),
      uNoiseShift: uniform(new THREE.Vector2(0, 0), 'vec2').setName('uNebulaNoiseShift'),
      uPhase: uniform(0, 'float').setName('uNebulaPhase'),
      uExcitation: uniform(NEBULA_DEFAULTS.excitation, 'float').setName('uNebulaExcitation'),
      uDustContrast: uniform(NEBULA_DEFAULTS.dustContrast, 'float').setName('uNebulaDustContrast'),
      uWingGlow: uniform(1.0, 'float').setName('uNebulaWingGlow'),
      uWarmth: uniform(0.5, 'float').setName('uNebulaWarmth'),
      uStarDensity: uniform(this._tierCfg.starDensity, 'float').setName('uNebulaStarDensity'),
      uSteps: uniform(this._tierCfg.steps, 'float').setName('uNebulaSteps'),
      uVolumeReady: uniform(0, 'float').setName('uNebulaVolumeReady'),
    };

    // 3D texture & incremental compute bake state. The volume itself lives in
    // the per-renderer cache (VOLUME_CACHE); the world only holds a reference.
    this._placeholderVol = null;
    this._densityTex = null;
    this._illumTex = null;
    this._densityTexNode = null;
    this._illumTexNode = null;
    this._volume = null;
    this._bakeStage = 'idle'; // 'idle' | 'density' | 'illum' | 'ready' | 'analytical'
    this._bakeZ = 0;
    this._bakeGrid = [0, 0, 0];
    this._readyBlend = 0;
    this._frameCount = 0;

    // Pre-allocated scratch buffers for zero hot-path allocations in update().
    this._camDir = new THREE.Vector3(0, 0, -1);
    this._stageCam = { position: [0, 18, 28], forward: [0, 0, -1], fov: 50 };
    this._pose = { yaw: 0, pitch: 0.04, fov: 50, parallaxX: 0, parallaxY: 0, coreOffsetY: 0.10 };
    this._flyPose = { eyeX: 0, eyeY: 0.02, eyeZ: 0, yaw: 0, pitch: 0.04, roll: 0, fov: 50 };
    this._noiseOut = { x: 0, y: 0 };
    this._motion = { clock: 0, phase: 0, rotation: 0, pulse: 0 };
    this._motionInput = {
      flySpeed: NEBULA_DEFAULTS.flySpeed,
      spinSpeed: NEBULA_DEFAULTS.spinSpeed,
      energy: 0,
      reducedMotion: false,
    };
    this._simInput = {
      base: NEBULA_DEFAULTS,
      phase: 0,
      pulse: 0,
      pitchBalance: 0.5,
    };
    this._simOut = {
      excitation: NEBULA_DEFAULTS.excitation,
      dustContrast: NEBULA_DEFAULTS.dustContrast,
      wingGlow: 1.0,
      warmth: 0.5,
      driftX: 0,
      driftY: 0,
    };
  }

  _hasNativeWebGPUCompute() {
    const r = this.renderer;
    return Boolean(
      r &&
      typeof r.compute === 'function' &&
      r.backend &&
      r.backend.isWebGPUBackend === true,
    );
  }

  _build() {
    this._placeholderVol = createPlaceholderVolume();
    this._ownedTextures.add(this._placeholderVol);

    // Allocate native Storage3DTextures BEFORE building the material on WebGPU
    // so the fragment bind group binds the Storage3DTextures directly from
    // frame 0 (avoiding a Data3DTexture -> Storage3DTexture hot-swap).
    this._initBakeForTier();

    this._densityTexNode = texture3D(this._densityTex || this._placeholderVol).setName('uNebulaDensityTex');
    this._illumTexNode = texture3D(this._illumTex || this._placeholderVol).setName('uNebulaIllumTex');

    const vUv = varying(positionLocal.xy.mul(0.5).add(0.5), 'vNebulaUv');
    const mat = new MeshBasicNodeMaterial({
      depthWrite: true,
      depthTest: false,
      fog: false,
      toneMapped: false,
      lights: false,
    });
    mat.vertexNode = vec4(positionLocal.xy, 1.0, 1.0);
    mat.colorNode = Fn(() => buildNebulaFragment(
      createContext(this.uniforms, false),
      this.uniforms,
      this._uNeb,
      this._densityTexNode,
      this._illumTexNode,
      vUv,
    ))();
    setBloomEmissive(mat, Fn(() => buildNebulaBloomEmissive(
      createContext(this.uniforms, false),
      this.uniforms,
      this._uNeb,
      vUv,
    ))());

    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    mesh.name = 'nebula:volume';
    mesh.frustumCulled = false;
    this._group.add(mesh);
  }

  /** Drop this world's references to the shared volume; the cache owns the GPU objects. */
  _releaseVolume() {
    this._volume = null;
    this._densityTex = null;
    this._illumTex = null;
    if (this._densityTexNode && this._placeholderVol) this._densityTexNode.value = this._placeholderVol;
    if (this._illumTexNode && this._placeholderVol) this._illumTexNode.value = this._placeholderVol;
    this._readyBlend = 0;
    this._uNeb.uVolumeReady.value = 0;
  }

  /** Adopt the tier's cached volume; a volume that another mount already baked is ready at once. */
  _initBakeForTier() {
    this._releaseVolume();
    const cfg = nebulaTierConfig(this._tier);
    this._tierCfg = cfg;
    this._uNeb.uStarDensity.value = cfg.starDensity;
    this._uNeb.uSteps.value = cfg.steps;

    if (!cfg.useVolume || !this._hasNativeWebGPUCompute()) {
      this._bakeStage = 'analytical';
      this._bakeZ = 0;
      this._bakeGrid = [0, 0, 0];
      return;
    }

    const volume = volumeFor(this.renderer, cfg.tier, () => createVolume(cfg));
    this._volume = volume;
    this._bakeGrid = [...volume.grid];
    this._densityTex = volume.densityTex;
    this._illumTex = volume.illumTex;
    if (this._densityTexNode) this._densityTexNode.value = volume.densityTex;
    if (this._illumTexNode) this._illumTexNode.value = volume.illumTex;

    if (volume.baked) {
      // A previous mount baked this volume: adopt it, no compute needed.
      this._bakeStage = 'ready';
      this._bakeZ = volume.grid[2];
      this._readyBlend = 1;
      this._uNeb.uVolumeReady.value = 1;
      return;
    }

    this._bakeStage = 'density';
    this._bakeZ = 0;
  }

  _stepIncrementalBake() {
    const volume = this._volume;
    if (!volume || (this._bakeStage !== 'density' && this._bakeStage !== 'illum')) return;
    const [w, h, d] = volume.grid;
    const slabs = this._tierCfg.bakeSlabsPerFrame;
    if (slabs <= 0 || d <= 0) return;

    const remaining = d - this._bakeZ;
    const count = Math.min(slabs, remaining);
    volume.zOffset.value = this._bakeZ;

    const groupsX = Math.ceil(w / 4);
    const groupsY = Math.ceil(h / 4);
    const groupsZ = Math.ceil(count / 4);

    try {
      const kernel = this._bakeStage === 'density' ? volume.densityCompute : volume.illumCompute;
      this.renderer.compute(kernel, [groupsX, groupsY, groupsZ]);
    } catch {
      // Gracefully fall back to analytical flythrough if compute dispatch fails.
      this._releaseVolume();
      this._bakeStage = 'analytical';
      return;
    }

    this._bakeZ += count;
    if (this._bakeZ >= d) {
      if (this._bakeStage === 'density') {
        this._bakeStage = 'illum';
        this._bakeZ = 0;
      } else {
        this._bakeStage = 'ready';
        volume.baked = true;
      }
    }
  }

  /**
   * Finish the one-off GPU set-up (the volume bake) outside of a frame. Backdrop
   * calls this from its on-demand prewarm, so the first real mount finds a baked
   * volume instead of stalling a frame with 16 compute dispatches.
   */
  warmUp(maxFrames = 64) {
    if (this._disposed) return;
    for (let i = 0; i < maxFrames; i++) {
      if (this._bakeStage !== 'density' && this._bakeStage !== 'illum') break;
      this._stepIncrementalBake();
    }
    if (this._bakeStage === 'ready') {
      this._readyBlend = 1;
      this._uNeb.uVolumeReady.value = 1;
    }
  }

  nebulaState() {
    return {
      tier: this._tier,
      stage: this._bakeStage,
      ready: this._bakeStage === 'ready',
      grid: [...this._bakeGrid],
      steps: this._uNeb.uSteps.value,
      volumeReady: this._uNeb.uVolumeReady.value,
      phase: this._motion.phase,
    };
  }

  setTier(tier) {
    const next = Math.max(0, Math.min(2, tier | 0));
    if (next === this._tier) return;
    this._tier = next;
    if (this._built && !this._disposed) {
      this._initBakeForTier();
    } else {
      this._tierCfg = nebulaTierConfig(next);
      this._uNeb.uStarDensity.value = this._tierCfg.starDensity;
      this._uNeb.uSteps.value = this._tierCfg.steps;
    }
  }

  /** Per-frame update with incremental WebGPU volume bake and zero hot-path allocations. */
  update(dt, ctx) {
    if (this._disposed) return;

    this._stepIncrementalBake();
    if (this._bakeStage === 'ready' && this._readyBlend < 1) {
      const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.1) : 0.016;
      this._readyBlend = Math.min(1, this._readyBlend + safeDt * 2.5);
      this._uNeb.uVolumeReady.value = this._readyBlend;
    }

    const cam = this.camera;
    if (cam && cam.position && typeof cam.getWorldDirection === 'function') {
      cam.getWorldDirection(this._camDir);
      this._stageCam.position[0] = cam.position.x;
      this._stageCam.position[1] = cam.position.y;
      this._stageCam.position[2] = cam.position.z;
      this._stageCam.forward[0] = this._camDir.x;
      this._stageCam.forward[1] = this._camDir.y;
      this._stageCam.forward[2] = this._camDir.z;
      this._stageCam.fov = Number.isFinite(cam.fov) ? cam.fov : 50;
      stageCameraToNebulaPose(this._stageCam, this._pose);
    } else {
      stageCameraToNebulaPose(null, this._pose);
    }

    const u = this.uniforms;
    const energy = u.uEnergy ? u.uEnergy.value : 0;
    const pitchBalance = u.uPitchBalance ? u.uPitchBalance.value : 0.5;

    this._motionInput.energy = energy;
    this._motionInput.reducedMotion = Boolean(ctx && ctx.reducedMotion);
    stepNebulaMotion(this._motion, dt, this._motionInput);

    nebulaFlythroughPose(this._motion.phase, this._pose, this._flyPose);
    nebulaNoiseShift(this._frameCount++, this._noiseOut);

    this._simInput.phase = this._motion.phase;
    this._simInput.pulse = this._motion.pulse;
    this._simInput.pitchBalance = pitchBalance;
    nebulaSimParams(this._simInput, this._simOut);

    this._uNeb.uEye.value.set(this._flyPose.eyeX, this._flyPose.eyeY, this._flyPose.eyeZ);
    this._uNeb.uYaw.value = this._flyPose.yaw;
    this._uNeb.uPitch.value = this._flyPose.pitch;
    this._uNeb.uRoll.value = this._flyPose.roll;
    this._uNeb.uTanHalfFov.value = Math.tan(THREE.MathUtils.degToRad(this._flyPose.fov) * 0.5);
    this._uNeb.uCoreOffsetY.value = this._pose.coreOffsetY;
    this._uNeb.uDrift.value.set(this._simOut.driftX, this._simOut.driftY);
    this._uNeb.uNoiseShift.value.set(this._noiseOut.x, this._noiseOut.y);
    this._uNeb.uPhase.value = this._motion.phase;
    this._uNeb.uExcitation.value = this._simOut.excitation;
    this._uNeb.uDustContrast.value = this._simOut.dustContrast;
    this._uNeb.uWingGlow.value = this._simOut.wingGlow;
    this._uNeb.uWarmth.value = this._simOut.warmth;
  }

  usage() {
    return measureBuilders([
      (ctx, u) => buildNebulaFragment(ctx, u, this._uNeb, null, null, vec2(0.5, 0.5)),
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    if (this._disposed) return;
    this._releaseVolume();
    this._placeholderVol = null;
    this._densityTexNode = null;
    this._illumTexNode = null;
    this._bakeStage = 'idle';
    this._bakeZ = 0;
    this._frameCount = 0;
    this._motion.clock = 0;
    this._motion.phase = 0;
    this._motion.rotation = 0;
    this._motion.pulse = 0;
    super.dispose();
  }
}
