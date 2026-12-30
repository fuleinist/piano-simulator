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
  nebulaSimParams,
  nebulaTierConfig,
  stageCameraToNebulaPose,
  stepNebulaMotion,
} from '../nebulapolicy.js';

// Clean-room volumetric Stellar Nursery Nebula backdrop (#191) in Three.js r187 TSL.
//
// Architecture:
//   - Slow cinematic flythrough through a sculpted cosmic stellar nursery:
//       * Towering dark molecular dust cliffs & pillars on the lower-right,
//         backlit with incandescent golden-copper photo-ionization crests.
//       * Luminous sapphire-indigo cavity on the upper-left lit by a 4-star
//         O/B quartet with crisp 4-point diffraction spikes & scattering halos.
//       * Sweeping rose-magenta (H-alpha) & ice-cyan (O-III) wispy gas sheets
//         gliding past the viewer with true 3D depth parallax.
//       * Embedded glowing ruby-orange protostar embers inside the dark dust.
//   - On native WebGPU (Tier 0/1), incrementally bakes two seamless periodic
//     RGBA8 Storage3DTexture volumes (~3.4-8.0 MB total VRAM):
//       1) densityTex: (billow, ridgeFilament, fineWisp, cavityCarve)
//       2) illumTex:   (directQuartetTrans, photoIonSkin, indirectAO, warmCore)
//     Allocated before material creation so WGSL binds the Storage3DTexture
//     natively from frame 0 with RepeatWrapping for infinite seamless flight.
//   - On WebGL 2, Tier 2, headless Node, or during the 16-frame bake, renders
//     a multi-layer depth-parallax analytical stellar-nursery flythrough with
//     matching palette, dust cliffs, quartet stars, and zero 3D VRAM.
//   - Outputs selective MRT `bloomEmissive` for PR #177 foreground depth
//     occlusion around the piano and VRM silhouette.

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
  const n1 = pnoise3(uvw.mul(p1), p1).mul(0.50);
  const n2 = pnoise3(uvw.mul(p2).add(vec3(3.1, 1.7, 5.3)), p2).mul(0.27);
  const n3 = pnoise3(uvw.mul(p3).add(vec3(7.4, 2.9, 1.2)), p3).mul(0.14);
  const n4 = pnoise3(uvw.mul(p4).add(vec3(2.3, 6.1, 4.7)), p4).mul(0.09);
  return n1.add(n2).add(n3).add(n4);
});

/**
 * Seamless 3D stellar-nursery micro-structure field evaluated on `uvw in [0,1)^3`.
 * Returns vec4(billow, ridgeFilament, fineWisp, cavityCarve).
 */
const evaluateNurseryTile = Fn(([uvw]) => {
  const pBase = vec3(4.0, 4.0, 4.0);
  // Domain warp for turbulent billowing dust folds & swept wind filaments.
  const wx = periodicFbm3(uvw.add(vec3(0.13, 0.29, 0.07)), pBase).sub(0.5);
  const wy = periodicFbm3(uvw.add(vec3(0.61, 0.11, 0.43)), pBase).sub(0.5);
  const wz = periodicFbm3(uvw.add(vec3(0.37, 0.73, 0.19)), pBase).sub(0.5);
  const warped = fract(uvw.add(vec3(wx, wy, wz).mul(0.16)));

  const billow = smoothstep(0.22, 0.84, periodicFbm3(warped, pBase));

  // Ridged multifractal filaments for luminous gossamer cyan/rose curtains.
  const r1 = float(1.0).sub(abs(periodicFbm3(warped, vec3(6.0, 6.0, 6.0)).mul(2.0).sub(1.0)));
  const r2 = float(1.0).sub(abs(periodicFbm3(fract(warped.mul(2.0).add(vec3(0.19, 0.41, 0.27))), vec3(8.0, 8.0, 8.0)).mul(2.0).sub(1.0)));
  const ridge = pow(clamp(r1.mul(0.65).add(r2.mul(0.42)), 0.0, 1.0), 2.6);

  // Fine lifted wisps stretched along diagonal outflow.
  const wispUvw = fract(vec3(warped.x.add(warped.y.mul(0.5)), warped.y.sub(warped.z.mul(0.25)), warped.z));
  const wispRaw = float(1.0).sub(abs(periodicFbm3(wispUvw, vec3(8.0, 8.0, 8.0)).mul(2.0).sub(1.0)));
  const wisp = pow(clamp(wispRaw, 0.0, 1.0), 3.1);

  // Broad sculptural cavity & overhang modulator.
  const carve = periodicFbm3(uvw.add(vec3(0.47, 0.08, 0.63)), vec3(3.0, 3.0, 3.0));

  return vec4(clamp(billow, 0.0, 1.0), clamp(ridge, 0.0, 1.0), clamp(wisp, 0.0, 1.0), clamp(carve, 0.0, 1.0));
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
 * Evaluate the brilliant 4-star O/B quartet in the upper-left sapphire cavity
 * with crisp 4-point + diagonal diffraction spikes and soft atmospheric halo.
 */
function buildQuartetStars(rd, uNeb, energy, balance) {
  // Subtle drift of the quartet anchor as the camera weaves through the cavity.
  const qx = float(-0.27).add(uNeb.uDrift.x.mul(0.55));
  const qy = float(0.14).add(uNeb.uCoreOffsetY.mul(0.45)).add(uNeb.uDrift.y.mul(0.45));
  const dx = rd.x.sub(qx);
  const dy = rd.y.sub(qy);
  const r0 = length(vec2(dx, dy));

  // Primary blue-white O-star with crisp diffraction spikes.
  const core0 = exp(r0.mul(r0).mul(-2400.0)).mul(2.4);
  const halo0 = exp(r0.mul(-16.0)).mul(0.62).add(exp(r0.mul(-4.2)).mul(0.24));
  const spikeH = exp(abs(dy).mul(-190.0)).mul(exp(abs(dx).mul(-9.5)));
  const spikeV = exp(abs(dx).mul(-190.0)).mul(exp(abs(dy).mul(-9.5)));
  const dA = dx.add(dy).mul(0.7071);
  const dB = dx.sub(dy).mul(0.7071);
  const spikeD = exp(abs(dA).mul(-210.0)).mul(exp(abs(dB).mul(-18.0)))
    .add(exp(abs(dB).mul(-210.0)).mul(exp(abs(dA).mul(-18.0)))).mul(0.32);
  const star0 = vec3(0.92, 0.96, 1.0).mul(core0.add(spikeH.add(spikeV).mul(0.72)).add(spikeD))
    .add(vec3(0.36, 0.62, 1.0).mul(halo0));

  // Companion 1: vivid cyan-blue B-star slightly upper-left.
  const r1 = length(vec2(dx.add(0.088), dy.sub(0.056)));
  const star1 = vec3(0.54, 0.84, 1.0).mul(exp(r1.mul(r1).mul(-3200.0)).mul(1.85).add(exp(r1.mul(-24.0)).mul(0.36)));

  // Companion 2: warm gold-white young giant upper-right of primary.
  const r2 = length(vec2(dx.sub(0.068), dy.sub(0.072)));
  const star2 = mix(vec3(1.0, 0.84, 0.58), vec3(1.0, 0.72, 0.44), balance)
    .mul(exp(r2.mul(r2).mul(-4200.0)).mul(1.45).add(exp(r2.mul(-28.0)).mul(0.24)));

  // Companion 3: delicate sapphire-violet spark lower-right.
  const r3 = length(vec2(dx.sub(0.078), dy.add(0.018)));
  const star3 = vec3(0.68, 0.74, 1.0).mul(exp(r3.mul(r3).mul(-6500.0)).mul(1.05).add(exp(r3.mul(-36.0)).mul(0.16)));

  const boost = float(1.0).add(energy.mul(0.45));
  const total = star0.add(star1).add(star2).add(star3).mul(boost);
  const bloom = star0.mul(0.95).add(star1.mul(0.75)).add(star2.mul(0.7)).mul(boost);
  return { color: total, bloom };
}

/**
 * Multi-layer 3D parallax starfield drifting smoothly forward during the
 * slow flythrough (3 depth layers, zero texture reads).
 */
function buildParallaxStars(rd, u, uNeb) {
  const starsAccum = vec3(0.0).toVar();
  const baseUv = rd.xy.div(max(rd.z.negate(), float(0.25)));

  // Layer 0 (deep background): fine pinpoint stars.
  const g0 = baseUv.mul(155.0).add(vec2(uNeb.uPhase.mul(0.35), uNeb.uPhase.mul(-0.18)));
  const h0 = hash12(floor(g0));
  const d0 = smoothstep(0.21, 0.02, length(fract(g0).sub(0.5))).mul(smoothstep(0.985, 0.999, h0));
  const t0 = sin(u.uTime.mul(1.7).add(h0.mul(62.8))).mul(0.22).add(0.78);
  const c0 = mix(vec3(0.72, 0.85, 1.0), vec3(1.0, 0.84, 0.66), fract(h0.mul(41.7)));
  starsAccum.addAssign(c0.mul(d0).mul(t0).mul(0.85));

  // Layer 1 (mid-depth flythrough): subtly zooming radial parallax stars.
  const z1 = fract(uNeb.uPhase.mul(0.14));
  const scale1 = mix(float(125.0), float(72.0), z1);
  const fade1 = sin(z1.mul(3.14159));
  const g1 = baseUv.mul(scale1).add(vec2(17.3, 9.1));
  const h1 = hash12(floor(g1));
  const d1 = smoothstep(0.19, 0.015, length(fract(g1).sub(0.5))).mul(smoothstep(0.988, 0.9995, h1));
  const c1 = mix(vec3(0.68, 0.88, 1.0), vec3(1.0, 0.78, 0.56), fract(h1.mul(29.3)));
  starsAccum.addAssign(c1.mul(d1).mul(fade1).mul(0.95));

  // Layer 2 (offset phase mid-depth): seamless cross-faded twin of Layer 1.
  const z2 = fract(uNeb.uPhase.mul(0.14).add(0.5));
  const scale2 = mix(float(125.0), float(72.0), z2);
  const fade2 = sin(z2.mul(3.14159));
  const g2 = baseUv.mul(scale2).add(vec2(43.7, 27.9));
  const h2 = hash12(floor(g2));
  const d2 = smoothstep(0.19, 0.015, length(fract(g2).sub(0.5))).mul(smoothstep(0.988, 0.9995, h2));
  const c2 = mix(vec3(0.76, 0.88, 1.0), vec3(1.0, 0.86, 0.68), fract(h2.mul(53.1)));
  starsAccum.addAssign(c2.mul(d2).mul(fade2).mul(0.95));

  return starsAccum.mul(uNeb.uStarDensity);
}

/**
 * Multi-layer depth-parallax analytical stellar-nursery flythrough.
 * Used on WebGL 2, Tier 2, headless Node tests, and seamlessly while the
 * 16-frame WebGPU 3D volume compute bake finishes.
 */
function buildAnalyticalNursery(ctx, rd, uNeb, energy, balance) {
  const baseUv = rd.xy.div(max(rd.z.negate(), float(0.28)));
  const px = baseUv.x;
  const py = baseUv.y.sub(uNeb.uCoreOffsetY.mul(0.45));

  // Smoothly cycling depth-slice coordinates for continuous slow flythrough feel.
  const fA = fract(uNeb.uPhase.mul(0.11));
  const fB = fract(uNeb.uPhase.mul(0.11).add(0.5));
  const zoomA = mix(float(1.22), float(0.74), fA);
  const zoomB = mix(float(1.22), float(0.74), fB);
  const weightA = sin(fA.mul(3.14159));
  const weightB = sin(fB.mul(3.14159));

  // Three organic FBM fields (stays well under the <= 6 fbm budget).
  const nBroad = ctx.fbm(vec2(px.mul(1.75).mul(zoomA).add(uNeb.uPhase.mul(0.18)), py.mul(1.85).mul(zoomA).sub(uNeb.uPhase.mul(0.09))));
  const nWisp = ctx.fbm(vec2(px.mul(3.3).mul(zoomB).sub(uNeb.uPhase.mul(0.22)).add(nBroad.mul(0.65)), py.mul(3.6).mul(zoomB).add(nBroad.mul(0.55))));
  const nRidge = ctx.fbm(vec2(px.mul(2.4).add(nWisp.mul(0.85)).add(uNeb.uDrift.x.mul(1.8)), py.mul(2.7).sub(nBroad.mul(0.75))));

  // Sculpted diagonal dust cliff rising on lower-right with protruding pillars.
  const pillarWave = sin(px.mul(4.8).add(uNeb.uPhase.mul(0.75)).add(nBroad.mul(2.2))).mul(0.11)
    .add(cos(px.mul(8.5).sub(uNeb.uPhase.mul(0.55))).mul(0.055));
  const ridgeLine = float(-0.08).add(px.mul(0.36)).add(pillarWave).add(nBroad.sub(0.5).mul(0.32));
  const belowRidge = py.sub(ridgeLine);

  // Dark molecular dust mass (lower-right), glowing golden ionization rim (crest),
  // and open sapphire-indigo cavity (upper-left).
  const dustMask = smoothstep(0.14, -0.18, belowRidge).mul(smoothstep(0.22, 0.78, nBroad.mul(0.65).add(nRidge.mul(0.35))));
  const crestMask = exp(pow(belowRidge.add(0.02), 2.0).mul(-72.0)).mul(smoothstep(0.26, 0.80, nRidge));

  // Gossamer filaments: rose-magenta H-alpha curtains (upper-left) + ice-cyan O-III lifting sheets (mid/right).
  const filSharp = pow(clamp(float(1.0).sub(abs(nWisp.mul(2.0).sub(1.0))), 0.0, 1.0), 2.2);
  const filLayer = filSharp.mul(weightA.mul(0.55).add(weightB.mul(0.55)).add(0.25));
  const cavityMask = smoothstep(-0.14, 0.28, belowRidge);

  const roseRegion = smoothstep(0.32, -0.48, px).mul(smoothstep(-0.05, 0.58, py));
  const cyanRegion = smoothstep(-0.35, 0.48, px).mul(smoothstep(-0.15, 0.48, py)).add(smoothstep(0.15, -0.58, px).mul(smoothstep(0.18, -0.42, py)).mul(0.85));

  // Vesper stellar-nursery palette.
  const sapphire = vec3(0.14, 0.34, 0.74);
  const iceCyan = vec3(0.34, 0.80, 0.94);
  const roseMag = vec3(0.86, 0.28, 0.54);
  const goldRim = mix(vec3(1.0, 0.68, 0.30), vec3(1.0, 0.84, 0.52), uNeb.uWarmth.mul(0.45));
  const copperEdge = vec3(0.76, 0.36, 0.14);
  const deepUmber = vec3(0.10, 0.045, 0.024);

  // Embedded ruby-orange protostar embers inside the dark dust canyon.
  const e1 = length(vec2(px.sub(0.18).sub(uNeb.uDrift.x.mul(0.6)), py.add(0.21)));
  const e2 = length(vec2(px.sub(0.48).sub(uNeb.uDrift.x.mul(0.8)), py.add(0.34)));
  const e3 = length(vec2(px.sub(0.55).sub(uNeb.uDrift.x.mul(0.7)), py.add(0.08)));
  const emberGlow = exp(e1.mul(e1).mul(-120.0)).mul(1.15)
    .add(exp(e2.mul(e2).mul(-160.0)).mul(0.95))
    .add(exp(e3.mul(e3).mul(-210.0)).mul(0.72));
  const emberCol = vec3(1.0, 0.24, 0.05).mul(emberGlow).mul(dustMask.mul(0.75).add(0.25)).mul(float(1.0).add(energy.mul(0.65)));

  // Compose ionized cavity gas + filaments + dust absorption + backlit gold crest.
  const cavityGas = sapphire.mul(smoothstep(0.18, 0.88, nBroad)).mul(0.46)
    .add(iceCyan.mul(filLayer).mul(cyanRegion).mul(0.78))
    .add(roseMag.mul(filLayer.mul(0.75).add(nRidge.mul(0.25))).mul(roseRegion).mul(0.72));

  const dustTrans = exp(dustMask.mul(-2.35).mul(uNeb.uDustContrast));
  const dustBody = mix(deepUmber, copperEdge, smoothstep(0.35, 0.86, nRidge).mul(0.68)).mul(dustMask);
  const rimLight = goldRim.mul(crestMask).mul(float(1.25).add(energy.mul(0.45)));

  const color = cavityGas.mul(cavityMask.mul(0.85).add(0.15)).mul(dustTrans)
    .add(dustBody)
    .add(rimLight)
    .add(emberCol)
    .mul(uNeb.uExcitation);

  const bloom = rimLight.mul(0.42).add(emberCol.mul(0.65)).add(iceCyan.mul(filLayer).mul(0.10));
  return { color, bloom, trans: clamp(dustTrans, 0.06, 1.0) };
}

/**
 * Fullscreen TSL fragment builder for NebulaWorld.
 * Executes a continuous slow flythrough through the pre-baked seamless 3D
 * stellar-nursery volume on WebGPU (Tier 0/1) with adaptive step spacing and
 * early-out transmittance, smoothly blended over the multi-layer analytical
 * nursery fallback, plus 4-star quartet and 3-layer parallax starfield.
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

  const stars = buildParallaxStars(rd, u, uNeb);
  const quartet = buildQuartetStars(rd, uNeb, energy, balance);
  const analytical = buildAnalyticalNursery(ctx, rd, uNeb, energy, balance);

  const nebulaLin = analytical.color.toVar();
  const cloudTrans = analytical.trans.toVar();

  // Volumetric slow-flythrough raymarch through seamless periodic Storage3DTextures.
  if (densityTexNode && illumTexNode) {
    const volReady = clamp(uNeb.uVolumeReady, 0.0, 1.0);
    If(volReady.greaterThan(0.001).and(uNeb.uSteps.greaterThan(0.5)), () => {
      const ro = uNeb.uEye;
      const stepCount = max(uNeb.uSteps, float(1.0));
      const maxSteps = int(uNeb.uSteps);
      const jitter = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(13.7)));

      // Forward-scattering phase boost toward the upper-left stellar quartet.
      const quartetDir = normalize(vec3(-0.34, 0.22, -0.91));
      const cosTheta = dot(rd, quartetDir);
      const hgPhase = float(0.82).add(pow(clamp(cosTheta.mul(0.5).add(0.5), 0.0, 1.0), 3.0).mul(0.68));

      const trans = float(1.0).toVar();
      const accum = vec3(0.0).toVar();

      // Palette constants (Vesper stellar nursery).
      const sapphire = vec3(0.14, 0.36, 0.80);
      const iceCyan = vec3(0.36, 0.84, 0.98);
      const roseMag = vec3(0.88, 0.28, 0.56);
      const violet = vec3(0.42, 0.20, 0.68);
      const goldFront = mix(vec3(1.0, 0.66, 0.28), vec3(1.0, 0.84, 0.50), uNeb.uWarmth.mul(0.45));
      const copperBounce = vec3(0.66, 0.29, 0.11);
      const deepUmber = vec3(0.09, 0.04, 0.022);
      const emberRed = vec3(1.0, 0.22, 0.04);

      Loop(maxSteps, ({ i }) => {
        If(trans.lessThan(0.03), () => {
          // Early-out skip when ray is optically saturated in dense dust cliffs.
        }).Else(() => {
          // Quadratic step progression: fine detail near the camera (lush foreground
          // wisps drifting past) and deep reach into the cosmic canyon in <= 40 steps.
          const u0 = float(i).add(jitter).div(stepCount);
          const u1 = float(i).add(1.0).add(jitter).div(stepCount);
          const t0 = float(0.12).add(u0.mul(u0).mul(4.8));
          const t1 = float(0.12).add(u1.mul(u1).mul(4.8));
          const dt = t1.sub(t0);
          const tMid = t0.add(t1).mul(0.5);
          const pos = ro.add(rd.mul(tMid));

          // Tileable 3D UVW (RepeatWrapping) for seamless infinite slow flythrough.
          const uvw = fract(pos.mul(vec3(0.26, 0.32, 0.24)).add(vec3(0.5, 0.5, 0.5)));
          const sD = densityTexNode.sample(uvw).level(0);
          const billow = sD.x;
          const ridge = sD.y;
          const wisp = sD.z;
          const carve = sD.w;

          // Macro stellar-nursery canyon: sculpted diagonal dust cliff on lower-right,
          // dramatic protruding pillars along Z, and open sapphire cavity upper-left.
          const pillarMod = sin(pos.z.mul(1.15).add(pos.x.mul(0.85))).mul(0.24)
            .add(cos(pos.z.mul(2.1).sub(pos.x.mul(1.4))).mul(0.12));
          const cliffHeight = float(-0.14).add(pos.x.mul(0.38)).add(pillarMod).add(carve.sub(0.5).mul(0.52));
          const relY = pos.y.sub(cliffHeight);

          // Near-camera soft fade so clouds dissolve gracefully as you fly through them.
          const nearFade = smoothstep(0.12, 0.55, tMid);
          const farFade = smoothstep(5.0, 3.4, tMid);
          const envFade = nearFade.mul(farFade);

          // Dense molecular dust cliff below cliffHeight, wispy ionized gas above.
          const dustBody = smoothstep(0.24, -0.32, relY).mul(billow).mul(envFade);
          const frontBand = exp(relY.mul(relY).mul(-18.0)).mul(billow.mul(0.7).add(ridge.mul(0.45))).mul(envFade);
          const gasVeil = smoothstep(-0.28, 0.45, relY).mul(ridge.mul(0.72).add(wisp.mul(0.55))).mul(envFade);

          const ext = dustBody.mul(2.95).mul(uNeb.uDustContrast)
            .add(frontBand.mul(1.45))
            .add(gasVeil.mul(0.78));

          If(ext.greaterThan(0.012), () => {
            const sL = illumTexNode.sample(uvw).level(0);
            const directL = sL.x;
            const skinL = sL.y;
            const bounceAO = sL.z;
            const warmCore = sL.w;

            // Spatial color zoning across the nursery:
            // upper-left rose/violet H-alpha curtains, mid/right ice-cyan O-III sheets,
            // deep sapphire cavity glow.
            const roseZone = smoothstep(0.45, -0.75, pos.x).mul(smoothstep(-0.1, 0.75, pos.y));
            const cyanZone = smoothstep(-0.55, 0.75, pos.x).mul(smoothstep(-0.25, 0.65, pos.y))
              .add(smoothstep(0.15, -0.85, pos.x).mul(smoothstep(0.25, -0.55, pos.y)).mul(0.8));

            const gasCol = mix(sapphire, iceCyan, clamp(cyanZone.mul(0.75).add(wisp.mul(0.35)), 0.0, 1.0));
            const gasCol2 = mix(gasCol, mix(violet, roseMag, ridge), clamp(roseZone.mul(0.82), 0.0, 1.0));
            const gasEmit = gasCol2.mul(gasVeil).mul(directL.mul(0.95).add(bounceAO.mul(0.55))).mul(hgPhase);

            // Backlit golden-copper photo-ionization skin hugging the dust cliff crests.
            const rimEmit = goldFront.mul(frontBand).mul(directL.mul(1.55).add(skinL.mul(1.35)));

            // Sculpted dark dust cliff interior with warm copper indirect bounce.
            const dustEmit = mix(deepUmber, copperBounce, clamp(bounceAO.mul(0.75).add(directL.mul(0.55)), 0.0, 1.0))
              .mul(dustBody).mul(0.72);

            // Embedded crimson-orange protostar embers deep inside periodic dust pockets.
            const emberCell = fract(pos.mul(vec3(0.58, 0.65, 0.52))).sub(0.5);
            const emberPocket = exp(dot(emberCell, emberCell).mul(-46.0))
              .mul(smoothstep(0.52, 0.86, warmCore))
              .mul(smoothstep(0.12, 0.55, dustBody));
            const emberEmit = emberRed.mul(emberPocket).mul(float(3.4).add(energy.mul(2.0)));

            const stepLight = gasEmit.add(rimEmit).add(dustEmit).add(emberEmit);
            const stepAlpha = float(1.0).sub(exp(ext.negate().mul(dt).mul(1.65)));
            accum.addAssign(stepLight.mul(trans).mul(stepAlpha).mul(uNeb.uExcitation));
            trans.mulAssign(float(1.0).sub(stepAlpha));
          });
        });
      });

      const volColor = accum.mul(uNeb.uWingGlow);
      nebulaLin.assign(mix(nebulaLin, volColor, volReady));
      cloudTrans.assign(mix(cloudTrans, clamp(trans, 0.04, 1.0), volReady));
    });
  }

  // Subtle MIDI-reactive ionized aurora shimmer along the lower horizon behind active keys.
  const horizonDist = y.sub(0.28);
  const horizonBand = exp(horizonDist.mul(horizonDist).mul(-22.0));
  const midiTint = mix(vec3(0.26, 0.72, 0.94), vec3(1.0, 0.60, 0.30), balance);
  const midiGlow = midiTint.mul(horizonBand).mul(keyV.mul(0.68).add(0.32)).mul(energy).mul(0.16);

  // Attenuate background stars & quartet naturally by foreground dust optical depth
  // so dense dust cliffs silhouette cleanly while cavity stars blaze through.
  const starsLit = stars.mul(cloudTrans.mul(0.88).add(0.12));
  const quartetLit = quartet.color.mul(cloudTrans.mul(0.72).add(0.28));

  const sceneLin = skyBase.add(starsLit).add(nebulaLin).add(quartetLit).add(midiGlow);
  const srgb = toSRGB(toneFit(sceneLin, u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(clamp(srgb.add(dither), 0.0, 1.0), 1.0);
}

/**
 * Selective MRT bloom emissive node for NebulaWorld.
 * Emits only the 4-star quartet cores/spikes, incandescent golden ridge crests,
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
  const quartet = buildQuartetStars(rd, uNeb, energy, balance);
  const analytical = buildAnalyticalNursery(ctx, rd, uNeb, energy, balance);
  return vec4(quartet.bloom.mul(0.58).add(analytical.bloom.mul(0.52)), 1.0);
}

/**
 * One baked volume per renderer, reused across mounts. The density and
 * illumination fields are static, so a world that mounts again (switching back
 * to Nebula from another world) adopts the textures, the z-offset uniform and
 * the two compute kernels instead of allocating 8 MB, rebuilding both kernels
 * and re-running the 16-frame bake. The bundle is owned by this cache, not by a
 * world, and dies with the renderer.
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

  // Compute Pass 1: seamless periodic 3D billowing dust, ridged filaments,
  // lifted wisps, and cavern sculpture.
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

  // Compute Pass 2: directional self-shadowing toward the upper-left stellar
  // quartet, thin photo-ionization skin, indirect bounce AO, and warm dust core.
  const lightSteps = cfg.lightSteps;
  const illumOut = storageTexture3D(illumTex).toWriteOnly();
  const illumCompute = Fn(() => {
    const id = globalId.toVar();
    id.z.addAssign(zOffset);
    If(id.x.lessThan(uint(w)).and(id.y.lessThan(uint(h))).and(id.z.lessThan(uint(d))), () => {
      const uvw = vec3(id).add(0.5).mul(invDims);
      const lightDir = normalize(vec3(-0.56, 0.54, -0.42));
      const optical = float(0.0).toVar();
      const broadOcc = float(0.0).toVar();

      Loop(lightSteps, ({ i }) => {
        const frac = float(i).add(0.5).div(float(lightSteps));
        const sampleUvw = fract(uvw.add(lightDir.mul(frac.mul(0.42))));
        const s = texture3D(densityTex, sampleUvw).level(0);
        optical.addAssign(s.x.mul(1.15).add(s.y.mul(0.35)));
        broadOcc.addAssign(s.x.mul(0.65).add(s.w.mul(0.35)));
      });

      const tau = optical.div(float(lightSteps)).mul(4.2);
      const directTrans = clamp(exp(tau.negate()), 0.0, 1.0);
      // Thin photo-dissociation skin peaks right behind the sunlit cliff edge.
      const skinGlow = clamp(exp(tau.negate().mul(1.25)).mul(float(1.0).sub(exp(tau.negate().mul(5.5)))).mul(2.4), 0.0, 1.0);
      const indirectAO = clamp(exp(broadOcc.div(float(lightSteps)).mul(-1.55)).mul(0.78).add(0.18), 0.0, 1.0);
      const localSample = texture3D(densityTex, uvw).level(0);
      const warmCore = clamp(localSample.x.mul(0.65).add(localSample.w.mul(0.35)), 0.0, 1.0);

      illumOut.store(id, vec4(directTrans, skinGlow, indirectAO, warmCore));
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
   * Backdrop warms this world from an idle callback instead and the first real
   * mount adopts the baked volume from the cache.
   */
  static prewarm = false;

  constructor(options = {}) {
    super(options);
    this._tierCfg = nebulaTierConfig(this._tier);

    // Per-world TSL uniforms (updated in place with zero allocations).
    this._uNeb = {
      uEye: uniform(new THREE.Vector3(0, 0.06, 0), 'vec3').setName('uNebulaEye'),
      uYaw: uniform(0, 'float').setName('uNebulaYaw'),
      uPitch: uniform(0.06, 'float').setName('uNebulaPitch'),
      uRoll: uniform(0, 'float').setName('uNebulaRoll'),
      uTanHalfFov: uniform(Math.tan(THREE.MathUtils.degToRad(48) * 0.5), 'float').setName('uNebulaTanHalfFov'),
      uCoreOffsetY: uniform(0.12, 'float').setName('uNebulaCoreOffsetY'),
      uDrift: uniform(new THREE.Vector2(0, 0), 'vec2').setName('uNebulaDrift'),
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

    // Pre-allocated scratch buffers for zero hot-path allocations in update().
    this._camDir = new THREE.Vector3(0, 0, -1);
    this._stageCam = { position: [0, 18, 28], forward: [0, 0, -1], fov: 48 };
    this._pose = { yaw: 0, pitch: 0.06, fov: 48, parallaxX: 0, parallaxY: 0, coreOffsetY: 0.12 };
    this._flyPose = { eyeX: 0, eyeY: 0.06, eyeZ: 0, yaw: 0, pitch: 0.06, roll: 0, fov: 48 };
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
   * calls this from its idle prewarm, so the first real mount finds a baked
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
      this._stageCam.fov = Number.isFinite(cam.fov) ? cam.fov : 48;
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
    this._motion.clock = 0;
    this._motion.phase = 0;
    this._motion.rotation = 0;
    this._motion.pulse = 0;
    super.dispose();
  }
}
