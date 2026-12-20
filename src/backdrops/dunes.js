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
// Rayleigh/Mie late-afternoon sky dome, warm sun disc, 2-octave wind-sculpted
// ridged heightfield terrain with migrating windward ripples, sweeping sand
// gusts whipping off sunlit crests, anti-aliased silica glints, aerial-
// perspective horizon scattering, and up to 512 gust-surging wind-blown sand
// motes skimming and swirling over the dunes.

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
 * Pure 2-octave asymmetric ridged dune heightfield in plate XY, migrating
 * downwind with subtle wind-shear meander evolution and flattening smoothly
 * into the horizon with camera distance.
 */
function evalDuneField(pXY, windPlate, t) {
  const crossPlate = vec2(windPlate.y.negate(), windPlate.x);
  // Dunes migrate downwind continuously while crest meanders breathe with wind shear.
  const q = pXY.sub(windPlate.mul(t.mul(0.85)));
  const along = dot(q, windPlate);
  const across = dot(q, crossPlate);

  // Low-frequency domain warp varying dune spacing & orientation so no regular contour stripes form.
  const spacingWarp = sin(along.mul(0.017).sub(across.mul(0.029)).add(0.7)).mul(3.4)
    .add(cos(across.mul(0.019).add(along.mul(0.013)).sub(t.mul(0.06))).mul(2.6));
  const alongWarped = along.add(spacingWarp);
  const acrossWarped = across.add(sin(along.mul(0.021).add(across.mul(0.015))).mul(3.0));

  // Organic lateral meander that evolves slowly in the cross-wind.
  const wander = sin(alongWarped.mul(0.032).add(acrossWarped.mul(0.048)).sub(t.mul(0.14))).mul(1.85)
    .add(cos(alongWarped.mul(0.023).sub(acrossWarped.mul(0.061)).add(t.mul(0.09))).mul(1.35));

  // Octave 1: primary asymmetric wind-sculpted ridged dunes with varying spacing.
  const freqMod = sin(along.mul(0.012).add(across.mul(0.018))).mul(0.024).add(0.148);
  const u1 = alongWarped.mul(freqMod).add(wander);
  const u1a = u1.add(sin(u1).mul(0.42));
  const s1 = sin(u1a);
  const r1 = float(1.0).sub(sqrt(s1.mul(s1).add(0.024)));

  // Octave 2: secondary oblique cross-ridges breaking uniformity.
  const u2 = alongWarped.mul(0.74).add(acrossWarped.mul(0.67)).mul(0.29).sub(wander.mul(0.72)).sub(t.mul(0.18));
  const s2 = sin(u2);
  const r2 = float(1.0).sub(sqrt(s2.mul(s2).add(0.038)));

  const ampVar = sin(along.mul(0.019).sub(across.mul(0.024))).mul(0.22).add(1.0);
  const hRaw = r1.mul(2.95).mul(ampVar).add(r2.mul(1.18)).sub(1.95);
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

  const skyLin = atmosphereScattering(dir, sunDir, botLin, midLin, topLin, glowLin, 0.66).toVar();
  // Subtle sunlit airborne desert dust haze breathing in the lower sky with passing gusts.
  const dustPulse = sin(dir.x.mul(3.2).sub(u.uTime.mul(0.35))).mul(0.5).add(0.5);
  skyLin.addAssign(glowLin.mul(exp(elev.mul(elev).negate().mul(22.0))).mul(dustPulse).mul(0.09));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  // Wide smooth desert haze band centered at dir.y = 0 so flattened dunes meet sky seamlessly.
  const hazeBell = exp(elev.mul(elev).negate().mul(56.0)).mul(0.86).add(float(1.0).sub(smoothstep(0.0, 0.10, elev)).mul(0.12));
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
 * Fragment stage: slope shading, migrating windward sand ripples with view-ray
 * parallax micro-relief, traveling wind-gust fronts whipping sand plumes off
 * sunlit crests, footprint-clamped silica glints, MIDI crest brightening, and
 * Rayleigh/Mie aerial perspective into uFogColor.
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
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  // Fine sand grain FBM advecting downwind + migrating windward ripples with parallax micro-relief.
  const grain = ctx.fbm(xz.mul(0.09).sub(wind.mul(t.mul(0.32))));
  const parallaxShift = dot(V.xz, vec2(wind.y.negate(), wind.x)).div(max(V.y, 0.28)).mul(0.32).mul(nearDetail);
  const rp = across.mul(3.1).add(alongW.mul(0.14)).sub(t.mul(0.65)).add(grain.mul(6.5)).add(parallaxShift);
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

  // Real-time traveling wind-gust fronts whipping fast backlit sand streamers off dune crests & troughs.
  const gustSpeed = float(1.0).add(energy.mul(0.85));
  const stream = ctx.vnoise(vec2(across.mul(0.32).add(sin(t.mul(0.42)).mul(0.8)).add(1.5), alongW.mul(0.09).sub(t.mul(1.65).mul(gustSpeed))));
  const gustWave = sin(alongW.mul(0.042).sub(t.mul(1.25)).add(cos(across.mul(0.055).sub(t.mul(0.35))).mul(1.6)).add(stream.mul(2.4))).mul(0.42).add(0.58);
  const ribbonStreak = sin(across.mul(0.95).add(stream.mul(4.5)).sub(t.mul(0.55))).mul(0.25).add(0.75);
  const plumeMask = smoothstep(0.76, 0.96, ridgeCrest)
    .mul(awayFromSun.mul(0.72).add(0.28))
    .mul(smoothstep(0.54, 0.86, stream))
    .mul(gustWave)
    .mul(ribbonStreak);
  const blow = plumeMask.mul(float(0.34).add(energy.mul(0.32)));
  col.assign(mix(col, vec3(1.08, 0.91, 0.68), clamp(blow, 0.0, 0.36)));

  // Subtle low saltation sand veil skimming the troughs as each wind gust sweeps across.
  const troughVeil = float(1.0).sub(hNorm).mul(smoothstep(0.58, 0.90, stream)).mul(gustWave).mul(float(0.10).add(energy.mul(0.12)));
  col.assign(mix(col, vec3(0.94, 0.78, 0.56), clamp(troughVeil, 0.0, 0.16)));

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

/** Build the wind-blown instanced sand-plume motes hovering & whipping off dune crests (<= 512 particles). */
function buildMoteFragment(ctx, u, vUvNode = uv(), vMetaNode = vec4(1.0, 1.0, 1.0, 0.0)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  // Subtle aerodynamic elongation along the wind axis during passing gusts.
  const r2 = p.x.mul(p.x).mul(0.62).add(p.y.mul(p.y).mul(1.35));
  const disc = pow(clamp(float(1.0).sub(r2), 0.0, 1.0), 1.25);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const shimmer = sin(u.uTime.mul(4.5).add(vMetaNode.w)).mul(0.20).add(0.92);
  const moteCol = mix(vec3(1.48, 1.28, 0.96), u.uSunColor.mul(1.90), float(0.45).add(energy.mul(0.35))).mul(shimmer);
  const fin = ctx.finish(moteCol);
  const alpha = clamp(disc.mul(vMetaNode.x).mul(vMetaNode.y).mul(float(0.68).add(energy.mul(0.28))), 0.0, 1.0);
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
    const crossPlate = vec2(windPlate.y.negate(), windPlate.x);

    const span = aMeta.w;
    const halfSpan = span.mul(0.5);
    // Gusting wind-surge displacement + turbulent cross-wind eddy flutter.
    const gustSurge = sin(u.uTime.mul(0.95).add(aMeta.y.mul(0.35))).mul(0.38).add(1.15);
    const drift = u.uTime.mul(aMeta.x).mul(float(1.45).add(energy.mul(1.75))).mul(gustSurge);
    const crossSwirl = sin(u.uTime.mul(1.85).add(aMeta.y)).mul(2.4).mul(float(1.0).add(energy.mul(0.65)));
    const wx = mod(aPos.x.add(drift.mul(windPlate.x)).add(crossSwirl.mul(crossPlate.x)).add(halfSpan), span).sub(halfSpan);
    const wy = mod(aPos.y.add(drift.mul(windPlate.y)).add(crossSwirl.mul(crossPlate.y)).add(halfSpan), span).sub(halfSpan);
    const wrapFade = smoothstep(halfSpan, halfSpan.mul(0.75), abs(wx)).mul(smoothstep(halfSpan, halfSpan.mul(0.75), abs(wy)));

    const field = evalDuneField(vec2(wx, wy), windPlate, u.uTime);
    const worldBase = vec3(wx, float(PLATE_Y), wy.negate());
    const camDist = length(worldBase.sub(cameraPosition));
    const horizonFlat = float(1.0).sub(smoothstep(72.0, 245.0, camDist));
    const crestMask = smoothstep(0.42, 0.88, field.ridgeCrest);
    const gustLift = sin(u.uTime.mul(2.6).add(aMeta.y)).mul(0.48).add(0.55)
      .mul(float(1.0).add(crestMask.mul(0.95)).add(energy.mul(0.95)));
    const mz = field.hRaw.mul(horizonFlat).add(aPos.z).add(gustLift);

    const basis = billboardBasisPlate();
    // Stretch sand motes slightly wider along screen-right during wind gusts so they read as wind streaks.
    const sz = aPos.w.mul(float(1.0).add(energy.mul(0.38)));
    const stretchX = sz.mul(float(1.25).add(gustSurge.mul(0.35)));
    const stretchY = sz.mul(0.82);
    vUv.assign(uv());
    vMeta.assign(vec4(aMeta.z, wrapFade.mul(crestMask.mul(0.75).add(0.25)).mul(horizonFlat), 1.0, aMeta.y));
    return vec3(wx, wy, mz).add(basis.right.mul(positionLocal.x.mul(stretchX))).add(basis.up.mul(positionLocal.y.mul(stretchY)));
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
      0.25 + rand() * 1.65,
      0.56 + rand() * 1.15,
    ], o);
    metaArr.set([
      3.4 + rand() * 4.8,
      rand() * 62.83,
      0.48 + rand() * 0.52,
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
