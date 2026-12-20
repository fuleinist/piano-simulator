import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, atan, attribute, cameraPosition, clamp, cos, dot, exp, float, fract,
  fwidth, length, max, mix, negate, normalize, positionLocal, positionView,
  positionWorld, pow, screenCoordinate, sin, smoothstep, sqrt, uv, varying,
  vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor } from '../backdroppolicy.js';
import {
  BOARD_W, X_MIN, createContext, hash12, keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, hexToSceneLinear, measureBuilders, setBloomEmissive,
} from './base.js';

// Dynamic 3D Van Gogh "Starry Night" oil-painting world built inside the plate's
// own coordinate frame (+X across the keyboard, +Y toward the horizon = world -Z,
// +Z up = world +Y, origin at y = PLATE_Y). Comprises:
//   - Deep Prussian/ultramarine Starry Night sky dome with flowing wind bands
//     and rippling golden celestial halos fading into BACKDROPS.impasto.fog
//   - Sculpted 3D oil-paint underpainting & vortex relief slabs (a ground canvas
//     beneath the piano for top/close views + a concave panoramic canvas and
//     depth-staggered vortex & orb relief medallions for front/perform/side views)
//   - Thousands of GPU-advected curved 3D instanced impasto brushstroke ribbons
//     tracing multi-step RK2 streamlines through breathing twin interlocking
//     spirals, sweeping luminous horizon waves, and concentric orbiting golden
//     celestial star/moon halos with calligraphic pressure waves, serpentine
//     sway, bristle-groove relief, dual-pigment loading, and selective MRT bloom.

const SKY_RADIUS = 560;
const FLOW_ASPECT = 1.65;

// Panoramic curved canvas amphitheater framing front, perform, and side views.
const PAN_CX = 0.0;
const PAN_CY = 186.0;
const PAN_CZ = 62.0;
const PAN_RX = 380.0;
const PAN_RY = 124.0;
const PAN_PITCH = 1.38;
const PAN_BOW = 0.00038;

// Deep swirling ground canvas beneath the piano framing top and close views.
const GND_CX = 0.0;
const GND_CY = 12.0;
const GND_CZ = -2.8;
const GND_RX = 88.0;
const GND_RY = 56.0;

// Iconic Starry Night feature coordinates in normalized canvas space (nx, ny).
const VORTEX_MAIN_NX = -0.22;
const VORTEX_MAIN_NY = 0.04;
const VORTEX_SUB_NX = 0.24;
const VORTEX_SUB_NY = -0.34;
const ORB_MAIN_NX = 0.34;
const ORB_MAIN_NY = 0.34;
const ORB_TOP_NX = 0.04;
const ORB_TOP_NY = 0.78;

/** Five sculpted 3D Starry Night underpainting & vortex relief slabs. */
const SLAB_SPECS = Object.freeze([
  { id: 'ground', cx: 0, cy: 14, cz: -3.4, rx: 380, ry: 380, rot: 0.0, pitch: 0.0, yaw: 0.0, bow: 0.0, relief: 1.55, freq: 0.14, seed: 1.3, depth: 0.0, warm: 0.0, isGround: 1, isOrb: 0, order: 1 },
  { id: 'backdrop', cx: PAN_CX, cy: PAN_CY + 4.0, cz: PAN_CZ, rx: 400, ry: 136, rot: 0.0, pitch: PAN_PITCH, yaw: 0.0, bow: PAN_BOW, relief: 2.95, freq: 0.16, seed: 4.7, depth: 0.44, warm: -0.18, isGround: 0, isOrb: 0, order: 2 },
  { id: 'vortex-main', cx: PAN_CX + VORTEX_MAIN_NX * PAN_RX, cy: PAN_CY - 3.0, cz: PAN_CZ + VORTEX_MAIN_NY * PAN_RY, rx: 112, ry: 88, rot: 0.16, pitch: PAN_PITCH - 0.02, yaw: 0.12, bow: PAN_BOW * 0.65, relief: 3.75, freq: 0.19, seed: 9.4, depth: 0.72, warm: -0.04, isGround: 0, isOrb: 0, order: 3 },
  { id: 'vortex-sub', cx: PAN_CX + VORTEX_SUB_NX * PAN_RX, cy: PAN_CY - 4.0, cz: PAN_CZ + VORTEX_SUB_NY * PAN_RY, rx: 78, ry: 60, rot: -0.24, pitch: PAN_PITCH - 0.04, yaw: -0.14, bow: PAN_BOW * 0.55, relief: 3.35, freq: 0.21, seed: 15.2, depth: 0.80, warm: 0.06, isGround: 0, isOrb: 0, order: 4 },
  { id: 'orb-halo', cx: PAN_CX + ORB_MAIN_NX * PAN_RX, cy: PAN_CY - 5.0, cz: PAN_CZ + ORB_MAIN_NY * PAN_RY, rx: 56, ry: 56, rot: 0.0, pitch: PAN_PITCH, yaw: -0.08, bow: 0.0, relief: 2.45, freq: 0.20, seed: 22.8, depth: 0.96, warm: 0.95, isGround: 0, isOrb: 1, order: 5 },
]);

/**
 * Adaptive quality tiers (0 = desktop high, 1 = mid/tablet, 2 = low/weak GPU).
 * Tier 0 total: 9 objects / ~95,696 triangles / 0 particles (ceiling 30 / 100,000 / 0).
 * Tier 2 total: 6 objects / ~7,252 triangles / 0 particles.
 */
const IMPASTO_TIERS = Object.freeze([
  { slabs: [0, 1, 2, 3, 4], radialSegs: 24, angularSegs: 48, skyStrokes: 1380, groundStrokes: 860, orbStrokes: 360, segU: 8, segV: 2 },
  { slabs: [0, 1, 2, 4], radialSegs: 18, angularSegs: 36, skyStrokes: 800, groundStrokes: 500, orbStrokes: 200, segU: 6, segV: 2 },
  { slabs: [0, 1], radialSegs: 12, angularSegs: 24, skyStrokes: 360, groundStrokes: 220, orbStrokes: 90, segU: 4, segV: 1 },
]);

// Reference Starry Night oil-paint palette (pre-converted to scene-linear RGB).
const PALETTE = Object.freeze({
  deepPrussian: hexToSceneLinear(0x05133a),
  midnightIndigo: hexToSceneLinear(0x0b2562),
  ultramarine: hexToSceneLinear(0x133c84),
  cobalt: hexToSceneLinear(0x1f59a8),
  brightCobalt: hexToSceneLinear(0x2870bc),
  cerulean: hexToSceneLinear(0x549bc9),
  iceCyan: hexToSceneLinear(0x9cd1e3),
  paleMint: hexToSceneLinear(0xcfe8e4),
  creamWhite: hexToSceneLinear(0xf2f2d8),
  slateOchre: hexToSceneLinear(0x697c76),
  mutedOlive: hexToSceneLinear(0x8e9b86),
  warmGold: hexToSceneLinear(0xf2c952),
  chromeYellow: hexToSceneLinear(0xf9df72),
  butterCore: hexToSceneLinear(0xfffbe0),
});

function makeRng(seed) {
  let s = seed | 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function lerpRgb(a, b, t, jitter = 0) {
  const k = Math.max(0, Math.min(1, t));
  const j = 1 + jitter;
  return [
    Math.max(0, (a[0] + (b[0] - a[0]) * k) * j),
    Math.max(0, (a[1] + (b[1] - a[1]) * k) * j),
    Math.max(0, (a[2] + (b[2] - a[2]) * k) * j),
  ];
}

/** Deterministic per-slab multi-harmonic lobed radius so no rectangle edge ever appears. */
function slabOutlineRadius(theta, seed, isGround) {
  if (isGround) return 1.0;
  const h2 = 0.12 * Math.sin(2.0 * theta + seed * 1.7);
  const h3 = 0.08 * Math.cos(3.0 * theta - seed * 2.3);
  const h4 = 0.05 * Math.sin(4.0 * theta + seed * 3.1);
  const h5 = 0.03 * Math.cos(5.0 * theta - seed * 0.9);
  return 0.91 + h2 + h3 + h4 + h5;
}

/**
 * Time-breathing analytical twin-vortex curl field matching Van Gogh's Starry
 * Night sky swirls: giant clockwise left-center vortex, tighter lower-right
 * counter-curling spiral, upper-right celestial orb deflection, sweeping
 * connecting sky current, and rolling luminous lower-horizon waves.
 */
function evalStarryFlow(p, t = float(0.0)) {
  // Subtle organic breathing of vortex centres so streamlines gently sway over time.
  const sway1 = vec2(sin(t.mul(0.06)).mul(0.035), cos(t.mul(0.05)).mul(0.028));
  const sway2 = vec2(cos(t.mul(0.07)).mul(0.030), sin(t.mul(0.06)).mul(0.026));

  const c1 = vec2(VORTEX_MAIN_NX * FLOW_ASPECT, VORTEX_MAIN_NY).add(sway1);
  const d1 = p.sub(c1);
  const r1 = length(d1).add(0.015);
  const cw1 = vec2(d1.y, d1.x.negate()).div(r1);
  const in1 = d1.negate().div(r1);
  const pulse1 = float(1.45).add(sin(t.mul(0.10)).mul(0.12));
  const w1 = exp(r1.mul(r1).negate().mul(1.02));
  const v1 = cw1.add(in1.mul(0.12)).mul(w1).mul(pulse1);

  const c2 = vec2(VORTEX_SUB_NX * FLOW_ASPECT, VORTEX_SUB_NY).add(sway2);
  const d2 = p.sub(c2);
  const r2 = length(d2).add(0.015);
  const cw2 = vec2(d2.y, d2.x.negate()).div(r2);
  const in2 = d2.negate().div(r2);
  const pulse2 = float(1.32).add(cos(t.mul(0.11)).mul(0.12));
  const w2 = exp(r2.mul(r2).negate().mul(2.35));
  const v2 = cw2.add(in2.mul(0.16)).mul(w2).mul(pulse2);

  const c3 = vec2(ORB_MAIN_NX * FLOW_ASPECT, ORB_MAIN_NY);
  const d3 = p.sub(c3);
  const r3 = length(d3).add(0.015);
  const ccw3 = vec2(d3.y.negate(), d3.x).div(r3);
  const w3 = exp(r3.mul(r3).negate().mul(5.6));
  const v3 = ccw3.mul(w3).mul(1.0);

  // Travelling sinusoidal wind current braiding the sky spirals together.
  const waveY = cos(p.x.mul(1.65).add(0.55).sub(t.mul(0.07))).mul(0.38)
    .add(sin(p.y.mul(2.3).add(t.mul(0.055))).mul(0.12));
  const baseFlow = vec2(0.62, waveY);

  const vel = v1.add(v2).add(v3).add(baseFlow.mul(0.54));
  const swirlDir = vel.div(length(vel).add(1e-4));

  // Smoothly transition into rolling luminous waves along the lower horizon band.
  const horizonMask = smoothstep(-0.50, -0.84, p.y);
  const hSlope = cos(p.x.mul(2.05).sub(t.mul(0.09))).mul(0.28).add(0.16);
  const hVec = vec2(float(0.96), hSlope);
  const horizonDir = hVec.div(length(hVec).add(1e-4));

  const blended = mix(swirlDir, horizonDir, horizonMask);
  return blended.div(length(blended).add(1e-4));
}

/**
 * Build one organic non-rectangular sculpted paint slab geometry in plate coordinates.
 * Upper panoramic slabs bow concavely toward the camera so front, perform, and side
 * views wrap seamlessly into the Starry Night canvas.
 */
function createPaintSlabGeometry(spec, radialSegs, angularSegs) {
  const ringVerts = angularSegs + 1;
  const vertCount = 1 + radialSegs * ringVerts;
  const positions = new Float32Array(vertCount * 3);
  const slabMeta = new Float32Array(vertCount * 4); // rNorm, seed, depthFactor, isGround
  const slabStyle = new Float32Array(vertCount * 4); // reliefScale, warmBias, rotAngle, freq
  const slabUv = new Float32Array(vertCount * 4); // localX, localY, pitch, yaw
  const indices = [];

  const cR = Math.cos(spec.rot);
  const sR = Math.sin(spec.rot);
  const cP = Math.cos(spec.pitch);
  const sP = Math.sin(spec.pitch);
  const cY = Math.cos(spec.yaw);
  const sY = Math.sin(spec.yaw);

  const uAxis = [cY, sY, 0];
  const vAxis = [-sY * cP, cY * cP, sP];
  const nAxis = [sY * sP, -cY * sP, cP];

  const setVert = (idx, lx, ly, rNorm, baseLift) => {
    const rx = lx * cR - ly * sR;
    const ry = lx * sR + ly * cR;
    const bowLift = spec.bow * rx * rx;
    const lift = baseLift + bowLift;
    const px = spec.cx + uAxis[0] * rx + vAxis[0] * ry + nAxis[0] * lift;
    const py = spec.cy + uAxis[1] * rx + vAxis[1] * ry + nAxis[1] * lift;
    const pz = spec.cz + uAxis[2] * rx + vAxis[2] * ry + nAxis[2] * lift;
    const o3 = idx * 3;
    positions[o3] = px;
    positions[o3 + 1] = py;
    positions[o3 + 2] = pz;
    const o4 = idx * 4;
    slabMeta[o4] = rNorm;
    slabMeta[o4 + 1] = spec.seed;
    slabMeta[o4 + 2] = spec.depth;
    slabMeta[o4 + 3] = spec.isGround;
    slabStyle[o4] = spec.relief;
    slabStyle[o4 + 1] = spec.warm;
    slabStyle[o4 + 2] = spec.rot;
    slabStyle[o4 + 3] = spec.freq;
    slabUv[o4] = lx;
    slabUv[o4 + 1] = ly;
    slabUv[o4 + 2] = spec.pitch;
    slabUv[o4 + 3] = spec.yaw;
  };

  const centerLift = spec.isGround ? 0.0 : spec.relief * 0.45;
  setVert(0, 0, 0, 0, centerLift);

  let cursor = 1;
  for (let r = 1; r <= radialSegs; r++) {
    const t = r / radialSegs;
    const radialStretch = spec.isGround ? (t * 0.24 + t * t * t * 0.76) : Math.pow(t, 1.04);
    const dome = spec.isGround ? 0.0 : Math.pow(Math.max(0, 1 - t * t), 0.75) * spec.relief * 0.45;
    for (let a = 0; a <= angularSegs; a++) {
      const theta = (a / angularSegs) * Math.PI * 2;
      const lobe = slabOutlineRadius(theta, spec.seed, spec.isGround);
      const lx = Math.cos(theta) * spec.rx * radialStretch * lobe;
      const ly = Math.sin(theta) * spec.ry * radialStretch * lobe;
      setVert(cursor++, lx, ly, t, dome);
    }
  }

  for (let a = 0; a < angularSegs; a++) {
    indices.push(0, 1 + a, 1 + a + 1);
  }
  for (let r = 1; r < radialSegs; r++) {
    const row0 = 1 + (r - 1) * ringVerts;
    const row1 = 1 + r * ringVerts;
    for (let a = 0; a < angularSegs; a++) {
      const i00 = row0 + a;
      const i01 = row0 + a + 1;
      const i10 = row1 + a;
      const i11 = row1 + a + 1;
      indices.push(i00, i10, i11);
      indices.push(i00, i11, i01);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aSlabMeta', new THREE.BufferAttribute(slabMeta, 4));
  geo.setAttribute('aSlabStyle', new THREE.BufferAttribute(slabStyle, 4));
  geo.setAttribute('aSlabUv', new THREE.BufferAttribute(slabUv, 4));
  geo.setIndex(indices);
  return geo;
}

/**
 * Evaluate swirling ridged Van Gogh impasto relief in slab-local XY: concentric
 * vortex waves and sculpted spiral crests that flow dynamically with uTime.
 */
function evalVortexRelief(localXY, seed, t) {
  const r = length(localXY).mul(0.055);
  const ang = atan(localXY.y, localXY.x);
  const spiralA = r.mul(4.8).add(ang.mul(2.0)).sub(t.mul(0.15)).add(seed);
  const spiralB = localXY.x.mul(0.075).add(sin(localXY.y.mul(0.065).add(seed)).mul(1.8)).sub(t.mul(0.09));
  const crest1 = float(1.0).sub(abs(sin(spiralA)));
  const crest2 = float(1.0).sub(abs(cos(spiralB)));
  return crest1.mul(crest1).mul(0.68).add(crest2.mul(crest2).mul(0.40)).sub(0.44);
}

/**
 * Starry Night painted sky dome: deep Prussian-to-ultramarine canopy with
 * flowing painterly wind ribbons, rippling golden celestial halos, and
 * seamless horizon haze into BACKDROPS.impasto.fog.
 */
function buildStarrySky(_ctx, u) {
  const bg = BACKDROPS.impasto.background;
  const topLin = hexToSceneLinear(bg.top);
  const midLin = hexToSceneLinear(bg.mid);
  const botLin = hexToSceneLinear(bg.bottom);
  const glowLin = hexToSceneLinear(bg.glow.color);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const s1 = smoothstep(0.0, 0.24, elev);
  const s2 = smoothstep(0.08, 0.62, elev);
  const lo = mix(vec3(...botLin), vec3(...midLin), s1);
  const skyLin = mix(lo, vec3(...topLin), s2).toVar();

  // Flowing painterly cerulean wind-ribbons drifting smoothly across the night canopy.
  const az = atan(dir.x, dir.z.negate());
  const bandPhase = az.mul(4.5).add(sin(elev.mul(10.0).add(az.mul(2.0)).sub(u.uTime.mul(0.22))).mul(1.4)).sub(u.uTime.mul(0.26));
  const bandCrest = sin(bandPhase).mul(0.5).add(0.5);
  const dashRipple = sin(az.mul(36.0).add(elev.mul(22.0)).sub(u.uTime.mul(0.75))).mul(0.5).add(0.5);
  const skyBands = bandCrest.mul(bandCrest).mul(float(0.52).add(dashRipple.mul(0.48))).mul(smoothstep(0.04, 0.42, elev));
  skyLin.addAssign(vec3(...PALETTE.cerulean).mul(skyBands).mul(0.28));

  // Radiant Starry Night upper-right celestial orb rippling concentric halo rings.
  const orbDot = max(dot(dir, sunDir), 0.0);
  const orbAngle = sqrt(max(float(1.0).sub(orbDot.mul(orbDot)), 0.0));
  const ringRipple = sin(orbAngle.mul(44.0).sub(u.uTime.mul(1.35))).mul(0.5).add(0.5);
  const orbBreath = float(0.92).add(sin(u.uTime.mul(1.4)).mul(0.08));
  const innerCore = pow(orbDot, 64.0).mul(1.35).mul(orbBreath);
  const midHalo = pow(orbDot, 14.0).mul(float(0.28).add(ringRipple.mul(0.26)));
  const outerAura = pow(orbDot, 4.2).mul(0.22);
  const skyGate = smoothstep(-0.06, 0.14, dir.y);
  skyLin.addAssign(vec3(...PALETTE.butterCore).mul(innerCore).mul(skyGate));
  skyLin.addAssign(vec3(...glowLin).mul(midHalo).mul(skyGate));
  skyLin.addAssign(vec3(...PALETTE.iceCyan).mul(outerAura).mul(skyGate));

  // Secondary glowing star halo higher near zenith-center.
  const topStarDir = normalize(vec3(0.08, 0.56, -0.82));
  const topDot = max(dot(dir, topStarDir), 0.0);
  const topPulse = float(0.90).add(cos(u.uTime.mul(1.7)).mul(0.10));
  const topHalo = pow(topDot, 22.0).mul(0.34).add(pow(topDot, 8.0).mul(0.12)).mul(topPulse);
  skyLin.addAssign(vec3(...PALETTE.creamWhite).mul(topHalo).mul(skyGate));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const hazeBell = exp(dir.y.mul(dir.y).negate().mul(34.0)).mul(0.90)
    .add(float(1.0).sub(smoothstep(0.0, 0.18, elev)).mul(0.10));
  const col = mix(skySrgb, u.uFogColor, clamp(hazeBell, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Vertex stage for sculpted Starry Night underpainting & vortex relief slabs. */
function buildSlabVertex(ctx, u, vNormal, vMeta, vStyle, vUv) {
  const pos = positionLocal;
  const aMeta = attribute('aSlabMeta', 'vec4');
  const aStyle = attribute('aSlabStyle', 'vec4');
  const aUv = attribute('aSlabUv', 'vec4');

  const rNorm = aMeta.x;
  const seed = aMeta.y;
  const isGround = aMeta.w;
  const reliefScale = aStyle.x;
  const pitch = aUv.z;
  const yaw = aUv.w;

  const t = u.uTime;
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  const worldBase = vec3(pos.x, float(PLATE_Y).add(pos.z), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));
  const isUpper = smoothstep(0.5, 1.0, pitch);
  const distFlat = mix(float(1.0).sub(smoothstep(105.0, 275.0, camDist)), float(0.90), isUpper);
  const edgeTaper = mix(float(1.0).sub(smoothstep(0.68, 0.98, rNorm)), float(1.0), isGround);
  const amp = reliefScale.mul(float(0.76).add(energy.mul(0.75))).mul(distFlat).mul(edgeTaper);

  const eps = 0.45;
  const h0 = evalVortexRelief(aUv.xy, seed, t).mul(amp);
  const hx = evalVortexRelief(aUv.xy.add(vec2(eps, 0.0)), seed, t).mul(amp);
  const hy = evalVortexRelief(aUv.xy.add(vec2(0.0, eps)), seed, t).mul(amp);

  const dhdx = hx.sub(h0).div(eps);
  const dhdy = hy.sub(h0).div(eps);

  const cP = cos(pitch);
  const sP = sin(pitch);
  const cY = cos(yaw);
  const sY = sin(yaw);
  const uAxis = vec3(cY, sY, 0.0);
  const vAxis = vec3(sY.negate().mul(cP), cY.mul(cP), sP);
  const nAxis = vec3(sY.mul(sP), cY.negate().mul(sP), cP);

  const nPlate = normalize(nAxis.sub(uAxis.mul(dhdx)).sub(vAxis.mul(dhdy)));
  const normalW = normalize(vec3(nPlate.x, nPlate.z, nPlate.y.negate()));

  if (vNormal) vNormal.assign(normalW);
  if (vMeta) vMeta.assign(vec4(rNorm, seed, aMeta.z, isGround));
  if (vStyle) vStyle.assign(vec4(aStyle.y, aStyle.w, camDist, h0));
  if (vUv) vUv.assign(vec4(aUv.x, aUv.y, isUpper, aStyle.z));

  return pos.add(nAxis.mul(h0));
}

/**
 * Fragment stage for Starry Night sculpted underpainting slabs: domain-warped
 * vortex FBM oil marbling (3 fbm calls), view-tangent parallax bristle relief,
 * woven linen canvas grain in dark Prussian grooves, golden celestial orb glow,
 * and ragged palette-knife silhouettes.
 */
function buildSlabFragment(
  ctx,
  u,
  vNormal = vec3(0, 1, 0),
  vMeta = vec4(0.3, 1.3, 0.5, 0.0),
  vStyle = vec4(0.0, 0.16, 50.0, 0.0),
  vUv = vec4(0.0, 0.0, 0.0, 0.0),
) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vStyle.z, fogDepth);
  const rNorm = vMeta.x;
  const seed = vMeta.y;
  const depthFactor = vMeta.z;
  const isGround = vMeta.w;
  const warmBias = vStyle.x;
  const freq = vStyle.y;
  const reliefH = vStyle.w;
  const isUpper = vUv.z;

  const t = u.uTime.mul(0.028);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.impasto.fog));
  const V = normalize(cameraPosition.sub(positionWorld));
  const nearDetail = mix(float(1.0).sub(smoothstep(45.0, 230.0, viewDist)), float(0.86), isUpper);

  // Flow-aligned Starry Night coordinates + subtle view-tangent parallax relief offset.
  const pomShift = V.xz.div(max(abs(V.y), 0.35)).mul(clamp(reliefH.mul(0.032), -0.14, 0.14)).mul(nearDetail);
  const normScale = mix(vec2(1.0 / PAN_RX, 1.0 / PAN_RY), vec2(1.0 / GND_RX, 1.0 / GND_RY), isGround);
  const flowCoord = vec2(vUv.x.mul(normScale.x).mul(FLOW_ASPECT), vUv.y.mul(normScale.y));
  const flowDir = evalStarryFlow(flowCoord, u.uTime);
  const flowPerp = vec2(flowDir.y.negate(), flowDir.x);

  const pBase = vUv.xy.mul(freq).add(pomShift).add(vec2(seed.mul(1.7), seed.mul(1.13)));
  const p = pBase.sub(flowDir.mul(t.mul(3.6)));
  const w1 = ctx.fbm(p);
  const warpGain = float(0.95).add(energy.mul(0.55));
  const warped = p.add(flowDir.mul(w1.sub(0.5).mul(warpGain))).add(flowPerp.mul(w1.sub(0.5).mul(warpGain.mul(0.65))));
  const stroke = ctx.fbm(vec2(dot(warped, flowDir).mul(0.85).sub(t.mul(2.1)), dot(warped, flowPerp).mul(2.35)).add(vec2(3.1, 1.7)));
  const bristle = ctx.fbm(vec2(dot(warped, flowDir).mul(1.45).sub(t.mul(1.2)), dot(warped, flowPerp).mul(4.80)).add(vec2(stroke.mul(1.2), w1.mul(0.8))));

  // Anti-aliased Van Gogh brushstroke grooves + raking-light self-shadowing.
  const groovePhase = dot(warped, flowPerp).mul(11.5).add(stroke.mul(7.2)).add(bristle.mul(3.8));
  const grooveAA = float(1.0).sub(smoothstep(1.4, 3.6, fwidth(groovePhase)));
  const grooveWave = sin(groovePhase);
  const grooveCrest = smoothstep(-0.15, 0.85, grooveWave).mul(grooveAA);
  const grooveSlope = cos(groovePhase).mul(grooveAA);
  const sunShiftPhase = groovePhase.add(u.uSunDir.x.mul(0.55)).add(u.uSunDir.z.mul(0.55));
  const selfShadow = float(1.0).sub(smoothstep(0.15, 0.90, sin(sunShiftPhase).sub(grooveWave)).mul(0.30).mul(grooveAA).mul(nearDetail));

  // Subtle woven linen canvas cross-hatch texture peeking through dark recesses.
  const weavePhaseX = vUv.x.mul(4.2);
  const weavePhaseY = vUv.y.mul(4.2);
  const weaveAA = float(1.0).sub(smoothstep(1.4, 3.4, fwidth(weavePhaseX).add(fwidth(weavePhaseY))));
  const canvasWeave = sin(weavePhaseX).mul(sin(weavePhaseY)).mul(0.055).mul(weaveAA).mul(nearDetail);

  const ridgeSharp = bristle.sub(0.48).mul(float(0.95).add(energy.mul(0.40))).add(grooveSlope.mul(0.44)).mul(nearDetail);
  const N = normalize(normalize(vNormal).add(vec3(ridgeSharp.negate(), 0.0, stroke.sub(0.5).mul(0.52).mul(nearDetail))));
  const H = normalize(u.uSunDir.add(V));
  const ndl = max(dot(N, u.uSunDir), 0.0);

  const sharpSpec = pow(max(dot(N, H), 0.0), 26.0).mul(float(0.44).add(energy.mul(0.28)));
  const broadSpec = pow(max(dot(N, H), 0.0), 7.0).mul(0.10);
  const spec = sharpSpec.add(broadSpec).mul(nearDetail.mul(0.75).add(0.25)).mul(selfShadow);

  // Starry Night oil pigment stratification: Prussian trough -> cobalt -> cerulean/cream crest.
  const isOrbSlab = smoothstep(0.55, 0.88, warmBias);
  const coolShift = clamp(smoothstep(0.15, 0.85, balance).sub(warmBias.mul(0.25)), 0.0, 1.0);
  const grooveDark = mix(vec3(...PALETTE.deepPrussian), vec3(...PALETTE.midnightIndigo), coolShift.mul(0.45));
  const midBlue = mix(vec3(...PALETTE.ultramarine), vec3(...PALETTE.cobalt), stroke);
  const highBlue = mix(vec3(...PALETTE.cerulean), vec3(...PALETTE.iceCyan), smoothstep(0.42, 0.84, bristle));

  // Rippling concentric golden-cream bands on the celestial orb halo slab.
  const orbRings = sin(rNorm.mul(22.0).sub(u.uTime.mul(0.42)).add(stroke.mul(2.2))).mul(0.5).add(0.5);
  const orbCore = float(1.0).sub(smoothstep(0.0, 0.42, rNorm));
  const orbMid = mix(vec3(...PALETTE.cerulean), vec3(...PALETTE.warmGold), smoothstep(0.78, 0.22, rNorm));
  const orbHigh = mix(vec3(...PALETTE.creamWhite), vec3(...PALETTE.butterCore), orbCore.mul(0.82).add(orbRings.mul(0.18)));

  const midPigment = mix(midBlue, orbMid, isOrbSlab);
  const highPigment = mix(highBlue, orbHigh, isOrbSlab);

  const load = smoothstep(0.24, 0.74, stroke);
  const ridgeMask = smoothstep(0.36, 0.78, bristle.add(grooveCrest.mul(0.24)).add(clamp(reliefH.mul(0.11), -0.18, 0.22)));
  const grooveAO = float(0.68).add(smoothstep(0.18, 0.78, bristle.add(grooveCrest.mul(0.28))).mul(0.32)).mul(selfShadow);

  const col = mix(grooveDark, midPigment, load).mul(grooveAO).toVar();
  col.assign(mix(col, highPigment, ridgeMask.mul(0.76).mul(ndl.mul(0.55).add(0.45))));
  col.addAssign(vec3(...PALETTE.butterCore).mul(orbCore).mul(isOrbSlab).mul(1.15));
  col.addAssign(u.uSunColor.mul(spec).mul(ridgeMask.mul(0.72).add(0.28)));
  col.addAssign(vec3(0.08, 0.14, 0.24).mul(canvasWeave));

  const layerMist = float(1.0).sub(depthFactor).mul(mix(float(0.14), float(0.05), isUpper));
  col.assign(mix(col, fogLin, layerMist));

  // Darken ground paint beneath the keyboard so keys, hands, and bars stay high-contrast.
  const kx = positionWorld.x.div(34.0);
  const kz = positionWorld.z.add(5.0).div(16.0);
  const keyZone = exp(kx.mul(kx).negate().sub(kz.mul(kz)));
  col.mulAssign(float(1.0).sub(keyZone.mul(0.54).mul(isGround)));

  const keyX = keyGlow(positionWorld.x);
  const inBoard = smoothstep(X_MIN - 4.0, X_MIN + 2.0, positionWorld.x)
    .mul(smoothstep(X_MIN + BOARD_W + 4.0, X_MIN + BOARD_W - 2.0, positionWorld.x));
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0).mul(inBoard);
  const keyReach = exp(positionWorld.z.add(8.0).div(34.0).mul(positionWorld.z.add(8.0).div(34.0)).negate());
  col.addAssign(vec3(...PALETTE.warmGold).mul(keyV).mul(keyReach).mul(float(0.45).add(depthFactor.mul(0.45))).mul(float(0.45).add(energy.mul(0.55))));

  // Graded horizon haze into BACKDROPS.impasto.fog so ground and panoramic wall blend seamlessly.
  const lowerHaze = clamp(
    smoothstep(72.0, 190.0, viewDist).add(pow(float(1.0).sub(clamp(abs(V.y), 0.0, 1.0)), 4.2).mul(0.62)),
    0.0,
    1.0,
  );
  const wallBaseMist = smoothstep(-32.0, -108.0, vUv.y).mul(0.82);
  const upperHaze = clamp(smoothstep(295.0, 460.0, viewDist).mul(0.32).add(wallBaseMist), 0.0, 0.92);
  col.assign(mix(col, fogLin, mix(lowerHaze.mul(0.96), upperHaze, isUpper)));

  const fin = ctx.finish(col);
  const raggedRadius = rNorm.add(stroke.sub(0.5).mul(0.24)).add(bristle.sub(0.5).mul(0.12));
  const distAlpha = mix(float(1.0).sub(smoothstep(210.0, 310.0, viewDist)), float(1.0), isUpper);
  const slabAlpha = smoothstep(0.98, 0.64, raggedRadius).mul(distAlpha);
  const alpha = mix(clamp(slabAlpha, 0.0, 1.0), float(1.0), isGround);
  return vec4(fin.rgb, alpha);
}

/** Shared node material for sculpted Starry Night slabs (ground, sky/vortex, or orb halo). */
function createSlabMaterial(u, transparent, isOrb = false) {
  const vNormal = varying(vec3(0, 1, 0), 'vImpastoNormal');
  const vMeta = varying(vec4(0.3, 1.3, 0.5, 0.0), 'vImpastoMeta');
  const vStyle = varying(vec4(0.0, 0.16, 50.0, 0.0), 'vImpastoStyle');
  const vUv = varying(vec4(0.0, 0.0, 0.0, 0.0), 'vImpastoUv');
  const mat = new MeshBasicNodeMaterial({
    transparent,
    depthWrite: !transparent,
    depthTest: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => buildSlabVertex(createContext(u, false), u, vNormal, vMeta, vStyle, vUv))();
  mat.colorNode = Fn(() => buildSlabFragment(createContext(u, false), u, vNormal, vMeta, vStyle, vUv))();
  if (isOrb) {
    setBloomEmissive(mat, Fn(() => {
      const rNorm = vMeta.x;
      const g = exp(rNorm.mul(rNorm).negate().mul(5.8)).mul(1.25);
      return vec4(vec3(1.15, 0.94, 0.45).mul(g), clamp(g, 0.0, 1.0));
    })());
  }
  return mat;
}

/**
 * Helper mapping normalized Starry Night canvas coordinates `(nx, ny)` + 2D stroke
 * tangent/bitangent onto either the curved concave panoramic sky wall (`isGround = 0`)
 * or the deep ground canvas beneath the piano (`isGround = 1`).
 */
function placeStrokeInPlate(finalNx, finalNy, dir2D, perp2D, vLocal, zLift, waveZ, archScale, isGround) {
  const cP = Math.cos(PAN_PITCH);
  const sP = Math.sin(PAN_PITCH);

  const panU = vec3(1.0, 0.0, 0.0);
  const panV = vec3(0.0, cP, sP);
  const panN = vec3(0.0, -sP, cP);

  const gndU = vec3(1.0, 0.0, 0.0);
  const gndV = vec3(0.0, 1.0, 0.0);
  const gndN = vec3(0.0, 0.0, 1.0);

  const uAxis = mix(panU, gndU, isGround);
  const vAxis = mix(panV, gndV, isGround);
  const nAxis = mix(panN, gndN, isGround);

  const origin = mix(vec3(PAN_CX, PAN_CY, PAN_CZ), vec3(GND_CX, GND_CY, GND_CZ), isGround);
  const rx = mix(float(PAN_RX), float(GND_RX), isGround);
  const ry = mix(float(PAN_RY), float(GND_RY), isGround);

  const lx = finalNx.mul(rx);
  const ly = finalNy.mul(ry);
  const bow = lx.mul(lx).mul(PAN_BOW).mul(float(1.0).sub(isGround));
  const archZ = float(1.0).sub(vLocal.mul(vLocal).mul(4.0)).mul(archScale);
  const lift = zLift.add(waveZ).add(bow).add(archZ);

  const platePos = origin.add(uAxis.mul(lx)).add(vAxis.mul(ly)).add(nAxis.mul(lift));

  const bPlate = normalize(uAxis.mul(perp2D.x).add(vAxis.mul(perp2D.y)));
  const nPlate = normalize(nAxis.add(bPlate.mul(vLocal.mul(0.95))));

  // Plate-frame direction (x, y, z) -> world-space direction (x, z, -y).
  const normalW = normalize(vec3(nPlate.x, nPlate.z, nPlate.y.negate()));
  const bitanW = normalize(vec3(bPlate.x, bPlate.z, bPlate.y.negate()));
  return { platePos, normalW, bitanW };
}

/**
 * Vertex stage for GPU-advected 3D curved impasto sky/ground swirl strokes.
 * Uses 3-step RK2 streamline advection through the time-breathing multi-vortex
 * curl field, 2-step RK2 curved spine tracing so every line bends artistically
 * around tight spiral curls, calligraphic length unfurling and brush-pressure
 * modulation, serpentine sway, and 3D sculptural Z-weaving.
 */
function buildSwirlStrokeVertex(_ctx, u, vUvMeta, vColA, vColB, vNorm, vBitan) {
  const aSeed = attribute('aStrokeSeed', 'vec4'); // nx, ny, zLift, isGround
  const aMetrics = attribute('aStrokeMetrics', 'vec4'); // len, wid, speed, phase
  const aColA = attribute('aStrokeColorA', 'vec3');
  const aColB = attribute('aStrokeColorB', 'vec3');

  const nx = aSeed.x;
  const ny = aSeed.y;
  const zLift = aSeed.z;
  const isGround = aSeed.w;
  const strokeLen = aMetrics.x;
  const strokeWid = aMetrics.y;
  const speed = aMetrics.z;
  const phase = aMetrics.w;

  const t = u.uTime;
  const uLocal = positionLocal.x;
  const vLocal = positionLocal.y;

  // Slow, calm staggered painting lifecycle (4x slower advection to eliminate frame-to-frame popping).
  const cycle = fract(phase.add(t.mul(speed).mul(0.022)));
  const lifeAlpha = smoothstep(0.0, 0.16, cycle).mul(smoothstep(1.0, 0.80, cycle));

  // 3-step RK2 advection so every brushstroke visibly glides along sweeping spiral arcs.
  const p0 = vec2(nx.mul(FLOW_ASPECT), ny);
  const advect = cycle.sub(0.5).mul(0.84);
  const dtStep = advect.div(3.0);

  const v1a = evalStarryFlow(p0, t);
  const v1b = evalStarryFlow(p0.add(v1a.mul(dtStep.mul(0.5))), t);
  const p1 = p0.add(v1b.mul(dtStep));

  const v2a = evalStarryFlow(p1, t);
  const v2b = evalStarryFlow(p1.add(v2a.mul(dtStep.mul(0.5))), t);
  const p2 = p1.add(v2b.mul(dtStep));

  const v3a = evalStarryFlow(p2, t);
  const v3b = evalStarryFlow(p2.add(v3a.mul(dtStep.mul(0.5))), t);
  const centerP = p2.add(v3b.mul(dtStep));

  // 2-step RK2 curved spine tracing along uLocal so ribbons hug tight spiral curvature.
  const drawGrow = smoothstep(0.0, 0.22, cycle).mul(float(0.82).add(smoothstep(1.0, 0.72, cycle).mul(0.18)));
  const halfS = uLocal.mul(strokeLen).mul(drawGrow).mul(0.5);

  const s1a = evalStarryFlow(centerP, t);
  const s1b = evalStarryFlow(centerP.add(s1a.mul(halfS.mul(0.5))), t);
  const midP = centerP.add(s1b.mul(halfS));

  const s2a = evalStarryFlow(midP, t);
  const s2b = evalStarryFlow(midP.add(s2a.mul(halfS.mul(0.5))), t);
  const segP = midP.add(s2b.mul(halfS));
  const dir2D = s2b;
  const perp2D = vec2(dir2D.y.negate(), dir2D.x);

  // Calligraphic tip taper, travelling brush-pressure swell, and expressive serpentine sway.
  const absU = abs(uLocal.mul(2.0));
  const tipTaper = float(1.0).sub(absU.mul(absU).mul(absU).mul(0.42));
  const pressureWave = float(1.0).add(sin(uLocal.mul(5.2).sub(t.mul(0.60)).add(phase.mul(6.28318))).mul(0.14));
  const sway = sin(uLocal.mul(6.28318).sub(t.mul(0.45)).add(phase.mul(6.28318))).mul(strokeWid).mul(0.22);

  const finalP = segP.add(perp2D.mul(vLocal.mul(strokeWid).mul(tipTaper).mul(pressureWave).add(sway)));
  const finalNx = finalP.x.div(FLOW_ASPECT);
  const finalNy = finalP.y;

  // Flowing 3D depth undulation so bright crests weave physically over Prussian shadows.
  const waveAmp = mix(float(2.15), float(0.34), isGround);
  const waveZ = sin(length(segP).mul(5.2).sub(t.mul(0.32)).add(phase.mul(6.28318))).mul(waveAmp);
  const archScale = strokeWid.mul(mix(float(26.0), float(6.0), isGround));

  const { platePos, normalW, bitanW } = placeStrokeInPlate(
    finalNx, finalNy, dir2D, perp2D, vLocal, zLift, waveZ, archScale, isGround,
  );

  // Proximity to upper-right celestial orb warms nearby brushstroke highlights in fragment stage.
  const dOrb = length(segP.sub(vec2(ORB_MAIN_NX * FLOW_ASPECT, ORB_MAIN_NY)));
  const orbWarmth = exp(dOrb.mul(dOrb).negate().mul(2.8)).mul(0.38);

  const seedHash = fract(sin(dot(aSeed.xy, vec2(41.13, 289.7))).mul(43758.5453));
  const uvNode = uv();
  if (vUvMeta) vUvMeta.assign(vec4(uvNode.x, uvNode.y, lifeAlpha, seedHash));
  if (vColA) vColA.assign(aColA);
  if (vColB) vColB.assign(aColB);
  if (vNorm) vNorm.assign(vec4(normalW, isGround));
  if (vBitan) vBitan.assign(vec4(bitanW, orbWarmth));
  return platePos;
}

/**
 * Vertex stage for concentric orbiting 3D impasto brushstrokes forming the
 * radiant upper-right Starry Night star/moon and secondary top star halos,
 * with differential Keplerian-like rotation, outward radial starlight breathing,
 * and calligraphic arc shimmer.
 */
function buildOrbStrokeVertex(_ctx, u, vUvMeta, vColA, vColB, vNorm, vBitan) {
  const aCenter = attribute('aOrbCenter', 'vec4'); // centerNx, centerNy, radiusNorm, isGround
  const aOrbit = attribute('aOrbOrbit', 'vec4'); // baseAngle, zLift, speed, phase
  const aMetrics = attribute('aOrbMetrics', 'vec4'); // len, wid, glowWeight, 0
  const aColA = attribute('aStrokeColorA', 'vec3');
  const aColB = attribute('aStrokeColorB', 'vec3');

  const centerNx = aCenter.x;
  const centerNy = aCenter.y;
  const radiusNorm = aCenter.z;
  const isGround = aCenter.w;
  const baseAngle = aOrbit.x;
  const zLift = aOrbit.y;
  const speed = aOrbit.z;
  const phase = aOrbit.w;
  const strokeLen = aMetrics.x;
  const strokeWid = aMetrics.y;
  const glowWeight = aMetrics.z;

  const t = u.uTime;
  const uLocal = positionLocal.x;
  const vLocal = positionLocal.y;

  const angularSpeed = float(0.055).add(float(0.042).div(radiusNorm.add(0.12))).mul(speed);
  const angle = baseAngle.add(t.mul(angularSpeed));
  const arcShimmer = float(0.92).add(sin(t.mul(0.48).add(phase.mul(6.28318))).mul(0.08));
  const arcOffset = uLocal.mul(strokeLen).mul(arcShimmer).div(max(radiusNorm, 0.032));
  const segAngle = angle.add(arcOffset);

  const radialBreath = float(1.0).add(sin(t.mul(0.36).sub(radiusNorm.mul(12.0)).add(phase.mul(6.28318))).mul(0.032));
  const wobble = sin(segAngle.mul(4.0).add(phase.mul(6.28318)).add(t.mul(0.24))).mul(0.0065);
  const r = radiusNorm.mul(radialBreath).add(wobble);

  const centerFlow = vec2(centerNx.mul(FLOW_ASPECT), centerNy);
  const segP = centerFlow.add(vec2(cos(segAngle), sin(segAngle)).mul(r));
  const dir2D = vec2(sin(segAngle).negate(), cos(segAngle));
  // Inward radial bitangent keeps (dir2D, perp2D) right-handed so FrontSide faces the camera.
  const perp2D = vec2(cos(segAngle).negate(), sin(segAngle).negate());

  const absU = abs(uLocal.mul(2.0));
  const tipTaper = float(1.0).sub(absU.mul(absU).mul(absU).mul(0.36));
  const finalP = segP.add(perp2D.mul(vLocal.mul(strokeWid).mul(tipTaper)));
  const finalNx = finalP.x.div(FLOW_ASPECT);
  const finalNy = finalP.y;

  const pulse = float(0.90).add(sin(t.mul(0.52).add(phase.mul(6.28318))).mul(0.10));
  const waveAmp = mix(float(1.15), float(0.20), isGround);
  const waveZ = sin(segAngle.mul(2.0).add(t.mul(0.36))).mul(waveAmp);
  const archScale = strokeWid.mul(mix(float(24.0), float(5.5), isGround));

  const { platePos, normalW, bitanW } = placeStrokeInPlate(
    finalNx, finalNy, dir2D, perp2D, vLocal, zLift, waveZ, archScale, isGround,
  );

  const seedHash = fract(sin(baseAngle.mul(78.233).add(radiusNorm.mul(311.7))).mul(43758.5453));
  const uvNode = uv();
  if (vUvMeta) vUvMeta.assign(vec4(uvNode.x, uvNode.y, pulse, seedHash));
  if (vColA) vColA.assign(aColA);
  if (vColB) vColB.assign(aColB);
  if (vNorm) vNorm.assign(vec4(normalW, isGround));
  if (vBitan) vBitan.assign(vec4(bitanW, glowWeight));
  return platePos;
}

/**
 * Fragment stage shared by all 3D curved Van Gogh impasto brushstroke ribbons:
 * feathered bristle silhouette, anti-aliased parallel bristle grooves, raised
 * wet-oil edge beads, travelling liquid-paint pigment shimmer, raking key and
 * golden orb rim lighting, and seamless ACES/sRGB tone fit.
 */
function buildStrokeFragment(
  _ctx,
  u,
  vUvMeta = vec4(0.5, 0.5, 1.0, 0.5),
  vColA = vec3(0.08, 0.24, 0.58),
  vColB = vec3(0.45, 0.72, 0.88),
  vNorm = vec4(0, 0, 1, 0),
  vBitan = vec4(0, 1, 0, 0),
) {
  const suv = vUvMeta.xy;
  const lifeAlpha = vUvMeta.z;
  const seedHash = vUvMeta.w;
  const isGround = vNorm.w;
  const glowWeight = vBitan.w;

  const centered = suv.mul(2.0).sub(1.0);
  const absX = abs(centered.x);
  const absY = abs(centered.y);

  // Organic bristle-broken silhouette along tips and brush edges (no harsh card edges).
  const bristleTrack = sin(suv.y.mul(26.0).add(seedHash.mul(19.3))).mul(0.5).add(0.5);
  const tipBreak = sin(suv.y.mul(17.0).add(seedHash.mul(37.1))).mul(0.5).add(0.5);
  const endMask = float(1.0).sub(smoothstep(float(0.58).sub(tipBreak.mul(0.24)), 0.99, absX));
  const sideMask = float(1.0).sub(smoothstep(float(0.70).sub(bristleTrack.mul(0.18)), 0.99, absY));
  const mask = endMask.mul(sideMask);

  // Anti-aliased parallel bristle grooves + raised oil beads + travelling paint wave.
  const groovePhase = suv.y.mul(42.0).add(seedHash.mul(31.7));
  const grooveAA = float(1.0).sub(smoothstep(1.5, 3.8, fwidth(groovePhase)));
  const fineBristles = sin(groovePhase).mul(0.5).add(0.5).mul(grooveAA);
  const edgeBead = smoothstep(0.42, 0.80, absY).mul(float(1.0).sub(smoothstep(0.80, 0.98, absY)));
  const paintFlow = sin(suv.x.mul(9.5).sub(u.uTime.mul(0.40)).add(seedHash.mul(23.0))).mul(0.5).add(0.5);
  const reliefH = fineBristles.mul(0.45).add(edgeBead.mul(0.65)).add(paintFlow.mul(0.28));

  const dHdV = cos(groovePhase).mul(0.52).mul(grooveAA).add(edgeBead.mul(centered.y).mul(0.85));
  const N = normalize(normalize(vNorm.xyz).add(normalize(vBitan.xyz).mul(dHdV.mul(0.58))));
  const V = normalize(cameraPosition.sub(positionWorld));
  const Lkey = normalize(u.uSunDir);
  const H = normalize(Lkey.add(V));

  // Dual-loaded Van Gogh oil pigment streaking with travelling luminance glide.
  const streakMix = clamp(
    suv.y.mul(0.58).add(fineBristles.sub(0.25).mul(0.48)).add(paintFlow.sub(0.5).mul(0.28)),
    0.0,
    1.0,
  );
  const baseCol = mix(vColA, vColB, streakMix);

  const ndl = max(dot(N, Lkey), 0.0);
  const spec = pow(max(dot(N, H), 0.0), 24.0).mul(float(0.28).add(reliefH.mul(0.36)));

  const lit = baseCol.mul(float(0.58).add(ndl.mul(0.52)))
    .add(u.uSunColor.mul(spec).mul(0.46))
    .add(mix(vec3(...PALETTE.chromeYellow), baseCol, 0.55).mul(glowWeight).mul(0.62))
    .toVar();

  // Subdue ground strokes beneath the keyboard so white crests do not fight key/bar contrast.
  const kx = positionWorld.x.div(34.0);
  const kz = positionWorld.z.add(5.0).div(16.0);
  const keyZone = exp(kx.mul(kx).negate().sub(kz.mul(kz)));
  lit.mulAssign(float(1.0).sub(keyZone.mul(0.58).mul(isGround)));

  const cBase = toSRGB(toneFit(lit, u.uExposure));
  const fogDepth = negate(positionView.z);
  const fogT = mix(smoothstep(310.0, 460.0, fogDepth).mul(0.28), smoothstep(105.0, 260.0, fogDepth).mul(0.76), isGround);
  const cFog = mix(cBase, u.uFogColor, fogT);
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  const alpha = clamp(smoothstep(0.08, 0.44, mask).mul(lifeAlpha), 0.0, 1.0);
  return vec4(cFog.add(dither), alpha);
}

function createSwirlStrokeMaterial(u) {
  const vUvMeta = varying(vec4(0.5, 0.5, 1.0, 0.5), 'vSnSwirlUvMeta');
  const vColA = varying(vec3(0.08, 0.24, 0.58), 'vSnSwirlColA');
  const vColB = varying(vec3(0.45, 0.72, 0.88), 'vSnSwirlColB');
  const vNorm = varying(vec4(0, 0, 1, 0), 'vSnSwirlNorm');
  const vBitan = varying(vec4(0, 1, 0, 0), 'vSnSwirlBitan');
  const mat = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => buildSwirlStrokeVertex(createContext(u, false), u, vUvMeta, vColA, vColB, vNorm, vBitan))();
  mat.colorNode = Fn(() => buildStrokeFragment(createContext(u, false), u, vUvMeta, vColA, vColB, vNorm, vBitan))();
  return mat;
}

function createOrbStrokeMaterial(u) {
  const vUvMeta = varying(vec4(0.5, 0.5, 1.0, 0.5), 'vSnOrbUvMeta');
  const vColA = varying(vec3(0.95, 0.82, 0.35), 'vSnOrbColA');
  const vColB = varying(vec3(1.0, 0.96, 0.80), 'vSnOrbColB');
  const vNorm = varying(vec4(0, 0, 1, 0), 'vSnOrbNorm');
  const vBitan = varying(vec4(0, 1, 0, 0.5), 'vSnOrbBitan');
  const mat = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => buildOrbStrokeVertex(createContext(u, false), u, vUvMeta, vColA, vColB, vNorm, vBitan))();
  mat.colorNode = Fn(() => buildStrokeFragment(createContext(u, false), u, vUvMeta, vColA, vColB, vNorm, vBitan))();
  setBloomEmissive(mat, Fn(() => {
    const centered = vUvMeta.xy.mul(2.0).sub(1.0);
    const mask = float(1.0).sub(smoothstep(0.45, 0.98, abs(centered.x)))
      .mul(float(1.0).sub(smoothstep(0.55, 0.98, abs(centered.y))));
    const g = mask.mul(vUvMeta.z).mul(vBitan.w).mul(1.45);
    return vec4(vColA.mul(g), clamp(g, 0.0, 1.0));
  })());
  return mat;
}

/**
 * Populate one InstancedMesh of 3D Starry Night swirling impasto brushstrokes
 * sorted in painter's order (deep Prussian shadows -> cobalt -> cerulean -> cream crests).
 */
function createSwirlStrokesMesh(name, count, segU, segV, isGround, seedNum, order, material) {
  const geo = new THREE.PlaneGeometry(1, 1, segU, segV);
  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.name = name;
  mesh.renderOrder = order;
  mesh.frustumCulled = false;

  const rand = makeRng(seedNum);
  const horizonCount = Math.floor(count * 0.12);
  const mainCount = Math.max(1, count - horizonCount);
  const gridCols = Math.max(1, Math.round(Math.sqrt(mainCount * FLOW_ASPECT)));
  const gridRows = Math.max(1, Math.ceil(mainCount / gridCols));
  const strokes = new Array(count);

  for (let i = 0; i < count; i++) {
    let nx;
    let ny;
    let zLift;
    let len;
    let wid;
    let colA;
    let colB;

    if (i < horizonCount) {
      // Sweeping luminous horizon wave strokes along the lower edge.
      nx = rand() * 2.16 - 1.08;
      ny = -0.96 + rand() * 0.36 + 0.07 * Math.sin(nx * 2.8) + 0.09 * nx;
      len = 0.20 + rand() * 0.18;
      wid = 0.024 + rand() * 0.022;
      const pick = rand();
      if (pick < 0.36) {
        colA = PALETTE.creamWhite;
        colB = PALETTE.iceCyan;
        zLift = 0.72 + rand() * 0.24;
      } else if (pick < 0.68) {
        colA = PALETTE.cerulean;
        colB = lerpRgb(PALETTE.chromeYellow, PALETTE.creamWhite, 0.52);
        zLift = 0.56 + rand() * 0.22;
      } else {
        colA = PALETTE.ultramarine;
        colB = PALETTE.cerulean;
        zLift = 0.30 + rand() * 0.20;
      }
    } else {
      // Stratified jittered placement across the twin interlocking vortices to vary spacing without clumping.
      const mIdx = i - horizonCount;
      const gx = mIdx % gridCols;
      const gy = Math.floor(mIdx / gridCols);
      nx = ((gx + 0.12 + rand() * 0.76) / gridCols) * 2.16 - 1.08;
      ny = ((gy + 0.12 + rand() * 0.76) / gridRows) * 1.94 - 0.94;
      const px = nx * FLOW_ASPECT;

      // Gently nudge strokes out of the tight inner orb core so concentric orb rings read cleanly.
      const dOrb = Math.hypot(px - ORB_MAIN_NX * FLOW_ASPECT, ny - ORB_MAIN_NY);
      if (dOrb < 0.16) {
        const ang = Math.atan2(ny - ORB_MAIN_NY, px - ORB_MAIN_NX * FLOW_ASPECT);
        const pushedR = 0.17 + rand() * 0.22;
        nx = (ORB_MAIN_NX * FLOW_ASPECT + Math.cos(ang) * pushedR) / FLOW_ASPECT;
        ny = ORB_MAIN_NY + Math.sin(ang) * pushedR;
      }

      const px2 = nx * FLOW_ASPECT;
      const dMain = Math.hypot(px2 - VORTEX_MAIN_NX * FLOW_ASPECT, ny - VORTEX_MAIN_NY);
      const aMain = Math.atan2(ny - VORTEX_MAIN_NY, px2 - VORTEX_MAIN_NX * FLOW_ASPECT);
      const dSub = Math.hypot(px2 - VORTEX_SUB_NX * FLOW_ASPECT, ny - VORTEX_SUB_NY);
      const aSub = Math.atan2(ny - VORTEX_SUB_NY, px2 - VORTEX_SUB_NX * FLOW_ASPECT);

      const bandMain = Math.sin(dMain * 13.5 + aMain * 2.0);
      const bandSub = Math.sin(dSub * 16.5 + aSub * 2.0);
      const crest = Math.max(
        bandMain * Math.exp(-dMain * 0.95),
        bandSub * Math.exp(-dSub * 1.75),
      );
      const tone = crest * 0.5 + 0.5 + (rand() - 0.5) * 0.30;

      // Taper stroke length near vortex cores (especially on the ground) to prevent pinwheel twists.
      const coreDist = Math.min(dMain / 0.28, dSub / 0.24);
      const coreScale = Math.min(1.0, 0.50 + 0.50 * Math.max(0.0, coreDist));
      const baseLen = isGround ? (0.12 + rand() * 0.13) : (0.15 + rand() * 0.16);
      len = baseLen * coreScale;
      wid = 0.020 + rand() * 0.024;

      if (tone < 0.27) {
        colA = PALETTE.deepPrussian;
        colB = PALETTE.midnightIndigo;
        zLift = 0.10 + rand() * 0.16;
        wid *= 1.12;
      } else if (tone < 0.52) {
        colA = PALETTE.ultramarine;
        colB = PALETTE.cobalt;
        zLift = 0.28 + rand() * 0.18;
      } else if (tone < 0.74) {
        colA = PALETTE.cobalt;
        colB = PALETTE.cerulean;
        zLift = 0.48 + rand() * 0.18;
      } else if (tone < 0.87) {
        colA = rand() < 0.18 ? PALETTE.slateOchre : PALETTE.cerulean;
        colB = PALETTE.iceCyan;
        zLift = 0.68 + rand() * 0.18;
      } else {
        // Thick titanium-cream & subtle ochre-gold crest ribbons along the spiral ridge.
        colA = rand() < 0.20 ? PALETTE.mutedOlive : PALETTE.iceCyan;
        colB = rand() < 0.22 ? PALETTE.chromeYellow : PALETTE.creamWhite;
        zLift = 0.84 + rand() * 0.20;
        wid *= 0.92;
      }
    }

    const jitterA = (rand() - 0.5) * 0.16;
    const jitterB = (rand() - 0.5) * 0.16;
    const scaleZ = isGround ? 1.55 : 11.5;
    const baseZ = isGround ? 0.25 : 2.8;
    strokes[i] = {
      nx,
      ny,
      zLift: baseZ + zLift * scaleZ,
      len,
      wid,
      speed: 0.72 + rand() * 0.62,
      phase: rand(),
      colA: lerpRgb(colA, colB, rand() * 0.18, jitterA),
      colB: lerpRgb(colB, colA, rand() * 0.18, jitterB),
    };
  }

  // Sort back-to-front by sculptural Z relief so thick bright crests layer cleanly over Prussian shadows.
  strokes.sort((a, b) => a.zLift - b.zLift);

  const seedArr = new Float32Array(count * 4);
  const metricArr = new Float32Array(count * 4);
  const colAArr = new Float32Array(count * 3);
  const colBArr = new Float32Array(count * 3);
  const idMat = new THREE.Matrix4();

  for (let i = 0; i < count; i++) {
    const s = strokes[i];
    const o4 = i * 4;
    const o3 = i * 3;
    seedArr.set([s.nx, s.ny, s.zLift, isGround ? 1.0 : 0.0], o4);
    metricArr.set([s.len, s.wid, s.speed, s.phase], o4);
    colAArr.set(s.colA, o3);
    colBArr.set(s.colB, o3);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aStrokeSeed', new THREE.InstancedBufferAttribute(seedArr, 4));
  geo.setAttribute('aStrokeMetrics', new THREE.InstancedBufferAttribute(metricArr, 4));
  geo.setAttribute('aStrokeColorA', new THREE.InstancedBufferAttribute(colAArr, 3));
  geo.setAttribute('aStrokeColorB', new THREE.InstancedBufferAttribute(colBArr, 3));
  return mesh;
}

/**
 * Populate one InstancedMesh of concentric orbiting 3D impasto brushstrokes for
 * the radiant upper-right Starry Night star/moon and secondary upper star halos
 * across both the panoramic sky wall and the ground canvas.
 */
function createOrbStrokesMesh(count, segU, segV, material) {
  const geo = new THREE.PlaneGeometry(1, 1, segU, segV);
  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.name = 'impasto:strokes:orb';
  mesh.renderOrder = 8;
  mesh.frustumCulled = false;

  const rand = makeRng(18890624);
  const specs = [
    { cx: ORB_MAIN_NX, cy: ORB_MAIN_NY, rMin: 0.024, rMax: 0.36, isGround: 0, share: 0.48, glow: 1.0 },
    { cx: ORB_TOP_NX, cy: ORB_TOP_NY, rMin: 0.024, rMax: 0.24, isGround: 0, share: 0.16, glow: 0.65 },
    { cx: ORB_MAIN_NX, cy: ORB_MAIN_NY, rMin: 0.026, rMax: 0.32, isGround: 1, share: 0.28, glow: 0.85 },
    { cx: -0.05, cy: 0.64, rMin: 0.024, rMax: 0.19, isGround: 1, share: 0.08, glow: 0.55 },
  ];

  const strokes = new Array(count);
  let cursor = 0;
  for (let sIdx = 0; sIdx < specs.length; sIdx++) {
    const sp = specs[sIdx];
    const n = sIdx === specs.length - 1 ? count - cursor : Math.max(1, Math.round(count * sp.share));
    for (let k = 0; k < n && cursor < count; k++) {
      const rNorm = Math.pow(rand(), 1.18);
      const radius = sp.rMin + rNorm * (sp.rMax - sp.rMin);
      const baseAngle = rand() * Math.PI * 2;
      const len = 0.085 + rNorm * 0.125;
      const wid = 0.024 + rand() * 0.020;

      let colA;
      let colB;
      let glowWeight;
      if (rNorm < 0.22) {
        colA = PALETTE.butterCore;
        colB = PALETTE.chromeYellow;
        glowWeight = 1.0 * sp.glow;
      } else if (rNorm < 0.48) {
        colA = PALETTE.chromeYellow;
        colB = PALETTE.creamWhite;
        glowWeight = 0.72 * sp.glow;
      } else if (rNorm < 0.74) {
        colA = PALETTE.creamWhite;
        colB = PALETTE.iceCyan;
        glowWeight = 0.38 * sp.glow;
      } else {
        colA = PALETTE.cerulean;
        colB = PALETTE.brightCobalt;
        glowWeight = 0.14 * sp.glow;
      }

      const scaleZ = sp.isGround ? 1.6 : 11.5;
      const baseZ = sp.isGround ? 0.55 : 4.5;
      const zLift = baseZ + (1.0 - rNorm * 0.72 + (rand() - 0.5) * 0.12) * scaleZ;

      strokes[cursor++] = {
        cx: sp.cx,
        cy: sp.cy,
        radius,
        isGround: sp.isGround,
        baseAngle,
        zLift,
        speed: 0.70 + rand() * 0.60,
        phase: rand(),
        len,
        wid,
        glowWeight,
        colA: lerpRgb(colA, colB, rand() * 0.15, (rand() - 0.5) * 0.10),
        colB: lerpRgb(colB, colA, rand() * 0.15, (rand() - 0.5) * 0.10),
      };
    }
  }

  // Draw outer cerulean halo rings first, incandescent golden-cream core rings last.
  strokes.sort((a, b) => b.radius - a.radius);

  const centerArr = new Float32Array(count * 4);
  const orbitArr = new Float32Array(count * 4);
  const metricArr = new Float32Array(count * 4);
  const colAArr = new Float32Array(count * 3);
  const colBArr = new Float32Array(count * 3);
  const idMat = new THREE.Matrix4();

  for (let i = 0; i < count; i++) {
    const s = strokes[i];
    const o4 = i * 4;
    const o3 = i * 3;
    centerArr.set([s.cx, s.cy, s.radius, s.isGround], o4);
    orbitArr.set([s.baseAngle, s.zLift, s.speed, s.phase], o4);
    metricArr.set([s.len, s.wid, s.glowWeight, 0.0], o4);
    colAArr.set(s.colA, o3);
    colBArr.set(s.colB, o3);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aOrbCenter', new THREE.InstancedBufferAttribute(centerArr, 4));
  geo.setAttribute('aOrbOrbit', new THREE.InstancedBufferAttribute(orbitArr, 4));
  geo.setAttribute('aOrbMetrics', new THREE.InstancedBufferAttribute(metricArr, 4));
  geo.setAttribute('aStrokeColorA', new THREE.InstancedBufferAttribute(colAArr, 3));
  geo.setAttribute('aStrokeColorB', new THREE.InstancedBufferAttribute(colBArr, 3));
  return mesh;
}

export class ImpastoWorld extends World {
  static id = 'impasto';
  static label = BACKDROPS.impasto.label;
  static budget = budgetFor('impasto');
  static midiUniforms = Object.freeze(['uEnergy', 'uPitchBalance', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._groundMat = null;
    this._slabMat = null;
    this._orbSlabMat = null;
    this._swirlStrokeMat = null;
    this._orbStrokeMat = null;
    this._slabMeshes = [];
    this._strokeMeshes = [];
    this._builtTier = -1;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('impasto:sky', SKY_RADIUS, buildStarrySky, this.uniforms));
    this._groundMat = createSlabMaterial(this.uniforms, false, false);
    this._slabMat = createSlabMaterial(this.uniforms, true, false);
    this._orbSlabMat = createSlabMaterial(this.uniforms, true, true);
    this._swirlStrokeMat = createSwirlStrokeMaterial(this.uniforms);
    this._orbStrokeMat = createOrbStrokeMaterial(this.uniforms);
    this._rebuildTierContent(this._tier);
  }

  _rebuildTierContent(tier) {
    const clamped = Math.max(0, Math.min(IMPASTO_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._slabMeshes.length > 0) return;

    const frame = this.plateFrame();
    for (const old of this._slabMeshes) {
      frame.remove(old);
      old.geometry.dispose();
    }
    this._slabMeshes.length = 0;

    for (const old of this._strokeMeshes) {
      frame.remove(old);
      old.geometry.dispose();
    }
    this._strokeMeshes.length = 0;

    const cfg = IMPASTO_TIERS[clamped];
    for (const sIdx of cfg.slabs) {
      const spec = SLAB_SPECS[sIdx];
      const geo = createPaintSlabGeometry(spec, cfg.radialSegs, cfg.angularSegs);
      const mat = spec.isGround ? this._groundMat : (spec.isOrb ? this._orbSlabMat : this._slabMat);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = `impasto:slab:${spec.id}`;
      mesh.renderOrder = spec.order;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._slabMeshes.push(mesh);
    }

    const skyStrokes = createSwirlStrokesMesh(
      'impasto:strokes:sky-swirl', cfg.skyStrokes, cfg.segU, cfg.segV, false, 188906, 6, this._swirlStrokeMat,
    );
    const groundStrokes = createSwirlStrokesMesh(
      'impasto:strokes:ground-swirl', cfg.groundStrokes, cfg.segU, cfg.segV, true, 188907, 7, this._swirlStrokeMat,
    );
    const orbStrokes = createOrbStrokesMesh(cfg.orbStrokes, cfg.segU, cfg.segV, this._orbStrokeMat);

    for (const strokes of [skyStrokes, groundStrokes, orbStrokes]) {
      frame.add(strokes);
      this._strokeMeshes.push(strokes);
    }

    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(IMPASTO_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildTierContent(clamped);
  }

  /** Zero-allocation per-frame hook (all 3D brushstroke advection, vortex waves, and orb orbits run on GPU via uTime). */
  update(_dt, _ctx) {}

  usage() {
    return measureBuilders([
      buildStarrySky,
      (ctx, u) => buildSlabVertex(ctx, u, null, null, null, null),
      buildSlabFragment,
      (ctx, u) => buildSwirlStrokeVertex(ctx, u, null, null, null, null, null),
      (ctx, u) => buildOrbStrokeVertex(ctx, u, null, null, null, null, null),
      buildStrokeFragment,
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    this._slabMeshes.length = 0;
    this._strokeMeshes.length = 0;
    const sharedMats = [
      this._groundMat, this._slabMat, this._orbSlabMat,
      this._swirlStrokeMat, this._orbStrokeMat,
    ];
    this._groundMat = null;
    this._slabMat = null;
    this._orbSlabMat = null;
    this._swirlStrokeMat = null;
    this._orbStrokeMat = null;
    this._builtTier = -1;
    super.dispose();
    for (const mat of sharedMats) {
      if (mat && typeof mat.dispose === 'function') mat.dispose();
    }
  }
}
