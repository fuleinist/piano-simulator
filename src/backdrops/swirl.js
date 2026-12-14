import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, attribute, cameraPosition, clamp, cos, dot, exp, float, floor,
  fract, length, max, mix, negate, normalize, positionView, positionWorld,
  pow, screenCoordinate, sin, smoothstep, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import {
  BOARD_W, X_MIN, createContext, hash12, keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, hexToSceneLinear, measureBuilders, setBloomEmissive,
} from './base.js';

// 3D nocturnal lavender spirals in plate frame (+X across keys, +Y horizon =
// world -Z, +Z up = world +Y): starry periwinkle-indigo sky dome dissolving into
// BACKDROPS.swirl.fog and a field of 5 to 12 depth-staggered 3D conical helical
// spiral coils with hardware depth occlusion (near turns occlude deeper turns),
// calm multi-turn scale, GPU rotation, uEnergy twist tightening, uSustain glow
// swell, and uKeyTexture warm glow above sounding keys.

const SKY_RADIUS = 560;

/** Twelve staggered 3D multi-turn spiral coils spanning foreground, flanks, and receding background. */
const COIL_SPECS = Object.freeze([
  { id: 'fg-left', cx: -27, cy: -16, cz: -4.8, rOut: 16.5, rIn: 1.4, drop: 11.0, tw: 1.55, th: 0.85, turns: 3.2, dir: 1, tilt: 0.06, spin: 0.32, warm: 0.35, seed: 1.7 },
  { id: 'fg-center', cx: 1, cy: -18, cz: -6.2, rOut: 15.5, rIn: 1.3, drop: 10.5, tw: 1.48, th: 0.82, turns: 3.4, dir: -1, tilt: 0.05, spin: 0.28, warm: 0.55, seed: 4.3 },
  { id: 'fg-right', cx: 28, cy: -15, cz: -5.0, rOut: 16.5, rIn: 1.4, drop: 11.0, tw: 1.55, th: 0.85, turns: 3.1, dir: 1, tilt: 0.06, spin: 0.34, warm: 0.30, seed: 7.1 },
  { id: 'mid-left', cx: -35, cy: 13, cz: -8.8, rOut: 18.5, rIn: 1.6, drop: 13.0, tw: 1.72, th: 0.92, turns: 3.5, dir: -1, tilt: 0.14, spin: 0.26, warm: 0.45, seed: 10.4 },
  { id: 'mid-center', cx: -3, cy: 9, cz: -11.5, rOut: 17.5, rIn: 1.5, drop: 12.5, tw: 1.65, th: 0.90, turns: 3.6, dir: 1, tilt: 0.10, spin: 0.30, warm: 0.60, seed: 13.8 },
  { id: 'mid-right', cx: 35, cy: 15, cz: -8.5, rOut: 18.5, rIn: 1.6, drop: 13.0, tw: 1.72, th: 0.92, turns: 3.3, dir: -1, tilt: 0.14, spin: 0.27, warm: 0.38, seed: 16.9 },
  { id: 'back-left', cx: -40, cy: 52, cz: -7.5, rOut: 22.5, rIn: 1.8, drop: 16.0, tw: 2.05, th: 1.10, turns: 3.6, dir: 1, tilt: 0.34, spin: 0.24, warm: 0.42, seed: 20.2 },
  { id: 'back-center', cx: 5, cy: 58, cz: -6.0, rOut: 23.5, rIn: 1.9, drop: 16.5, tw: 2.15, th: 1.15, turns: 3.7, dir: -1, tilt: 0.40, spin: 0.22, warm: 0.65, seed: 23.6 },
  { id: 'back-right', cx: 45, cy: 54, cz: -8.0, rOut: 22.0, rIn: 1.8, drop: 15.5, tw: 2.00, th: 1.08, turns: 3.5, dir: 1, tilt: 0.34, spin: 0.25, warm: 0.36, seed: 27.1 },
  { id: 'far-left', cx: -56, cy: 96, cz: 3.0, rOut: 26.0, rIn: 2.2, drop: 18.0, tw: 2.35, th: 1.25, turns: 3.6, dir: -1, tilt: 0.56, spin: 0.20, warm: 0.48, seed: 30.5 },
  { id: 'far-center', cx: -10, cy: 108, cz: 6.5, rOut: 27.5, rIn: 2.3, drop: 19.0, tw: 2.45, th: 1.30, turns: 3.8, dir: 1, tilt: 0.62, spin: 0.19, warm: 0.58, seed: 33.9 },
  { id: 'far-right', cx: 42, cy: 100, cz: 3.5, rOut: 26.0, rIn: 2.2, drop: 18.0, tw: 2.35, th: 1.25, turns: 3.5, dir: -1, tilt: 0.56, spin: 0.21, warm: 0.40, seed: 37.4 },
]);

/** Tier table: tier 2 drops from 12 coils to 5 coils and lowers tubular/radial resolution. */
const SWIRL_TIERS = Object.freeze([
  { coils: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], tubularSegs: 190, radialSegs: 12 },
  { coils: [0, 1, 2, 4, 6, 7, 8, 10], tubularSegs: 140, radialSegs: 10 },
  { coils: [0, 2, 4, 7, 10], tubularSegs: 100, radialSegs: 8 },
]);

/**
 * Build one parametric 3D conical multi-turn spiral tube in plate-frame coordinates.
 * Cross-section tapers smoothly to zero at both endpoints (s=0 outer tail and s=1
 * deep vortex eye) so every spiral curls cleanly with zero straight edges.
 */
function createSpiralCoilGeometry(spec, tubularSegs, radialSegs) {
  const ringVerts = radialSegs + 1;
  const vertCount = (tubularSegs + 1) * ringVerts;
  const positions = new Float32Array(vertCount * 3);
  const aCoil = new Float32Array(vertCount * 4); // s, baseTheta, ringR, depthOff
  const aOrigin = new Float32Array(vertCount * 4); // cx, cy, cz, tilt
  const aTube = new Float32Array(vertCount * 4); // phi, tubeW, tubeH, dir
  const aLook = new Float32Array(vertCount * 4); // spin, warm, seed, 0
  const indices = [];

  const sinT = Math.sin(spec.tilt);
  const cosT = Math.cos(spec.tilt);
  // Tilted coil frame: U = (1,0,0), V = (0, cosT, sinT), Axis = (0, sinT, -cosT) (plunges away/down).
  let cursor = 0;
  for (let i = 0; i <= tubularSegs; i++) {
    const s = i / tubularSegs;
    const ringR = spec.rIn + (spec.rOut - spec.rIn) * Math.pow(1.0 - s, 1.18);
    const depthOff = spec.drop * Math.pow(s, 1.05);
    const pinch = Math.pow(Math.sin(Math.min(1, Math.max(0, s)) * Math.PI), 0.62);
    const taper = 1.0 - s * 0.42;
    const tubeW = spec.tw * pinch * taper;
    const tubeH = spec.th * pinch * taper;
    const baseTheta = spec.dir * spec.turns * Math.PI * 2 * s + spec.seed;

    const cTh = Math.cos(baseTheta);
    const sTh = Math.sin(baseTheta);
    const sx = spec.cx + cTh * ringR;
    const sy = spec.cy + sTh * ringR * cosT + depthOff * sinT;
    const sz = spec.cz + sTh * ringR * sinT - depthOff * cosT;

    for (let j = 0; j <= radialSegs; j++) {
      const phi = (j / radialSegs) * Math.PI * 2;
      const cP = Math.cos(phi);
      const sP = Math.sin(phi);
      const o3 = cursor * 3;
      positions[o3] = sx + cTh * cP * tubeW;
      positions[o3 + 1] = sy + sTh * cosT * cP * tubeW + sinT * sP * tubeH;
      positions[o3 + 2] = sz + sTh * sinT * cP * tubeW - cosT * sP * tubeH;

      const o4 = cursor * 4;
      aCoil[o4] = s;
      aCoil[o4 + 1] = baseTheta;
      aCoil[o4 + 2] = ringR;
      aCoil[o4 + 3] = depthOff;

      aOrigin[o4] = spec.cx;
      aOrigin[o4 + 1] = spec.cy;
      aOrigin[o4 + 2] = spec.cz;
      aOrigin[o4 + 3] = spec.tilt;

      aTube[o4] = phi;
      aTube[o4 + 1] = tubeW;
      aTube[o4 + 2] = tubeH;
      aTube[o4 + 3] = spec.dir;

      aLook[o4] = spec.spin;
      aLook[o4 + 1] = spec.warm;
      aLook[o4 + 2] = spec.seed;
      aLook[o4 + 3] = 0;
      cursor++;
    }
  }

  for (let i = 0; i < tubularSegs; i++) {
    const row0 = i * ringVerts;
    const row1 = (i + 1) * ringVerts;
    for (let j = 0; j < radialSegs; j++) {
      const i00 = row0 + j;
      const i01 = row0 + j + 1;
      const i10 = row1 + j;
      const i11 = row1 + j + 1;
      indices.push(i00, i01, i11);
      indices.push(i00, i11, i10);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aCoil', new THREE.BufferAttribute(aCoil, 4));
  geo.setAttribute('aOrigin', new THREE.BufferAttribute(aOrigin, 4));
  geo.setAttribute('aTube', new THREE.BufferAttribute(aTube, 4));
  geo.setAttribute('aLook', new THREE.BufferAttribute(aLook, 4));
  geo.setIndex(indices);
  return geo;
}

/** Starry nocturnal sky dome with subtle lavender-plum nebula wash, soft moon glow, and fog haze. */
function buildSwirlSky(_ctx, u) {
  const bg = BACKDROPS.swirl.background;
  const topLin = hexToSceneLinear(bg.top);
  const midLin = hexToSceneLinear(bg.mid);
  const botLin = hexToSceneLinear(bg.bottom);
  const glowLin = hexToSceneLinear(bg.glow.color);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const s1 = smoothstep(0.0, 0.25, elev);
  const s2 = smoothstep(0.10, 0.65, elev);
  const lo = mix(vec3(...botLin), vec3(...midLin), s1);
  const skyLin = mix(lo, vec3(...topLin), s2).toVar();

  // Gentle lavender-rose galactic dust band across the nocturnal sky matching old swirl atmosphere.
  const diag = dir.x.mul(-0.52).add(dir.y.mul(0.85));
  const dustBand = exp(diag.mul(diag).negate().mul(10.0)).mul(smoothstep(0.02, 0.20, abs(dir.y)));
  skyLin.addAssign(vec3(0.055, 0.040, 0.088).mul(dustBand).mul(0.55));

  // Soft moonlight glow along uSunDir + upper-left moon orb (matching policy glow x=0.22, y=0.84).
  const moonDot = max(dot(dir, sunDir), 0.0);
  const halo = pow(moonDot, 10.0).mul(0.20).add(pow(moonDot, 64.0).mul(0.32));
  const orbDir = normalize(vec3(-0.37, 0.105, -0.923));
  const orbDot = max(dot(dir, orbDir), 0.0);
  const orbGlow = pow(orbDot, 22.0).mul(0.28).add(pow(orbDot, 540.0).mul(2.4));
  skyLin.addAssign(mix(vec3(...glowLin), vec3(0.88, 0.84, 1.0), 0.35).mul(halo.add(orbGlow)).mul(smoothstep(-0.02, 0.12, dir.y)));

  // Pinpoint background stars in the dark spaces between spiral coils (0 fbm, 0 loops).
  const domeUv = vec2(dir.x.div(max(abs(dir.z).add(0.42), 0.42)), dir.y.div(max(abs(dir.z).add(0.42), 0.42))).mul(30.0);
  const sc = floor(domeUv);
  const sf = fract(domeUv).sub(0.5);
  const sh = hash12(sc.add(19.7));
  const sj = vec2(hash12(sc.add(23.1)), hash12(sc.add(29.3))).sub(0.5).mul(0.55);
  const sd = length(sf.sub(sj));
  const starMask = smoothstep(0.84, 0.99, sh).mul(float(1.0).sub(smoothstep(0.014, 0.082, sd)));
  const horizonClear = smoothstep(0.02, 0.14, abs(dir.y));
  skyLin.addAssign(vec3(0.76, 0.80, 1.0).mul(starMask).mul(horizonClear).mul(0.50));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const hazeBell = exp(dir.y.mul(dir.y).negate().mul(42.0)).mul(0.90);
  const col = mix(skySrgb, u.uFogColor, clamp(hazeBell, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/**
 * Vertex stage: rotates each 3D conical spiral coil smoothly at its shader rate,
 * tightens twist and coil radius with uEnergy, adds gentle ribbon fluting, and
 * derives the world-space normal for soft lavender-periwinkle depth shading.
 */
function buildSwirlVertex(ctx, u, vNormal, vFlow, vLook) {
  const aCoil = attribute('aCoil', 'vec4'); // s, baseTheta, ringR, depthOff
  const aOrigin = attribute('aOrigin', 'vec4'); // cx, cy, cz, tilt
  const aTube = attribute('aTube', 'vec4'); // phi, tubeW, tubeH, dir
  const aLook = attribute('aLook', 'vec4'); // spin, warm, seed, 0

  const s = aCoil.x;
  const baseTheta = aCoil.y;
  const ringR = aCoil.z;
  const depthOff = aCoil.w;
  const tilt = aOrigin.w;
  const phi = aTube.x;
  const tubeW = aTube.y;
  const tubeH = aTube.z;
  const dir = aTube.w;
  const spin = aLook.x;

  const t = u.uTime;
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  // Calm shader-rate rotation + uEnergy tightening the spiral twist and inward pull.
  const twist = baseTheta.sub(dir.mul(t).mul(spin)).add(dir.mul(s).mul(energy).mul(2.4));
  const rDyn = ringR.mul(float(1.0).sub(energy.mul(0.11).mul(s)));

  const flute = float(1.0).add(sin(phi.mul(2.0).add(s.mul(14.0)).sub(t.mul(0.65))).mul(float(0.12).add(energy.mul(0.08))));
  const rW = tubeW.mul(flute);
  const rH = tubeH.mul(flute);

  const sinT = sin(tilt);
  const cosT = cos(tilt);
  const cTh = cos(twist);
  const sTh = sin(twist);
  const cP = cos(phi);
  const sP = sin(phi);

  const eRad = vec3(cTh, sTh.mul(cosT), sTh.mul(sinT));
  const eAxis = vec3(0.0, sinT, cosT.negate());

  const spine = vec3(
    aOrigin.x.add(cTh.mul(rDyn)),
    aOrigin.y.add(sTh.mul(rDyn).mul(cosT)).add(depthOff.mul(sinT)),
    aOrigin.z.add(sTh.mul(rDyn).mul(sinT)).sub(depthOff.mul(cosT)),
  );
  const platePos = spine.add(eRad.mul(cP.mul(rW))).add(eAxis.mul(sP.mul(rH)));

  // Outward normal in plate frame -> world frame (x, z, -y).
  const nPlate = normalize(eRad.mul(cP.mul(0.60)).add(eAxis.mul(sP)));
  const normalW = normalize(vec3(nPlate.x, nPlate.z, nPlate.y.negate()));

  if (vNormal) vNormal.assign(normalW);
  if (vFlow) vFlow.assign(vec4(s, twist, phi, flute));
  if (vLook) vLook.assign(vec4(aLook.y, aLook.z, depthOff, 0.0));

  return platePos;
}

/**
 * Fragment stage: soft lavender & periwinkle multi-coil spirals with warm dusty-rose
 * accents (2 fbm calls), real depth-ordered occlusion, uSustain glow expansion,
 * uKeyTexture warm accent band, and seamless fog dissolution into BACKDROPS.swirl.fog.
 */
function buildSwirlFragment(
  ctx,
  u,
  vNormal = vec3(0, 1, 0),
  vFlow = vec4(0.3, 0.0, 0.0, 1.0),
  vLook = vec4(0.45, 2.3, 4.0, 0.0),
) {
  const s = vFlow.x;
  const phi = vFlow.z;
  const flute = vFlow.w;
  const warmMix = vLook.x;
  const seed = vLook.y;

  const t = u.uTime;
  const fogDepth = negate(positionView.z);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.swirl.fog));

  const N = normalize(vNormal);
  const V = normalize(cameraPosition.sub(positionWorld));
  const ndv = clamp(abs(dot(N, V)), 0.0, 1.0);
  const ndl = max(dot(N, u.uSunDir), 0.0);

  // Flowing spiral dust & dreamy lavender wisps (2 fbm calls).
  const flowCoord = vec2(s.mul(4.8).sub(t.mul(0.11)), cos(phi).mul(0.95).add(sin(phi).mul(0.75)).add(s.mul(float(2.0).add(energy.mul(1.5)))));
  const dust = ctx.fbm(flowCoord.add(vec2(seed, seed.mul(0.61))));
  const wisp = ctx.fbm(flowCoord.mul(vec2(1.55, 1.35)).add(vec2(dust.mul(0.85), t.mul(-0.06))).add(vec2(4.2, 1.8)));

  // Soft swirling ribbon modulation along each coil turn (calmer, softer than metallic bands).
  const ribWave = sin(phi.mul(2.0).add(s.mul(float(10.0).add(energy.mul(6.0)))).sub(t.mul(0.65)).add(dust.mul(2.4)));
  const ribbon = smoothstep(float(-0.45).sub(sustain.mul(0.22)), 0.85, ribWave).mul(wisp.mul(0.45).add(0.55));

  // Soft lavender & periwinkle palette (matching base-swirl hue ~251 deg) + warm dusty-rose accent.
  const baseBody = vec3(0.015, 0.013, 0.038);
  const periwinkle = vec3(0.125, 0.112, 0.305);
  const lavender = vec3(0.215, 0.168, 0.395);
  const warmAccent = vec3(0.320, 0.215, 0.255);

  const coreWarmth = smoothstep(0.35, 0.90, s).mul(warmMix).mul(0.42).add(smoothstep(0.55, 0.92, wisp).mul(0.18));
  const armCol = mix(mix(periwinkle, lavender, smoothstep(0.15, 0.82, wisp)), warmAccent, clamp(coreWarmth, 0.0, 0.55));

  // Depth shading: nearer outer turns glow slightly brighter than deeper recessed inner turns.
  const depthShade = float(1.0).sub(s.mul(0.32)).mul(ndl.mul(0.38).add(0.62));
  const col = baseBody.toVar();
  const gain = float(0.46).add(sustain.mul(0.26)).add(energy.mul(0.18));
  col.addAssign(armCol.mul(ribbon.mul(0.70).add(0.30)).mul(gain).mul(depthShade).mul(flute.mul(0.25).add(0.75)));

  // Gentle soft-lilac rim separating overlapping turns without harsh sci-fi specular glare.
  const softRim = pow(float(1.0).sub(ndv), 2.2).mul(0.16);
  col.addAssign(vec3(0.18, 0.15, 0.36).mul(softRim).mul(depthShade));

  // MIDI: uKeyTexture adds a warm rose-gold / periwinkle glow band above sounding keys.
  const keyX = keyGlow(positionWorld.x);
  const inBoard = smoothstep(X_MIN - 4.0, X_MIN + 2.0, positionWorld.x)
    .mul(smoothstep(X_MIN + BOARD_W + 4.0, X_MIN + BOARD_W - 2.0, positionWorld.x));
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0).mul(inBoard);
  const keyPulse = exp(positionWorld.z.add(8.0).div(34.0).mul(positionWorld.z.add(8.0).div(34.0)).negate());
  col.addAssign(
    mix(vec3(0.34, 0.30, 0.72), vec3(0.78, 0.58, 0.46), warmMix)
      .mul(keyV)
      .mul(keyPulse)
      .mul(ribbon.mul(0.45).add(0.28)),
  );

  // Soft silhouette feather + endpoint fade + distance dissolve into BACKDROPS.swirl.fog.
  const endFade = smoothstep(0.0, 0.09, s).mul(float(1.0).sub(smoothstep(0.80, 0.99, s)));
  const distFade = float(1.0).sub(smoothstep(85.0, 215.0, fogDepth));
  const silhouetteSoft = smoothstep(0.06, 0.42, ndv);
  const visibility = clamp(endFade.mul(distFade).mul(silhouetteSoft.mul(0.84).add(0.16)), 0.0, 1.0);
  col.assign(mix(fogLin, col, visibility));

  return ctx.finish(col);
}

/** Shared opaque node material for all 3D spiral coils (depthWrite: true for true turn occlusion). */
function createSpiralCoilMaterial(u) {
  const vNormal = varying(vec3(0, 1, 0), 'vSwirlNormal');
  const vFlow = varying(vec4(0.3, 0.0, 0.0, 1.0), 'vSwirlFlow');
  const vLook = varying(vec4(0.45, 2.3, 4.0, 0.0), 'vSwirlLook');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true,
    depthTest: true,
    side: THREE.DoubleSide,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => buildSwirlVertex(createContext(u, false), u, vNormal, vFlow, vLook))();
  mat.colorNode = Fn(() => buildSwirlFragment(createContext(u, false), u, vNormal, vFlow, vLook))();
  // Selective MRT emissive: luminous lavender-periwinkle spiral rings glow softly when bloom is enabled.
  setBloomEmissive(mat, Fn(() => {
    const s = vFlow.x;
    const ndv = clamp(abs(dot(normalize(vNormal), normalize(cameraPosition.sub(positionWorld)))), 0.0, 1.0);
    const fade = smoothstep(0.0, 0.10, s).mul(float(1.0).sub(smoothstep(0.78, 0.99, s))).mul(smoothstep(0.10, 0.55, ndv));
    const col = mix(vec3(0.45, 0.36, 0.95), vec3(0.75, 0.48, 0.62), vLook.x.mul(0.45));
    return vec4(col.mul(fade).mul(0.85), 1.0);
  })());
  return mat;
}

export class SwirlWorld extends World {
  static id = 'swirl';
  static label = BACKDROPS.swirl.label;
  static budget = budgetFor('swirl');
  static midiUniforms = Object.freeze(['uEnergy', 'uSustain', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._tubeMat = null;
    this._tubeMeshes = [];
    this._builtTier = -1;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('swirl:sky', SKY_RADIUS, buildSwirlSky, this.uniforms));
    this._tubeMat = createSpiralCoilMaterial(this.uniforms);
    this._rebuildTierContent(this._tier);
  }

  _rebuildTierContent(tier) {
    const clamped = Math.max(0, Math.min(SWIRL_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._tubeMeshes.length > 0) return;

    const frame = this.plateFrame();
    for (const old of this._tubeMeshes) {
      frame.remove(old);
      old.geometry.dispose();
    }
    this._tubeMeshes.length = 0;

    const cfg = SWIRL_TIERS[clamped];
    for (const cIdx of cfg.coils) {
      const spec = COIL_SPECS[cIdx];
      const geo = createSpiralCoilGeometry(spec, cfg.tubularSegs, cfg.radialSegs);
      const mesh = new THREE.Mesh(geo, this._tubeMat);
      mesh.name = `swirl:tube:${spec.id}`;
      mesh.renderOrder = 2;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._tubeMeshes.push(mesh);
    }
    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(SWIRL_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildTierContent(clamped);
  }

  /** Zero-allocation per-frame hook (GPU rotation & twist track uTime/uEnergy directly). */
  update(_dt, _ctx) {}

  usage() {
    return measureBuilders([
      buildSwirlSky,
      (ctx, u) => buildSwirlVertex(ctx, u, null, null, null),
      buildSwirlFragment,
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    this._tubeMeshes.length = 0;
    this._tubeMat = null;
    this._builtTier = -1;
    super.dispose();
  }
}
