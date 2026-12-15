import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, attribute, cameraPosition, clamp, cos, dot, exp, float, floor,
  fract, fwidth, length, max, mix, mod, negate, normalize, positionLocal,
  positionView, positionWorld, pow, screenCoordinate, sin, smoothstep, sqrt,
  uv, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  aerialPerspective, atmosphereScattering, createContext, hash12, keyGlow,
  toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, billboardBasisPlate, createSkyDomeMesh, createSunDiscMesh,
  hexToSceneLinear, measureBuilders,
} from './base.js';

// 3D desert sand sea built inside the plate's own frame (+X across the
// keyboard, +Y toward the horizon = world -Z, +Z up = world +Y). Comprises a
// Rayleigh/Mie late-afternoon sky dome, warm sun disc, 2-octave ridged
// heightfield terrain with parallax micro-ripple relief, anti-aliased silica
// glints, aerial-perspective horizon scattering, and up to 512 wind-driven dust
// motes skimming above the dune crests.

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 84;

/** Tier table: tier 2 halves both terrain segment count and dust mote count. */
const DUNE_TIERS = Object.freeze([
  { segments: 200, motes: 512 },
  { segments: 150, motes: 384 },
  { segments: 100, motes: 256 },
]);

function makeRng(seed) {
  let s = seed | 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Non-uniformly graded terrain grid dense near the piano and reaching `±halfExtent`. */
function createDuneGeometry(segments, halfExtent) {
  const geo = new THREE.PlaneGeometry(2, 2, segments, segments);
  const pos = geo.attributes.position;
  const nearX = 60;
  const nearY = 56;
  const farX = Math.max(100, halfExtent - nearX);
  const farY = Math.max(100, halfExtent - nearY);

  for (let i = 0; i < pos.count; i++) {
    const u = pos.getX(i);
    const v = pos.getY(i);
    const au = Math.abs(u);
    const av = Math.abs(v);
    pos.setXY(
      i,
      Math.sign(u) * (au * nearX + au * au * au * farX),
      Math.sign(v) * (av * nearY + av * av * av * farY),
    );
  }
  pos.needsUpdate = true;
  return geo;
}

/**
 * Pure 2-octave asymmetric ridged dune heightfield in plate XY, drifting slowly
 * along `windPlate` and flattening smoothly into the horizon with camera distance.
 */
function evalDuneField(pXY, windPlate, t) {
  const crossPlate = vec2(windPlate.y.negate(), windPlate.x);
  const q = pXY.add(windPlate.mul(t.mul(0.32)));
  const along = dot(q, windPlate);
  const across = dot(q, crossPlate);

  // Organic lateral meander so dune crests curve and never repeat as straight bars.
  const wander = sin(along.mul(0.032).add(across.mul(0.048))).mul(1.65)
    .add(cos(along.mul(0.023).sub(across.mul(0.061))).mul(1.15));

  // Octave 1: primary asymmetric wind-sculpted ridged dunes.
  const u1 = along.mul(0.165).add(wander);
  const u1a = u1.add(sin(u1).mul(0.38));
  const s1 = sin(u1a);
  const r1 = float(1.0).sub(sqrt(s1.mul(s1).add(0.022)));

  // Octave 2: secondary oblique cross-ridges breaking uniformity.
  const u2 = along.mul(0.78).add(across.mul(0.62)).mul(0.34).sub(wander.mul(0.62));
  const s2 = sin(u2);
  const r2 = float(1.0).sub(sqrt(s2.mul(s2).add(0.035)));

  const hRaw = r1.mul(2.95).add(r2.mul(1.10)).sub(1.95);
  const hNorm = clamp(hRaw.add(1.95).div(3.45), 0.0, 1.0);
  const ridgeCrest = clamp(r1.mul(1.18), 0.0, 1.0);
  return { hRaw, hNorm, ridgeCrest, across, wander };
}

/** Build the late-afternoon desert sky dome with Rayleigh/Mie atmospheric scattering. */
function buildDuneSky(_ctx, u) {
  const bg = BACKDROPS.dunes.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const skyLin = atmosphereScattering(dir, sunDir, botLin, midLin, topLin, glowLin, 0.66);

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  // Wide smooth desert haze band centered at dir.y = 0 so flattened dunes meet sky seamlessly.
  const hazeBell = exp(elev.mul(elev).negate().mul(38.0)).mul(0.92).add(float(1.0).sub(smoothstep(0.0, 0.18, elev)).mul(0.08));
  const col = mix(skySrgb, u.uFogColor, clamp(hazeBell, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Build the warm low afternoon sun disc billboard along BACKDROPS.dunes.sun. */
function buildDuneSun(_ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.dunes.background.glow.color);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const halo = exp(r.mul(r).negate().mul(4.6)).mul(0.55);
  const core = smoothstep(0.24, 0.06, r).mul(0.85);
  const rimFade = smoothstep(1.0, 0.52, r);
  const intensity = halo.add(core);

  const discLin = mix(vec3(...glowLin), u.uSunColor.mul(2.0), smoothstep(0.42, 0.0, r)).mul(intensity.add(0.40));
  const cBase = toSRGB(toneFit(discLin, u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  const alpha = clamp(intensity.mul(rimFade), 0.0, 1.0);
  return vec4(cBase.add(dither), alpha);
}

/** Vertex stage: 2-octave ridged heightfield + camera-distance flattening + derived normal. */
function buildDuneVertex(_ctx, u, vNormal, vData) {
  const pos = positionLocal;
  const t = u.uTime;
  const windW = normalize(u.uWind);
  const windPlate = vec2(windW.x, windW.y.negate());

  const worldBase = vec3(pos.x, float(PLATE_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));
  const horizonFlat = float(1.0).sub(smoothstep(72.0, 245.0, camDist));

  const eps = 0.28;
  const c = evalDuneField(pos.xy, windPlate, t);
  const hx = evalDuneField(pos.xy.add(vec2(eps, 0.0)), windPlate, t).hRaw.mul(horizonFlat);
  const hy = evalDuneField(pos.xy.add(vec2(0.0, eps)), windPlate, t).hRaw.mul(horizonFlat);
  const hc = c.hRaw.mul(horizonFlat);

  const dhdx = hx.sub(hc).div(eps);
  const dhdy = hy.sub(hc).div(eps);
  // World (X, Y, Z) = (x, PLATE_Y + h(x, y), -y) => N = normalize(-dhdx, 1, +dhdy).
  const normalW = normalize(vec3(dhdx.negate(), 1.0, dhdy));

  if (vNormal) vNormal.assign(normalW);
  if (vData) vData.assign(vec4(c.hNorm, c.ridgeCrest, camDist, c.across));

  return vec3(pos.x, pos.y, pos.z.add(hc));
}

/**
 * Fragment stage: slope shading, view-ray parallax windward ripple micro-relief,
 * footprint-clamped anisotropic silica glints, thin crest rims, MIDI gust &
 * key-crest brightening, and Rayleigh/Mie aerial perspective into uFogColor.
 */
function buildDuneFragment(ctx, u, vNormal = vec3(0, 1, 0), vData = vec4(0.5, 0.5, 50.0, 0.0)) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vData.z, fogDepth);
  const hNorm = vData.x;
  const ridgeCrest = vData.y;
  const across = vData.w;
  const t = u.uTime;
  const xz = positionWorld.xz;
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.dunes.fog));

  const wind = normalize(u.uWind);
  const alongW = dot(xz, wind);
  const nearDetail = float(1.0).sub(smoothstep(24.0, 145.0, viewDist));
  const V = normalize(cameraPosition.sub(positionWorld));

  // Fine sand grain FBM + view-ray parallax micro-relief windward ripples (fwidth AA).
  const grain = ctx.fbm(xz.mul(0.09).add(wind.mul(t.mul(0.08))));
  const parallaxShift = dot(V.xz, vec2(wind.y.negate(), wind.x)).div(max(V.y, 0.28)).mul(0.32).mul(nearDetail);
  const rp = across.mul(3.1).add(grain.mul(6.5)).add(parallaxShift);
  const rippleAA = float(1.0).sub(smoothstep(1.2, 3.0, fwidth(rp)));
  const ripple = sin(rp).mul(0.5).add(0.5).mul(rippleAA).mul(nearDetail);
  const rippleSlope = cos(rp).mul(rippleAA).mul(nearDetail).mul(0.14);

  const baseN = normalize(mix(vec3(0.0, 1.0, 0.0), normalize(vNormal), float(1.0).sub(smoothstep(70.0, 235.0, viewDist)).mul(0.85).add(0.15)));
  const N = normalize(baseN.add(vec3(wind.y.negate().mul(rippleSlope), 0.0, wind.x.mul(rippleSlope))));
  const ndl = max(dot(N, u.uSunDir), 0.0);
  const H = normalize(u.uSunDir.add(V));
  const ndh = max(dot(N, H), 0.0);
  const sheen = pow(ndh, 14.0).mul(0.18).mul(ndl);

  // Anisotropic sun-aligned silica micro-glints on lit near-field sand, footprint-damped against shimmer.
  const sparkleCell = floor(xz.mul(4.5));
  const sparkleHash = hash12(sparkleCell.add(vec2(13.7, 29.1)));
  const sparkleGate = smoothstep(0.94, 0.995, sparkleHash);
  const sparkleAA = float(1.0).sub(smoothstep(0.25, 0.85, fwidth(xz.x.mul(4.5))));
  const silicaGlint = sparkleGate.mul(pow(ndh, 24.0)).mul(ndl).mul(nearDetail).mul(sparkleAA).mul(0.55);

  // Palette matching BACKDROPS.dunes: warm golden sand, cool violet slip face, near-black troughs.
  const sand = mix(vec3(0.92, 0.68, 0.39), vec3(1.08, 0.84, 0.54), smoothstep(0.28, 0.94, hNorm));
  const slipShade = vec3(0.22, 0.19, 0.30);
  const troughShadow = vec3(0.03, 0.025, 0.055);
  const darkBase = mix(troughShadow, slipShade, smoothstep(0.05, 0.52, hNorm));

  const col = mix(darkBase, sand, smoothstep(0.04, 0.88, ndl).mul(0.86).add(0.14))
    .add(u.uSunColor.mul(sheen.add(silicaGlint)))
    .mul(float(1.0).sub(ripple.mul(0.10).mul(smoothstep(0.20, 0.65, ndl))))
    .toVar();

  // Thin bright sunlit crest rim where the ridge breaks onto the shaded slip face.
  const awayFromSun = smoothstep(0.68, 0.14, ndl);
  const crestLine = smoothstep(0.76, 0.96, ridgeCrest).mul(awayFromSun.mul(0.75).add(0.25));
  col.addAssign(u.uSunColor.mul(crestLine).mul(0.42).mul(nearDetail.mul(0.65).add(0.35)));

  // Wind-driven sand haze skimming crests, scaled by uEnergy gust strength.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const stream = ctx.vnoise(vec2(across.mul(0.28).add(1.5), alongW.mul(0.07).sub(t.mul(0.45))));
  const gust = sin(alongW.mul(0.045).sub(t.mul(0.65)).add(stream.mul(2.4))).mul(0.32).add(0.68);
  const blow = smoothstep(0.62, 0.94, ridgeCrest).mul(smoothstep(0.38, 0.80, stream)).mul(gust).mul(float(0.35).add(energy.mul(0.45)));
  col.assign(mix(col, vec3(1.06, 0.89, 0.66), clamp(blow, 0.0, 0.72)));

  // MIDI: uKeyTexture brightens dune crests directly above the sounding keys.
  const keyX = keyGlow(xz.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  col.addAssign(u.uSunColor.mul(smoothstep(0.55, 0.95, ridgeCrest)).mul(keyV).mul(energy.mul(0.55).add(0.45)).mul(0.36));

  // Rayleigh/Mie aerial perspective into BACKDROPS.dunes.fog so far ridges dissolve naturally.
  const sunAlign = max(dot(normalize(V.xz.negate().add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  col.assign(aerialPerspective(col, fogLin, viewDist, V.y, 68.0, 260.0, sunAlign, vec3(1.04, 0.72, 0.42), 0.86));
  return ctx.finish(col);
}

/** Construct the heightfield terrain MeshBasicNodeMaterial. */
function createDuneTerrainMaterial(u) {
  const vNormal = varying(vec3(0, 1, 0), 'vDuneNormal');
  const vData = varying(vec4(0.5, 0.5, 50.0, 0.0), 'vDuneData');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildDuneVertex(createContext(u, false), u, vNormal, vData))();
  mat.colorNode = Fn(() => buildDuneFragment(createContext(u, false), u, vNormal, vData))();
  return mat;
}

/** Build the wind-blown instanced dust motes hovering near dune crests (<= 512 particles). */
function buildMoteFragment(ctx, u, vUvNode = uv(), vMetaNode = vec4(1.0, 1.0, 1.0, 0.0)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  const r2 = dot(p, p);
  const disc = pow(clamp(float(1.0).sub(r2), 0.0, 1.0), 1.85);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const moteCol = mix(vec3(1.02, 0.84, 0.58), u.uSunColor.mul(1.35), float(0.35).add(energy.mul(0.35)));
  const fin = ctx.finish(moteCol);
  const alpha = clamp(disc.mul(vMetaNode.x).mul(vMetaNode.y).mul(float(0.36).add(energy.mul(0.38))), 0.0, 1.0);
  return vec4(fin.rgb, alpha);
}

function createDustMotesMaterial(u) {
  const vUv = varying(uv(), 'vMoteUv');
  const vMeta = varying(vec4(1.0, 1.0, 1.0, 0.0), 'vMoteMeta');
  const mat = new MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: true, fog: false, toneMapped: false, lights: false,
  });

  mat.positionNode = Fn(() => {
    const aPos = attribute('aMotePos', 'vec4'); // baseX, baseY, heightAboveCrest, size
    const aMeta = attribute('aMoteMeta', 'vec4'); // speed, phase, opacity, span
    const energy = clamp(u.uEnergy, 0.0, 1.0);
    const windW = normalize(u.uWind);
    const windPlate = vec2(windW.x, windW.y.negate());

    const span = aMeta.w;
    const halfSpan = span.mul(0.5);
    const drift = u.uTime.mul(aMeta.x).mul(float(1.0).add(energy.mul(1.65)));
    const wx = mod(aPos.x.add(drift.mul(windPlate.x)).add(halfSpan), span).sub(halfSpan);
    const wy = mod(aPos.y.add(drift.mul(windPlate.y)).add(halfSpan), span).sub(halfSpan);
    const wrapFade = smoothstep(halfSpan, halfSpan.mul(0.75), abs(wx)).mul(smoothstep(halfSpan, halfSpan.mul(0.75), abs(wy)));

    const field = evalDuneField(vec2(wx, wy), windPlate, u.uTime);
    const worldBase = vec3(wx, float(PLATE_Y), wy.negate());
    const camDist = length(worldBase.sub(cameraPosition));
    const horizonFlat = float(1.0).sub(smoothstep(72.0, 245.0, camDist));
    const crestMask = smoothstep(0.45, 0.88, field.ridgeCrest);
    const gustLift = sin(u.uTime.mul(2.1).add(aMeta.y)).mul(0.35).add(0.45).mul(float(1.0).add(energy.mul(0.95)));
    const mz = field.hRaw.mul(horizonFlat).add(aPos.z).add(gustLift);

    const basis = billboardBasisPlate();
    const sz = aPos.w.mul(float(1.0).add(energy.mul(0.35)));
    vUv.assign(uv());
    vMeta.assign(vec4(aMeta.z, wrapFade.mul(crestMask.mul(0.75).add(0.25)).mul(horizonFlat), 1.0, 0.0));
    return vec3(wx, wy, mz).add(basis.right.mul(positionLocal.x.mul(sz))).add(basis.up.mul(positionLocal.y.mul(sz)));
  })();

  mat.colorNode = Fn(() => buildMoteFragment(createContext(u, false), u, vUv, vMeta))();
  return mat;
}

function createDustMotesMesh(count, material) {
  const geo = new THREE.PlaneGeometry(1, 1);
  const posArr = new Float32Array(count * 4);
  const metaArr = new Float32Array(count * 4);
  const rand = makeRng(9127);
  const span = 180;

  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.name = 'dunes:motes';
  mesh.userData.isParticles = true;
  mesh.renderOrder = 3;
  mesh.frustumCulled = false;

  const idMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    posArr.set([
      (rand() - 0.5) * span,
      (rand() - 0.5) * span + 18,
      0.25 + rand() * 1.45,
      0.38 + rand() * 0.92,
    ], o);
    metaArr.set([
      2.6 + rand() * 3.8,
      rand() * 62.83,
      0.45 + rand() * 0.55,
      span,
    ], o);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aMotePos', new THREE.InstancedBufferAttribute(posArr, 4));
  geo.setAttribute('aMoteMeta', new THREE.InstancedBufferAttribute(metaArr, 4));
  return mesh;
}

export class DunesWorld extends World {
  static id = 'dunes';
  static label = BACKDROPS.dunes.label;
  static budget = budgetFor('dunes');
  static midiUniforms = Object.freeze(['uEnergy', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._terrainMesh = null;
    this._terrainMat = null;
    this._motesMesh = null;
    this._motesMat = null;
    this._builtTier = -1;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('dunes:sky', SKY_RADIUS, buildDuneSky, this.uniforms));
    frame.add(createSunDiscMesh('dunes:sun', BACKDROPS.dunes.sun, SUN_DISTANCE, SUN_RADIUS, buildDuneSun, this.uniforms));
    this._terrainMat = createDuneTerrainMaterial(this.uniforms);
    this._motesMat = createDustMotesMaterial(this.uniforms);
    this._rebuildTierContent(this._tier);
  }

  _rebuildTierContent(tier) {
    const clamped = Math.max(0, Math.min(DUNE_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._terrainMesh) return;

    const frame = this.plateFrame();
    const halfExtent = (frame.userData.plateSize || plateSize(cameraFar())) * 0.5;
    const cfg = DUNE_TIERS[clamped];
    const nextGeo = createDuneGeometry(cfg.segments, halfExtent);

    if (this._terrainMesh) {
      const oldGeo = this._terrainMesh.geometry;
      this._terrainMesh.geometry = nextGeo;
      oldGeo.dispose();
    } else {
      const mesh = new THREE.Mesh(nextGeo, this._terrainMat);
      mesh.name = 'dunes:terrain';
      mesh.renderOrder = 1;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._terrainMesh = mesh;
    }

    if (this._motesMesh) {
      frame.remove(this._motesMesh);
      this._motesMesh.geometry.dispose();
    }
    this._motesMesh = createDustMotesMesh(cfg.motes, this._motesMat);
    frame.add(this._motesMesh);
    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(DUNE_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildTierContent(clamped);
  }

  /** Zero-allocation per-frame hook (GPU terrain drift & wind motes track uTime/uWind/uEnergy directly). */
  update(_dt, _ctx) {}

  usage() {
    return measureBuilders([
      buildDuneSky,
      buildDuneSun,
      (ctx, u) => buildDuneVertex(ctx, u, null, null),
      buildDuneFragment,
      buildMoteFragment,
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    this._terrainMesh = null;
    this._terrainMat = null;
    this._motesMesh = null;
    this._motesMat = null;
    this._builtTier = -1;
    super.dispose();
  }
}
