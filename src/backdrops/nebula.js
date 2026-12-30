import * as THREE from 'three';
import {
  Data3DTexture,
  LinearFilter,
  MeshBasicNodeMaterial,
  NoColorSpace,
  RGBAFormat,
  Storage3DTexture,
  UnsignedByteType,
} from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  abs,
  atan,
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
  normalize,
  positionLocal,
  pow,
  screenCoordinate,
  screenSize,
  sin,
  smoothstep,
  sqrt,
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
  nebulaSimParams,
  nebulaTierConfig,
  stageCameraToNebulaPose,
  stepNebulaMotion,
} from '../nebulapolicy.js';

// Clean-room volumetric Nebula backdrop (#191) in Three.js r187 TSL.
//
// Architecture:
//   - On native WebGPU (Tier 0/1), incrementally bakes two compact RGBA8
//     Storage3DTexture volumes directly on the shared renderer (~3.4-8.0 MB):
//       1) densityTex: (gasDensity, dustAbsorption, filamentMask, shellMask)
//       2) illumTex:   (directLightRGB, ambientScatter) via radial self-shadowing
//     Incremental Z-slab baking prevents frame stalls during Backdrop's 0.6s
//     uThemeMix cross-fade while smoothly ramping uVolumeReady from 0 -> 1.
//   - On WebGL 2, Tier 2, headless Node tests, or while baking, renders a rich
//     analytical TSL bipolar nebula + layered deep starfield with zero 3D VRAM.
//   - Outputs selective MRT `bloomEmissive` so PostFx applies foreground depth
//     occlusion (#177) around the piano and VRM silhouette.

function createPlaceholderVolume() {
  const data = new Uint8Array([0, 0, 0, 0]);
  const tex = new Data3DTexture(data, 1, 1, 1);
  tex.format = RGBAFormat;
  tex.type = UnsignedByteType;
  tex.colorSpace = NoColorSpace;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/** Smooth 3D value noise for compute volume baking (compiled in WGSL). */
const hash31 = Fn(([p]) => {
  const q = fract(p.mul(0.1031));
  const d = dot(q, q.yzx.add(33.33));
  const r = q.add(d);
  return fract(r.x.add(r.y).mul(r.z));
});

const vnoise3 = Fn(([p]) => {
  const i = floor(p);
  const f = fract(p);
  const u = f.mul(f).mul(float(3.0).sub(f.mul(2.0)));

  const n000 = hash31(i);
  const n100 = hash31(i.add(vec3(1, 0, 0)));
  const n010 = hash31(i.add(vec3(0, 1, 0)));
  const n110 = hash31(i.add(vec3(1, 1, 0)));
  const n001 = hash31(i.add(vec3(0, 0, 1)));
  const n101 = hash31(i.add(vec3(1, 0, 1)));
  const n011 = hash31(i.add(vec3(0, 1, 1)));
  const n111 = hash31(i.add(vec3(1, 1, 1)));

  const nx00 = mix(n000, n100, u.x);
  const nx10 = mix(n010, n110, u.x);
  const nx01 = mix(n001, n101, u.x);
  const nx11 = mix(n011, n111, u.x);
  const nxy0 = mix(nx00, nx10, u.y);
  const nxy1 = mix(nx01, nx11, u.y);
  return mix(nxy0, nxy1, u.z);
});

const fbm3 = Fn(([p]) => {
  let sum = float(0.0).toVar();
  let amp = float(0.52).toVar();
  let q = p.toVar();
  Loop(4, () => {
    sum.addAssign(vnoise3(q).mul(amp));
    q.assign(q.mul(2.03).add(vec3(13.7, 7.3, 19.1)));
    amp.mulAssign(0.5);
  });
  return sum;
});

/**
 * Analytical 3D bipolar nebula density & morphology field evaluated at local
 * normalized coordinates `p` in `[-1, 1]^3` (X stretched along bipolar axis).
 * Returns vec4(gasDensity, dustAbsorption, filamentMask, shellMask).
 */
const evaluateBipolarField = Fn(([p]) => {
  // Subtle tilt of the bipolar outflow axis for organic composition.
  const cT = float(0.94);
  const sT = float(0.34);
  const q = vec3(
    p.x.mul(cT).sub(p.y.mul(sT)),
    p.x.mul(sT).add(p.y.mul(cT)),
    p.z,
  );

  // Domain warp for turbulent stellar-wind folds.
  const warp = vec3(
    fbm3(q.mul(2.1).add(vec3(1.4, 0.2, 3.1))).sub(0.5),
    fbm3(q.mul(2.1).add(vec3(5.2, 2.7, 1.8))).sub(0.5),
    fbm3(q.mul(2.1).add(vec3(2.9, 6.1, 4.4))).sub(0.5),
  ).mul(0.28);
  const wq = q.add(warp);

  // Twin hourglass lobes along +/-X with hollow inner cavity.
  const ax = abs(wq.x);
  const radYZ = length(wq.yz);
  const lobeCenterX = float(0.46);
  const lobeDist = length(vec3(ax.sub(lobeCenterX).mul(0.92), wq.y.mul(1.18), wq.z.mul(1.18)));

  // Hollow shell wall peaks near lobeDist ~ 0.42.
  const shellBand = exp(pow(lobeDist.sub(0.42), 2.0).mul(-24.0));
  const outerHalo = exp(lobeDist.mul(lobeDist).mul(-3.6)).mul(0.55);

  // Central cavity cleared by stellar wind.
  const coreDist = length(wq);
  const cavityMask = smoothstep(0.14, 0.34, coreDist);

  // Ridged filaments winding out from the central star along the wings.
  const ang = atan(wq.z, wq.y);
  const streamCoord = vec3(ax.mul(3.2), sin(ang.mul(4.0).add(ax.mul(5.0))), cos(ang.mul(4.0).sub(ax.mul(4.0))));
  const fNoise = fbm3(streamCoord.mul(1.8).add(wq.mul(2.4)));
  const filaments = pow(clamp(float(1.0).sub(abs(fNoise.mul(2.0).sub(1.0))), 0.0, 1.0), 3.0)
    .mul(shellBand.mul(0.85).add(outerHalo.mul(0.45)))
    .mul(cavityMask);

  // Dense equatorial molecular dust belt pinching the waist (small |x|).
  const waist = exp(wq.x.mul(wq.x).mul(-38.0));
  const ringRad = exp(pow(radYZ.sub(0.28), 2.0).mul(-22.0));
  const dustNoise = fbm3(wq.mul(4.2).add(vec3(7.1, 2.3, 4.9)));
  const dust = clamp(waist.mul(ringRad).mul(dustNoise.mul(1.35)).mul(1.25), 0.0, 1.0);

  // Soft outer bounding fade so volume edges never clip against the box.
  const boxFade = smoothstep(1.0, 0.72, max(abs(p.x), max(abs(p.y), abs(p.z))));
  const gas = clamp(shellBand.mul(0.72).add(outerHalo).add(filaments.mul(0.65)).mul(cavityMask).mul(boxFade), 0.0, 1.0);
  const shell = clamp(shellBand.mul(cavityMask).mul(boxFade), 0.0, 1.0);

  return vec4(gas, dust.mul(boxFade), clamp(filaments.mul(boxFade), 0.0, 1.0), shell);
});

/**
 * Lightweight analytical cosmic nebula + deep starfield (used immediately on
 * frame 0 while 3D compute bakes, and permanently on WebGL 2 / Tier 2).
 */
function buildAnalyticalNebula(ctx, dir, uNeb, energy, balance) {
  // Rotate ray slightly by slow nebula drift + camera yaw/pitch.
  const yaw = uNeb.uYaw;
  const pitch = uNeb.uPitch;
  const cy = cos(yaw);
  const sy = sin(yaw);
  const cp = cos(pitch);
  const sp = sin(pitch);

  const d1 = vec3(dir.x.mul(cy).sub(dir.z.mul(sy)), dir.y, dir.x.mul(sy).add(dir.z.mul(cy)));
  const d2 = vec3(d1.x, d1.y.mul(cp).sub(d1.z.mul(sp)), d1.y.mul(sp).add(d1.z.mul(cp)));

  // Project onto tilted bipolar sky coordinates centered slightly above horizon.
  const px = d2.x.add(uNeb.uDrift.x);
  const py = d2.y.sub(uNeb.uCoreOffsetY).add(uNeb.uDrift.y);
  const tiltC = float(0.93);
  const tiltS = float(0.36);
  const bx = px.mul(tiltC).sub(py.mul(tiltS));
  const by = px.mul(tiltS).add(py.mul(tiltC));

  // Bipolar twin wings + hollow inner eye + dark equatorial pinch.
  const rLeft = length(vec2(bx.add(0.28).mul(1.15), by.mul(1.75)));
  const rRight = length(vec2(bx.sub(0.28).mul(1.15), by.mul(1.75)));
  const rWing = min(rLeft, rRight);
  const rCore = length(vec2(bx, by.mul(1.25)));

  const wingShell = exp(pow(rWing.sub(0.24), 2.0).mul(-26.0));
  const wingHalo = exp(rWing.mul(rWing).mul(-5.2)).mul(0.68);
  const cavity = smoothstep(0.06, 0.22, rCore);

  // Organic FBM filament turbulence coupled with radial outflow streams.
  const turb = ctx.fbm(vec2(bx.mul(2.8).add(uNeb.uPhase.mul(0.6)), by.mul(3.4).sub(uNeb.uPhase.mul(0.4))));
  const swirlB = sin(rWing.mul(20.0).sub(atan(by, bx).mul(4.0)).add(uNeb.uPhase).add(turb.mul(2.4)));
  const ridge = pow(clamp(turb.mul(0.75).add(swirlB.mul(0.22)).add(0.22), 0.0, 1.0), 2.1);

  const dustBelt = exp(bx.mul(bx).mul(-42.0)).mul(exp(by.mul(by).mul(-10.0))).mul(0.76);
  const starGlow = exp(rCore.mul(rCore).mul(-95.0)).mul(float(1.15).add(energy.mul(0.55)));

  // Webb-inspired near-infrared palette: copper-gold ionization rim + teal-cyan wings + violet outer halo.
  const copper = vec3(0.98, 0.56, 0.28);
  const teal = vec3(0.22, 0.72, 0.84);
  const violet = vec3(0.34, 0.22, 0.62);
  const starCol = mix(vec3(0.88, 0.94, 1.0), vec3(1.0, 0.88, 0.72), balance);

  const wingColor = mix(teal, copper, smoothstep(0.36, 0.14, rCore).mul(0.75).add(uNeb.uWarmth.mul(0.22)));
  const outerColor = mix(violet, teal, clamp(ridge, 0.0, 1.0));

  const gasLight = wingColor.mul(wingShell.mul(0.95).add(wingHalo.mul(0.45))).mul(ridge.mul(0.65).add(0.45)).mul(cavity)
    .add(outerColor.mul(wingHalo).mul(0.32));

  const absorbed = gasLight.mul(float(1.0).sub(dustBelt.mul(uNeb.uDustContrast.mul(0.72))));
  const total = absorbed.mul(uNeb.uWingGlow).add(starCol.mul(starGlow));
  const bloomMask = starCol.mul(starGlow.mul(0.85)).add(copper.mul(wingShell.mul(ridge).mul(0.28).mul(uNeb.uExcitation)));

  return { color: total, bloom: bloomMask };
}

/**
 * Fullscreen TSL fragment builder for NebulaWorld.
 * Blends the pre-baked 3D ray-marched WebGPU volume (when ready) over the
 * analytical bipolar nebula + starfield, plus subtle MIDI-reactive key glow.
 */
function buildNebulaFragment(ctx, u, uNeb, densityTexNode, illumTexNode, vUvNode) {
  const bg = BACKDROPS.nebula.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));

  const uvCoord = clamp(vUvNode, 0.0, 1.0);
  const y = uvCoord.y;
  const lo = mix(botLin, midLin, smoothstep(0.05, 0.50, y));
  const skyBase = mix(lo, topLin, smoothstep(0.44, 0.96, y));

  // Build perspective ray from fullscreen UV.
  const ndc = uvCoord.mul(2.0).sub(1.0);
  const aspect = screenSize.x.div(max(screenSize.y, 1.0));
  const rayDir = normalize(vec3(ndc.x.mul(aspect).mul(uNeb.uTanHalfFov), ndc.y.mul(uNeb.uTanHalfFov), float(-1.0)));

  // Sparse multi-scale background starfield (zero extra texture reads).
  const starCell = floor(uvCoord.mul(vec2(aspect.mul(170.0), 170.0)));
  const starHash = hash12(starCell);
  const starCellUv = fract(uvCoord.mul(vec2(aspect.mul(170.0), 170.0))).sub(0.5);
  const starDot = smoothstep(0.22, 0.02, length(starCellUv)).mul(smoothstep(0.986, 0.999, starHash));
  const twinkle = sin(u.uTime.mul(1.8).add(starHash.mul(62.8))).mul(0.22).add(0.78);
  const starTint = mix(vec3(0.72, 0.84, 1.0), vec3(1.0, 0.84, 0.68), fract(starHash.mul(37.0)));
  const stars = starTint.mul(starDot).mul(twinkle).mul(uNeb.uStarDensity).mul(0.95);

  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const keyV = clamp(ctx.sampleKey(vec2(uvCoord.x, 0.5)).r, 0.0, 1.0);

  const analytical = buildAnalyticalNebula(ctx, rayDir, uNeb, energy, balance);
  let nebulaLin = analytical.color.toVar();

  // Volumetric ray march through pre-baked RGBA8 Storage3DTexture pair when ready.
  if (densityTexNode && illumTexNode) {
    const volReady = clamp(uNeb.uVolumeReady, 0.0, 1.0);
    If(volReady.greaterThan(0.001).and(uNeb.uSteps.greaterThan(0.5)), () => {
      // Orbit eye gently around the nebula box [-1.6, 1.6] x [-1, 1] x [-1, 1].
      const yaw = uNeb.uYaw.add(uNeb.uRotation);
      const pitch = uNeb.uPitch;
      const cy = cos(yaw);
      const sy = sin(yaw);
      const cp = cos(pitch);
      const sp = sin(pitch);

      const rd1 = vec3(rayDir.x, rayDir.y.mul(cp).sub(rayDir.z.mul(sp)), rayDir.y.mul(sp).add(rayDir.z.mul(cp)));
      const rd = vec3(rd1.x.mul(cy).sub(rd1.z.mul(sy)), rd1.y, rd1.x.mul(sy).add(rd1.z.mul(cy)));

      const eyeDist = float(2.55);
      const roBase = vec3(uNeb.uParallax.x, uNeb.uParallax.y.sub(uNeb.uCoreOffsetY), eyeDist);
      const ro1 = vec3(roBase.x, roBase.y.mul(cp).sub(roBase.z.mul(sp)), roBase.y.mul(sp).add(roBase.z.mul(cp)));
      const ro = vec3(ro1.x.mul(cy).sub(ro1.z.mul(sy)), ro1.y, ro1.x.mul(sy).add(ro1.z.mul(cy)));

      // Ray-AABB intersection against stretched bipolar box [-1.6, 1.6] x [-1, 1] x [-1, 1].
      const boxMin = vec3(-1.6, -1.0, -1.0);
      const boxMax = vec3(1.6, 1.0, 1.0);
      const invRd = vec3(1.0).div(rd.add(vec3(1e-6)));
      const t0 = boxMin.sub(ro).mul(invRd);
      const t1 = boxMax.sub(ro).mul(invRd);
      const tSmall = min(t0, t1);
      const tBig = max(t0, t1);
      const tNear = max(max(tSmall.x, max(tSmall.y, tSmall.z)), float(0.0));
      const tFar = min(tBig.x, min(tBig.y, tBig.z));

      If(tFar.greaterThan(tNear), () => {
        const span = tFar.sub(tNear);
        const stepCount = max(uNeb.uSteps, float(1.0));
        const dt = span.div(stepCount);
        const jitter = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(11.3)));
        const tCur = tNear.add(dt.mul(jitter)).toVar();
        const trans = float(1.0).toVar();
        const accum = vec3(0.0).toVar();
        const maxSteps = int(uNeb.uSteps);

        Loop(maxSteps, () => {
          If(trans.lessThan(0.025), () => {
            // Early-out skip when ray is optically saturated.
          }).Else(() => {
            const pos = ro.add(rd.mul(tCur));
            const uvw = pos.div(vec3(3.2, 2.0, 2.0)).add(0.5);
            const sampleD = densityTexNode.sample(uvw).level(0);
            const gas = sampleD.x;
            const dust = sampleD.y;
            const fil = sampleD.z;
            const shell = sampleD.w;

            const ext = gas.mul(1.15).add(dust.mul(3.4).mul(uNeb.uDustContrast));
            If(ext.greaterThan(0.008), () => {
              const sampleL = illumTexNode.sample(uvw).level(0);
              const copper = vec3(1.0, 0.54, 0.25);
              const teal = vec3(0.20, 0.74, 0.88);
              const tint = mix(teal, copper, clamp(shell.mul(0.75).add(uNeb.uWarmth.mul(0.25)), 0.0, 1.0));
              const emission = sampleL.rgb.mul(tint).mul(gas.mul(1.35).add(fil.mul(1.65)))
                .add(vec3(0.26, 0.18, 0.48).mul(sampleL.a).mul(gas).mul(0.45));
              const stepAlpha = float(1.0).sub(exp(ext.negate().mul(dt).mul(2.1)));
              accum.addAssign(emission.mul(trans).mul(stepAlpha).mul(uNeb.uExcitation));
              trans.mulAssign(float(1.0).sub(stepAlpha));
            });
            tCur.addAssign(dt);
          });
        });

        // Blend pre-baked 3D volumetric trace seamlessly over analytical fallback.
        const volColor = accum.mul(uNeb.uWingGlow).add(analytical.color.mul(0.22));
        nebulaLin.assign(mix(nebulaLin, volColor, volReady));
      });
    });
  }

  // Subtle MIDI-reactive ionized aurora band above sounding keys.
  const horizonDist = y.sub(0.32);
  const horizonBand = exp(horizonDist.mul(horizonDist).mul(-20.0));
  const midiTint = mix(vec3(0.28, 0.74, 0.92), vec3(1.0, 0.62, 0.34), balance);
  const midiGlow = midiTint.mul(horizonBand).mul(keyV.mul(0.68).add(0.32)).mul(energy).mul(0.18);

  const sceneLin = skyBase.add(stars).add(nebulaLin).add(midiGlow);
  const srgb = toSRGB(toneFit(sceneLin, u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(clamp(srgb.add(dither), 0.0, 1.0), 1.0);
}

/**
 * Selective MRT bloom emissive node for NebulaWorld.
 * Emits only the hot central star, ionized cavity rims, and high-energy MIDI
 * pulses so PostFx foreground depth occlusion (#177) keeps the piano crisp.
 */
function buildNebulaBloomEmissive(ctx, u, uNeb, vUvNode) {
  const uvCoord = clamp(vUvNode, 0.0, 1.0);
  const ndc = uvCoord.mul(2.0).sub(1.0);
  const aspect = screenSize.x.div(max(screenSize.y, 1.0));
  const rayDir = normalize(vec3(ndc.x.mul(aspect).mul(uNeb.uTanHalfFov), ndc.y.mul(uNeb.uTanHalfFov), float(-1.0)));

  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const analytical = buildAnalyticalNebula(ctx, rayDir, uNeb, energy, balance);
  return vec4(analytical.bloom.mul(0.65), 1.0);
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

/** Create the RGBA8 texture pair, shared z-offset uniform and both compute kernels. */
function createVolume(cfg) {
  const [w, h, d] = cfg.grid;

  const densityTex = new Storage3DTexture(w, h, d);
  densityTex.format = RGBAFormat;
  densityTex.type = UnsignedByteType;
  densityTex.colorSpace = NoColorSpace;
  densityTex.minFilter = LinearFilter;
  densityTex.magFilter = LinearFilter;
  densityTex.generateMipmaps = false;

  const illumTex = new Storage3DTexture(w, h, d);
  illumTex.format = RGBAFormat;
  illumTex.type = UnsignedByteType;
  illumTex.colorSpace = NoColorSpace;
  illumTex.minFilter = LinearFilter;
  illumTex.magFilter = LinearFilter;
  illumTex.generateMipmaps = false;

  const zOffset = uniform(0, 'uint').setName('uNebulaBakeZOffset');
  const invDims = vec3(1.0 / w, 1.0 / h, 1.0 / d);

  // Compute Pass 1: 3D bipolar density, equatorial dust belt, filaments & shells.
  const densityCompute = Fn(() => {
    const id = globalId.toVar();
    id.z.addAssign(zOffset);
    If(id.x.lessThan(uint(w)).and(id.y.lessThan(uint(h))).and(id.z.lessThan(uint(d))), () => {
      const uvw = vec3(id).add(0.5).mul(invDims);
      const p = uvw.mul(2.0).sub(1.0);
      const val = evaluateBipolarField(p);
      storageTexture3D(densityTex).store(id, val).toWriteOnly();
    });
  })().computeKernel([4, 4, 4]);

  // Compute Pass 2: radial self-shadowing & multiscale ionization scatter.
  const lightSteps = cfg.lightSteps;
  const illumCompute = Fn(() => {
    const id = globalId.toVar();
    id.z.addAssign(zOffset);
    If(id.x.lessThan(uint(w)).and(id.y.lessThan(uint(h))).and(id.z.lessThan(uint(d))), () => {
      const uvw = vec3(id).add(0.5).mul(invDims);
      const p = uvw.mul(2.0).sub(1.0);
      const toStar = p.negate();
      const dist = max(length(toStar), float(0.05));
      const optical = float(0.0).toVar();

      Loop(lightSteps, ({ i }) => {
        const frac = float(i).add(0.5).div(float(lightSteps));
        const samplePos = p.add(toStar.mul(frac));
        const sampleUvw = samplePos.mul(0.5).add(0.5);
        const s = texture3D(densityTex, sampleUvw).level(0);
        optical.addAssign(s.x.mul(0.75).add(s.y.mul(2.8)));
      });

      const tau = optical.mul(dist.div(float(lightSteps))).mul(2.2);
      const direct = exp(tau.negate()).div(dist.mul(dist).mul(1.8).add(0.32));
      const warmCore = mix(vec3(0.45, 0.78, 0.96), vec3(1.0, 0.64, 0.34), exp(dist.mul(-2.4)));
      const directRgb = clamp(warmCore.mul(direct), 0.0, 1.0);
      const ambient = clamp(exp(tau.negate().mul(0.35)).mul(0.65).add(0.18), 0.0, 1.0);
      storageTexture3D(illumTex).store(id, vec4(directRgb, ambient)).toWriteOnly();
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
      uYaw: uniform(0, 'float').setName('uNebulaYaw'),
      uPitch: uniform(0.08, 'float').setName('uNebulaPitch'),
      uTanHalfFov: uniform(Math.tan(THREE.MathUtils.degToRad(48) * 0.5), 'float').setName('uNebulaTanHalfFov'),
      uParallax: uniform(new THREE.Vector2(0, 0), 'vec2').setName('uNebulaParallax'),
      uCoreOffsetY: uniform(0.14, 'float').setName('uNebulaCoreOffsetY'),
      uDrift: uniform(new THREE.Vector2(0, 0), 'vec2').setName('uNebulaDrift'),
      uPhase: uniform(0, 'float').setName('uNebulaPhase'),
      uRotation: uniform(0, 'float').setName('uNebulaRotation'),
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
    this._pose = { yaw: 0, pitch: 0.08, fov: 48, parallaxX: 0, parallaxY: 0, coreOffsetY: 0.14 };
    this._motion = { clock: 0, phase: 0, rotation: 0, pulse: 0 };
    this._motionInput = {
      driftSpeed: NEBULA_DEFAULTS.driftSpeed,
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
    this._densityTexNode = texture3D(this._placeholderVol).setName('uNebulaDensityTex');
    this._illumTexNode = texture3D(this._placeholderVol).setName('uNebulaIllumTex');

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

    this._initBakeForTier();
  }

  /** Drop this world's references to the shared volume; the cache owns the GPU objects. */
  _releaseVolume() {
    this._volume = null;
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

    if (volume.baked) {
      // A previous mount baked this volume: adopt it, no compute needed.
      if (this._densityTexNode) this._densityTexNode.value = volume.densityTex;
      if (this._illumTexNode) this._illumTexNode.value = volume.illumTex;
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
      // Gracefully fall back to analytical mode if compute dispatch fails.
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
        if (this._densityTexNode) this._densityTexNode.value = volume.densityTex;
        if (this._illumTexNode) this._illumTexNode.value = volume.illumTex;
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

    this._simInput.phase = this._motion.phase;
    this._simInput.pulse = this._motion.pulse;
    this._simInput.pitchBalance = pitchBalance;
    nebulaSimParams(this._simInput, this._simOut);

    this._uNeb.uYaw.value = this._pose.yaw;
    this._uNeb.uPitch.value = this._pose.pitch;
    this._uNeb.uTanHalfFov.value = Math.tan(THREE.MathUtils.degToRad(this._pose.fov) * 0.5);
    this._uNeb.uParallax.value.set(this._pose.parallaxX, this._pose.parallaxY);
    this._uNeb.uCoreOffsetY.value = this._pose.coreOffsetY;
    this._uNeb.uDrift.value.set(this._simOut.driftX, this._simOut.driftY);
    this._uNeb.uPhase.value = this._motion.phase;
    this._uNeb.uRotation.value = this._motion.rotation;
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
