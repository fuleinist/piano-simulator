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
  World, createSkyDomeMesh, hexToSceneLinear, measureBuilders,
} from './base.js';

// 3D nocturnal vortex built inside the plate's own frame (+X across the
// keyboard, +Y toward the horizon = world -Z, +Z up = world +Y). Comprises an
// inverted starry nocturnal sky dome fading into BACKDROPS.swirl.fog and 2 to 3
// nested 3D coiled helical vortex tubes spiralling away from the camera with
// real hardware depth occlusion (near turns occlude far turns), GPU rotation at
// the shader's rate, uEnergy tightening the twist, uSustain widening glowing
// filaments, and uKeyTexture adding a luminous band above sounding keys.

const SKY_RADIUS = 560;
const TILT_SIN = 0.56; // ~34 deg ring tilt: top tilts behind piano (+Y), bottom sweeps beneath keys
const TILT_COS = 0.8284926;

/** Three nested coaxial helical vortex tubes receding deep into BACKDROPS.swirl.fog. */
const TUBE_SPECS = Object.freeze([
  {
    id: 'outer', y0: 14, y1: 255, z0: -28, z1: -10, rStart: 78, rEnd: 11, xStretch: 1.28,
    tubeW: 8.6, tubeH: 4.4, turns: 3.25, phase: 0.0, spin: 0.22, tint: 0.0, seed: 2.3,
  },
  {
    id: 'mid', y0: 18, y1: 245, z0: -24, z1: -8, rStart: 56, rEnd: 7.5, xStretch: 1.20,
    tubeW: 6.4, tubeH: 3.4, turns: 3.85, phase: 2.094, spin: 0.30, tint: 0.52, seed: 7.9,
  },
  {
    id: 'inner', y0: 22, y1: 235, z0: -20, z1: -6, rStart: 36, rEnd: 4.2, xStretch: 1.12,
    tubeW: 4.4, tubeH: 2.5, turns: 4.45, phase: 4.189, spin: 0.38, tint: 1.0, seed: 13.7,
  },
]);

/** Tier table: tier 2 drops the outer vortex tube and lowers tubular/radial resolution. */
const SWIRL_TIERS = Object.freeze([
  { tubes: [0, 1, 2], tubularSegs: 340, radialSegs: 18 },
  { tubes: [0, 1, 2], tubularSegs: 220, radialSegs: 14 },
  { tubes: [1, 2], tubularSegs: 140, radialSegs: 10 },
]);

/**
 * Build one parametric 3D helical vortex tube geometry in plate-frame coordinates.
 * Tube cross-section tapers smoothly to zero at both endpoints (s=0 and s=1) so
 * no blunt or straight geometry edge can ever appear from any camera preset.
 */
function createVortexTubeGeometry(spec, tubularSegs, radialSegs) {
  const ringVerts = radialSegs + 1;
  const vertCount = (tubularSegs + 1) * ringVerts;
  const positions = new Float32Array(vertCount * 3);
  const spineAttr = new Float32Array(vertCount * 4); // s, baseTheta, ringRadius, xStretch
  const axisAttr = new Float32Array(vertCount * 4); // spineY, spineZ, tubeW, tubeH
  const metaAttr = new Float32Array(vertCount * 4); // phi, spinRate, tint, seed
  const indices = [];

  let cursor = 0;
  for (let i = 0; i <= tubularSegs; i++) {
    const s = i / tubularSegs;
    const sCurve = Math.pow(s, 1.12);
    const spineY = spec.y0 + (spec.y1 - spec.y0) * sCurve;
    const spineZ = spec.z0 + (spec.z1 - spec.z0) * Math.pow(s, 0.88);
    // Exponential-like funnel narrowing from wide foreground mouth into distant throat.
    const ringR = spec.rEnd + (spec.rStart - spec.rEnd) * Math.pow(1.0 - s, 1.38);
    // Smooth endpoint pinch to zero thickness at both ends (no hard cap/seam).
    const pinch = Math.pow(Math.sin(Math.min(1, Math.max(0, s)) * Math.PI), 0.55);
    const depthSlim = 1.0 - s * 0.55;
    const tubeW = spec.tubeW * pinch * depthSlim;
    const tubeH = spec.tubeH * pinch * depthSlim;
    const baseTheta = spec.turns * Math.PI * 2 * s + spec.phase;

    const cT = Math.cos(baseTheta);
    const sT = Math.sin(baseTheta);
    const ex = cT * ringR * spec.xStretch;
    const ey = spineY + sT * ringR * TILT_SIN;
    const ez = spineZ + sT * ringR * TILT_COS;

    for (let j = 0; j <= radialSegs; j++) {
      const phi = (j / radialSegs) * Math.PI * 2;
      const cP = Math.cos(phi);
      const sP = Math.sin(phi);
      // Static fallback position (also used for bounding metadata).
      const px = ex + cT * cP * tubeW;
      const py = ey + (sT * TILT_SIN * cP * tubeW + TILT_COS * sP * tubeH);
      const pz = ez + (sT * TILT_COS * cP * tubeW - TILT_SIN * sP * tubeH);

      const o3 = cursor * 3;
      positions[o3] = px;
      positions[o3 + 1] = py;
      positions[o3 + 2] = pz;

      const o4 = cursor * 4;
      spineAttr[o4] = s;
      spineAttr[o4 + 1] = baseTheta;
      spineAttr[o4 + 2] = ringR;
      spineAttr[o4 + 3] = spec.xStretch;

      axisAttr[o4] = spineY;
      axisAttr[o4 + 1] = spineZ;
      axisAttr[o4 + 2] = tubeW;
      axisAttr[o4 + 3] = tubeH;

      metaAttr[o4] = phi;
      metaAttr[o4 + 1] = spec.spin;
      metaAttr[o4 + 2] = spec.tint;
      metaAttr[o4 + 3] = spec.seed;
      cursor++;
    }
  }

  // Outward-facing triangle winding: dphi x ds points along +E_rad.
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
  geo.setAttribute('aSpine', new THREE.BufferAttribute(spineAttr, 4));
  geo.setAttribute('aAxis', new THREE.BufferAttribute(axisAttr, 4));
  geo.setAttribute('aMeta', new THREE.BufferAttribute(metaAttr, 4));
  geo.setIndex(indices);
  return geo;
}

/** Inverted nocturnal sky dome with subtle moonlight halo, faint distant stars, and smooth fog haze. */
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

  // Soft silver-blue moonlight halo along uSunDir + low upper-left moon glow.
  const moonDot = max(dot(dir, sunDir), 0.0);
  const halo = pow(moonDot, 10.0).mul(0.24).add(pow(moonDot, 64.0).mul(0.45));
  skyLin.addAssign(vec3(...glowLin).mul(halo).mul(smoothstep(0.0, 0.14, dir.y)));

  // Pinpoint background stars in dark spaces between vortex coils (0 fbm, 0 loops).
  const domeUv = vec2(dir.x.div(max(abs(dir.z).add(0.42), 0.42)), dir.y.div(max(abs(dir.z).add(0.42), 0.42))).mul(28.0);
  const sc = floor(domeUv);
  const sf = fract(domeUv).sub(0.5);
  const sh = hash12(sc.add(19.7));
  const sj = vec2(hash12(sc.add(23.1)), hash12(sc.add(29.3))).sub(0.5).mul(0.55);
  const sd = length(sf.sub(sj));
  const starMask = smoothstep(0.84, 0.99, sh).mul(float(1.0).sub(smoothstep(0.015, 0.085, sd)));
  const horizonClear = smoothstep(0.02, 0.14, abs(dir.y));
  skyLin.addAssign(vec3(0.68, 0.80, 1.0).mul(starMask).mul(horizonClear).mul(0.55));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  // Graded nocturnal haze bell around dir.y = 0 merges smoothly into BACKDROPS.swirl.fog.
  const hazeBell = exp(dir.y.mul(dir.y).negate().mul(38.0)).mul(0.92);
  const col = mix(skySrgb, u.uFogColor, clamp(hazeBell, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/**
 * Vertex stage: rotates the nested 3D helical coils at the shader's slow rate,
 * tightens twist and funnel radius with uEnergy, sculpts helical ribs, and emits
 * the exact world-space surface normal so near coils shade and occlude far coils.
 */
function buildSwirlVertex(ctx, u, vNormal, vFlow, vLook) {
  const aSpine = attribute('aSpine', 'vec4'); // s, baseTheta, ringR, xStretch
  const aAxis = attribute('aAxis', 'vec4'); // spineY, spineZ, tubeW, tubeH
  const aMeta = attribute('aMeta', 'vec4'); // phi, spinRate, tint, seed

  const s = aSpine.x;
  const baseTheta = aSpine.y;
  const ringR = aSpine.z;
  const xStretch = aSpine.w;
  const spineY = aAxis.x;
  const spineZ = aAxis.y;
  const tubeW = aAxis.z;
  const tubeH = aAxis.w;
  const phi = aMeta.x;
  const spinRate = aMeta.y;
  const tint = aMeta.z;
  const seed = aMeta.w;

  const t = u.uTime;
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  // Slow shader-rate rotation + uEnergy tightening the helical twist along the funnel.
  const twist = baseTheta.sub(t.mul(spinRate)).add(s.mul(energy).mul(2.8));
  const rDyn = ringR.mul(float(1.0).sub(energy.mul(0.11).mul(s)));

  // Subtle sculpted 3D helical fluting along the tube cross-section.
  const flutePhase = phi.mul(3.0).add(s.mul(18.0)).sub(t.mul(0.85));
  const flute = float(1.0).add(sin(flutePhase).mul(float(0.16).add(energy.mul(0.10))));
  const rW = tubeW.mul(flute);
  const rH = tubeH.mul(flute);

  const cT = cos(twist);
  const sT = sin(twist);
  const cP = cos(phi);
  const sP = sin(phi);

  const eRad = vec3(cT, sT.mul(TILT_SIN), sT.mul(TILT_COS));
  const nRing = vec3(0.0, float(TILT_COS), float(-TILT_SIN));

  const spinePos = vec3(cT.mul(rDyn).mul(xStretch), spineY.add(sT.mul(rDyn).mul(TILT_SIN)), spineZ.add(sT.mul(rDyn).mul(TILT_COS)));
  const platePos = spinePos.add(eRad.mul(cP.mul(rW))).add(nRing.mul(sP.mul(rH)));

  // Outward normal in plate frame -> world frame (x, z, -y).
  const nPlate = normalize(eRad.mul(cP.mul(0.65)).add(nRing.mul(sP)));
  const normalW = normalize(vec3(nPlate.x, nPlate.z, nPlate.y.negate()));

  if (vNormal) vNormal.assign(normalW);
  if (vFlow) vFlow.assign(vec4(s, twist, phi, flute));
  if (vLook) vLook.assign(vec4(tint, seed, spineY, 0.0));

  return platePos;
}

/**
 * Fragment stage: twisting nocturnal vortex filaments (2 fbm calls), depth-ordered
 * moonlight rim shading, uEnergy twist energy, uSustain luminous ribbon width,
 * uKeyTexture glow band above sounding keys, and seamless dissolution into
 * BACKDROPS.swirl.fog at far distance and endpoints.
 */
function buildSwirlFragment(
  ctx,
  u,
  vNormal = vec3(0, 1, 0),
  vFlow = vec4(0.3, 0.0, 0.0, 1.0),
  vLook = vec4(0.5, 2.3, 60.0, 0.0),
) {
  const s = vFlow.x;
  const twist = vFlow.y;
  const phi = vFlow.z;
  const flute = vFlow.w;
  const tint = vLook.x;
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
  const H = normalize(u.uSunDir.add(V));
  const spec = pow(max(dot(N, H), 0.0), 22.0).mul(0.26);

  // Flowing helical spiral coordinates wrapped seamlessly via sin/cos of phi.
  const twistRate = float(2.2).add(energy.mul(1.8));
  const flowCoord = vec2(s.mul(5.8).sub(t.mul(0.14)), cos(phi).mul(1.15).add(sin(phi).mul(0.85)).add(s.mul(twistRate)));
  const dust = ctx.fbm(flowCoord.add(vec2(seed, seed.mul(0.61))));
  const filament = ctx.fbm(flowCoord.mul(vec2(1.75, 1.45)).add(vec2(dust.mul(0.95), t.mul(-0.08))).add(vec2(4.2, 1.8)));

  // Helical bright vortex ribbons winding around the tube surface.
  const ribbonWave = sin(phi.mul(2.0).add(s.mul(float(14.0).add(energy.mul(10.0)))).sub(t.mul(0.85)).add(dust.mul(3.2)));
  const ribbon = smoothstep(float(-0.18).sub(sustain.mul(0.22)), 0.78, ribbonWave)
    .mul(filament.mul(0.55).add(0.45));

  // Nocturnal swirl palette: deep midnight void, cobalt/sapphire arms, lavender-rose inner core.
  const bodyBase = mix(vec3(0.008, 0.014, 0.036), vec3(0.016, 0.024, 0.062), tint);
  const armOuter = vec3(0.065, 0.145, 0.365);
  const armInner = vec3(0.215, 0.195, 0.455);
  const armCore = vec3(0.320, 0.285, 0.560);
  const ribbonCol = mix(mix(armOuter, armInner, tint), armCore, smoothstep(0.45, 0.92, filament));

  const col = bodyBase.toVar();
  const ribbonGain = float(0.48).add(sustain.mul(0.28)).add(energy.mul(0.22));
  col.addAssign(ribbonCol.mul(ribbon).mul(ribbonGain).mul(flute.mul(0.35).add(0.65)));

  // 3D depth-occlusion readability: moonlight key + subtle cyan-violet edge sheen so near turns separate clearly from far turns.
  const rim = pow(float(1.0).sub(ndv), 2.6).mul(float(0.22).add(tint.mul(0.14)));
  col.addAssign(mix(vec3(0.06, 0.12, 0.30), vec3(0.20, 0.28, 0.52), ndl).mul(rim));
  col.addAssign(u.uSunColor.mul(spec).mul(0.75).mul(ribbon.mul(0.65).add(0.35)));

  // MIDI: uKeyTexture adds a luminous glow band across the vortex coils above sounding keys.
  const keyX = keyGlow(positionWorld.x);
  const inBoard = smoothstep(X_MIN - 4.0, X_MIN + 2.0, positionWorld.x)
    .mul(smoothstep(X_MIN + BOARD_W + 4.0, X_MIN + BOARD_W - 2.0, positionWorld.x));
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0).mul(inBoard);
  const keyPulse = exp(positionWorld.z.add(12.0).div(38.0).mul(positionWorld.z.add(12.0).div(38.0)).negate());
  col.addAssign(
    mix(vec3(0.24, 0.48, 0.92), vec3(0.76, 0.60, 0.44), tint.mul(0.45))
      .mul(keyV)
      .mul(keyPulse)
      .mul(ribbon.mul(0.45).add(0.25)),
  );

  // Soft silhouette rim + endpoint dissolution + distance haze into BACKDROPS.swirl.fog (zero straight edge).
  const endFade = smoothstep(0.0, 0.08, s).mul(float(1.0).sub(smoothstep(0.74, 0.99, s)));
  const distFade = float(1.0).sub(smoothstep(105.0, 265.0, fogDepth));
  const silhouetteSoft = smoothstep(0.04, 0.34, ndv);
  const visibility = clamp(endFade.mul(distFade).mul(silhouetteSoft.mul(0.82).add(0.18)), 0.0, 1.0);
  col.assign(mix(fogLin, col, visibility));

  return ctx.finish(col);
}

/** Shared opaque node material for all nested vortex tubes (depthWrite: true for real turn occlusion). */
function createVortexTubeMaterial(u) {
  const vNormal = varying(vec3(0, 1, 0), 'vSwirlNormal');
  const vFlow = varying(vec4(0.3, 0.0, 0.0, 1.0), 'vSwirlFlow');
  const vLook = varying(vec4(0.5, 2.3, 60.0, 0.0), 'vSwirlLook');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true,
    depthTest: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => buildSwirlVertex(createContext(u, false), u, vNormal, vFlow, vLook))();
  mat.colorNode = Fn(() => buildSwirlFragment(createContext(u, false), u, vNormal, vFlow, vLook))();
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
    this._tubeMat = createVortexTubeMaterial(this.uniforms);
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
    for (const tIdx of cfg.tubes) {
      const spec = TUBE_SPECS[tIdx];
      const geo = createVortexTubeGeometry(spec, cfg.tubularSegs, cfg.radialSegs);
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
