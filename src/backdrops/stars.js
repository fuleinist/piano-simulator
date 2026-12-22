import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, attribute, cameraPosition, clamp, cos, dot, exp, float, floor,
  fract, fwidth, length, max, mix, normalize, positionLocal, positionWorld,
  pow, screenCoordinate, sin, smoothstep, uv, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import {
  createContext, hash12, keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import { World, billboardBasisPlate, createSkyDomeMesh, hexToSceneLinear, measureBuilders, setBloomEmissive } from './base.js';

// 3D cosmos in plate frame (+X across keys, +Y horizon = world -Z, +Z up = world +Y):
// sky dome with warm horizon dust, periodic procedural shooting stars & anchored
// sheet-panel glow, 3 undulating aurora-folded nebula layers, tilted Milky Way
// instanced ribbon, and 3 footprint-anti-aliased rotating star shells with
// atmospheric chromatic scintillation (uSpin).

const SKY_RADIUS = 560;
const GALACTIC_TILT = 0.6; // matches shader's 0.6 rad galactic plane tilt

/** Three concentric star shells: near (few, large, bright) to far (many, small, dim). */
const SHELL_SPECS = Object.freeze([
  { id: 'near', count: 320, rMin: 145, rMax: 215, sMin: 2.8, sMax: 5.6, bMin: 1.65, bMax: 3.10, order: 5 },
  { id: 'mid', count: 1400, rMin: 240, rMax: 330, sMin: 1.8, sMax: 3.5, bMin: 0.90, bMax: 1.95, order: 4 },
  { id: 'far', count: 4000, rMin: 350, rMax: 440, sMin: 1.25, sMax: 2.35, bMin: 0.42, bMax: 1.15, order: 3 },
]);

/** Three large soft warm nebula layers behind all star shells within front/perform/top arcs. */
const NEBULA_SPECS = Object.freeze([
  { id: 'upper-core', dir: [0.22, 0.96, 0.14], dist: 485, sx: 470, sy: 245, roll: 0.56, col: [0.76, 0.55, 0.40], alpha: 0.50, seed: 3.1 },
  { id: 'upper-warm', dir: [-0.26, 0.95, 0.15], dist: 495, sx: 410, sy: 215, roll: -0.44, col: [0.64, 0.49, 0.40], alpha: 0.38, seed: 11.7 },
  { id: 'lower-band', dir: [0.05, 0.92, -0.39], dist: 465, sx: 640, sy: 290, roll: 0.36, col: [0.58, 0.43, 0.33], alpha: 0.42, seed: 19.4 },
]);

/** Tier table: tier 2 drops the far star shell and all nebula billboards. */
const STAR_TIERS = Object.freeze([
  { shells: [0, 1, 2], farScale: 1.0, nebulaCount: 3, mwCount: 96 },
  { shells: [0, 1, 2], farScale: 0.65, nebulaCount: 2, mwCount: 68 },
  { shells: [0, 1], farScale: 0.0, nebulaCount: 0, mwCount: 48 },
]);

function makeRng(seed) {
  let s = seed | 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Rotate a plate-frame point around plate Z (world Y) by `angle = uTime * uSpin`. */
function spinPlatePoint(pt, angle) {
  const c = cos(angle);
  const s = sin(angle);
  return vec3(pt.x.mul(c).sub(pt.y.mul(s)), pt.x.mul(s).add(pt.y.mul(c)), pt.z);
}

/** Night sky dome with moonlight glow, periodic shooting stars, MIDI key-horizon bloom, and smooth haze. */
function buildStarSky(ctx, u) {
  const bg = BACKDROPS.stars.background;
  const topLin = hexToSceneLinear(bg.top);
  const midLin = hexToSceneLinear(bg.mid);
  const botLin = hexToSceneLinear(bg.bottom);
  const glowLin = hexToSceneLinear(bg.glow.color);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const s1 = smoothstep(0.0, 0.24, elev);
  const s2 = smoothstep(0.10, 0.68, elev);
  const lo = mix(vec3(...botLin), vec3(...midLin), s1);
  const skyLin = mix(lo, vec3(...topLin), s2).toVar();

  // Bright warm-ivory celestial glow anchored at the original sheet-panel position (x=0.18, y=0.85 -> pixel ~291,132).
  const moonDot = max(dot(dir, sunDir), 0.0);
  const moonHalo = pow(moonDot, 10.0).mul(0.24).add(pow(moonDot, 64.0).mul(0.35));
  const anchorDir = normalize(vec3(-0.435, 0.068, -0.898));
  const anchorDot = max(dot(dir, anchorDir), 0.0);
  const anchorHalo = pow(anchorDot, 18.0).mul(0.42).add(pow(anchorDot, 110.0).mul(1.65));
  const anchorCore = smoothstep(0.9993, 0.9999, anchorDot).mul(14.0).add(pow(anchorDot, 620.0).mul(6.5));
  const warmGlowTint = mix(vec3(...glowLin), vec3(1.0, 0.90, 0.76), 0.45);
  skyLin.addAssign(warmGlowTint.mul(moonHalo.add(anchorHalo)).mul(smoothstep(-0.02, 0.07, dir.y)));
  skyLin.addAssign(vec3(1.0, 0.97, 0.92).mul(anchorCore));

  // Periodic procedural shooting star gliding diagonally across the upper sky every ~7.5s.
  const meteorCycle = u.uTime.div(7.5);
  const meteorId = floor(meteorCycle);
  const meteorPhase = fract(meteorCycle);
  const meteorActive = smoothstep(0.0, 0.025, meteorPhase).mul(float(1.0).sub(smoothstep(0.14, 0.22, meteorPhase)));
  const mProg = clamp(meteorPhase.div(0.20), 0.0, 1.0);
  const mStartX = hash12(vec2(meteorId, 1.7)).sub(0.5).mul(1.1);
  const mStartY = hash12(vec2(meteorId, 4.3)).mul(0.24).add(0.18);
  const skyProj = vec2(dir.x.div(max(dir.z.negate(), 0.35)), dir.y.div(max(dir.z.negate(), 0.35)));
  const mDir = normalize(vec2(0.84, -0.54));
  const mPerp = vec2(mDir.y.negate(), mDir.x);
  const mHead = vec2(mStartX, mStartY).add(mDir.mul(mProg.mul(0.55)));
  const mRel = skyProj.sub(mHead);
  const mAlong = dot(mRel, mDir);
  const mAcross = abs(dot(mRel, mPerp));
  const tailLen = float(0.16);
  const tailMask = smoothstep(tailLen.negate(), 0.0, mAlong).mul(float(1.0).sub(smoothstep(0.0, 0.012, mAlong)));
  const meteorGlow = exp(mAcross.mul(mAcross).negate().mul(160000.0)).mul(tailMask).mul(meteorActive)
    .mul(smoothstep(0.06, 0.18, dir.y)).mul(smoothstep(0.1, 0.45, dir.z.negate()));
  skyLin.addAssign(vec3(0.92, 0.96, 1.0).mul(meteorGlow).mul(2.4));

  // Warm golden-amber cosmic dust ribbon hugging the horizon band (matching old stars horizon warmth).
  const dustAz = smoothstep(-0.95, -0.25, dir.x).mul(smoothstep(0.65, -0.20, dir.x)).mul(smoothstep(-0.1, 0.3, dir.z.negate()));
  const warmHorizonDust = exp(dir.y.add(0.035).mul(dir.y.add(0.035)).negate().mul(160.0)).mul(dustAz.mul(0.70).add(0.30));
  skyLin.addAssign(vec3(0.42, 0.25, 0.13).mul(warmHorizonDust).mul(0.48));

  // MIDI: faint cool-silver bloom above the sounding keys along the horizon band.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  const horizonBand = exp(dir.y.mul(dir.y).mul(-38.0)).mul(smoothstep(-0.15, 0.35, dir.z.negate()));
  const projX = dir.x.div(max(dir.z.negate(), 0.25)).mul(33.0);
  const inSpan = smoothstep(-28.0, -24.0, projX).mul(smoothstep(28.0, 24.0, projX));
  const keyV = clamp(ctx.sampleKey(vec2(keyGlow(projX), 0.5)).r, 0.0, 1.0);
  skyLin.addAssign(vec3(0.42, 0.62, 1.0).mul(horizonBand).mul(inSpan).mul(keyV).mul(energy.mul(0.65).add(0.35)).mul(0.24));
  skyLin.addAssign(vec3(0.14, 0.20, 0.44).mul(horizonBand).mul(sustain).mul(0.08));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  // Smooth graded haze band centered at dir.y = 0 keeps the horizon seamless into BACKDROPS.stars.fog.
  const hazeBell = exp(dir.y.mul(dir.y).negate().mul(62.0));
  const col = mix(skySrgb, u.uFogColor, hazeBell.mul(0.84));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/**
 * Nebula / aurora curtain fragment shader: FBM cosmic clouds modulated by a
 * multi-harmonic rippling volumetric aurora fold (raymarched-aurora-curtains
 * inspiration) with chromatic altitude stratification driven by uSustain & uEnergy.
 */
function buildNebulaFragment(ctx, u, vUvNode = uv(), vColorNode = vec3(0.45, 0.38, 0.48), vParamsNode = vec3(0.55, 3.1, 1.0)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  const r2 = dot(p, p);
  const env = pow(clamp(float(1.0).sub(r2), 0.0, 1.0), 1.55);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const horizonFade = smoothstep(0.012, 0.14, abs(dir.y));

  const slowDrift = vec2(u.uTime.mul(0.032), u.uTime.mul(-0.022));
  const n = ctx.fbm(vUvNode.mul(2.6).add(vec2(vParamsNode.y, vParamsNode.y.mul(0.63))).add(slowDrift));

  // Multi-harmonic rippling aurora curtain fold that undulates smoothly across the night sky.
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const wave1 = sin(vUvNode.x.mul(9.5).add(n.mul(4.2)).sub(u.uTime.mul(0.55))).mul(0.5).add(0.5);
  const wave2 = sin(vUvNode.x.mul(16.0).sub(n.mul(2.6)).add(u.uTime.mul(0.85))).mul(0.5).add(0.5);
  const curtainWave = wave1.mul(0.65).add(wave2.mul(0.35));
  const curtainBand = exp(p.y.sub(0.08).mul(p.y.sub(0.08)).negate().mul(2.6)).mul(curtainWave.mul(0.46).add(0.54));
  const wisp = smoothstep(0.18, 0.78, n).mul(env).mul(mix(float(1.0), curtainBand.mul(1.30), sustain.mul(0.42).add(0.28)));

  // Subtle chromatic altitude tint: warm amber-rose core shifting toward deep violet-indigo aloft.
  const altCol = mix(vColorNode, vec3(0.36, 0.44, 0.78), smoothstep(0.35, 0.92, vUvNode.y).mul(0.38));
  const nebLin = altCol.mul(wisp).mul(float(0.48).add(sustain.mul(0.22)).add(energy.mul(0.12)));
  const cBase = toSRGB(toneFit(nebLin, u.uExposure));
  const alpha = clamp(wisp.mul(vParamsNode.x).mul(horizonFade), 0.0, 1.0);
  return vec4(cBase, alpha);
}

/** Milky Way instanced ribbon fragment shader: broad luminous dust + warm rose-gold core. */
function buildMilkyWayFragment(ctx, u, vUvNode = uv(), vMetaNode = vec4(0.5, 1.0, 0.0, 0.42)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  const r2 = dot(p, p);
  const env = pow(clamp(float(1.0).sub(r2), 0.0, 1.0), 1.50);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const horizonFade = smoothstep(0.012, 0.12, abs(dir.y));

  const coreFactor = vMetaNode.x;
  const seed = vMetaNode.y;
  const rotA = vMetaNode.z;
  const opacity = vMetaNode.w;

  const cA = cos(rotA);
  const sA = sin(rotA);
  const pRot = vec2(p.x.mul(cA).sub(p.y.mul(sA)), p.x.mul(sA).add(p.y.mul(cA)));
  const dust = smoothstep(0.30, 0.72, ctx.fbm(pRot.mul(1.65).add(vec2(seed.mul(3.7), seed.mul(2.1)))));

  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const glow = mix(vec3(0.46, 0.36, 0.38), vec3(1.12, 0.78, 0.48), coreFactor);
  const density = env.mul(float(1.0).sub(dust.mul(0.68)));
  const mwLin = glow.mul(density).mul(float(0.62).add(sustain.mul(0.22)).add(energy.mul(0.14)));
  const cBase = toSRGB(toneFit(mwLin, u.uExposure));
  const alpha = clamp(density.mul(opacity).mul(horizonFade), 0.0, 1.0);
  return vec4(cBase, alpha);
}

/**
 * Star shell fragment shader: ray-bundle footprint anti-aliased pinpoint core
 * (fwidth-clamped radius + energy-conserving gain so distant stars never
 * shimmer during camera orbit), atmospheric chromatic scintillation, soft halo,
 * sustain twinkle, and energy / key bloom.
 */
function buildStarFragment(ctx, u, vUvNode = uv(), vLookNode = vec4(0.5, 0.0, 2.0, 1.0)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  const r = length(p);
  const fw = clamp(fwidth(r), 0.0, 0.35);
  const coreInner = float(0.06);
  const coreOuter = max(float(0.28), coreInner.add(fw.mul(1.4)));
  const energyConserve = float(1.0).div(float(1.0).add(fw.mul(2.8)));
  const core = float(1.0).sub(smoothstep(coreInner, coreOuter, r)).mul(energyConserve);
  const halo = exp(r.mul(r).negate().mul(8.5)).mul(0.48).mul(float(1.0).sub(smoothstep(0.45, 1.0, r)));

  const dir = normalize(positionWorld.sub(cameraPosition));
  const horizonFade = smoothstep(0.008, 0.075, abs(dir.y));

  const temp = vLookNode.x;
  const phase = vLookNode.y;
  const speed = vLookNode.z;
  const baseBright = vLookNode.w;

  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  const keyX = keyGlow(positionWorld.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);

  // Real atmospheric scintillation: stronger twinkle & slight chromatic dispersion closer to the horizon.
  const lowAirMass = float(1.0).sub(smoothstep(0.05, 0.45, abs(dir.y)));
  const twWave = sin(u.uTime.mul(speed).add(phase));
  const twDepth = float(0.18).add(lowAirMass.mul(0.18)).add(sustain.mul(0.22));
  const twinkle = float(1.0).sub(twDepth.mul(float(0.5).sub(twWave.mul(0.5))));
  const bright = baseBright.mul(twinkle).mul(float(1.0).add(energy.mul(0.45)).add(keyV.mul(0.30)));

  const chromaShift = clamp(temp.add(twWave.mul(lowAirMass).mul(0.18)), 0.0, 1.0);
  const tint = mix(vec3(0.68, 0.82, 1.0), vec3(1.0, 0.84, 0.62), chromaShift);
  const starLin = tint.mul(core.add(halo.mul(float(1.0).add(sustain.mul(0.35))))).mul(bright).mul(horizonFade);
  const cBase = toSRGB(toneFit(starLin, u.uExposure));
  const alpha = clamp(core.add(halo).mul(horizonFade), 0.0, 1.0);
  return vec4(cBase, alpha);
}

/** Build one large slow-drifting nebula billboard mesh rotating at uSpin. */
function createNebulaMesh(spec, u) {
  const vUv = varying(uv(), 'vNebUv');
  const mat = new MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: true, fog: false,
    toneMapped: false, lights: false, blending: THREE.AdditiveBlending,
  });
  const len = Math.hypot(...spec.dir) || 1;
  const baseCenter = vec3((spec.dir[0] / len) * spec.dist, (spec.dir[1] / len) * spec.dist, (spec.dir[2] / len) * spec.dist);
  const cR = Math.cos(spec.roll);
  const sR = Math.sin(spec.roll);

  mat.positionNode = Fn(() => {
    const angle = u.uTime.mul(u.uSpin);
    const center = spinPlatePoint(baseCenter, angle);
    const basis = billboardBasisPlate();
    const rx = positionLocal.x.mul(cR).sub(positionLocal.y.mul(sR)).mul(spec.sx);
    const ry = positionLocal.x.mul(sR).add(positionLocal.y.mul(cR)).mul(spec.sy);
    vUv.assign(uv());
    return center.add(basis.right.mul(rx)).add(basis.up.mul(ry));
  })();

  const colNode = vec3(...spec.col);
  const paramsNode = vec3(spec.alpha, spec.seed, 1.0);
  mat.colorNode = Fn(() => buildNebulaFragment(createContext(u, false), u, vUv, colNode, paramsNode))();

  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1, 2, 2), mat);
  mesh.name = `stars:nebula:${spec.id}`;
  mesh.renderOrder = -6;
  mesh.frustumCulled = false;
  return mesh;
}

/** Map galactic (lon, lat) onto the tilted galactic great circle visible in front, perform & top. */
function galacticToPlateDir(lon, lat) {
  const cl = Math.cos(lat);
  const gx = Math.cos(lon) * cl;
  const gy = Math.sin(lon) * cl;
  const gz = Math.sin(lat);
  // Tilted ~0.6 rad so the Milky Way sweeps diagonally across both upper front sky and lower cosmos.
  const cT = Math.cos(GALACTIC_TILT);
  const sT = Math.sin(GALACTIC_TILT);
  const py0 = gy * cT - gz * sT;
  const pz0 = gy * sT + gz * cT;
  const yaw = -0.35;
  return [
    gx * Math.cos(yaw) - py0 * Math.sin(yaw),
    gx * Math.sin(yaw) + py0 * Math.cos(yaw),
    pz0,
  ];
}

/** Build the tilted Milky Way instanced billboard ribbon rotating at uSpin. */
function createMilkyWayMesh(count, u) {
  const vUv = varying(uv(), 'vMwUv');
  const vMeta = varying(vec4(0.5, 1.0, 0.0, 0.42), 'vMwMeta');
  const mat = new MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: true, fog: false,
    toneMapped: false, lights: false, blending: THREE.AdditiveBlending,
  });

  mat.positionNode = Fn(() => {
    const aPos = attribute('aMwPos', 'vec4');
    const aSize = attribute('aMwSize', 'vec4');
    const aMeta = attribute('aMwMeta', 'vec4');
    const angle = u.uTime.mul(u.uSpin);
    const center = spinPlatePoint(aPos.xyz, angle);
    const basis = billboardBasisPlate();
    const cR = cos(aSize.z);
    const sR = sin(aSize.z);
    const rx = positionLocal.x.mul(cR).sub(positionLocal.y.mul(sR)).mul(aSize.x);
    const ry = positionLocal.x.mul(sR).add(positionLocal.y.mul(cR)).mul(aSize.y);
    vUv.assign(uv());
    vMeta.assign(aMeta);
    return center.add(basis.right.mul(rx)).add(basis.up.mul(ry));
  })();

  mat.colorNode = Fn(() => buildMilkyWayFragment(createContext(u, false), u, vUv, vMeta))();

  const geo = new THREE.PlaneGeometry(1, 1);
  const posArr = new Float32Array(count * 4);
  const sizeArr = new Float32Array(count * 4);
  const metaArr = new Float32Array(count * 4);
  const rand = makeRng(4901);

  const mesh = new THREE.InstancedMesh(geo, mat, count);
  mesh.name = 'stars:milkyway';
  mesh.renderOrder = -3;
  mesh.frustumCulled = false;

  const idMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    // 65% along the main tilted galactic ring + 35% sweeping across the lower cosmos under the piano.
    let px; let py; let pz; let coreFactor;
    if (i < Math.floor(count * 0.65)) {
      const lon = (i / Math.floor(count * 0.65)) * Math.PI * 2 + (rand() - 0.5) * 0.16;
      const lat = (rand() - 0.5) * 0.36;
      [px, py, pz] = galacticToPlateDir(lon, lat);
      coreFactor = Math.exp(-lat * lat * 14.0) * (0.52 + 0.48 * Math.cos(lon - 1.25));
    } else {
      const t = ((i - Math.floor(count * 0.65)) / Math.max(1, count - Math.floor(count * 0.65))) * 1.9 - 0.9;
      const dx = t * 0.88 + (rand() - 0.5) * 0.18;
      const dy = 0.80 + (rand() - 0.5) * 0.24;
      const dz = -0.38 - t * 0.12 + (rand() - 0.5) * 0.12;
      const len = Math.hypot(dx, dy, dz) || 1;
      px = dx / len; py = dy / len; pz = dz / len;
      coreFactor = Math.exp(-t * t * 1.1) * (0.68 + rand() * 0.32);
    }

    const r = 390 + rand() * 50;
    const sx = 95 + rand() * 95;
    const sy = 58 + rand() * 62;
    const roll = (rand() - 0.5) * Math.PI * 2;
    const isLower = i >= Math.floor(count * 0.65);
    const opacity = isLower ? (0.15 + 0.14 * Math.max(0, coreFactor)) : (0.28 + 0.28 * Math.max(0, coreFactor));

    const o = i * 4;
    posArr.set([px * r, py * r, pz * r, 0], o);
    sizeArr.set([sx, sy, roll, 0], o);
    metaArr.set([Math.max(0, Math.min(1, coreFactor)), rand() * 50, roll, opacity], o);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aMwPos', new THREE.InstancedBufferAttribute(posArr, 4));
  geo.setAttribute('aMwSize', new THREE.InstancedBufferAttribute(sizeArr, 4));
  geo.setAttribute('aMwMeta', new THREE.InstancedBufferAttribute(metaArr, 4));
  return mesh;
}

/** Shared star shell node material rotating all shells smoothly at uSpin. */
function createStarShellMaterial(u) {
  const vUv = varying(uv(), 'vStarUv');
  const vLook = varying(vec4(0.5, 0.0, 2.0, 1.0), 'vStarLook');
  const mat = new MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: true, fog: false,
    toneMapped: false, lights: false, blending: THREE.AdditiveBlending,
  });

  mat.positionNode = Fn(() => {
    const aPos = attribute('aStarPos', 'vec4');
    const aLook = attribute('aStarLook', 'vec4');
    const angle = u.uTime.mul(u.uSpin);
    const center = spinPlatePoint(aPos.xyz, angle);
    const basis = billboardBasisPlate();
    const sz = aPos.w;
    vUv.assign(uv());
    vLook.assign(aLook);
    return center.add(basis.right.mul(positionLocal.x.mul(sz))).add(basis.up.mul(positionLocal.y.mul(sz)));
  })();

  mat.colorNode = Fn(() => buildStarFragment(createContext(u, false), u, vUv, vLook))();
  setBloomEmissive(mat, Fn(() => {
    const r = length(vUv.sub(0.5).mul(2.0));
    const core = float(1.0).sub(smoothstep(0.08, 0.45, r));
    const fade = smoothstep(0.01, 0.08, abs(normalize(positionWorld.sub(cameraPosition)).y));
    const tint = mix(vec3(0.72, 0.84, 1.0), vec3(1.0, 0.86, 0.64), vLook.x);
    return vec4(tint.mul(core).mul(vLook.w).mul(0.72).mul(fade), clamp(core.mul(fade), 0.0, 1.0));
  })());
  return mat;
}

/** Build one concentric star shell InstancedMesh concentrated near the tilted Milky Way plane. */
function createStarShellMesh(spec, count, shellIndex, material) {
  const geo = new THREE.PlaneGeometry(1, 1);
  const posArr = new Float32Array(count * 4);
  const lookArr = new Float32Array(count * 4);
  const rand = makeRng(7307 + shellIndex * 1811);

  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.name = `stars:shell:${spec.id}`;
  mesh.renderOrder = spec.order;
  mesh.frustumCulled = false;

  const idMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    let dx; let dy; let dz;
    if (rand() < 0.58) {
      const lon = rand() * Math.PI * 2;
      const lat = (rand() - 0.5) * 0.52 * (rand() < 0.6 ? 0.45 : 1.0);
      [dx, dy, dz] = galacticToPlateDir(lon, lat);
    } else {
      const z = rand() * 2 - 1;
      const a = rand() * Math.PI * 2;
      const rxy = Math.sqrt(Math.max(0, 1 - z * z));
      dx = Math.cos(a) * rxy; dy = Math.sin(a) * rxy; dz = z;
    }

    const radius = spec.rMin + rand() * (spec.rMax - spec.rMin);
    const size = spec.sMin + Math.pow(rand(), 2.0) * (spec.sMax - spec.sMin);
    const bright = spec.bMin + Math.pow(rand(), 1.6) * (spec.bMax - spec.bMin);
    const o = i * 4;
    posArr.set([dx * radius, dy * radius, dz * radius, size], o);
    lookArr.set([rand(), rand() * 62.83, 1.2 + rand() * 2.8, bright], o);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aStarPos', new THREE.InstancedBufferAttribute(posArr, 4));
  geo.setAttribute('aStarLook', new THREE.InstancedBufferAttribute(lookArr, 4));
  return mesh;
}

export class StarsWorld extends World {
  static id = 'stars';
  static label = BACKDROPS.stars.label;
  static budget = budgetFor('stars');
  static midiUniforms = Object.freeze(['uEnergy', 'uSustain', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._starMaterial = null;
    this._tierMeshes = [];
    this._builtTier = -1;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    const sky = createSkyDomeMesh('stars:sky', SKY_RADIUS, buildStarSky, this.uniforms);
    setBloomEmissive(sky.material, Fn(() => {
      const d = max(dot(normalize(positionWorld.sub(cameraPosition)), normalize(vec3(-0.435, 0.068, -0.898))), 0.0);
      return vec4(vec3(1.0, 0.94, 0.84).mul(pow(d, 220.0).mul(2.2)), 1.0);
    })());
    frame.add(sky);
    this._starMaterial = createStarShellMaterial(this.uniforms);
    this._rebuildTierContent(this._tier);
  }

  _rebuildTierContent(tier) {
    const clamped = Math.max(0, Math.min(STAR_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._tierMeshes.length > 0) return;
    const frame = this.plateFrame();
    for (const old of this._tierMeshes) {
      frame.remove(old);
      old.geometry.dispose();
      if (old.material && old.material !== this._starMaterial) old.material.dispose();
    }
    this._tierMeshes.length = 0;
    const cfg = STAR_TIERS[clamped];
    const add = (m) => { frame.add(m); this._tierMeshes.push(m); };
    for (let i = 0; i < cfg.nebulaCount; i++) add(createNebulaMesh(NEBULA_SPECS[i], this.uniforms));
    add(createMilkyWayMesh(cfg.mwCount, this.uniforms));
    for (const sIdx of cfg.shells) {
      const spec = SHELL_SPECS[sIdx];
      const count = sIdx === 2 ? Math.max(1, Math.round(spec.count * cfg.farScale)) : spec.count;
      add(createStarShellMesh(spec, count, sIdx, this._starMaterial));
    }
    this._builtTier = clamped;
  }

  setTier(tier) {
    this._tier = Math.max(0, Math.min(STAR_TIERS.length - 1, tier | 0));
    if (this._built && !this._disposed) this._rebuildTierContent(this._tier);
  }

  /** Zero-allocation per-frame hook (GPU celestial rotation tracks uTime * uSpin directly). */
  update(_dt, _ctx) {}
  usage() { return measureBuilders([buildStarSky, buildNebulaFragment, buildMilkyWayFragment, buildStarFragment], this.uniforms); }
  cost() { return this.usage().cost; }
  dispose() { this._tierMeshes.length = 0; this._starMaterial = null; this._builtTier = -1; super.dispose(); }
}
