import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, attribute, cameraPosition, clamp, cos, dot, exp, float, fract,
  fwidth, length, max, mix, negate, normalize, positionLocal, positionView,
  positionWorld, pow, screenCoordinate, sin, smoothstep, varying, vec2, vec3,
  vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor } from '../backdroppolicy.js';
import {
  BOARD_W, X_MIN, createContext, hash12, keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, hexToSceneLinear, measureBuilders,
} from './base.js';

// 3D oil-paint gallery built inside the plate's own frame (+X across the
// keyboard, +Y toward the horizon = world -Z, +Z up = world +Y). Comprises an
// inverted dark gallery dome with graded horizon haze into BACKDROPS.impasto.fog
// and 7 depth-staggered non-rectangular sculpted paint slabs with unified causal
// brush-flow relief, view-tangent parallax bristle micro-relief, and raking
// gallery-light groove self-shadowing.

const SKY_RADIUS = 560;

/** Seven depth-staggered organic paint slabs (5 lower/mid + 2 upper above-horizon slabs). */
const SLAB_SPECS = Object.freeze([
  { id: 'ground', cx: 0, cy: 36, cz: -24.0, rx: 380, ry: 380, rot: 0.14, pitch: 0.0, yaw: 0.0, relief: 1.95, freq: 0.15, seed: 1.3, depth: 0.0, warm: 0.0, isGround: 1, order: 1 },
  { id: 'deep-indigo', cx: -28, cy: 48, cz: -16.5, rx: 132, ry: 96, rot: 0.28, pitch: 0.08, yaw: 0.0, relief: 2.65, freq: 0.17, seed: 4.7, depth: 0.25, warm: -0.35, isGround: 0, order: 2 },
  { id: 'mid-ochre', cx: 30, cy: 26, cz: -11.0, rx: 102, ry: 78, rot: -0.36, pitch: 0.05, yaw: 0.0, relief: 2.95, freq: 0.18, seed: 8.9, depth: 0.52, warm: 0.38, isGround: 0, order: 3 },
  { id: 'near-umber', cx: -20, cy: 6, cz: -5.8, rx: 74, ry: 56, rot: 0.54, pitch: 0.02, yaw: 0.0, relief: 3.35, freq: 0.20, seed: 13.4, depth: 0.78, warm: -0.14, isGround: 0, order: 4 },
  { id: 'crest-sienna', cx: 12, cy: -5, cz: -1.8, rx: 56, ry: 42, rot: -0.44, pitch: 0.0, yaw: 0.0, relief: 3.85, freq: 0.22, seed: 18.2, depth: 1.0, warm: 0.30, isGround: 0, order: 5 },
  { id: 'upper-indigo', cx: 44, cy: 174, cz: 34.0, rx: 112, ry: 44, rot: -0.22, pitch: 1.32, yaw: -0.14, relief: 2.85, freq: 0.21, seed: 23.7, depth: 0.42, warm: -0.28, isGround: 0, order: 6 },
  { id: 'upper-ochre', cx: -42, cy: 136, cz: 31.0, rx: 98, ry: 38, rot: 0.31, pitch: 1.26, yaw: 0.16, relief: 3.20, freq: 0.23, seed: 29.4, depth: 0.68, warm: 0.34, isGround: 0, order: 7 },
]);

/** Tier table: tier 2 drops to 4 slabs (keeping 1 upper slab) and halves radial/angular segments. */
const IMPASTO_TIERS = Object.freeze([
  { slabs: [0, 1, 2, 3, 4, 5, 6], radialSegs: 36, angularSegs: 72 },
  { slabs: [0, 1, 2, 4, 6], radialSegs: 28, angularSegs: 56 },
  { slabs: [0, 2, 4, 6], radialSegs: 18, angularSegs: 36 },
]);

/** Deterministic per-slab multi-harmonic lobed radius so no rectangle edge ever appears. */
function slabOutlineRadius(theta, seed, isGround) {
  if (isGround) return 1.0;
  const h2 = 0.15 * Math.sin(2.0 * theta + seed * 1.7);
  const h3 = 0.11 * Math.cos(3.0 * theta - seed * 2.3);
  const h4 = 0.07 * Math.sin(4.0 * theta + seed * 3.1);
  const h5 = 0.05 * Math.cos(5.0 * theta - seed * 0.9);
  const h7 = 0.03 * Math.sin(7.0 * theta + seed * 4.4);
  return 0.88 + h2 + h3 + h4 + h5 + h7;
}

/**
 * Build one organic non-rectangular paint slab geometry in plate-frame coordinates.
 * Stores slab-local plane coordinates (aSlabUv) and slab basis (aSlabNorm) so both
 * horizontal lower slabs and steeply pitched upper slabs displace and shade identically.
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

  // Orthonormal slab frame in plate coordinates:
  // pitch tilts +Y up toward +Z (so upper slabs face toward -Y / the stage camera).
  const uAxis = [cY, sY, 0];
  const vAxis = [-sY * cP, cY * cP, sP];
  const nAxis = [sY * sP, -cY * sP, cP];

  const setVert = (idx, lx, ly, rNorm, baseLift) => {
    const rx = lx * cR - ly * sR;
    const ry = lx * sR + ly * cR;
    const px = spec.cx + uAxis[0] * rx + vAxis[0] * ry + nAxis[0] * baseLift;
    const py = spec.cy + uAxis[1] * rx + vAxis[1] * ry + nAxis[1] * baseLift;
    const pz = spec.cz + uAxis[2] * rx + vAxis[2] * ry + nAxis[2] * baseLift;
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

  const centerLift = spec.isGround ? 0.0 : spec.relief * 0.55;
  setVert(0, 0, 0, 0, centerLift);

  let cursor = 1;
  for (let r = 1; r <= radialSegs; r++) {
    const t = r / radialSegs;
    const radialStretch = spec.isGround ? (t * 0.24 + t * t * t * 0.76) : Math.pow(t, 1.06);
    const dome = spec.isGround ? 0.0 : Math.pow(Math.max(0, 1 - t * t), 0.72) * spec.relief * 0.55;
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
 * Evaluate sharp ridged impasto brush relief in slab-local XY: crested palette-knife
 * stroke ridges with deep recessed grooves that survive at low viewing angles.
 */
function evalBrushRelief(localXY, seed, t) {
  const flow = sin(localXY.x.mul(0.068).add(seed)).mul(1.45)
    .add(cos(localXY.y.mul(0.092).sub(seed.mul(0.7))).mul(1.15));
  // Sharp crested stroke waves (1 - |sin|) create tangible paint ridges + recessed troughs.
  const p1 = localXY.x.mul(0.14).add(localXY.y.mul(0.32)).add(flow).sub(t.mul(0.20));
  const p2 = localXY.x.mul(0.26).sub(localXY.y.mul(0.19)).sub(flow.mul(0.75)).add(seed.mul(1.3)).add(t.mul(0.14));
  const crest1 = float(1.0).sub(abs(sin(p1)));
  const crest2 = float(1.0).sub(abs(cos(p2)));
  const ridge = crest1.mul(crest1).mul(0.68).add(crest2.mul(crest2).mul(0.42)).sub(0.45);
  return ridge;
}

/** Dark gallery sky dome matching BACKDROPS.impasto.background with seamless horizon haze. */
function buildImpastoSky(_ctx, u) {
  const bg = BACKDROPS.impasto.background;
  const topLin = hexToSceneLinear(bg.top);
  const midLin = hexToSceneLinear(bg.mid);
  const botLin = hexToSceneLinear(bg.bottom);
  const glowLin = hexToSceneLinear(bg.glow.color);

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const s1 = smoothstep(0.0, 0.22, elev);
  const s2 = smoothstep(0.08, 0.56, elev);
  const lo = mix(vec3(...botLin), vec3(...midLin), s1);
  const skyLin = mix(lo, vec3(...topLin), s2).toVar();

  const sunDot = max(dot(dir, sunDir), 0.0);
  const glow = pow(sunDot, 4.5).mul(0.24).add(pow(sunDot, 16.0).mul(0.20));
  skyLin.addAssign(vec3(...glowLin).mul(glow).mul(smoothstep(-0.08, 0.16, dir.y)));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const hazeBell = exp(dir.y.mul(dir.y).negate().mul(34.0)).mul(0.92)
    .add(float(1.0).sub(smoothstep(0.0, 0.20, elev)).mul(0.08));
  const col = mix(skySrgb, u.uFogColor, clamp(hazeBell, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Vertex stage: sculpted palette-knife ridge relief along slab normal + exact derived world normal. */
function buildImpastoVertex(ctx, u, vNormal, vMeta, vStyle, vUv) {
  const pos = positionLocal;
  const aMeta = attribute('aSlabMeta', 'vec4');
  const aStyle = attribute('aSlabStyle', 'vec4');
  const aUv = attribute('aSlabUv', 'vec4'); // localX, localY, pitch, yaw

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
  // Keep strong relief at front preset distance (near slabs + upper gallery slabs).
  const distFlat = mix(float(1.0).sub(smoothstep(105.0, 270.0, camDist)), float(0.88), isUpper);
  const edgeTaper = mix(float(1.0).sub(smoothstep(0.68, 0.98, rNorm)), float(1.0), isGround);
  const amp = reliefScale.mul(float(0.72).add(energy.mul(0.85))).mul(distFlat).mul(edgeTaper);

  const eps = 0.35;
  const h0 = evalBrushRelief(aUv.xy, seed, t).mul(amp);
  const hx = evalBrushRelief(aUv.xy.add(vec2(eps, 0.0)), seed, t).mul(amp);
  const hy = evalBrushRelief(aUv.xy.add(vec2(0.0, eps)), seed, t).mul(amp);

  const dhdx = hx.sub(h0).div(eps);
  const dhdy = hy.sub(h0).div(eps);

  const cP = cos(pitch);
  const sP = sin(pitch);
  const cY = cos(yaw);
  const sY = sin(yaw);
  const uAxis = vec3(cY, sY, 0.0);
  const vAxis = vec3(sY.negate().mul(cP), cY.mul(cP), sP);
  const nAxis = vec3(sY.mul(sP), cY.negate().mul(sP), cP);

  // Tangent-space normal in plate frame -> world frame (x, z, -y).
  const nPlate = normalize(nAxis.sub(uAxis.mul(dhdx)).sub(vAxis.mul(dhdy)));
  const normalW = normalize(vec3(nPlate.x, nPlate.z, nPlate.y.negate()));

  if (vNormal) vNormal.assign(normalW);
  if (vMeta) vMeta.assign(vec4(rNorm, seed, aMeta.z, isGround));
  if (vStyle) vStyle.assign(vec4(aStyle.y, aStyle.w, camDist, h0));
  if (vUv) vUv.assign(vec4(aUv.x, aUv.y, isUpper, aStyle.z));

  return pos.add(nAxis.mul(h0));
}

/**
 * Fragment stage: unified causal paint field (3 fbm calls), view-tangent
 * parallax bristle micro-relief, raking-sun groove self-shadowing, sharp ridge
 * specular catchlights, uPitchBalance ochre/indigo shift, uKeyTexture warming,
 * and ragged palette-knife silhouettes.
 */
function buildImpastoFragment(
  ctx,
  u,
  vNormal = vec3(0, 1, 0),
  vMeta = vec4(0.3, 1.3, 0.5, 0.0),
  vStyle = vec4(0.0, 0.18, 50.0, 0.0),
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

  const t = u.uTime.mul(0.055);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.impasto.fog));
  const V = normalize(cameraPosition.sub(positionWorld));
  const nearDetail = mix(float(1.0).sub(smoothstep(40.0, 210.0, viewDist)), float(0.82), isUpper);

  // Sample domain-warped causal oil-paint field with subtle view-tangent parallax relief offset.
  const pomShift = V.xz.div(max(abs(V.y), 0.35)).mul(clamp(reliefH.mul(0.035), -0.14, 0.14)).mul(nearDetail);
  const p = vUv.xy.mul(freq).add(pomShift).add(vec2(seed.mul(2.1), seed.mul(1.37)));
  const drift = vec2(t, t.mul(0.62));
  const w1 = ctx.fbm(p.add(drift));
  const warpGain = float(0.82).add(energy.mul(0.62));
  const warped = p.add(vec2(w1.sub(0.5).mul(warpGain), w1.sub(0.5).mul(warpGain.negate().mul(0.84))));
  const stroke = ctx.fbm(warped.mul(vec2(0.95, 1.95)).add(vec2(3.7, 1.9)).sub(vec2(t.mul(0.7), 0.0)));
  const bristle = ctx.fbm(warped.mul(vec2(1.85, 4.40)).add(vec2(stroke.mul(1.15), w1.mul(0.75))));

  // Crisp micro-grooves along stroke flow + raking-sun self-shadowing (POM silhouette-relief inspiration).
  const groovePhase = warped.y.mul(12.5).add(stroke.mul(7.8)).add(bristle.mul(4.2));
  const grooveAA = float(1.0).sub(smoothstep(1.4, 3.6, fwidth(groovePhase)));
  const grooveWave = sin(groovePhase);
  const grooveCrest = smoothstep(-0.15, 0.85, grooveWave).mul(grooveAA);
  const grooveSlope = cos(groovePhase).mul(grooveAA);
  const sunShiftPhase = groovePhase.add(u.uSunDir.x.mul(0.55)).add(u.uSunDir.z.mul(0.55));
  const selfShadow = float(1.0).sub(smoothstep(0.15, 0.90, sin(sunShiftPhase).sub(grooveWave)).mul(0.32).mul(grooveAA).mul(nearDetail));

  const ridgeSharp = bristle.sub(0.48).mul(float(0.95).add(energy.mul(0.45))).add(grooveSlope.mul(0.42)).mul(nearDetail);
  const N = normalize(normalize(vNormal).add(vec3(ridgeSharp.negate(), 0.0, stroke.sub(0.5).mul(0.55).mul(nearDetail))));
  const H = normalize(u.uSunDir.add(V));
  const ndl = max(dot(N, u.uSunDir), 0.0);

  // Sharp specular highlight edges along thick brush ridges + broader oil-varnish sheen.
  const sharpSpec = pow(max(dot(N, H), 0.0), 28.0).mul(float(0.48).add(energy.mul(0.32)));
  const broadSpec = pow(max(dot(N, H), 0.0), 7.0).mul(0.11);
  const spec = sharpSpec.add(broadSpec).mul(nearDetail.mul(0.75).add(0.25)).mul(selfShadow);

  // Crisp oil-paint value contrast: deep grooves -> rich mid-pigment -> thick lit impasto peaks.
  const cool = clamp(smoothstep(0.15, 0.85, balance).sub(warmBias.mul(0.38)), 0.0, 1.0);
  const grooveDark = mix(vec3(0.016, 0.013, 0.015), vec3(0.012, 0.016, 0.028), cool);
  const midPigment = mix(vec3(0.165, 0.082, 0.044), vec3(0.052, 0.092, 0.162), cool);
  const highPigment = mix(vec3(0.320, 0.180, 0.095), vec3(0.125, 0.195, 0.285), cool);

  const load = smoothstep(0.26, 0.74, stroke);
  const ridgeMask = smoothstep(0.36, 0.78, bristle.add(grooveCrest.mul(0.22)).add(clamp(reliefH.mul(0.12), -0.18, 0.22)));
  const grooveAO = float(0.62).add(smoothstep(0.18, 0.78, bristle.add(grooveCrest.mul(0.28))).mul(0.38)).mul(selfShadow);

  const col = mix(grooveDark, midPigment, load).mul(grooveAO).toVar();
  col.assign(mix(col, highPigment, ridgeMask.mul(0.74).mul(ndl.mul(0.60).add(0.40))));
  col.addAssign(u.uSunColor.mul(spec).mul(ridgeMask.mul(0.72).add(0.28)));

  // Subtle depth-tier aerial separation (lighter on upper slabs so they stay crisp above horizon).
  const layerMist = float(1.0).sub(depthFactor).mul(mix(float(0.16), float(0.08), isUpper));
  col.assign(mix(col, fogLin, layerMist));

  // Slightly subdue directly beneath the keyboard while warming slabs above sounding keys.
  const kx = positionWorld.x.div(32.0);
  const kz = positionWorld.z.add(5.0).div(15.0);
  const keyZone = exp(kx.mul(kx).negate().sub(kz.mul(kz)));
  col.mulAssign(float(1.0).sub(keyZone.mul(0.12)));

  const keyX = keyGlow(positionWorld.x);
  const inBoard = smoothstep(X_MIN - 4.0, X_MIN + 2.0, positionWorld.x)
    .mul(smoothstep(X_MIN + BOARD_W + 4.0, X_MIN + BOARD_W - 2.0, positionWorld.x));
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0).mul(inBoard);
  const keyReach = exp(positionWorld.z.add(8.0).div(34.0).mul(positionWorld.z.add(8.0).div(34.0)).negate());
  col.addAssign(vec3(0.42, 0.22, 0.09).mul(keyV).mul(keyReach).mul(float(0.55).add(depthFactor.mul(0.55))).mul(float(0.50).add(energy.mul(0.50))));

  // Graded horizon haze into BACKDROPS.impasto.fog (kept soft on upper slabs so top half stays textured).
  const lowerHaze = clamp(
    smoothstep(86.0, 265.0, viewDist).add(pow(float(1.0).sub(clamp(abs(V.y), 0.0, 1.0)), 5.5).mul(0.52)),
    0.0,
    1.0,
  );
  const upperHaze = smoothstep(210.0, 320.0, viewDist).mul(0.45);
  col.assign(mix(col, fogLin, mix(lowerHaze.mul(0.84), upperHaze, isUpper)));

  const fin = ctx.finish(col);
  // Ragged palette-knife silhouette dissolution on elevated & upper slabs; solid ground below.
  const raggedRadius = rNorm.add(stroke.sub(0.5).mul(0.28)).add(bristle.sub(0.5).mul(0.14));
  const distAlpha = mix(float(1.0).sub(smoothstep(190.0, 280.0, viewDist)), float(1.0), isUpper);
  const slabAlpha = smoothstep(0.98, 0.62, raggedRadius).mul(distAlpha);
  const alpha = mix(clamp(slabAlpha, 0.0, 1.0), float(1.0), isGround);
  return vec4(fin.rgb, alpha);
}

/** Shared node material for elevated/upper paint slabs or solid ground slab. */
function createSlabMaterial(u, transparent) {
  const vNormal = varying(vec3(0, 1, 0), 'vImpastoNormal');
  const vMeta = varying(vec4(0.3, 1.3, 0.5, 0.0), 'vImpastoMeta');
  const vStyle = varying(vec4(0.0, 0.18, 50.0, 0.0), 'vImpastoStyle');
  const vUv = varying(vec4(0.0, 0.0, 0.0, 0.0), 'vImpastoUv');
  const mat = new MeshBasicNodeMaterial({
    transparent,
    depthWrite: !transparent,
    depthTest: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => buildImpastoVertex(createContext(u, false), u, vNormal, vMeta, vStyle, vUv))();
  mat.colorNode = Fn(() => buildImpastoFragment(createContext(u, false), u, vNormal, vMeta, vStyle, vUv))();
  return mat;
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
    this._slabMeshes = [];
    this._builtTier = -1;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('impasto:sky', SKY_RADIUS, buildImpastoSky, this.uniforms));
    this._groundMat = createSlabMaterial(this.uniforms, false);
    this._slabMat = createSlabMaterial(this.uniforms, true);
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

    const cfg = IMPASTO_TIERS[clamped];
    for (const sIdx of cfg.slabs) {
      const spec = SLAB_SPECS[sIdx];
      const geo = createPaintSlabGeometry(spec, cfg.radialSegs, cfg.angularSegs);
      const mesh = new THREE.Mesh(geo, spec.isGround ? this._groundMat : this._slabMat);
      mesh.name = `impasto:slab:${spec.id}`;
      mesh.renderOrder = spec.order;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._slabMeshes.push(mesh);
    }
    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(IMPASTO_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildTierContent(clamped);
  }

  /** Zero-allocation per-frame hook (GPU relief & paint flow track uTime/uEnergy directly). */
  update(_dt, _ctx) {}

  usage() {
    return measureBuilders([
      buildImpastoSky,
      (ctx, u) => buildImpastoVertex(ctx, u, null, null, null, null),
      buildImpastoFragment,
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    this._slabMeshes.length = 0;
    this._groundMat = null;
    this._slabMat = null;
    this._builtTier = -1;
    super.dispose();
  }
}
