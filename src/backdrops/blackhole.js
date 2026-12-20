import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, atan, attribute, cameraPosition, clamp, cos, dot, exp, float, floor,
  fract, fwidth, length, max, mix, normalWorld, normalize, positionLocal, positionWorld, pow,
  screenCoordinate, sin, smoothstep, sqrt, uv, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor } from '../backdroppolicy.js';
import { createContext, hash12, toSRGB, toneFit } from '../backdropcommon.js';
import {
  World, billboardBasisPlate, createSkyDomeMesh, hexToSceneLinear,
  measureBuilders, setBloomEmissive,
} from './base.js';

// 3D relativistic black hole backdrop in plate frame (+X across the keyboard,
// +Y toward the horizon = world -Z, +Z up = world +Y, origin at y = PLATE_Y).
//
// Visual design and relativistic shader architecture adapted from
// https://github.com/ibra-kdbra/black-hole (MIT License) into 100% procedural
// Three.js r187 TSL node materials (WebGPU + WebGL 2 fallback, zero
// ShaderMaterial, zero external textures, pure continuous ambient animation):
//   - Obsidian cosmic sky dome with subtle warm/indigo nebula wash & dome stars
//   - Planckian-locus blackbody starfield shells with fwidth anti-aliasing
//   - Depth-written Schwarzschild event-horizon shadow with simmering Fresnel rim
//   - Shimmering photon ring & Einstein halo billboard (selective MRT bloom)
//   - Gravitationally lensed upper/lower accretion arches hugging the shadow
//   - Unwound two-phase Keplerian + Kerr frame-dragging accretion disc with
//     relativistic Doppler beaming, gravitational redshift & orbiting hot spot
//   - Understated synchrotron polar jets on Tier 0 / Tier 1

const SKY_RADIUS = 560;

// Gigantic Gargantua framing: the world's physical radii are multiplied by
// BH_SCALE and its standoff behind the keyboard by BH_DISTANCE. The hole is
// 400x the base size (1x = shadow radius 20, rs 7.7) and the stage (camera +
// piano) sits 250x further from it than the base standoff (125 -> 31,250).
// Shadow radius 8,000 u at ~31,362 from the front camera (R/d 0.255, camera
// outside the event horizon).
//
// The stage camera's 800-unit far plane (cameraFar()) is far too short at
// this scale, so the world raises the camera's far plane for its own render
// pass through `renderFar` (see Backdrop._renderWorld) and restores it before
// the stage draws.
const BH_SCALE = 400.0;
const BH_DISTANCE = 250.0;

// Black hole placement in plate coordinates:
//   plate (BH_X, 125 * BH_DISTANCE, 7) -> world (BH_X, PLATE_Y + 7, -BH_Y).
// Framed right of centre so the full shadow sphere and photon ring stay inside
// Front and Perform without clipping, while remaining visible in Side view.
const BH_X = 8800.0;
const BH_Y = 125.0 * BH_DISTANCE;
// Lower the hole in plate coordinates as the standoff grows so the whole
// shadow and photon ring sit inside the front frame below the top edge.
const BH_Z = 7.0 - 377.0;
const BH_WORLD = [BH_X, PLATE_Y + BH_Z, -BH_Y];

// Geometric scale in scene units (r_s = 7.7 => r_shadow = sqrt(27)/2 * r_s = 20.0).
const RS = 7.7 * BH_SCALE;
const SHADOW_RADIUS = (Math.sqrt(27) / 2) * RS;
const DISC_INNER = SHADOW_RADIUS * 1.19; // clamped outside shadow to avoid z-fighting
const DISC_OUTER = 148.0 * BH_SCALE;
// Far plane this world needs for its own pass: the disc's farthest rim seen
// from the farthest orbit camera (z = 150, MAX_DISTANCE), plus a margin.
const RENDER_FAR = Math.ceil((BH_Y + DISC_OUTER + 150) * 1.15 / 100) * 100;
const KERR_SPIN = 0.65;
const FLOW_SPEED = 4.6;
// On-screen orbital tempo: physical Keplerian omega falls as 1/BH_SCALE, so
// the disc would look frozen at large scale. Multiply angular rates by the
// size ratio (SHADOW_RADIUS / 20) to keep physical ratios, then by this
// constant so the orbit is clearly visible in a few seconds at any scale.
const ORBIT_TEMPO = 3.5;
const ORBITAL_RATE = BH_SCALE * ORBIT_TEMPO;
const RING_ORBIT_PERIOD_S = 14.0;
const RING_PLANE_SIZE = SHADOW_RADIUS * 5.2;
const LENS_RADIUS = SHADOW_RADIUS * 3.1;
const JET_LENGTH = 118.0 * BH_SCALE;
const JET_BASE_R = 1.6 * BH_SCALE;
const JET_TIP_R = 9.5 * BH_SCALE;

// Cinematic tilted equatorial frame: tilted slightly toward the viewer around
// world X so the disc opens into a dramatic ellipse, with a gentle roll around Z.
const TILT_X = 0.22;
const ROLL_Z = -0.11;

function buildBlackholeBasis() {
  const cT = Math.cos(TILT_X);
  const sT = Math.sin(TILT_X);
  const cR = Math.cos(ROLL_Z);
  const sR = Math.sin(ROLL_Z);

  const v1y = sT;
  const v1z = -cT;
  const s1y = cT;
  const s1z = sT;

  const wU = [cR, sR, 0];
  const wV = [-sR * v1y, cR * v1y, v1z];
  const wSpin = [-sR * s1y, cR * s1y, s1z];

  // Plate coordinates map world direction (wx, wy, wz) -> (wx, -wz, wy).
  const toPlate = ([wx, wy, wz]) => [wx, -wz, wy];
  return {
    wU,
    wV,
    wSpin,
    pU: toPlate(wU),
    pV: toPlate(wV),
    pSpin: toPlate(wSpin),
  };
}

const BASIS = Object.freeze(buildBlackholeBasis());

/** Concentric Planckian blackbody star shells (near + far). */
const STAR_SHELL_SPECS = Object.freeze([
  { id: 'near', count: 300, rMin: 165, rMax: 245, sMin: 2.2, sMax: 4.4, bMin: 1.35, bMax: 2.55, order: -4 },
  { id: 'far', count: 1600, rMin: 310, rMax: 430, sMin: 1.15, sMax: 2.25, bMin: 0.45, bMax: 1.20, order: -5 },
]);

/** Real geometry & object work per adaptive quality tier (0 = high, 2 = low). */
const BLACKHOLE_TIERS = Object.freeze([
  { shadowW: 72, shadowH: 48, discTheta: 96, discRad: 24, jets: true, jetRad: 24, jetH: 12, shells: [0, 1], farScale: 1.0 },
  { shadowW: 48, shadowH: 32, discTheta: 64, discRad: 16, jets: true, jetRad: 16, jetH: 8, shells: [0, 1], farScale: 0.56 },
  { shadowW: 28, shadowH: 20, discTheta: 44, discRad: 10, jets: false, jetRad: 0, jetH: 0, shells: [0], farScale: 0.0 },
]);

function makeRng(seed) {
  let s = seed | 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Planckian-locus blackbody colour approximation (Tanner Helland fit), matching
 * `Stars.blackbodyColor` in ibra-kdbra/black-hole (2500K red dwarfs to 25000K blue giants).
 */
function blackbodyColor(kelvin) {
  const t = kelvin / 100;
  let r;
  let g;
  let b;
  if (t <= 66) {
    r = 255;
    g = 99.47 * Math.log(t) - 161.12;
  } else {
    r = 329.7 * Math.pow(t - 60, -0.1332);
    g = 288.12 * Math.pow(t - 60, -0.0755);
  }
  if (t >= 66) b = 255;
  else if (t <= 19) b = 0;
  else b = 138.52 * Math.log(t - 10) - 305.04;
  const c01 = (x) => Math.min(255, Math.max(0, x)) / 255;
  return [c01(r), c01(g), c01(b)];
}

/**
 * Gargantua / Ember blackbody plasma ramp in scene-linear space (pure TSL, zero
 * external gradient textures). `t = 0` is cool outer crimson-ember, `t = 1` is
 * incandescent warm-gold inner ISCO plasma.
 */
function plasmaColor(t) {
  const k = clamp(t, 0.0, 1.0);
  const c0 = vec3(0.18, 0.036, 0.012); // deep outer ember
  const c1 = vec3(0.84, 0.28, 0.048);  // rich amber-orange
  const c2 = vec3(1.18, 0.58, 0.14);   // luminous amber-gold
  const c3 = vec3(1.42, 1.02, 0.52);   // warm solar gold
  const c4 = vec3(1.68, 1.44, 1.12);   // warm incandescent inner core
  const a = mix(c0, c1, smoothstep(0.0, 0.30, k));
  const b = mix(a, c2, smoothstep(0.24, 0.58, k));
  const c = mix(b, c3, smoothstep(0.52, 0.84, k));
  return mix(c, c4, smoothstep(0.80, 1.0, k));
}

/** Build the deep-space obsidian cosmic sky dome with subtle nebula wash and dome stars. */
function buildBlackholeSky(_ctx, u) {
  const bg = BACKDROPS.blackhole.background;
  const topLin = hexToSceneLinear(bg.top);
  const midLin = hexToSceneLinear(bg.mid);
  const botLin = hexToSceneLinear(bg.bottom);
  const glowLin = hexToSceneLinear(bg.glow.color);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);

  const s1 = smoothstep(0.0, 0.26, elev);
  const s2 = smoothstep(0.10, 0.66, elev);
  const lo = mix(vec3(...botLin), vec3(...midLin), s1);
  const skyLin = mix(lo, vec3(...topLin), s2).toVar();

  // Subtle cosmic dust & warm accretion scatter halo toward the singularity direction.
  const bhDir = normalize(vec3(BH_WORLD[0], BH_WORLD[1], BH_WORLD[2]).sub(cameraPosition));
  const bhAlign = max(dot(dir, bhDir), 0.0);
  const warmHaze = pow(bhAlign, 6.0).mul(0.095).add(pow(bhAlign, 22.0).mul(0.14));
  skyLin.addAssign(vec3(...glowLin).mul(warmHaze));

  // Faint diagonal deep-space nebula band inspired by ibra-kdbra/black-hole Nebula.js.
  const diag = dir.x.mul(0.55).add(dir.y.mul(0.83));
  const dustBand = exp(diag.mul(diag).negate().mul(9.0)).mul(smoothstep(0.02, 0.22, abs(dir.y)));
  skyLin.addAssign(vec3(0.028, 0.022, 0.056).mul(dustBand).mul(0.55));

  // Pinpoint background stars across the deep-space dome (0 fbm, 0 loops).
  const denom = max(abs(dir.z).add(0.42), 0.42);
  const domeUv = vec2(dir.x.div(denom), dir.y.div(denom)).mul(34.0);
  const sc = floor(domeUv);
  const sf = fract(domeUv).sub(0.5);
  const sh = hash12(sc.add(13.7));
  const sj = vec2(hash12(sc.add(19.3)), hash12(sc.add(27.1))).sub(0.5).mul(0.55);
  const sd = length(sf.sub(sj));
  const starMask = smoothstep(0.84, 0.99, sh).mul(float(1.0).sub(smoothstep(0.012, 0.075, sd)));
  // Occlude dome stars behind the event horizon shadow and bright accretion disc bands.
  const bhVec = vec3(BH_WORLD[0], BH_WORLD[1], BH_WORLD[2]).sub(cameraPosition);
  const bhDist = length(bhVec);
  const sinA = sqrt(max(float(1.0).sub(bhAlign.mul(bhAlign)), 0.0));
  const impactR = bhDist.mul(sinA);
  const wSpinSky = vec3(BASIS.wSpin[0], BASIS.wSpin[1], BASIS.wSpin[2]);
  const spinOff = abs(dot(dir.sub(bhDir.mul(bhAlign)), wSpinSky)).mul(bhDist);
  const outsideShadow = smoothstep(SHADOW_RADIUS * 1.15, SHADOW_RADIUS * 1.85, impactR);
  const inDiscBand = float(1.0).sub(smoothstep(DISC_OUTER * 0.32, DISC_OUTER * 0.72, impactR))
    .mul(float(1.0).sub(smoothstep(SHADOW_RADIUS * 0.45, SHADOW_RADIUS * 1.15, spinOff)));
  const outsideCore = outsideShadow.mul(float(1.0).sub(inDiscBand.mul(0.92)));
  const starTint = mix(vec3(0.76, 0.84, 1.0), vec3(1.0, 0.86, 0.68), hash12(sc.add(41.9)));
  skyLin.addAssign(starTint.mul(starMask).mul(outsideCore).mul(0.46));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const hazeBell = exp(dir.y.mul(dir.y).negate().mul(48.0)).mul(0.82);
  const col = mix(skySrgb, u.uFogColor, clamp(hazeBell, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/**
 * Event horizon shadow fragment shader (adapted from ibra-kdbra/black-hole
 * `shaders/shadow/fragment.glsl`): void-black core with a thin simmering Fresnel
 * rim of turbulent warm captured light concentrated toward the disc plane.
 */
function buildShadowFragment(ctx, u, vLocalDir = vec3(0, 0, 1)) {
  const nLoc = normalize(vLocalDir);
  // Plate-frame unit normal -> world-space unit normal (x, z, -y).
  const N = normalize(vec3(nLoc.x, nLoc.z, nLoc.y.negate()));
  const V = normalize(cameraPosition.sub(positionWorld));
  const fresnel = pow(clamp(float(1.0).sub(abs(dot(N, V))), 0.0, 1.0), 6.0);

  // Turbulence crawling along the silhouette, brighter toward the equatorial disc plane.
  const spinPlate = vec3(BASIS.pSpin[0], BASIS.pSpin[1], BASIS.pSpin[2]);
  const eqHeight = dot(nLoc, spinPlate);
  const az = atan(nLoc.x, nLoc.y).div(6.2831853);
  const turbNoise = ctx.vnoise(vec2(az.mul(10.0).sub(u.uTime.mul(0.18)), eqHeight.mul(4.5).add(u.uTime.mul(0.10))));
  const turbulence = float(0.40).add(turbNoise.mul(0.65));

  const planeGlow = float(1.0).sub(smoothstep(0.0, 0.88, abs(eqHeight))).mul(0.65).add(0.35);
  const rimCol = vec3(1.18, 0.62, 0.22).mul(fresnel).mul(turbulence).mul(planeGlow).mul(1.05);
  const cBase = toSRGB(toneFit(rimCol, u.uExposure));
  return vec4(cBase, 1.0);
}

function createShadowMaterial(u) {
  const vLocalDir = varying(vec3(0, 0, 1), 'vBhShadowDir');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true,
    depthTest: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => {
    vLocalDir.assign(normalize(positionLocal));
    return positionLocal;
  })();
  mat.colorNode = Fn(() => buildShadowFragment(createContext(u, false), u, vLocalDir))();
  return mat;
}

/**
 * Shimmering photon ring & Einstein halo billboard (adapted from
 * ibra-kdbra/black-hole `shaders/photonRing/fragment.glsl`).
 */
function buildPhotonRingFragment(ctx, u, vUvNode = uv()) {
  const p = vUvNode.sub(0.5);
  const d = length(p).mul(RING_PLANE_SIZE);
  const az = atan(p.y, p.x).div(6.2831853);

  // Photons on their last orbits arrive in uneven crawling bursts.
  const shimmerNoise = ctx.vnoise(vec2(az.mul(9.0).sub(u.uTime.mul(0.24)), float(0.35).add(u.uTime.mul(0.08))));
  const shimmer = float(0.76).add(shimmerNoise.mul(0.48));

  // Orbiting hot spots: the lensed images of clumps orbiting at the photon
  // orbit circle the ring, with slight period differences between the 1x, 2x
  // and higher-order images (Beaming + lensing make them brighten and dim).
  const phi = az.mul(6.2831853);
  const orbitPhase = u.uTime.mul(6.2831853 / RING_ORBIT_PERIOD_S);
  const knotA = exp(cos(phi.sub(orbitPhase)).sub(1.0).mul(9.0));
  const knotB = exp(cos(phi.sub(orbitPhase.add(2.35))).sub(1.0).mul(15.0)).mul(0.72);
  const knotC = exp(cos(phi.sub(orbitPhase.mul(0.71).sub(4.1))).sub(1.0).mul(12.0)).mul(0.5);
  const knots = knotA.add(knotB).add(knotC);
  const orbiting = float(0.78).add(knots.mul(0.32));

  const rPh = float(SHADOW_RADIUS * 1.03);
  const ringDelta = d.sub(rPh).div(SHADOW_RADIUS * 0.045);
  const ring = exp(ringDelta.mul(ringDelta).negate());

  // Soft gravitational-lensing halo outside the photon sphere + faint outer Einstein ripple.
  const outside = smoothstep(rPh.sub(0.4), rPh.add(1.1), d);
  const halo = outside.mul(exp(max(d.sub(rPh), 0.0).negate().div(SHADOW_RADIUS * 0.55))).mul(0.20);
  const einsteinDelta = d.sub(SHADOW_RADIUS * 1.55).div(SHADOW_RADIUS * 0.16);
  const einstein = exp(einsteinDelta.mul(einsteinDelta).negate()).mul(0.075);
  const edgeFade = float(1.0).sub(smoothstep(RING_PLANE_SIZE * 0.36, RING_PLANE_SIZE * 0.49, d));

  const strength = ring.mul(1.08).add(halo).add(einstein).mul(shimmer).mul(orbiting).mul(edgeFade);
  const ringLin = mix(vec3(1.12, 0.54, 0.16), vec3(1.52, 1.20, 0.78), ring).mul(strength);
  const cBase = toSRGB(toneFit(ringLin, u.uExposure));
  return vec4(cBase, clamp(strength, 0.0, 1.0));
}

function createPhotonRingMaterial(u) {
  const vUv = varying(uv(), 'vBhRingUv');
  const mat = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  const center = vec3(BH_X, BH_Y, BH_Z);
  mat.positionNode = Fn(() => {
    const basis = billboardBasisPlate();
    vUv.assign(uv());
    // Slight offset toward camera so the additive ring never clips the shadow sphere rim.
    return center
      .add(basis.towardCam.mul(SHADOW_RADIUS * 0.12))
      .add(basis.right.mul(positionLocal.x.mul(RING_PLANE_SIZE)))
      .add(basis.up.mul(positionLocal.y.mul(RING_PLANE_SIZE)));
  })();
  mat.colorNode = Fn(() => buildPhotonRingFragment(createContext(u, false), u, vUv))();
  setBloomEmissive(mat, Fn(() => {
    const p = vUv.sub(0.5);
    const d = length(p).mul(RING_PLANE_SIZE);
    const rPh = float(SHADOW_RADIUS * 1.03);
    const delta = d.sub(rPh).div(SHADOW_RADIUS * 0.055);
    const phi = atan(p.y, p.x);
    const orbitPhase = u.uTime.mul(6.2831853 / RING_ORBIT_PERIOD_S);
    const knotA = exp(cos(phi.sub(orbitPhase)).sub(1.0).mul(9.0));
    const knotB = exp(cos(phi.sub(orbitPhase.add(2.35))).sub(1.0).mul(15.0)).mul(0.72);
    const knotC = exp(cos(phi.sub(orbitPhase.mul(0.71).sub(4.1))).sub(1.0).mul(12.0)).mul(0.5);
    const orbiting = float(0.78).add(knotA.add(knotB).add(knotC).mul(0.32));
    const g = exp(delta.mul(delta).negate()).mul(1.35).mul(orbiting);
    return vec4(vec3(1.0, 0.80, 0.46).mul(g), clamp(g, 0.0, 1.0));
  })());
  return mat;
}

/**
 * Gravitationally lensed far-side accretion arches (upper & lower Gargantua
 * arcs bending light from behind the black hole over/under the shadow).
 */
function buildLensArchFragment(ctx, u, vUvNode = uv(), vViewSin = float(0.25)) {
  const p = vUvNode.sub(0.5).mul(2.0).mul(LENS_RADIUS);
  const r = length(p);
  const safeR = max(r, 1e-3);
  const polarSin = p.y.div(safeR); // +1 at north pole (upper arch), -1 at south pole (lower arch)
  const absPolar = abs(polarSin);

  // Upper arch arches higher & brighter than the secondary under-arch.
  const isUpper = smoothstep(-0.12, 0.18, polarSin);
  const archOuter = mix(float(SHADOW_RADIUS * 1.56), float(SHADOW_RADIUS * 2.15), isUpper);
  const archInner = float(SHADOW_RADIUS * 1.01);
  const archT = clamp(r.sub(archInner).div(max(archOuter.sub(archInner), 1.0)), 0.0, 1.0);

  // Keep the void-black shadow core strictly clear while peaking smoothly over the poles.
  const innerMask = smoothstep(SHADOW_RADIUS * 0.98, SHADOW_RADIUS * 1.07, r);
  const outerMask = float(1.0).sub(smoothstep(0.55, 1.0, archT));
  // Smooth pole-concentrated crescent when viewed edge-on, softening when viewed face-on.
  const poleWeight = mix(pow(absPolar, 1.35), float(0.65), smoothstep(0.45, 0.92, vViewSin));
  const polarFade = smoothstep(0.04, 0.36, absPolar);
  const radialBand = innerMask.mul(outerMask).mul(mix(float(0.62), float(1.0), isUpper));

  // Turbulent plasma flowing azimuthally along the lensed arch (1 fbm call).
  const az = atan(p.y, p.x);
  const flowP = vec2(cos(az.sub(u.uTime.mul(0.32))), sin(az.sub(u.uTime.mul(0.32))))
    .mul(float(1.6).add(archT.mul(2.4)))
    .add(vec2(archT.mul(3.2).sub(u.uTime.mul(0.18)), float(2.1)));
  const n = ctx.fbm(flowP);

  // Orbiting hot spots: lensed images of clumps circling the photon orbit
  // travel the ring, brightening and dimming the arches as they pass.
  const orbitPhase = u.uTime.mul(6.2831853 / RING_ORBIT_PERIOD_S);
  const archKnot = exp(cos(az.sub(orbitPhase)).sub(1.0).mul(2.4)).mul(0.95)
    .add(exp(cos(az.sub(orbitPhase.add(2.35))).sub(1.0).mul(3.6)).mul(0.55));
  const archOrbit = float(0.70).add(archKnot.mul(0.38));

  // Subtle Doppler asymmetry matching the approaching/receding sides of the equatorial disc.
  const sideBias = clamp(float(1.0).sub(p.x.div(LENS_RADIUS).mul(0.45)), 0.62, 1.42);
  const heat = clamp(float(1.0).sub(archT).mul(0.88).add(n.sub(0.42).mul(0.45)), 0.0, 1.0);
  const density = radialBand.mul(polarFade).mul(poleWeight).mul(float(0.42).add(n.mul(0.75))).mul(archOrbit).mul(1.15);
  const archLin = plasmaColor(heat).mul(density).mul(sideBias).mul(0.92);

  const cBase = toSRGB(toneFit(archLin, u.uExposure));
  const alpha = clamp(density.mul(0.95), 0.0, 1.0);
  return vec4(cBase, alpha);
}

function createLensArchMaterial(u) {
  const vUv = varying(uv(), 'vBhLensUv');
  const vViewSin = varying(float(0.25), 'vBhLensViewSin');
  const mat = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  const center = vec3(BH_X, BH_Y, BH_Z);
  const spinPlate = vec3(BASIS.pSpin[0], BASIS.pSpin[1], BASIS.pSpin[2]);

  mat.positionNode = Fn(() => {
    const basis = billboardBasisPlate();
    // Project black hole spin axis onto the camera billboard plane so local +Y
    // always aligns with the black hole's projected north pole.
    const sRight = dot(spinPlate, basis.right);
    const sUp = dot(spinPlate, basis.up);
    const sLen = max(sqrt(sRight.mul(sRight).add(sUp.mul(sUp))), 1e-4);
    const projUp = basis.right.mul(sRight.div(sLen)).add(basis.up.mul(sUp.div(sLen)));
    const projRight = basis.right.mul(sUp.div(sLen)).sub(basis.up.mul(sRight.div(sLen)));
    const viewSin = clamp(abs(dot(spinPlate, basis.towardCam)), 0.0, 1.0);

    vUv.assign(uv());
    vViewSin.assign(viewSin);
    return center
      .sub(basis.towardCam.mul(SHADOW_RADIUS * 0.15))
      .add(projRight.mul(positionLocal.x.mul(LENS_RADIUS * 2.0)))
      .add(projUp.mul(positionLocal.y.mul(LENS_RADIUS * 2.0)));
  })();
  mat.colorNode = Fn(() => buildLensArchFragment(createContext(u, false), u, vUv, vViewSin))();
  setBloomEmissive(mat, Fn(() => {
    const p = vUv.sub(0.5).mul(2.0).mul(LENS_RADIUS);
    const r = length(p);
    const polar = abs(p.y).div(max(r, 1e-3));
    const inner = smoothstep(SHADOW_RADIUS * 0.99, SHADOW_RADIUS * 1.08, r);
    const outer = float(1.0).sub(smoothstep(SHADOW_RADIUS * 1.15, SHADOW_RADIUS * 1.85, r));
    const g = inner.mul(outer).mul(pow(polar, 1.4)).mul(0.85);
    return vec4(vec3(1.15, 0.72, 0.30).mul(g), clamp(g, 0.0, 1.0));
  })());
  return mat;
}

/**
 * Build the tilted annular accretion disc BufferGeometry in plate-frame space.
 * Stores per-vertex `(r, theta, rNorm, 0)` in `aDiscCoord` so the fragment stage
 * runs seamless Keplerian flow-map advection and exact relativistic Doppler math.
 */
function createAccretionDiscGeometry(thetaSegs, radSegs) {
  const ringVerts = thetaSegs + 1;
  const vertCount = (radSegs + 1) * ringVerts;
  const positions = new Float32Array(vertCount * 3);
  const discCoords = new Float32Array(vertCount * 4);
  const indices = [];

  const [ux, uy, uz] = BASIS.pU;
  const [vx, vy, vz] = BASIS.pV;

  let cursor = 0;
  for (let i = 0; i <= radSegs; i++) {
    const t = i / radSegs;
    // Concentrate radial rings near the bright inner ISCO edge.
    const rNorm = Math.pow(t, 1.45);
    const r = DISC_INNER + (DISC_OUTER - DISC_INNER) * rNorm;
    for (let j = 0; j <= thetaSegs; j++) {
      const theta = (j / thetaSegs) * Math.PI * 2;
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      const o3 = cursor * 3;
      positions[o3] = BH_X + (ux * c + vx * s) * r;
      positions[o3 + 1] = BH_Y + (uy * c + vy * s) * r;
      positions[o3 + 2] = BH_Z + (uz * c + vz * s) * r;

      const o4 = cursor * 4;
      discCoords[o4] = r;
      discCoords[o4 + 1] = theta;
      discCoords[o4 + 2] = rNorm;
      discCoords[o4 + 3] = 0;
      cursor++;
    }
  }

  for (let i = 0; i < radSegs; i++) {
    const row0 = i * ringVerts;
    const row1 = (i + 1) * ringVerts;
    for (let j = 0; j < thetaSegs; j++) {
      const i00 = row0 + j;
      const i01 = row0 + j + 1;
      const i10 = row1 + j;
      const i11 = row1 + j + 1;
      indices.push(i00, i10, i11);
      indices.push(i00, i11, i01);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aDiscCoord', new THREE.BufferAttribute(discCoords, 4));
  geo.setIndex(indices);
  return geo;
}

/**
 * Relativistic accretion disc fragment shader (adapted from ibra-kdbra/black-hole
 * `shaders/disc/fragment.glsl` commits `cfe63be1`, `0002ca07`, and `af4f2269`):
 *   - Unwound two-phase flow-map advection (rigid rotation + bounded Keplerian
 *     & Lense-Thirring frame-dragging shear + inward radial plasma drift)
 *   - Orbiting magnetic-reconnection hot spot just outside ISCO
 *   - Relativistic Doppler beaming (`delta^3`) and spectral blueshift/redshift
 *   - Gravitational redshift near the inner edge
 */
function buildDiscFragment(ctx, u, vDisc = vec4(48.0, 0.0, 0.25, 0.0)) {
  const r = max(vDisc.x, DISC_INNER);
  const theta = vDisc.y;
  const rNorm = clamp(vDisc.z, 0.0, 1.0);
  const t = u.uTime;
  // Orbital clock: physical omega falls as 1/BH_SCALE, so advance the orbital
  // phase on a clock scaled by the size ratio and the orbital tempo. The
  // Keplerian shear ratios stay physical at every scale; the flow-map rewind
  // stays on the real clock so its winding per cycle matches the base tuning.
  const tOrb = t.mul(float(ORBITAL_RATE));

  // Keplerian angular velocity + Kerr Lense-Thirring frame dragging (M = rs / 2).
  const M = float(0.5 * RS);
  const r3 = r.mul(r).mul(r);
  const omega = sqrt(M.div(r3)).add(float(KERR_SPIN * 2.0).mul(M).mul(M).div(r3));

  const rRef = float(DISC_INNER + (DISC_OUTER - DISC_INNER) * 0.26);
  const rRef3 = rRef.mul(rRef).mul(rRef);
  const omegaRef = sqrt(M.div(rRef3)).add(float(KERR_SPIN * 2.0).mul(M).mul(M).div(rRef3));
  const rigid = omegaRef.mul(tOrb).mul(FLOW_SPEED);
  const shear = omega.sub(omegaRef).mul(FLOW_SPEED).mul(float(ORBITAL_RATE));

  // Two half-offset shear phases cross-faded flow-map style (prevents spiral wind-up).
  // Cycle length is real seconds while the angular phase runs on the orbit clock.
  const cycle = float(36.0 / ORBIT_TEMPO);
  const cy = t.div(cycle);
  const offsetA = fract(cy).sub(0.5).mul(cycle);
  const offsetB = fract(cy.add(0.5)).sub(0.5).mul(cycle);
  const weightB = abs(fract(cy).mul(2.0).sub(1.0));

  const angA = theta.sub(rigid.add(shear.mul(offsetA)));
  const angB = theta.sub(rigid.add(shear.mul(offsetB)));
  const radScale = float(1.45).add(rNorm.mul(3.4));
  const inflow = t.mul(0.24);
  const spiralTwist = rNorm.mul(5.2);

  // Seamless periodic evaluation on (cos(ang), sin(ang)) — zero seam at 0/2pi.
  const pA = vec2(cos(angA.add(spiralTwist)), sin(angA.add(spiralTwist)))
    .mul(radScale)
    .add(vec2(rNorm.mul(3.8).add(inflow), rNorm.mul(-2.1).add(inflow.mul(0.7))));
  const pB = vec2(cos(angB.add(spiralTwist)), sin(angB.add(spiralTwist)))
    .mul(radScale)
    .add(vec2(rNorm.mul(3.8).add(inflow).add(5.3), rNorm.mul(-2.1).add(inflow.mul(0.7)).add(2.7)));

  const nA = ctx.fbm(pA);
  const nB = ctx.fbm(pB);
  const plasma = mix(nA, nB, weightB);

  // Sharp ISCO inner truncation + smooth outer fade into deep space.
  const innerFalloff = smoothstep(0.0, 0.055, rNorm);
  const outerFalloff = float(1.0).sub(smoothstep(0.28, 1.0, rNorm));
  const radialEnv = innerFalloff.mul(outerFalloff);

  // Fade the surface out as it approaches the camera: at this scale the
  // annulus reaches around the viewer, and where the plane crosses the near
  // clip plane the cut reads as a straight seam across the sky.
  const camDist = length(cameraPosition.sub(positionWorld));
  const nearFade = smoothstep(6.0, 48.0, camDist);

  // Orbiting hot-spot magnetic flare riding just outside the inner ISCO edge.
  const spotR = DISC_INNER * 1.18;
  const spotOmega = Math.sqrt((0.5 * RS) / (spotR * spotR * spotR))
    + (KERR_SPIN * 2.0 * 0.25 * RS * RS) / (spotR * spotR * spotR);

  // Orbiting hot clump near the inner rim: the ISCO edge carries a bright arc
  // that travels around with the flow (same Keplerian rate as the spot).
  const rimPhase = theta.sub(tOrb.mul(spotOmega * FLOW_SPEED));
  const rimKnot = exp(cos(rimPhase).sub(1.0).mul(3.2));
  const rimBoost = float(0.82).add(rimKnot.mul(0.38));
  const rimWeight = smoothstep(0.42, 0.06, rNorm);

  // Concentric shear filaments + turbulent plasma density.
  const bands = sin(rNorm.mul(26.0).add(plasma.mul(5.5)).add(t.mul(0.65))).mul(0.16).add(0.84);
  const density = clamp(radialEnv.mul(float(0.45).add(plasma.mul(0.85))).mul(bands), 0.0, 1.0)
    .mul(nearFade).mul(mix(float(1.0), rimBoost, rimWeight));
  const heat = clamp(float(1.0).sub(rNorm).mul(0.82).add(plasma.sub(0.36).mul(0.46)), 0.0, 1.0);
  const col = plasmaColor(heat).toVar();

  const spotAngle = fract(theta.sub(tOrb.mul(spotOmega * FLOW_SPEED)).div(6.2831853).add(0.5)).sub(0.5);
  const spotRad = r.sub(spotR).div(SHADOW_RADIUS * 0.34);
  const spotPulse = sin(t.mul(0.45)).mul(0.16).add(0.84);
  const spot = exp(spotAngle.div(0.055).mul(spotAngle.div(0.055)).add(spotRad.mul(spotRad)).negate())
    .mul(spotPulse).mul(radialEnv).mul(nearFade);
  col.addAssign(vec3(1.52, 1.16, 0.72).mul(spot).mul(0.75));

  // Relativistic Doppler beaming: beta = sqrt(rs / (2 r)), tangential velocity in world space.
  const beta = clamp(sqrt(float(RS).div(r.mul(2.0))), 0.0, 0.62);
  const wU = vec3(BASIS.wU[0], BASIS.wU[1], BASIS.wU[2]);
  const wV = vec3(BASIS.wV[0], BASIS.wV[1], BASIS.wV[2]);
  const tangential = normalize(wU.mul(sin(theta).negate()).add(wV.mul(cos(theta))));
  const viewDir = normalize(cameraPosition.sub(positionWorld));
  const gamma = float(1.0).div(sqrt(max(float(1.0).sub(beta.mul(beta)), 0.15)));
  const doppler = float(1.0).div(max(gamma.mul(float(1.0).sub(beta.mul(dot(tangential, viewDir)))), 0.35));

  const beaming = clamp(pow(doppler, 3.0), 0.38, 1.62);
  const spectral = vec3(pow(doppler, -0.85), 1.0, pow(doppler, 0.85));
  col.mulAssign(mix(float(1.0), beaming, 0.82));
  col.mulAssign(mix(vec3(1.0), spectral, 0.42));

  // Combined gravitational + orbital redshift near the inner edge.
  const grav = sqrt(max(float(1.0).sub(float(1.5 * RS).div(r)), 0.08));
  col.mulAssign(mix(float(1.0), pow(grav, 1.25), 0.65));

  const cBase = toSRGB(toneFit(col.mul(density.mul(1.15).add(float(0.10).mul(nearFade))), u.uExposure));
  const alpha = clamp(density.mul(0.96).add(spot.mul(0.35)), 0.0, 1.0);
  return vec4(cBase, alpha);
}

function createAccretionDiscMaterial(u) {
  const vDisc = varying(vec4(48.0, 0.0, 0.25, 0.0), 'vBhDiscCoord');
  const mat = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => {
    vDisc.assign(attribute('aDiscCoord', 'vec4'));
    return positionLocal;
  })();
  mat.colorNode = Fn(() => buildDiscFragment(createContext(u, false), u, vDisc))();
  setBloomEmissive(mat, Fn(() => {
    const rNorm = clamp(vDisc.z, 0.0, 1.0);
    const innerGlow = smoothstep(0.0, 0.05, rNorm).mul(float(1.0).sub(smoothstep(0.06, 0.42, rNorm)));
    return vec4(vec3(1.35, 0.78, 0.32).mul(innerGlow).mul(1.25), clamp(innerGlow, 0.0, 1.0));
  })());
  return mat;
}

/**
 * Relativistic synchrotron polar jets (adapted from ibra-kdbra/black-hole
 * `sources/experience/Jets.js` & `shaders/jet/fragment.glsl`).
 */
function buildJetFragment(ctx, u, vUvNode = uv()) {
  const along = clamp(vUvNode.y, 0.0, 1.0);
  const plasmaNoise = ctx.vnoise(vec2(vUvNode.x.mul(6.0), along.mul(5.5).sub(u.uTime.mul(1.1))));
  const plasma = float(0.55).add(plasmaNoise.mul(0.65));

  const lengthFalloff = pow(clamp(float(1.0).sub(along), 0.0, 1.0), 2.4);
  const baseFade = smoothstep(0.0, 0.16, along);
  // Soft silhouette Fresnel feathering so polar jet cones never show a hard edge across the disc.
  const jetV = normalize(cameraPosition.sub(positionWorld));
  const rimFeather = pow(clamp(abs(dot(normalize(normalWorld), jetV)), 0.0, 1.0), 1.85);
  const edge = sin(vUvNode.x.mul(6.2831853)).mul(0.5).add(0.5).mul(0.25).add(0.75);

  // Fade jets smoothly when the camera looks nearly down the spin axis.
  const camRel = normalize(cameraPosition.sub(vec3(BH_WORLD[0], BH_WORLD[1], BH_WORLD[2])));
  const wSpin = vec3(BASIS.wSpin[0], BASIS.wSpin[1], BASIS.wSpin[2]);
  const axisFade = float(1.0).sub(smoothstep(0.68, 0.92, abs(dot(camRel, wSpin))));

  const strength = lengthFalloff.mul(baseFade).mul(plasma).mul(edge).mul(rimFeather).mul(axisFade).mul(0.24);
  const jetLin = mix(vec3(0.36, 0.58, 1.0), vec3(0.92, 0.96, 1.0), lengthFalloff).mul(strength.mul(1.65));
  const cBase = toSRGB(toneFit(jetLin, u.uExposure));
  return vec4(cBase, clamp(strength, 0.0, 1.0));
}

function createJetMaterial(u) {
  const vUv = varying(uv(), 'vBhJetUv');
  const mat = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => {
    vUv.assign(uv());
    return positionLocal;
  })();
  mat.colorNode = Fn(() => buildJetFragment(createContext(u, false), u, vUv))();
  return mat;
}

/** Build the north and south collimated jet cone meshes along the black hole spin axis. */
function createJetMeshes(radialSegs, heightSegs, material) {
  const geo = new THREE.CylinderGeometry(JET_TIP_R, JET_BASE_R, JET_LENGTH, radialSegs, heightSegs, true);
  geo.translate(0, SHADOW_RADIUS * 0.92 + JET_LENGTH * 0.5, 0);

  const spinDir = new THREE.Vector3(...BASIS.pSpin).normalize();
  const upY = new THREE.Vector3(0, 1, 0);

  const qNorth = new THREE.Quaternion().setFromUnitVectors(upY, spinDir);
  const north = new THREE.Mesh(geo, material);
  north.name = 'blackhole:jet:north';
  north.position.set(BH_X, BH_Y, BH_Z);
  north.quaternion.copy(qNorth);
  north.renderOrder = 3;
  north.frustumCulled = false;

  const qSouth = new THREE.Quaternion().setFromUnitVectors(upY, spinDir.clone().negate());
  const south = new THREE.Mesh(geo, material);
  south.name = 'blackhole:jet:south';
  south.position.set(BH_X, BH_Y, BH_Z);
  south.quaternion.copy(qSouth);
  south.renderOrder = 3;
  south.frustumCulled = false;

  return [north, south];
}

/** Blackbody star shell fragment shader with fwidth footprint anti-aliasing & scintillation. */
function buildStarFragment(_ctx, u, vUvNode = uv(), vColorNode = vec3(1, 1, 1), vMetaNode = vec3(0, 2, 1)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  const r = length(p);
  const fw = clamp(fwidth(r), 0.0, 0.35);
  const coreInner = float(0.06);
  const coreOuter = max(float(0.28), coreInner.add(fw.mul(1.4)));
  const energyConserve = float(1.0).div(float(1.0).add(fw.mul(2.8)));
  const core = float(1.0).sub(smoothstep(coreInner, coreOuter, r)).mul(energyConserve);
  const halo = exp(r.mul(r).negate().mul(8.5)).mul(0.45).mul(float(1.0).sub(smoothstep(0.45, 1.0, r)));

  const phase = vMetaNode.x;
  const speed = vMetaNode.y;
  const baseBright = vMetaNode.z;
  const twinkle = float(0.75).add(sin(u.uTime.mul(speed).add(phase)).mul(0.25));

  // Mask background star sprites behind the black hole shadow and bright accretion disc bands.
  const rayDir = normalize(positionWorld.sub(cameraPosition));
  const bhVec = vec3(BH_WORLD[0], BH_WORLD[1], BH_WORLD[2]).sub(cameraPosition);
  const bhDist = length(bhVec);
  const bhDir = bhVec.div(max(bhDist, 1.0));
  const bhAlign = max(dot(rayDir, bhDir), 0.0);
  const sinA = sqrt(max(float(1.0).sub(bhAlign.mul(bhAlign)), 0.0));
  const impactR = bhDist.mul(sinA);
  const wSpinStar = vec3(BASIS.wSpin[0], BASIS.wSpin[1], BASIS.wSpin[2]);
  const spinOff = abs(dot(rayDir.sub(bhDir.mul(bhAlign)), wSpinStar)).mul(bhDist);
  const outsideShadow = smoothstep(SHADOW_RADIUS * 1.15, SHADOW_RADIUS * 1.85, impactR);
  const inDiscBand = float(1.0).sub(smoothstep(DISC_OUTER * 0.32, DISC_OUTER * 0.72, impactR))
    .mul(float(1.0).sub(smoothstep(SHADOW_RADIUS * 0.45, SHADOW_RADIUS * 1.15, spinOff)));
  const occMask = outsideShadow.mul(float(1.0).sub(inDiscBand.mul(0.95)));

  const starLin = vColorNode.mul(core.add(halo)).mul(baseBright).mul(twinkle).mul(occMask);
  const cBase = toSRGB(toneFit(starLin, u.uExposure));
  const alpha = clamp(core.add(halo).mul(occMask), 0.0, 1.0);
  return vec4(cBase, alpha);
}

function createStarShellMaterial(u) {
  const vUv = varying(uv(), 'vBhStarUv');
  const vColor = varying(vec3(1, 1, 1), 'vBhStarCol');
  const vMeta = varying(vec3(0, 2, 1), 'vBhStarMeta');
  const mat = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => {
    const aPos = attribute('aStarPos', 'vec4');
    const aCol = attribute('aStarCol', 'vec3');
    const aMeta = attribute('aStarMeta', 'vec3');
    const basis = billboardBasisPlate();
    vUv.assign(uv());
    vColor.assign(aCol);
    vMeta.assign(aMeta);
    return aPos.xyz
      .add(basis.right.mul(positionLocal.x.mul(aPos.w)))
      .add(basis.up.mul(positionLocal.y.mul(aPos.w)));
  })();
  mat.colorNode = Fn(() => buildStarFragment(createContext(u, false), u, vUv, vColor, vMeta))();
  return mat;
}

function createStarShellMesh(spec, count, shellIndex, material) {
  // Star shells sit behind the hole at the base scale; scale their radii and
  // sprite sizes with the standoff so they stay a distant backdrop (not
  // foreground specks over the shadow) at any BH_DISTANCE.
  const starDist = BH_DISTANCE;
  const geo = new THREE.PlaneGeometry(1, 1);
  const posArr = new Float32Array(count * 4);
  const colArr = new Float32Array(count * 3);
  const metaArr = new Float32Array(count * 3);
  const rand = makeRng(8209 + shellIndex * 1933);

  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.name = `blackhole:stars:${spec.id}`;
  mesh.renderOrder = spec.order;
  mesh.frustumCulled = false;

  const idMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    const z = rand() * 2 - 1;
    const a = rand() * Math.PI * 2;
    const rxy = Math.sqrt(Math.max(0, 1 - z * z));
    const dx = Math.cos(a) * rxy;
    const dy = Math.sin(a) * rxy;
    const dz = z;

    const radius = (spec.rMin + rand() * (spec.rMax - spec.rMin)) * starDist;
    const size = (spec.sMin + Math.pow(rand(), 2.2) * (spec.sMax - spec.sMin)) * starDist;
    const bright = spec.bMin + Math.pow(rand(), 1.8) * (spec.bMax - spec.bMin);
    const kelvin = 2500 + Math.pow(rand(), 2.5) * 22500;
    const [cr, cg, cb] = blackbodyColor(kelvin);

    const o4 = i * 4;
    const o3 = i * 3;
    posArr.set([dx * radius, dy * radius, dz * radius, size], o4);
    colArr.set([cr, cg, cb], o3);
    metaArr.set([rand() * 62.83, 1.5 + rand() * 2.0, bright], o3);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aStarPos', new THREE.InstancedBufferAttribute(posArr, 4));
  geo.setAttribute('aStarCol', new THREE.InstancedBufferAttribute(colArr, 3));
  geo.setAttribute('aStarMeta', new THREE.InstancedBufferAttribute(metaArr, 3));
  return mesh;
}

export class BlackholeWorld extends World {
  static id = 'blackhole';
  static label = BACKDROPS.blackhole.label;
  static budget = budgetFor('blackhole');
  static midiUniforms = Object.freeze([]);

  constructor(options = {}) {
    super(options);
    // Far plane this world needs for its own render pass (see Backdrop._renderWorld).
    this.renderFar = RENDER_FAR;
    this._shadowMat = null;
    this._discMat = null;
    this._jetMat = null;
    this._starMat = null;
    this._tierMeshes = [];
    this._builtTier = -1;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);

    frame.add(createSkyDomeMesh('blackhole:sky', SKY_RADIUS, buildBlackholeSky, this.uniforms));

    const lensArch = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), createLensArchMaterial(this.uniforms));
    lensArch.name = 'blackhole:lensArch';
    lensArch.renderOrder = 1;
    lensArch.frustumCulled = false;
    frame.add(lensArch);

    const photonRing = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), createPhotonRingMaterial(this.uniforms));
    photonRing.name = 'blackhole:photonRing';
    photonRing.renderOrder = 4;
    photonRing.frustumCulled = false;
    frame.add(photonRing);

    this._shadowMat = createShadowMaterial(this.uniforms);
    this._discMat = createAccretionDiscMaterial(this.uniforms);
    this._jetMat = createJetMaterial(this.uniforms);
    this._starMat = createStarShellMaterial(this.uniforms);
    this._rebuildTierContent(this._tier);
  }

  _rebuildTierContent(tier) {
    const clamped = Math.max(0, Math.min(BLACKHOLE_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._tierMeshes.length > 0) return;

    const frame = this.plateFrame();
    const disposedGeos = new Set();
    for (const old of this._tierMeshes) {
      frame.remove(old);
      if (old.geometry && !disposedGeos.has(old.geometry)) {
        disposedGeos.add(old.geometry);
        old.geometry.dispose();
      }
    }
    this._tierMeshes.length = 0;

    const cfg = BLACKHOLE_TIERS[clamped];
    const add = (m) => { frame.add(m); this._tierMeshes.push(m); };

    // 1. Opaque depth-written event-horizon shadow sphere.
    const shadowGeo = new THREE.SphereGeometry(SHADOW_RADIUS, cfg.shadowW, cfg.shadowH);
    const shadowMesh = new THREE.Mesh(shadowGeo, this._shadowMat);
    shadowMesh.name = 'blackhole:shadow';
    shadowMesh.position.set(BH_X, BH_Y, BH_Z);
    shadowMesh.renderOrder = 0;
    shadowMesh.frustumCulled = false;
    add(shadowMesh);

    // 2. Relativistic Keplerian accretion disc annulus.
    const discGeo = createAccretionDiscGeometry(cfg.discTheta, cfg.discRad);
    const discMesh = new THREE.Mesh(discGeo, this._discMat);
    discMesh.name = 'blackhole:disc';
    discMesh.renderOrder = 2;
    discMesh.frustumCulled = false;
    add(discMesh);

    // 3. Relativistic polar jets (Tier 0 & Tier 1).
    if (cfg.jets) {
      for (const jet of createJetMeshes(cfg.jetRad, cfg.jetH, this._jetMat)) add(jet);
    }

    // 4. Planckian blackbody starfield shells.
    for (const sIdx of cfg.shells) {
      const spec = STAR_SHELL_SPECS[sIdx];
      const count = sIdx === 1 ? Math.max(1, Math.round(spec.count * cfg.farScale)) : spec.count;
      add(createStarShellMesh(spec, count, sIdx, this._starMat));
    }

    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(BLACKHOLE_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildTierContent(clamped);
  }

  /** Zero-allocation per-frame hook (all orbital, lensing, and scintillation motion runs on GPU via uTime). */
  update(_dt, _ctx) {}

  usage() {
    return measureBuilders([
      buildBlackholeSky,
      buildShadowFragment,
      buildPhotonRingFragment,
      buildLensArchFragment,
      buildDiscFragment,
      buildJetFragment,
      buildStarFragment,
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    this._tierMeshes.length = 0;
    this._shadowMat = null;
    this._discMat = null;
    this._jetMat = null;
    this._starMat = null;
    this._builtTier = -1;
    super.dispose();
  }
}
