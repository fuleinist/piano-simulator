import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, attribute, cameraPosition, clamp, cross, dot, exp, float, fract,
  length, max, mix, mod, negate, normalize, positionLocal, positionView,
  positionWorld, pow, screenCoordinate, sin, smoothstep, step, uv, varying,
  vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  BOARD_W, X_MIN, createContext, hash12, keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import { World, billboardBasisPlate, createSkyDomeMesh, hexToSceneLinear, measureBuilders, setBloomEmissive } from './base.js';

// 3D lit concert stage in plate frame (+X keys, +Y horizon = world -Z, +Z up = world +Y):
// dark hall dome + acoustic back/side walls, micro-roughness reflective floor
// with 6 discrete elliptical pools, full-scale overhead box truss, 6 concert
// lamps + anamorphic filmic lenses, 6 angle-compensated volumetric beam shafts
// clipped into the floor, and drifting low floor haze.

const SKY_RADIUS = 560;
const LAMP_Y = 56.0;
const LAMP_Z = 83.0;
const BEAM_TOP_R = 1.50;
const BEAM_BOT_R = 5.80;

/** Concert-scale overhead truss, fixture, and beam dimensions (plate units; 1 u = 23.5 mm). */
export const STAGE_RIG = Object.freeze({
  lampY: LAMP_Y,
  lampZ: LAMP_Z,
  trussSpan: 108.0,
  trussLowerZ: LAMP_Z + 2.8,
  trussUpperZ: LAMP_Z + 5.2,
  trussDepth: 2.4,
  trussChordSize: 0.62,
  housingTopR: 1.40,
  housingBotR: 1.80,
  housingHeight: 4.50,
  lensRadius: 1.20,
  beamTopR: BEAM_TOP_R,
  beamBotR: BEAM_BOT_R,
});

/** Six overhead spotlights angled down and slightly outward into 6 separated floor pools. */
export const LAMP_SPECS = Object.freeze([
  { lx: -42.5, ly: LAMP_Y, lz: LAMP_Z, ax: -47.5, ay: -6.0, keyU: 0.08, colMix: 0.08 },
  { lx: -25.5, ly: LAMP_Y, lz: LAMP_Z, ax: -28.5, ay: -6.0, keyU: 0.25, colMix: 0.25 },
  { lx: -8.5, ly: LAMP_Y, lz: LAMP_Z, ax: -9.5, ay: -6.0, keyU: 0.42, colMix: 0.42 },
  { lx: 8.5, ly: LAMP_Y, lz: LAMP_Z, ax: 9.5, ay: -6.0, keyU: 0.58, colMix: 0.58 },
  { lx: 25.5, ly: LAMP_Y, lz: LAMP_Z, ax: 28.5, ay: -6.0, keyU: 0.75, colMix: 0.75 },
  { lx: 42.5, ly: LAMP_Y, lz: LAMP_Z, ax: 47.5, ay: -6.0, keyU: 0.92, colMix: 0.92 },
]);

/** Tier table: tier 2 halves floor segments & haze puffs and drops outer 2 spotlights. */
const STAGE_TIERS = Object.freeze([
  { floorSegs: 80, lamps: [0, 1, 2, 3, 4, 5], beamRadial: 28, haze: 256 },
  { floorSegs: 56, lamps: [0, 1, 2, 3, 4, 5], beamRadial: 20, haze: 192 },
  { floorSegs: 40, lamps: [1, 2, 3, 4], beamRadial: 16, haze: 128 },
]);

function makeRng(seed) {
  let s = seed | 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

function createFloorGeometry(segments, halfExtent) {
  const geo = new THREE.PlaneGeometry(2, 2, segments, segments);
  const pos = geo.attributes.position;
  const near = 65; const far = Math.max(100, halfExtent - near);
  for (let i = 0; i < pos.count; i++) {
    const u = pos.getX(i); const v = pos.getY(i);
    const au = Math.abs(u); const av = Math.abs(v);
    pos.setXY(i, Math.sign(u) * (au * near + au * au * au * far), Math.sign(v) * (av * near + av * av * av * far));
  }
  pos.needsUpdate = true;
  return geo;
}

/** Enclosed dark concert hall dome matching BACKDROPS.stage palette with zero void-black pixels. */
function buildStageSky(_ctx, u) {
  const bg = BACKDROPS.stage.background;
  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  // Subtle ceiling ambient floor keeps upper concert hall dark slate (luma ~14-20), never pure black.
  const ceilLin = max(vec3(...hexToSceneLinear(bg.top)), vec3(0.012, 0.014, 0.020));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const lo = mix(botLin, midLin, smoothstep(0.0, 0.24, elev));
  const skyLin = mix(lo, ceilLin, smoothstep(0.10, 0.62, elev)).toVar();

  // Soft upper bounce light from the overhead stage rig (no vertical moire ribs).
  const hz = exp(dir.y.sub(0.04).mul(dir.y.sub(0.04)).negate().mul(26.0));
  skyLin.addAssign(vec3(...hexToSceneLinear(bg.glow.color)).mul(hz.mul(0.24)));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const hazeBell = exp(dir.y.mul(dir.y).negate().mul(34.0)).mul(0.88).add(float(1.0).sub(smoothstep(0.0, 0.18, elev)).mul(0.10));
  const col = mix(skySrgb, u.uFogColor, clamp(hazeBell, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/**
 * Dark brushed concert floor with micro-roughness sheen masking (wet-puddle-rain
 * inspiration) so the 6 elliptical spotlight pools and active-key reflection
 * streaks read with tactile surface variation.
 */
function buildStageFloor(ctx, u) {
  const xz = positionWorld.xz;
  const fogDepth = negate(positionView.z);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.stage.fog));
  const V = normalize(cameraPosition.sub(positionWorld));
  const fresnel = pow(clamp(float(1.0).sub(max(V.y, 0.0)), 0.0, 1.0), 2.2);

  // Dark brushed concert floor + subtle micro-roughness sheen mask (polished planks vs satin zones).
  const grain = ctx.fbm(vec2(xz.x.mul(0.32), xz.y.mul(0.075)));
  const polishMask = smoothstep(0.32, 0.74, grain);
  const stageWash = exp(dot(xz, xz).negate().div(3600.0)).mul(0.018);
  const col = vec3(0.032, 0.036, 0.048).add(vec3(0.014, 0.016, 0.022).mul(stageWash.mul(40.0)))
    .mul(grain.mul(0.32).add(0.84)).toVar();

  const kx = keyGlow(xz.x);
  const inBoard = step(X_MIN, xz.x).mul(step(xz.x, X_MIN + BOARD_W));
  const keyHere = clamp(ctx.sampleKey(vec2(kx, 0.5)).r, 0.0, 1.0).mul(inBoard);

  // Exact floor-plane (plate z = 0) elliptical intersection pools for all 6 spotlight beam cones.
  const pPlate = vec3(xz.x, xz.y.negate(), 0.0);
  const poolSum = vec3(0.0).toVar();
  const warmTint = vec3(0.95, 0.80, 0.62);
  const coolTint = vec3(0.66, 0.82, 1.0);

  for (const s of LAMP_SPECS) {
    const dx = s.ax - s.lx;
    const dy = s.ay - s.ly;
    const dz = -s.lz;
    const len = Math.hypot(dx, dy, dz);
    const axis = vec3(dx / len, dy / len, dz / len);
    const v = pPlate.sub(vec3(s.lx, s.ly, s.lz));
    const proj = dot(v, axis);
    const rCone = mix(float(BEAM_TOP_R), float(BEAM_BOT_R), clamp(proj.div(len), 0.0, 1.15));
    const rad = length(v.sub(axis.mul(proj))).div(max(rCone, 0.1));

    // Crisp bounded ellipse per lamp with clear dark gaps between neighbours (rBot=5.80 vs 19.0 spacing).
    const colWeight = exp(xz.x.sub(s.ax).mul(xz.x.sub(s.ax)).negate().div(64.0)).mul(keyHere);
    const tight = float(2.35).add(colWeight.mul(1.8)).add(polishMask.mul(0.45));
    const spot = exp(rad.mul(rad).negate().mul(tight)).mul(smoothstep(1.16, 0.18, rad));
    poolSum.addAssign(mix(warmTint, coolTint, s.colMix).mul(spot).mul(float(0.26).add(energy.mul(0.14)).add(colWeight.mul(0.30))));
  }

  col.addAssign(poolSum.mul(grain.mul(0.28).add(0.86)).mul(fresnel.mul(polishMask.mul(0.28).add(0.24)).add(0.82)));

  // Tactile brushed floor reflection streaks aligned to active keys.
  const reflFade = exp(abs(xz.y.add(5.0)).mul(-0.075));
  col.addAssign(mix(warmTint, coolTint, kx).mul(keyHere).mul(reflFade).mul(polishMask.mul(0.55).add(0.45)).mul(fresnel.mul(0.14).add(0.05)));

  // Smooth horizon fog dissolution into BACKDROPS.stage.fog so floor merges seamlessly into the cyclorama.
  const horizonHaze = clamp(smoothstep(48.0, 155.0, fogDepth).add(pow(float(1.0).sub(clamp(abs(V.y), 0.0, 1.0)), 4.2).mul(0.62)), 0.0, 1.0);
  col.assign(mix(col, fogLin, horizonHaze.mul(0.96)));
  return ctx.finish(col);
}

/** Smooth curved concert-hall cyclorama fading seamlessly into #3b3f4a fog with zero moire stripes or hard floor edge. */
function buildWallFragment(_ctx, u) {
  const fogDepth = negate(positionView.z);
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.stage.fog));
  const heightGrad = smoothstep(-31.0, 76.0, positionWorld.y);
  const baseWall = mix(vec3(0.036, 0.040, 0.052), vec3(0.016, 0.019, 0.028), heightGrad);
  // Soft cove transition near the floor + radial distance fade into BACKDROPS.stage.fog.
  const floorCoveFade = float(1.0).sub(smoothstep(-31.0, -10.0, positionWorld.y)).mul(0.85);
  const distHaze = smoothstep(45.0, 145.0, fogDepth).mul(0.78);
  const haze = clamp(max(distHaze, floorCoveFade), 0.0, 0.96);
  return vec4(toSRGB(toneFit(mix(baseWall, fogLin, haze), u.uExposure)), 1.0);
}

/** Dimmed low-contrast overhead rigging so truss & lamp heads stay quiet behind the sheet panel. */
function buildRigFragment(_ctx, u) {
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.stage.fog));
  // Clean dark metallic silhouette framed above the piano against the cyclorama.
  const rigCol = mix(vec3(0.024, 0.028, 0.038), fogLin.mul(0.55), 0.42);
  return vec4(toSRGB(toneFit(rigCol, u.uExposure)), 1.0);
}

/** Emissive spotlight lenses with subtle anamorphic horizontal filmic flare streaks on peak energy. */
function buildLensFragment(ctx, u, vUvNode = uv(), vColMixNode = float(0.5)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  const r2 = dot(p, p);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const tint = mix(vec3(0.95, 0.80, 0.62), vec3(0.66, 0.82, 1.0), vColMixNode);
  const anamorphicStreak = exp(p.y.mul(p.y).negate().mul(28.0)).mul(exp(p.x.mul(p.x).negate().mul(2.4))).mul(energy.mul(0.85));
  const lensLin = mix(tint.mul(1.15), vec3(1.85, 1.78, 1.72), smoothstep(0.55, 0.0, r2).mul(0.75))
    .add(tint.mul(anamorphicStreak))
    .mul(float(0.95).add(energy.mul(0.75)));
  return vec4(toSRGB(toneFit(lensLin, u.uExposure)), 1.0);
}

/**
 * Angle-compensated volumetric beam shafts: combines optical-path thickness
 * compensation (`1 / max(facing, 0.28)` clamped and rim-feathered) so shafts
 * stay full-bodied from steep camera angles instead of thinning out, while
 * narrowing and brightening cleanly on uKeyTexture.
 */
function buildBeamFragment(ctx, u, vNormal = vec3(0, 0, 1), vBeamData = vec4(0.5, 0.5, 0.5, 0.0)) {
  const along = clamp(vBeamData.x, 0.0, 1.0);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const keyV = clamp(ctx.sampleKey(vec2(vBeamData.y, 0.5)).r, 0.0, 1.0);

  const N = normalize(vNormal);
  const V = normalize(cameraPosition.sub(positionWorld));
  const facing = clamp(abs(dot(N, V)), 0.0, 1.0);

  // Angle-compensated optical path depth: thickens gently at oblique angles while keeping smooth cone edges.
  const pathThickness = clamp(float(0.72).div(max(facing, 0.30)), 0.85, 1.95);
  const core = pow(facing, float(1.45).add(keyV.mul(3.0))).mul(0.62).mul(pathThickness);
  const rim = pow(float(1.0).sub(facing), 2.1).mul(smoothstep(0.02, 0.24, facing)).mul(0.88);
  const profile = core.add(rim).mul(smoothstep(0.0, 0.12, facing));

  const lensFade = smoothstep(0.0, 0.045, along);
  // Strong brightness peak right below the lens decaying gently down to the floor pool.
  const lensPeak = exp(along.negate().mul(4.5)).mul(1.25);
  const shaftFalloff = exp(along.negate().mul(1.25)).mul(0.62).add(0.22);
  const floorTouch = smoothstep(1.04, 0.93, along);

  const tint = mix(vec3(0.95, 0.80, 0.62), vec3(0.66, 0.82, 1.0), vBeamData.z);
  const intensity = profile.mul(lensFade).mul(lensPeak.add(shaftFalloff)).mul(floorTouch)
    .mul(float(0.34).add(energy.mul(0.22)).add(keyV.mul(0.44)));
  const alpha = clamp(profile.mul(lensFade).mul(floorTouch).mul(float(0.68).add(energy.mul(0.20)).add(keyV.mul(0.24))), 0.0, 1.0);
  return vec4(toSRGB(toneFit(tint.mul(intensity), u.uExposure)), alpha);
}

/** Low drifting stage-floor haze billboard fragment shader (1 fbm call). */
function buildHazeFragment(ctx, u, vUvNode = uv(), vMetaNode = vec4(0.5, 1.0, 1.0, 0.5)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  const disc = pow(clamp(float(1.0).sub(dot(p, p)), 0.0, 1.0), 1.8);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const wisp = smoothstep(0.24, 0.82, ctx.fbm(vUvNode.mul(2.1).add(vec2(vMetaNode.x, vMetaNode.x.mul(0.63)))));
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.stage.fog));
  const beamTint = mix(vec3(0.95, 0.80, 0.62), vec3(0.66, 0.82, 1.0), vMetaNode.w);
  const hazeLin = mix(fogLin.mul(0.44), beamTint.mul(0.36), float(0.46).add(energy.mul(0.34))).mul(float(0.95).add(energy.mul(0.55)));
  const fin = ctx.finish(hazeLin);
  const alpha = clamp(disc.mul(wisp).mul(vMetaNode.y).mul(vMetaNode.z).mul(float(0.32).add(energy.mul(0.18))), 0.0, 1.0);
  return vec4(fin.rgb, alpha);
}

function createWallsMesh(material) {
  // Smooth open-ended curved cyclorama arc wrapping behind (+Y) and around (+/-X) the stage.
  const radius = 128;
  const height = 136;
  const geo = new THREE.CylinderGeometry(radius, radius, height, 48, 4, true, Math.PI * 0.28, Math.PI * 1.44);
  // Align cylinder vertical axis with plate +Z (world +Y) and position base flush with plate z = -2.
  geo.rotateX(Math.PI / 2);
  geo.translate(0, 14, height * 0.5 - 2);
  const mesh = new THREE.Mesh(geo, material);
  mesh.name = 'stage:walls'; mesh.renderOrder = 0; mesh.frustumCulled = false;
  return mesh;
}

function createTrussMesh(material) {
  const { trussSpan: span, trussLowerZ: zLo, trussUpperZ: zHi, trussDepth: depth, trussChordSize: chord } = STAGE_RIG;
  const zMid = (zLo + zHi) * 0.5;
  const strut = chord * 0.9;
  const strutH = (zHi - zLo) + chord * 0.6;
  const bars = [
    [0, LAMP_Y, zLo, span, chord, chord],
    [0, LAMP_Y, zHi, span, chord, chord],
    [0, LAMP_Y + depth, zMid, span, strut, strut],
    [-48, LAMP_Y + depth * 0.5, zMid, strut, depth + strut * 0.4, strutH],
    [-24, LAMP_Y + depth * 0.5, zMid, strut, depth + strut * 0.4, strutH],
    [0, LAMP_Y + depth * 0.5, zMid, strut, depth + strut * 0.4, strutH],
    [24, LAMP_Y + depth * 0.5, zMid, strut, depth + strut * 0.4, strutH],
    [48, LAMP_Y + depth * 0.5, zMid, strut, depth + strut * 0.4, strutH],
  ];
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), material, bars.length);
  mesh.name = 'stage:truss'; mesh.renderOrder = 2; mesh.frustumCulled = false;
  const m = new THREE.Matrix4(); const q = new THREE.Quaternion();
  const pos = new THREE.Vector3(); const scl = new THREE.Vector3();
  for (let i = 0; i < bars.length; i++) {
    const [x, y, z, sx, sy, sz] = bars[i];
    mesh.setMatrixAt(i, m.compose(pos.set(x, y, z), q, scl.set(sx, sy, sz)));
  }
  mesh.instanceMatrix.needsUpdate = true;
  return mesh;
}

/** Instanced dark lamp housings and emissive lenses oriented along each beam axis. */
function createLampAndLensMeshes(lampIndices, rigMat, lensMat) {
  const count = lampIndices.length;
  const lampGeo = new THREE.CylinderGeometry(STAGE_RIG.housingTopR, STAGE_RIG.housingBotR, STAGE_RIG.housingHeight, 14, 1);
  const lensGeo = new THREE.SphereGeometry(STAGE_RIG.lensRadius, 12, 8);
  const colMixArr = new Float32Array(count);
  const lamps = new THREE.InstancedMesh(lampGeo, rigMat, count);
  lamps.name = 'stage:lamps'; lamps.renderOrder = 2; lamps.frustumCulled = false;
  const lenses = new THREE.InstancedMesh(lensGeo, lensMat, count);
  lenses.name = 'stage:lenses'; lenses.renderOrder = 3; lenses.frustumCulled = false;

  const upY = new THREE.Vector3(0, 1, 0); const zAxis = new THREE.Vector3(0, 0, 1);
  const dir = new THREE.Vector3(); const q = new THREE.Quaternion();
  const pos = new THREE.Vector3(); const scl = new THREE.Vector3(1, 1, 1); const m = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    const s = LAMP_SPECS[lampIndices[i]];
    dir.set(s.ax - s.lx, s.ay - s.ly, -s.lz).normalize();
    q.setFromUnitVectors(upY, dir);
    lamps.setMatrixAt(i, m.compose(pos.set(s.lx - dir.x * 2.05, s.ly - dir.y * 2.05, s.lz - dir.z * 2.05), q, scl));
    q.setFromUnitVectors(zAxis, dir);
    lenses.setMatrixAt(i, m.compose(pos.set(s.lx + dir.x * 0.35, s.ly + dir.y * 0.35, s.lz + dir.z * 0.35), q, scl));
    colMixArr[i] = s.colMix;
  }
  lamps.instanceMatrix.needsUpdate = true;
  lenses.instanceMatrix.needsUpdate = true;
  lensGeo.setAttribute('aLensMix', new THREE.InstancedBufferAttribute(colMixArr, 1));
  return { lamps, lenses };
}

function createBeamMaterial(u) {
  const vNormal = varying(vec3(0, 0, 1), 'vBeamNormal');
  const vBeamData = varying(vec4(0.5, 0.5, 0.5, 0.0), 'vBeamData');
  const mat = new MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: true,
    blending: THREE.AdditiveBlending, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => {
    const aOrigin = attribute('aBeamOrigin', 'vec4');
    const aTarget = attribute('aBeamTarget', 'vec4');
    const aMeta = attribute('aBeamMeta', 'vec4');
    const along = float(0.5).sub(positionLocal.y).mul(1.03);
    const axis = aTarget.xyz.sub(aOrigin.xyz);
    const sideU = normalize(cross(normalize(axis), vec3(0.0, 1.0, 0.0)));
    const sideV = normalize(cross(normalize(axis), sideU));
    const radialVec = sideU.mul(positionLocal.x).add(sideV.mul(positionLocal.z));
    const nPlate = normalize(radialVec);
    vNormal.assign(normalize(vec3(nPlate.x, nPlate.z, nPlate.y.negate())));
    vBeamData.assign(vec4(along, aMeta.x, aMeta.y, 0.0));
    return aOrigin.xyz.add(axis.mul(along)).add(radialVec.mul(mix(aOrigin.w, aTarget.w, along)));
  })();
  mat.colorNode = Fn(() => buildBeamFragment(createContext(u, false), u, vNormal, vBeamData))();
  setBloomEmissive(mat, Fn(() => {
    const along = clamp(vBeamData.x, 0.0, 1.0);
    const facing = clamp(abs(dot(normalize(vNormal), normalize(cameraPosition.sub(positionWorld)))), 0.0, 1.0);
    const tint = mix(vec3(0.95, 0.80, 0.62), vec3(0.66, 0.82, 1.0), vBeamData.z);
    const g = pow(facing, 1.5).mul(exp(along.negate().mul(4.0))).mul(smoothstep(0.0, 0.04, along)).mul(0.95);
    return vec4(tint.mul(g), clamp(g, 0.0, 1.0));
  })());
  return mat;
}

function createBeamsMesh(lampIndices, radialSegs, material) {
  const count = lampIndices.length;
  const geo = new THREE.CylinderGeometry(1, 1, 1, radialSegs, 1, true);
  const origArr = new Float32Array(count * 4); const targArr = new Float32Array(count * 4); const metaArr = new Float32Array(count * 4);
  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.name = 'stage:beams'; mesh.renderOrder = 4; mesh.frustumCulled = false;
  const idMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    const s = LAMP_SPECS[lampIndices[i]]; const o = i * 4;
    origArr.set([s.lx, s.ly, s.lz, BEAM_TOP_R], o);
    targArr.set([s.ax, s.ay, 0.0, BEAM_BOT_R], o);
    metaArr.set([s.keyU, s.colMix, 0, 0], o);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aBeamOrigin', new THREE.InstancedBufferAttribute(origArr, 4));
  geo.setAttribute('aBeamTarget', new THREE.InstancedBufferAttribute(targArr, 4));
  geo.setAttribute('aBeamMeta', new THREE.InstancedBufferAttribute(metaArr, 4));
  return mesh;
}

function createHazeMaterial(u) {
  const vUv = varying(uv(), 'vStageHazeUv');
  const vMeta = varying(vec4(0.5, 1.0, 1.0, 0.5), 'vStageHazeMeta');
  const mat = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, depthTest: true, fog: false, toneMapped: false, lights: false });
  mat.positionNode = Fn(() => {
    const aPos = attribute('aHazePos', 'vec4'); const aMeta = attribute('aHazeMeta', 'vec4');
    const energy = clamp(u.uEnergy, 0.0, 1.0);
    const windW = normalize(u.uWind); const windPlate = vec2(windW.x, windW.y.negate());
    const span = aMeta.w; const halfSpan = span.mul(0.5); const drift = u.uTime.mul(aMeta.x);
    const wx = mod(aPos.x.add(drift.mul(windPlate.x)).add(halfSpan), span).sub(halfSpan);
    const wy = mod(aPos.y.add(drift.mul(windPlate.y)).add(halfSpan), span).sub(halfSpan);
    const wrapFade = smoothstep(halfSpan, halfSpan.mul(0.72), abs(wx)).mul(smoothstep(halfSpan, halfSpan.mul(0.72), abs(wy)));
    const lift = aPos.z.add(energy.mul(2.4)).add(sin(u.uTime.mul(0.6).add(aMeta.y)).mul(0.45));
    const basis = billboardBasisPlate();
    vUv.assign(uv()); vMeta.assign(vec4(aMeta.y, aMeta.z, wrapFade, clamp(wx.add(48.0).div(96.0), 0.0, 1.0)));
    return vec3(wx, wy, lift).add(basis.right.mul(positionLocal.x.mul(aPos.w))).add(basis.up.mul(positionLocal.y.mul(aPos.w.mul(0.48))));
  })();
  mat.colorNode = Fn(() => buildHazeFragment(createContext(u, false), u, vUv, vMeta))();
  return mat;
}

function createHazeMesh(count, material) {
  const geo = new THREE.PlaneGeometry(1, 1);
  const posArr = new Float32Array(count * 4); const metaArr = new Float32Array(count * 4);
  const rand = makeRng(5107); const span = 140;
  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.name = 'stage:haze'; mesh.userData.isParticles = true; mesh.renderOrder = 3; mesh.frustumCulled = false;
  const idMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    posArr.set([(rand() - 0.5) * span, (rand() - 0.5) * span + 14, 1.4 + rand() * 10.5, 14 + rand() * 20], o);
    metaArr.set([1.35 + rand() * 1.65, rand() * 40, 0.55 + rand() * 0.45, span], o);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aHazePos', new THREE.InstancedBufferAttribute(posArr, 4));
  geo.setAttribute('aHazeMeta', new THREE.InstancedBufferAttribute(metaArr, 4));
  return mesh;
}

export class StageWorld extends World {
  static id = 'stage';
  static label = BACKDROPS.stage.label;
  static budget = budgetFor('stage');
  static midiUniforms = Object.freeze(['uEnergy', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._floorMat = this._wallMat = this._rigMat = this._lensMat = this._beamMat = this._hazeMat = null;
    this._floorMesh = null;
    this._tierMeshes = [];
    this._builtTier = -1;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('stage:sky', SKY_RADIUS, buildStageSky, this.uniforms));
    this._floorMat = new MeshBasicNodeMaterial({ depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false });
    this._floorMat.colorNode = Fn(() => buildStageFloor(createContext(this.uniforms, false), this.uniforms))();
    this._wallMat = new MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false });
    this._wallMat.colorNode = Fn(() => buildWallFragment(createContext(this.uniforms, false), this.uniforms))();
    this._rigMat = new MeshBasicNodeMaterial({ depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false });
    this._rigMat.colorNode = Fn(() => buildRigFragment(createContext(this.uniforms, false), this.uniforms))();
    const vLensUv = varying(uv(), 'vStageLensUv'); const vLensMix = varying(float(0.5), 'vStageLensMix');
    this._lensMat = new MeshBasicNodeMaterial({ depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false });
    this._lensMat.positionNode = Fn(() => { vLensUv.assign(uv()); vLensMix.assign(attribute('aLensMix', 'float')); return positionLocal; })();
    this._lensMat.colorNode = Fn(() => buildLensFragment(createContext(this.uniforms, false), this.uniforms, vLensUv, vLensMix))();
    setBloomEmissive(this._lensMat, Fn(() => vec4(mix(vec3(1.0, 0.86, 0.68), vec3(0.74, 0.88, 1.0), vLensMix).mul(2.6), 1.0))());
    this._beamMat = createBeamMaterial(this.uniforms); this._hazeMat = createHazeMaterial(this.uniforms);
    frame.add(createWallsMesh(this._wallMat)); frame.add(createTrussMesh(this._rigMat));
    this._rebuildTierContent(this._tier);
  }

  _rebuildTierContent(tier) {
    const clamped = Math.max(0, Math.min(STAGE_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._floorMesh) return;
    const frame = this.plateFrame();
    const halfExtent = (frame.userData.plateSize || plateSize(cameraFar())) * 0.5;
    const cfg = STAGE_TIERS[clamped];

    const nextFloorGeo = createFloorGeometry(cfg.floorSegs, halfExtent);
    if (this._floorMesh) {
      const oldGeo = this._floorMesh.geometry;
      this._floorMesh.geometry = nextFloorGeo;
      oldGeo.dispose();
    } else {
      const mesh = new THREE.Mesh(nextFloorGeo, this._floorMat);
      mesh.name = 'stage:floor'; mesh.renderOrder = 1; mesh.frustumCulled = false;
      frame.add(mesh);
      this._floorMesh = mesh;
    }

    for (const old of this._tierMeshes) { frame.remove(old); old.geometry.dispose(); }
    this._tierMeshes.length = 0;

    const { lamps, lenses } = createLampAndLensMeshes(cfg.lamps, this._rigMat, this._lensMat);
    const beams = createBeamsMesh(cfg.lamps, cfg.beamRadial, this._beamMat);
    const haze = createHazeMesh(cfg.haze, this._hazeMat);
    for (const m of [lamps, lenses, beams, haze]) { frame.add(m); this._tierMeshes.push(m); }
    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(STAGE_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildTierContent(clamped);
  }

  /** Zero-allocation per-frame hook (GPU haze drift, beam narrowing & pools track uniforms directly). */
  update(_dt, _ctx) {}
  usage() { return measureBuilders([buildStageSky, buildStageFloor, buildWallFragment, buildRigFragment, buildLensFragment, buildBeamFragment, buildHazeFragment], this.uniforms); }
  cost() { return this.usage().cost; }
  dispose() {
    this._floorMesh = null; this._tierMeshes.length = 0;
    this._floorMat = this._wallMat = this._rigMat = this._lensMat = this._beamMat = this._hazeMat = null;
    this._builtTier = -1;
    super.dispose();
  }
}
