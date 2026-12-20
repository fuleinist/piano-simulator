import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, attribute, cameraPosition, clamp, cos, dot, exp, float, fract,
  length, max, mix, mod, negate, normalize, positionLocal, positionView,
  positionWorld, pow, screenCoordinate, sin, smoothstep, uv, varying, vec2,
  vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, CLOUD_SCALE, budgetFor } from '../backdroppolicy.js';
import {
  aerialPerspective, createContext, hash12, hgPhase,
  keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, billboardBasisPlate, createSkyDomeMesh, createSunDiscMesh,
  hexToSceneLinear, measureBuilders,
} from './base.js';

// 3D golden-hour cloudscape built inside the plate's own frame (+X across the
// keyboard, +Y toward the horizon, +Z up out of the plate). Organised into
// three distinct depth tiers (near/mid/far across 4–6 instanced layers) with
// Rayleigh/Mie sky scattering, billowing thermal convection & wind-shear roll,
// differential vapor boiling, Beer-Powder + dual-lobe Henyey-Greenstein
// silver-lining shading, shifting sun-break lighting, and graded aerial
// perspective into BACKDROPS.clouds.fog.

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 64;

/**
 * Six cloud layers grouped into three distinct depth tiers:
 *   Near (0, 1): compact, crisp silhouettes, fastest drift, minimal haze.
 *   Mid  (2, 3): broader cumulus banks, medium drift, moderate warm haze.
 *   Far  (4, 5): sweeping undulating horizon banks, slowest drift, heavy haze.
 */
const LAYER_SPECS = Object.freeze([
  { id: 'near', count: 44, spanX: 190, spanY: 145, centerY: 8, z: -1.4, zJitter: 1.8, sx: [14, 28], sy: [8, 16], speed: 1.65, density: 0.90, sharp: 1.00, haze: 0.04, nScale: 0.105, order: 6 },
  { id: 'upper-mid', count: 56, spanX: 270, spanY: 210, centerY: 42, z: -4.4, zJitter: 2.4, sx: [22, 42], sy: [12, 24], speed: 1.32, density: 0.90, sharp: 0.84, haze: 0.16, nScale: 0.088, order: 5 },
  { id: 'mid', count: 68, spanX: 380, spanY: 280, centerY: 95, z: -7.2, zJitter: 3.4, sx: [32, 62], sy: [17, 34], speed: 0.96, density: 0.88, sharp: 0.58, haze: 0.34, nScale: 0.068, order: 4 },
  { id: 'mid-far', count: 72, spanX: 500, spanY: 320, centerY: 168, z: -4.8, zJitter: 4.6, sx: [46, 86], sy: [23, 44], speed: 0.70, density: 0.85, sharp: 0.42, haze: 0.50, nScale: 0.052, order: 3 },
  { id: 'horizon', count: 64, spanX: 640, spanY: 310, centerY: 255, z: -1.5, zJitter: 6.5, sx: [64, 118], sy: [28, 54], speed: 0.44, density: 0.80, sharp: 0.26, haze: 0.70, nScale: 0.038, order: 2 },
  { id: 'high-far', count: 52, spanX: 780, spanY: 290, centerY: 350, z: 3.5, zJitter: 8.5, sx: [82, 148], sy: [32, 62], speed: 0.28, density: 0.72, sharp: 0.18, haze: 0.82, nScale: 0.028, order: 1 },
]);

/** Asymmetric cluster templates (normalised x, y, sizeWeight, zLift) to prevent horizontal repetition. */
const CLUSTER_SEEDS = Object.freeze([
  [-0.36, -0.18, 1.48, 0.55],
  [0.24, 0.14, 1.05, 0.25],
  [-0.08, 0.34, 0.74, -0.20],
  [0.44, -0.26, 0.62, 0.40],
  [-0.46, 0.28, 0.82, -0.35],
  [0.06, -0.36, 1.24, 0.15],
  [0.37, 0.36, 0.56, -0.15],
]);

/** Real geometry work per quality tier: active layer indices and billboard mesh resolution. */
const CLOUD_TIERS = Object.freeze([
  { layers: [0, 1, 2, 3, 4, 5], radialSegs: 16, rings: 4 },
  { layers: [0, 1, 2, 3, 4], radialSegs: 12, rings: 3 },
  { layers: [0, 1, 2, 4], radialSegs: 8, rings: 2 },
]);

/** Deterministic PRNG so headless builds and repeated tier swaps match verbatim. */
function makeRng(seed) {
  let s = seed | 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Build a soft concentric-ring cloud puff disc with organic lobed rim and
 * slight dome curvature along +Z (toward the camera). Triangles:
 * `radialSegs * (2 * rings - 1)`.
 */
function createCloudPuffGeometry(radialSegs, rings) {
  const verts = [0, 0, 0.35];
  const uvs = [0.5, 0.5];
  const indices = [];
  for (let ring = 1; ring <= rings; ring++) {
    const t = ring / rings;
    const z = Math.cos(t * Math.PI * 0.5) * 0.35;
    for (let seg = 0; seg < radialSegs; seg++) {
      const a = (seg / radialSegs) * Math.PI * 2;
      const lobe = 1.0 + 0.13 * Math.sin(3 * a) + 0.08 * Math.cos(5 * a + 0.6);
      const r = 0.5 * t * (1.0 + (lobe - 1.0) * t);
      const x = Math.cos(a) * r; const y = Math.sin(a) * r;
      verts.push(x, y, z); uvs.push(0.5 + x, 0.5 + y);
    }
  }
  for (let seg = 0; seg < radialSegs; seg++) indices.push(0, 1 + seg, 1 + ((seg + 1) % radialSegs));
  for (let ring = 1; ring < rings; ring++) {
    const i0 = 1 + (ring - 1) * radialSegs; const o0 = 1 + ring * radialSegs;
    for (let seg = 0; seg < radialSegs; seg++) {
      const n = (seg + 1) % radialSegs;
      indices.push(i0 + seg, o0 + seg, o0 + n, i0 + seg, o0 + n, i0 + n);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

/** Build the inverted sky dome with Rayleigh/Mie atmospheric scattering and graded horizon haze. */
function buildCloudSky(ctx, u) {
  const bg = BACKDROPS.clouds.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const dir = normalize(positionWorld.sub(cameraPosition));
  const sunDir = normalize(u.uSunDir);
  const sun2 = normalize(u.uSunDir.xz);
  const ray2 = normalize(dir.xz.add(1e-5));
  const sunAlign = max(dot(ray2, sun2).mul(0.5).add(0.5), 0.0);

  // Upper hemisphere: steeper Rayleigh/zenith ramp with localized solar aureole so
  // the #343f74 cobalt-indigo upper sky is clearly visible across the top of front
  // while warm golden-hour peach hugs the horizon around the sun.
  const elev = clamp(dir.y, 0.0, 1.0);
  const rayleighT = float(1.0).sub(exp(elev.negate().mul(9.0)));
  const zenithT = float(1.0).sub(exp(elev.negate().mul(5.2)));
  const lo = mix(botLin, midLin, smoothstep(0.0, 0.45, rayleighT));
  const skyLin = mix(lo, topLin, smoothstep(0.06, 0.52, zenithT)).toVar();
  const cosTheta = clamp(dot(dir, sunDir), -1.0, 1.0);
  const sunAureole = pow(max(cosTheta, 0.0), 56.0).mul(0.45);
  const mieHorizon = pow(max(cosTheta, 0.0), 8.0).mul(0.18).mul(float(1.0).sub(smoothstep(0.02, 0.14, elev)));
  const horizonGate = smoothstep(-0.08, 0.10, dir.y);
  skyLin.addAssign(glowLin.mul(sunAureole.add(mieHorizon)).mul(horizonGate));
  const upperBlue = smoothstep(0.025, 0.16, elev);
  skyLin.assign(mix(skyLin, topLin, upperBlue.mul(0.88)));

  // MIDI horizon warming above the sounding keys along the horizon band.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const horizonBand = exp(dir.y.mul(dir.y).mul(-26.0)).mul(smoothstep(-0.15, 0.35, dir.z.negate()));
  const projX = dir.x.div(max(dir.z.negate(), 0.25)).mul(33.0);
  const inSpan = smoothstep(-28.0, -24.0, projX).mul(smoothstep(28.0, 24.0, projX));
  const keyV = clamp(ctx.sampleKey(vec2(keyGlow(projX), 0.5)).r, 0.0, 1.0);
  skyLin.addAssign(vec3(1.1, 0.72, 0.42).mul(horizonBand).mul(inSpan).mul(keyV).mul(energy.mul(0.75).add(0.25)).mul(0.38));
  skyLin.addAssign(glowLin.mul(horizonBand).mul(energy).mul(0.10));

  // Lower hemisphere: soft twilight haze beneath cloud openings (no abrupt blue patch in top view).
  const gapLin = mix(vec3(0.14, 0.12, 0.24), vec3(0.58, 0.34, 0.32), pow(sunAlign, 1.8).mul(0.65));
  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const gapSrgb = toSRGB(toneFit(gapLin, u.uExposure));

  // Low, tight horizon haze bell keeps the upper #343f74 blue sky clear in front and perform.
  const hemiMix = smoothstep(-0.38, 0.10, dir.y);
  const rawCol = mix(gapSrgb, skySrgb, hemiMix);
  const hazeBell = exp(dir.y.mul(dir.y).negate().mul(190.0));
  const col = mix(rawCol, u.uFogColor, hazeBell.mul(0.45));

  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Build the warm sun disc billboard material along BACKDROPS.clouds.sun. */
function buildCloudSun(ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.clouds.background.glow.color);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const corona = exp(r.mul(r).negate().mul(5.2)).mul(0.65);
  const core = smoothstep(0.28, 0.08, r).mul(0.95);
  const rimFade = smoothstep(1.0, 0.55, r);
  const intensity = corona.add(core).mul(float(1.0).add(energy.mul(0.18)));

  const sunLin = mix(vec3(...glowLin), u.uSunColor.mul(2.2), smoothstep(0.45, 0.0, r)).mul(intensity.add(0.45));
  const cBase = toSRGB(toneFit(sunLin, u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  const alpha = clamp(intensity.mul(rimFade), 0.0, 1.0);
  return vec4(cBase.add(dither), alpha);
}

/** Build the instanced cloud billboard vertex & fragment nodes with thermal billowing & wind-shear roll. */
function createCloudLayerMaterial(u) {
  const vUv = varying(uv(), 'vCloudUv');
  const vMeta = varying(vec4(0, 1, 1, 1), 'vCloudMeta');
  const vDepth = varying(vec4(1, 0, 0.08, 0), 'vCloudDepth');

  const mat = new MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: true, fog: false, toneMapped: false, lights: false,
  });

  mat.positionNode = Fn(() => {
    const aPos = attribute('aCloudPos', 'vec4');
    const aSize = attribute('aCloudSize', 'vec4');
    const aBounds = attribute('aCloudBounds', 'vec4');
    const aLook = attribute('aCloudLook', 'vec4');

    const spanX = aBounds.x;
    const spanY = aBounds.y;
    const centerY = aBounds.z;
    const speed = aBounds.w;
    const halfX = spanX.mul(0.5);
    const halfY = spanY.mul(0.5);

    // Real-time wind drift + subtle convective thermal heave & billowing puff expansion.
    const driftScene = u.uDrift.div(CLOUD_SCALE).mul(u.uTime).mul(speed).mul(1.35);
    const wx = mod(aPos.x.add(driftScene.mul(u.uWind.x)).add(halfX), spanX).sub(halfX);
    const wy = mod(aPos.y.add(driftScene.mul(u.uWind.y)).add(halfY), spanY).sub(halfY);
    const wrapFade = smoothstep(halfX, halfX.mul(0.74), abs(wx))
      .mul(smoothstep(halfY, halfY.mul(0.74), abs(wy)));

    const thermalHeave = sin(u.uTime.mul(0.42).mul(speed).add(aPos.w)).mul(1.15);
    const billowBreath = sin(u.uTime.mul(0.32).add(aPos.w.mul(1.7))).mul(0.085).add(1.0);
    const center = vec3(wx, wy.add(centerY), aPos.z.add(thermalHeave));

    const basis = billboardBasisPlate();
    const dynRoll = aSize.z.add(u.uTime.mul(0.032).mul(speed));
    const cR = cos(dynRoll);
    const sR = sin(dynRoll);
    const rx = positionLocal.x.mul(cR).sub(positionLocal.y.mul(sR)).mul(aSize.x).mul(billowBreath);
    const ry = positionLocal.x.mul(sR).add(positionLocal.y.mul(cR)).mul(aSize.y).mul(billowBreath);
    const rz = positionLocal.z.mul(aSize.y).mul(0.45);

    vUv.assign(uv());
    vMeta.assign(vec4(aPos.w, aSize.w, wrapFade, speed));
    vDepth.assign(aLook);

    return center
      .add(basis.right.mul(rx))
      .add(basis.up.mul(ry))
      .add(basis.towardCam.mul(rz));
  })();

  mat.colorNode = Fn(() => buildCloudFragment(createContext(u, false), u, vUv, vMeta, vDepth))();
  return mat;
}

/**
 * Fragment body for instanced cloud puffs. Combines internal vapor boiling
 * (differential wind-shear advection), vertical anvil profile shaping,
 * Beer-Powder transmittance, dual-lobe Henyey-Greenstein silver-lining
 * scattering, passing sun-break cloud shadows, and Rayleigh/Mie aerial
 * perspective so near cumulus banks billow and evolve continuously.
 */
function buildCloudFragment(
  ctx,
  u,
  vUvNode = uv(),
  vMetaNode = vec4(0, 1, 1, 1),
  vDepthNode = vec4(1, 0, 0.08, 0),
) {
  const fogDepth = negate(positionView.z);
  const seed = vMetaNode.x;
  const layerDensity = vMetaNode.y;
  const wrapFade = vMetaNode.z;
  const layerSpeed = vMetaNode.w;

  const sharp = vDepthNode.x;
  const layerHaze = vDepthNode.y;
  const nScale = vDepthNode.z;
  const rotAngle = vDepthNode.w;

  const p = vUvNode.sub(0.5).mul(2.0);
  const r2 = dot(p, p);
  const sunDir = normalize(u.uSunDir);
  const sun2 = normalize(u.uSunDir.xz);
  const drift = u.uWind.mul(u.uDrift).mul(u.uTime);
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.clouds.fog));

  // Per-instance rotated + scaled 3D noise coordinate with internal convective vapor boiling.
  const cA = cos(rotAngle);
  const sA = sin(rotAngle);
  const localRot = vec2(p.x.mul(cA).sub(p.y.mul(sA)), p.x.mul(sA).add(p.y.mul(cA)));
  const worldSample = positionWorld.xz.mul(nScale).add(vec2(positionWorld.y.mul(nScale.mul(1.1)), positionWorld.y.mul(nScale.mul(1.5))));
  const instanceOffset = vec2(seed.mul(7.13), seed.mul(4.37));
  const boilShift = vec2(u.uTime.mul(0.055), u.uTime.mul(-0.042)).mul(layerSpeed);
  const pc = worldSample.add(localRot.mul(0.85)).add(drift.mul(layerSpeed.mul(1.35))).add(boilShift).add(instanceOffset);

  const d = ctx.fbm(pc);
  // Differential wind-shear offset on the sunward optical-depth sample so cloud wisps evolve dynamically.
  const toward = ctx.fbm(pc.add(sun2.mul(0.28)).add(boilShift.mul(0.65)));

  // Vertical anvil density profile: fuller cumulus base, sculpted billowy crest.
  const puffTop = clamp(vUvNode.y, 0.0, 1.0);
  const anvilProfile = smoothstep(0.02, 0.24, puffTop).mul(float(1.0).sub(smoothstep(0.66, 0.98, puffTop).mul(0.45)));

  // Depth-tier sharpness: near layers cut crisper edges; far layers stay soft and wispy.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const thinShift = energy.mul(0.08);
  const envExp = mix(float(2.35), float(1.18), sharp);
  const puffEnv = pow(clamp(float(1.0).sub(r2), 0.0, 1.0), envExp);
  const loEdge = mix(float(0.22), float(0.37), sharp).add(thinShift);
  const hiEdge = mix(float(0.76), float(0.56), sharp).add(thinShift.mul(0.5));
  const cover = smoothstep(loEdge, hiEdge, d.mul(0.78).add(puffEnv.mul(0.28)).add(anvilProfile.mul(0.10)));

  // Beer-Powder transmittance + dual-lobe Henyey-Greenstein silver-lining scattering.
  const viewRay = normalize(positionWorld.sub(cameraPosition));
  const cosSun = clamp(dot(viewRay, sunDir), -1.0, 1.0);
  const phase = mix(hgPhase(cosSun, float(-0.25)), hgPhase(cosSun, float(0.65)), 0.72);
  const silverLining = clamp(phase.mul(0.28), 0.15, 1.85);

  // Organic domain-warped sun-break modulation (avoids straight shadow bars in top view).
  const sunBreak = sin(dot(positionWorld.xz, u.uWind).mul(0.014).add(d.mul(3.2)).sub(u.uTime.mul(0.24))).mul(0.07).add(0.96);

  const tau = max(toward.mul(2.35), 0.02);
  const beer = exp(tau.negate());
  const powder = float(1.0).sub(exp(tau.mul(-2.0))).mul(0.65).add(0.35);
  const lit = clamp(
    beer.mul(powder).mul(1.85).mul(sunBreak).add(d.sub(toward).mul(1.35)).add(puffTop.sub(0.45).mul(0.36)),
    0.0,
    1.0,
  );
  const crest = smoothstep(0.44, 0.78, d);
  const toPoint = normalize(positionWorld.xz.sub(cameraPosition.xz).add(1e-5));
  const sunAlign = max(dot(toPoint, sun2).mul(0.5).add(0.5), 0.0);

  const sunLit = u.uSunColor.mul(crest.mul(0.74).add(1.38));
  const midTone = vec3(0.56, 0.33, 0.43);
  const shade = mix(vec3(0.24, 0.16, 0.30), vec3(0.08, 0.06, 0.19), sharp);
  const cloud = mix(shade, midTone, smoothstep(0.0, 0.55, lit)).toVar();
  cloud.assign(mix(cloud, sunLit, smoothstep(0.32, 1.0, lit)));

  // Henyey-Greenstein backlit golden silver-lining rims on sharp near/mid banks.
  const edge = smoothstep(0.34, 0.46, d).mul(float(1.0).sub(smoothstep(0.46, 0.64, d)));
  cloud.addAssign(u.uSunColor.mul(edge).mul(silverLining).mul(sharp.mul(0.65).add(0.35)));

  // MIDI reactions: energy brightens crests (weighted by pitch balance) and sounding keys warm thin rims.
  const keyX = keyGlow(positionWorld.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  cloud.addAssign(u.uSunColor.mul(smoothstep(0.35, 1.0, lit)).mul(energy).mul(balance.mul(0.4).add(0.6)).mul(0.14));
  cloud.addAssign(vec3(1.0, 0.72, 0.45).mul(edge).mul(keyV).mul(energy).mul(0.16));

  // Graded Rayleigh/Mie aerial perspective combining per-tier haze with view distance.
  const aer = aerialPerspective(
    cloud,
    fogLin,
    fogDepth,
    viewRay.y,
    32.0,
    260.0,
    sunAlign,
    vec3(1.05, 0.56, 0.30),
    0.88,
  );
  const out = mix(aer, fogLin, clamp(layerHaze.mul(0.75), 0.0, 0.82));
  const fin = ctx.finish(out);
  const alpha = clamp(puffEnv.mul(cover).mul(layerDensity).mul(wrapFade).mul(float(1.0).sub(energy.mul(0.10))), 0.0, 1.0);
  return vec4(fin.rgb, alpha);
}

/** Populate one instanced cloud layer using asymmetric multi-scale clusters (zero uniform grid). */
function buildCloudLayerMesh(spec, layerIndex, radialSegs, rings, material) {
  const geo = createCloudPuffGeometry(radialSegs, rings);
  const count = spec.count;
  const posArr = new Float32Array(count * 4);
  const sizeArr = new Float32Array(count * 4);
  const boundsArr = new Float32Array(count * 4);
  const lookArr = new Float32Array(count * 4);

  const rand = makeRng(2131 + layerIndex * 1493);
  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.name = `clouds:layer:${spec.id}`;
  mesh.frustumCulled = false;
  mesh.renderOrder = spec.order;

  // Build asymmetric cluster centers with distinct weights & irregular spacing per layer.
  const clusters = CLUSTER_SEEDS.map(([cx, cy, w, zL], idx) => {
    const shiftX = ((layerIndex * 0.27 + idx * 0.13) % 1.0 - 0.5) * 0.22;
    const shiftY = ((layerIndex * 0.19 + idx * 0.29) % 1.0 - 0.5) * 0.22;
    return {
      x: Math.max(-0.46, Math.min(0.46, cx + shiftX)) * spec.spanX,
      y: Math.max(-0.44, Math.min(0.44, cy + shiftY)) * spec.spanY,
      w: w * (0.8 + rand() * 0.45),
      zLift: zL * spec.zJitter,
    };
  });

  const idMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    // Concentrate puffs into weighted asymmetric clusters plus 20% sparse outlier wisps.
    const inCluster = i < Math.floor(count * 0.8);
    let px; let py; let pz; let scaleMult;
    if (inCluster) {
      const c = clusters[i % clusters.length];
      const ang = rand() * Math.PI * 2;
      const rad = Math.pow(rand(), 0.7) * 0.16;
      px = c.x + Math.cos(ang) * rad * spec.spanX * c.w;
      py = c.y + Math.sin(ang) * rad * spec.spanY * c.w;
      const undulate = Math.sin(px * 0.017 + layerIndex * 1.4) * spec.zJitter * 0.55;
      pz = spec.z + c.zLift + undulate + (rand() - 0.5) * spec.zJitter;
      scaleMult = (0.55 + rand() * 0.95) * c.w;
    } else {
      px = (rand() - 0.5) * spec.spanX * 0.92;
      py = (rand() - 0.5) * spec.spanY * 0.92;
      pz = spec.z + (rand() - 0.5) * 1.8 * spec.zJitter;
      scaleMult = 0.45 + rand() * 0.75;
    }

    const sx = (spec.sx[0] + rand() * (spec.sx[1] - spec.sx[0])) * scaleMult;
    const sy = (spec.sy[0] + rand() * (spec.sy[1] - spec.sy[0])) * scaleMult;
    const roll = (rand() - 0.5) * Math.PI * 2;
    const dens = spec.density * (0.72 + rand() * 0.36);
    const seed = rand() * 100.0;
    const nScaleVar = spec.nScale * (0.72 + rand() * 0.62);
    const rotAngle = (rand() - 0.5) * Math.PI * 2;

    const o = i * 4;
    posArr.set([px, py, pz, seed], o);
    sizeArr.set([sx, sy, roll, dens], o);
    boundsArr.set([spec.spanX, spec.spanY, spec.centerY, spec.speed], o);
    lookArr.set([spec.sharp, spec.haze, nScaleVar, rotAngle], o);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aCloudPos', new THREE.InstancedBufferAttribute(posArr, 4));
  geo.setAttribute('aCloudSize', new THREE.InstancedBufferAttribute(sizeArr, 4));
  geo.setAttribute('aCloudBounds', new THREE.InstancedBufferAttribute(boundsArr, 4));
  geo.setAttribute('aCloudLook', new THREE.InstancedBufferAttribute(lookArr, 4));
  return mesh;
}

export class CloudsWorld extends World {
  static id = 'clouds';
  static label = BACKDROPS.clouds.label;
  static budget = budgetFor('clouds');
  static midiUniforms = Object.freeze(['uEnergy', 'uPitchBalance', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._cloudMaterial = null;
    this._layerMeshes = [];
    this._builtTier = -1;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('clouds:sky', SKY_RADIUS, buildCloudSky, this.uniforms));
    frame.add(createSunDiscMesh('clouds:sun', BACKDROPS.clouds.sun, SUN_DISTANCE, SUN_RADIUS, buildCloudSun, this.uniforms));
    this._cloudMaterial = createCloudLayerMaterial(this.uniforms);
    this._rebuildCloudLayers(this._tier);
  }

  _rebuildCloudLayers(tier) {
    const clamped = Math.max(0, Math.min(CLOUD_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._layerMeshes.length > 0) return;
    const frame = this.plateFrame();
    for (const old of this._layerMeshes) { frame.remove(old); old.geometry.dispose(); }
    this._layerMeshes.length = 0;
    const cfg = CLOUD_TIERS[clamped];
    for (const idx of cfg.layers) {
      const mesh = buildCloudLayerMesh(LAYER_SPECS[idx], idx, cfg.radialSegs, cfg.rings, this._cloudMaterial);
      frame.add(mesh);
      this._layerMeshes.push(mesh);
    }
    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(CLOUD_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildCloudLayers(clamped);
  }

  /** Zero-allocation per-frame hook (GPU vertex drift tracks uTime/uWind/uDrift directly). */
  update(_dt, _ctx) {}
  usage() { return measureBuilders([buildCloudSky, buildCloudSun, buildCloudFragment], this.uniforms); }
  cost() { return this.usage().cost; }

  dispose() {
    this._layerMeshes.length = 0;
    this._cloudMaterial = null;
    this._builtTier = -1;
    super.dispose();
  }
}
