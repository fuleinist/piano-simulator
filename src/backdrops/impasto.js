import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, attribute, cameraPosition, clamp, cos, dot, exp, float, fract,
  length, max, mix, negate, normalize, positionLocal, positionView,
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
// inverted dark gallery backdrop dome with graded horizon haze into
// BACKDROPS.impasto.fog and a depth-staggered stack of 3 to 5 sculpted
// non-rectangular impasto paint slabs with vertex-stage brush relief driven by
// uEnergy, domain-warped FBM heavy-brush shading, real camera parallax, and
// uKeyTexture warming above sounding keys.

const SKY_RADIUS = 560;

/** Five depth-staggered organic paint slabs (back-to-front so parallax reads across presets). */
const SLAB_SPECS = Object.freeze([
  { id: 'ground', cx: 0, cy: 36, cz: -24.0, rx: 380, ry: 380, rot: 0.14, tiltY: 0.0, relief: 1.65, seed: 1.3, depth: 0.0, warm: 0.0, isGround: 1, order: 1 },
  { id: 'deep-indigo', cx: -28, cy: 48, cz: -16.5, rx: 132, ry: 96, rot: 0.28, tiltY: 0.08, relief: 2.35, seed: 4.7, depth: 0.25, warm: -0.35, isGround: 0, order: 2 },
  { id: 'mid-ochre', cx: 30, cy: 26, cz: -11.0, rx: 102, ry: 78, rot: -0.36, tiltY: 0.05, relief: 2.60, seed: 8.9, depth: 0.52, warm: 0.38, isGround: 0, order: 3 },
  { id: 'near-umber', cx: -20, cy: 6, cz: -5.8, rx: 74, ry: 56, rot: 0.54, tiltY: 0.02, relief: 2.85, seed: 13.4, depth: 0.78, warm: -0.12, isGround: 0, order: 4 },
  { id: 'crest-sienna', cx: 14, cy: -5, cz: -1.6, rx: 52, ry: 39, rot: -0.44, tiltY: 0.0, relief: 3.10, seed: 18.2, depth: 1.0, warm: 0.28, isGround: 0, order: 5 },
]);

/** Tier table: tier 2 drops to 3 slabs and halves radial/angular mesh segments. */
const IMPASTO_TIERS = Object.freeze([
  { slabs: [0, 1, 2, 3, 4], radialSegs: 44, angularSegs: 88 },
  { slabs: [0, 1, 2, 4], radialSegs: 32, angularSegs: 64 },
  { slabs: [0, 2, 4], radialSegs: 22, angularSegs: 44 },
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
 * Build one organic non-rectangular paint slab geometry in plate-frame coordinates,
 * storing per-vertex radial/slab metadata so all slabs share one compiled node material.
 */
function createPaintSlabGeometry(spec, radialSegs, angularSegs) {
  const ringVerts = angularSegs + 1;
  const vertCount = 1 + radialSegs * ringVerts;
  const positions = new Float32Array(vertCount * 3);
  const slabMeta = new Float32Array(vertCount * 4); // rNorm, seed, depthFactor, isGround
  const slabStyle = new Float32Array(vertCount * 4); // reliefScale, warmBias, rotAngle, 0
  const indices = [];

  const cR = Math.cos(spec.rot);
  const sR = Math.sin(spec.rot);
  const setVert = (idx, lx, ly, rNorm, baseZ) => {
    const rx = lx * cR - ly * sR;
    const ry = lx * sR + ly * cR;
    const px = spec.cx + rx;
    const py = spec.cy + ry;
    const pz = spec.cz + baseZ + ry * spec.tiltY;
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
    slabStyle[o4 + 3] = 0;
  };

  // Sculpted central mound thickness (flat on the deep ground slab).
  const centerLift = spec.isGround ? 0.0 : spec.relief * 0.55;
  setVert(0, 0, 0, 0, centerLift);

  let cursor = 1;
  for (let r = 1; r <= radialSegs; r++) {
    const t = r / radialSegs;
    // Concentrate rings near the piano on the large ground slab for crisp relief.
    const radialStretch = spec.isGround ? (t * 0.24 + t * t * t * 0.76) : Math.pow(t, 1.08);
    const dome = spec.isGround ? 0.0 : Math.pow(Math.max(0, 1 - t * t), 0.75) * spec.relief * 0.55;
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
  geo.setIndex(indices);
  return geo;
}

/** Evaluate directional heavy-brush impasto relief height in plate XY for the vertex stage. */
function evalBrushRelief(pXY, seed, rotA, t) {
  const c = cos(rotA);
  const s = sin(rotA);
  const rx = pXY.x.mul(c).sub(pXY.y.mul(s));
  const ry = pXY.x.mul(s).add(pXY.y.mul(c));

  const flow = sin(rx.mul(0.055).add(seed)).mul(1.25).add(cos(ry.mul(0.072).sub(seed.mul(0.7))).mul(0.95));
  const strokeA = sin(rx.mul(0.11).add(ry.mul(0.24)).add(flow).sub(t.mul(0.22)));
  const strokeB = cos(rx.mul(0.19).sub(ry.mul(0.14)).sub(flow.mul(0.65)).add(seed.mul(1.3)).add(t.mul(0.16)));
  const ridge = strokeA.mul(0.58).add(strokeB.mul(0.42));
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

  // Soft warm gallery sconce glow along uSunDir.
  const sunDot = max(dot(dir, sunDir), 0.0);
  const glow = pow(sunDot, 4.5).mul(0.24).add(pow(sunDot, 16.0).mul(0.20));
  skyLin.addAssign(vec3(...glowLin).mul(glow).mul(smoothstep(-0.08, 0.16, dir.y)));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  // Wide graded haze bell around dir.y = 0 blends seamlessly into BACKDROPS.impasto.fog.
  const hazeBell = exp(dir.y.mul(dir.y).negate().mul(34.0)).mul(0.92)
    .add(float(1.0).sub(smoothstep(0.0, 0.20, elev)).mul(0.08));
  const col = mix(skySrgb, u.uFogColor, clamp(hazeBell, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Vertex stage: sculpted impasto relief driven by uEnergy, distance flattening, and derived normal. */
function buildImpastoVertex(ctx, u, vNormal, vMeta, vStyle) {
  const pos = positionLocal;
  const aMeta = attribute('aSlabMeta', 'vec4');
  const aStyle = attribute('aSlabStyle', 'vec4');

  const rNorm = aMeta.x;
  const seed = aMeta.y;
  const isGround = aMeta.w;
  const reliefScale = aStyle.x;
  const rotA = aStyle.z;

  const t = u.uTime;
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  const worldBase = vec3(pos.x, float(PLATE_Y).add(pos.z), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));
  const distFlat = float(1.0).sub(smoothstep(78.0, 245.0, camDist));
  const edgeTaper = mix(float(1.0).sub(smoothstep(0.66, 0.98, rNorm)), float(1.0), isGround);
  const amp = reliefScale.mul(float(0.62).add(energy.mul(0.88))).mul(distFlat).mul(edgeTaper);

  const eps = 0.45;
  const h0 = evalBrushRelief(pos.xy, seed, rotA, t).mul(amp);
  const hx = evalBrushRelief(pos.xy.add(vec2(eps, 0.0)), seed, rotA, t).mul(amp);
  const hy = evalBrushRelief(pos.xy.add(vec2(0.0, eps)), seed, rotA, t).mul(amp);

  const dhdx = hx.sub(h0).div(eps);
  const dhdy = hy.sub(h0).div(eps);
  // Plate (x, y, z) -> World (x, PLATE_Y + z, -y) => N = normalize(-dhdx, 1, +dhdy).
  const normalW = normalize(vec3(dhdx.negate(), 1.0, dhdy));

  if (vNormal) vNormal.assign(normalW);
  if (vMeta) vMeta.assign(vec4(rNorm, seed, aMeta.z, isGround));
  if (vStyle) vStyle.assign(vec4(aStyle.y, rotA, camDist, h0));

  return vec3(pos.x, pos.y, pos.z.add(h0));
}

/**
 * Fragment stage: domain-warped FBM heavy-brush pigment, uEnergy relief contrast,
 * uPitchBalance warm-ochre/cool-indigo palette, uKeyTexture warming above sounding
 * keys, ragged organic paint silhouettes, and graded haze into BACKDROPS.impasto.fog.
 */
function buildImpastoFragment(
  ctx,
  u,
  vNormal = vec3(0, 1, 0),
  vMeta = vec4(0.3, 1.3, 0.5, 0.0),
  vStyle = vec4(0.0, 0.0, 50.0, 0.0),
) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vStyle.z, fogDepth);
  const rNorm = vMeta.x;
  const seed = vMeta.y;
  const depthFactor = vMeta.z;
  const isGround = vMeta.w;
  const warmBias = vStyle.x;
  const rotA = vStyle.y;
  const reliefH = vStyle.w;

  const t = u.uTime.mul(0.055);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.impasto.fog));

  // Rotate slab-local world XZ by per-slab brush angle so no motif repeats across slabs.
  const cA = cos(rotA);
  const sA = sin(rotA);
  const xz = positionWorld.xz;
  const pRot = vec2(xz.x.mul(cA).sub(xz.y.mul(sA)), xz.x.mul(sA).add(xz.y.mul(cA)));
  const p = pRot.mul(0.088).add(vec2(seed.mul(2.1), seed.mul(1.37)));

  // Domain-warped FBM (3 fbm calls): primary swirl warp -> warped paint body -> bristle ridges.
  const drift = vec2(t, t.mul(0.62));
  const w1 = ctx.fbm(p.add(drift));
  const warpGain = float(0.62).add(energy.mul(0.55));
  const warped = p.add(vec2(w1.sub(0.5).mul(warpGain), w1.sub(0.5).mul(warpGain.negate().mul(0.78))));
  const stroke = ctx.fbm(warped.mul(vec2(0.85, 1.65)).add(vec2(3.7, 1.9)).sub(vec2(t.mul(0.8), 0.0)));
  const bristle = ctx.fbm(warped.mul(vec2(1.45, 3.60)).add(vec2(stroke.mul(0.85), w1.mul(0.55))));

  // Combine geometric 3D vertex normal with high-frequency brush bristle perturbation.
  const nearDetail = float(1.0).sub(smoothstep(28.0, 175.0, viewDist));
  const ridgeBump = bristle.sub(0.5).mul(float(0.45).add(energy.mul(0.35))).mul(nearDetail);
  const N = normalize(normalize(vNormal).add(vec3(ridgeBump.negate(), 0.0, stroke.sub(0.5).mul(0.26).mul(nearDetail))));
  const V = normalize(cameraPosition.sub(positionWorld));
  const H = normalize(u.uSunDir.add(V));
  const ndl = max(dot(N, u.uSunDir), 0.0);
  const spec = pow(max(dot(N, H), 0.0), 18.0).mul(float(0.14).add(energy.mul(0.16))).mul(nearDetail.mul(0.65).add(0.35));

  // BACKDROPS.impasto palette: subdued dark burnt-sienna/ochre (bass) to Prussian indigo (treble).
  const cool = clamp(smoothstep(0.15, 0.85, balance).sub(warmBias.mul(0.35)), 0.0, 1.0);
  const darkBase = mix(vec3(0.032, 0.024, 0.022), vec3(0.020, 0.025, 0.042), cool);
  const midPigment = mix(vec3(0.155, 0.078, 0.040), vec3(0.048, 0.088, 0.155), cool);
  const highPigment = mix(vec3(0.255, 0.142, 0.072), vec3(0.092, 0.162, 0.248), cool);

  const load = smoothstep(0.22, 0.78, stroke);
  const ridge = smoothstep(0.38, 0.84, bristle.add(clamp(reliefH.mul(0.10), -0.15, 0.20)));
  const col = mix(darkBase, midPigment, load).toVar();
  col.assign(mix(col, highPigment, ridge.mul(0.62).mul(ndl.mul(0.55).add(0.45))));
  col.addAssign(u.uSunColor.mul(spec).mul(ridge.mul(0.60).add(0.40)));

  // Depth-tier aerial separation: deeper slabs sit slightly cooler/mistier behind nearer slabs.
  const layerMist = float(1.0).sub(depthFactor).mul(0.22);
  col.assign(mix(col, fogLin, layerMist));

  // Subdue directly under the keyboard slightly for note readability, while MIDI key hits warm slabs.
  const kx = positionWorld.x.div(32.0);
  const kz = positionWorld.z.add(5.0).div(15.0);
  const keyZone = exp(kx.mul(kx).negate().sub(kz.mul(kz)));
  col.mulAssign(float(1.0).sub(keyZone.mul(0.14)));

  const keyX = keyGlow(positionWorld.x);
  const inBoard = smoothstep(X_MIN - 4.0, X_MIN + 2.0, positionWorld.x)
    .mul(smoothstep(X_MIN + BOARD_W + 4.0, X_MIN + BOARD_W - 2.0, positionWorld.x));
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0).mul(inBoard);
  const keyReach = exp(positionWorld.z.add(8.0).div(28.0).mul(positionWorld.z.add(8.0).div(28.0)).negate());
  col.addAssign(vec3(0.38, 0.20, 0.08).mul(keyV).mul(keyReach).mul(float(0.55).add(depthFactor.mul(0.55))).mul(float(0.50).add(energy.mul(0.50))));

  // Graded horizon haze into BACKDROPS.impasto.fog so no slab edge or horizon seam ever shows.
  const horizonHaze = clamp(
    smoothstep(74.0, 245.0, viewDist).add(pow(float(1.0).sub(clamp(abs(V.y), 0.0, 1.0)), 5.0).mul(0.58)),
    0.0,
    1.0,
  );
  col.assign(mix(col, fogLin, horizonHaze.mul(0.86)));

  const fin = ctx.finish(col);
  // Ragged palette-knife silhouette dissolution on elevated slabs; solid ground slab below.
  const raggedRadius = rNorm.add(stroke.sub(0.5).mul(0.28)).add(bristle.sub(0.5).mul(0.12));
  const slabAlpha = smoothstep(0.98, 0.64, raggedRadius).mul(float(1.0).sub(smoothstep(180.0, 270.0, viewDist)));
  const alpha = mix(clamp(slabAlpha, 0.0, 1.0), float(1.0), isGround);
  return vec4(fin.rgb, alpha);
}

/** Shared node material for elevated translucent-edge paint slabs or solid ground slab. */
function createSlabMaterial(u, transparent) {
  const vNormal = varying(vec3(0, 1, 0), 'vImpastoNormal');
  const vMeta = varying(vec4(0.3, 1.3, 0.5, 0.0), 'vImpastoMeta');
  const vStyle = varying(vec4(0.0, 0.0, 50.0, 0.0), 'vImpastoStyle');
  const mat = new MeshBasicNodeMaterial({
    transparent,
    depthWrite: !transparent,
    depthTest: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  mat.positionNode = Fn(() => buildImpastoVertex(createContext(u, false), u, vNormal, vMeta, vStyle))();
  mat.colorNode = Fn(() => buildImpastoFragment(createContext(u, false), u, vNormal, vMeta, vStyle))();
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
      (ctx, u) => buildImpastoVertex(ctx, u, null, null, null),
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
