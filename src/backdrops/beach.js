import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, abs, cameraPosition, clamp, cos, dot, exp, float, floor, fract, fwidth,
  length, max, mix, negate, normalize, positionLocal, positionView,
  positionWorld, pow, reflect, screenCoordinate, sin, smoothstep, uv, varying,
  vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  ROT, aerialPerspective, atmosphereScattering, createContext, hash12,
  keyGlow, toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, createSkyDomeMesh, createSunDiscMesh, hexToSceneLinear,
  measureBuilders, setBloomEmissive,
} from './base.js';

// 3D sunlit coastal beach built inside the plate's own frame (+X across the
// keyboard, +Y toward the horizon = world -Z, +Z up = world +Y). A gentle
// curving diagonal shoreline splits the view roughly in half across all camera
// presets: warm sunlit golden sand beach with soft ripples and glossy wet-sand
// swash on the near-left half, and gentle rolling turquoise-to-cerulean ocean
// waves with lacy white foam and shallow underwater caustics on the far-right
// half.

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 74;

/**
 * Four gentle long-period coastal wave cascades rolling diagonally onto the
 * curving sand beach. Lower amplitude and calmer cadence than open-ocean swells.
 */
const GENTLE_WAVES = Object.freeze([
  { dir: [-0.62, -0.785], freq: 0.28, speed: 0.78, amp: 0.34, orbital: 0.32, weight: 0.44, fadeNear: 75, fadeFar: 245 },
  { dir: [-0.46, -0.888], freq: 0.52, speed: 1.04, amp: 0.18, orbital: 0.24, weight: 0.28, fadeNear: 55, fadeFar: 185 },
  { dir: [-0.78, -0.626], freq: 0.94, speed: 1.32, amp: 0.09, orbital: 0.16, weight: 0.17, fadeNear: 38, fadeFar: 130 },
  { dir: [-0.30, -0.954], freq: 1.56, speed: 1.62, amp: 0.045, orbital: 0.10, weight: 0.11, fadeNear: 24, fadeFar: 86 },
]);

/** Real geometry and vertex-stage wave work per quality tier. */
const BEACH_TIERS = Object.freeze([
  { segments: 180, waves: 4 },
  { segments: 128, waves: 3 },
  { segments: 80, waves: 2 },
]);

/** Graded coastal mesh dense under the piano and reaching `±halfExtent`. */
function createCoastGeometry(segments, halfExtent) {
  const geo = new THREE.PlaneGeometry(2, 2, segments, segments);
  const pos = geo.attributes.position;
  const nearX = 58;
  const nearY = 54;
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
 * Signed distance from the curving diagonal shoreline in plate XY:
 *   > 0 = gentle ocean water (far-right half)
 *   < 0 = warm golden sand beach (near-left half)
 * Includes a multi-frequency lapping swash tide so water gently runs up and
 * recedes over the wet sand.
 */
function evalShoreSigned(pXY, t) {
  // Diagonal bay axis: positive toward (+X, +Y) = right/offshore; negative toward (-X, -Y) = left/beach.
  const across = pXY.x.mul(0.62).add(pXY.y.mul(0.78));
  const along = pXY.x.mul(-0.78).add(pXY.y.mul(0.62));
  const bayCurve = sin(along.mul(0.026)).mul(4.8).add(cos(along.mul(0.061).add(0.9)).mul(2.1));
  const swashRunup = sin(t.mul(0.66).add(along.mul(0.042))).mul(2.15)
    .add(sin(t.mul(1.12).sub(along.mul(0.031))).mul(0.72));
  const restDist = across.sub(1.5).add(bayCurve);
  const waterDist = restDist.add(swashRunup);
  return { restDist, waterDist, along };
}

/** Build the bright sunny coastal sky dome with Rayleigh/Mie atmospheric scattering. */
function buildBeachSky(_ctx, u) {
  const bg = BACKDROPS.beach.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);

  const skyLin = atmosphereScattering(dir, sunDir, botLin, midLin, topLin, glowLin, 0.64);
  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  const hazeBell = exp(elev.mul(elev).negate().mul(26.0)).mul(0.90).add(float(1.0).sub(smoothstep(0.0, 0.22, elev)).mul(0.10));
  const col = mix(skySrgb, u.uFogColor, clamp(hazeBell, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Build the warm afternoon coastal sun disc billboard along BACKDROPS.beach.sun. */
function buildBeachSun(_ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.beach.background.glow.color);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const halo = exp(r.mul(r).negate().mul(4.8)).mul(0.52);
  const core = smoothstep(0.24, 0.07, r).mul(0.88);
  const rimFade = smoothstep(1.0, 0.52, r);
  const intensity = halo.add(core);

  const discCol = mix(vec3(...glowLin), u.uSunColor.mul(2.1), smoothstep(0.42, 0.0, r));
  const cBase = toSRGB(toneFit(discCol.mul(intensity.add(0.40)), u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  const alpha = clamp(intensity.mul(rimFade), 0.0, 1.0);
  return vec4(cBase.add(dither), alpha);
}

/**
 * Vertex stage: gently sloped sandy beach berm on the left half (`waterDist < 0`)
 * meeting `waveCount` gentle orbital coastal wave cascades on the right half
 * (`waterDist > 0`) that shoal smoothly to zero at the lapping shoreline.
 */
function buildBeachVertex(ctx, u, waveCount, vNormal, vCoastData, vViewDepth) {
  const pos = positionLocal;
  const t = u.uTime;
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  const worldBase = vec3(pos.x, float(PLATE_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));
  const farFlat = float(1.0).sub(smoothstep(95.0, 255.0, camDist));
  const nearLift = mix(float(1.35), float(0.45), smoothstep(20.0, 115.0, camDist));

  const shore = evalShoreSigned(pos.xy, t);
  const waterMask = smoothstep(-0.4, 4.8, shore.waterDist);
  const energyScale = float(1.0).add(energy.mul(0.55));
  const setEnv = sin(shore.restDist.mul(0.055).add(t.mul(0.36))).mul(0.22).add(0.88);

  // Gentle inland beach berm rising softly above mean sea level on the sandy half.
  const inland = max(shore.restDist.negate(), 0.0);
  const sandRise = smoothstep(0.0, 38.0, inland).mul(1.55).mul(farFlat);
  const sandUndulate = sin(pos.x.mul(0.055).add(pos.y.mul(0.042))).mul(0.24)
    .mul(smoothstep(2.0, 18.0, inland)).mul(farFlat);
  const beachH = sandRise.add(sandUndulate);

  // Subtle low-frequency dispersion warp so gentle waves curve organically into the bay.
  const wA = pos.x.mul(0.048).add(pos.y.mul(0.036)).add(t.mul(0.10));
  const phaseWarp = sin(wA).mul(0.85);

  const dxOrb = float(0.0).toVar();
  const dyOrb = float(0.0).toVar();
  const waveH = float(0.0).toVar();
  const dhdx = float(0.0).toVar();
  const dhdy = float(0.0).toVar();
  const crestAcc = float(0.0).toVar();
  let weightSum = 0;

  const count = Math.max(1, Math.min(GENTLE_WAVES.length, waveCount | 0));
  for (let i = 0; i < count; i++) {
    const w = GENTLE_WAVES[i];
    weightSum += w.weight;
    const d = vec2(w.dir[0], w.dir[1]);
    const bandAtten = float(1.0).sub(smoothstep(w.fadeNear, w.fadeFar, camDist));
    const phase = dot(pos.xy, d).mul(w.freq).sub(t.mul(w.speed)).add(phaseWarp.mul(i % 2 === 0 ? 1.0 : -0.55));
    const amp = float(w.amp).mul(nearLift).mul(farFlat).mul(bandAtten).mul(waterMask).mul(energyScale).mul(setEnv);

    const s = sin(phase);
    const c = cos(phase);
    const horiz = c.negate().mul(amp).mul(w.orbital).mul(bandAtten);
    dxOrb.addAssign(horiz.mul(w.dir[0]));
    dyOrb.addAssign(horiz.mul(w.dir[1]));
    waveH.addAssign(s.mul(amp));

    const slope = c.mul(amp);
    dhdx.addAssign(slope.mul(w.freq * w.dir[0]));
    dhdy.addAssign(slope.mul(w.freq * w.dir[1]));
    crestAcc.addAssign(s.mul(0.5).add(0.5).mul(bandAtten.mul(0.65).add(0.35)).mul(w.weight));
  }

  // Combine gentle beach slope normal with water wave normal.
  const sandSlope = float(0.042).mul(smoothstep(0.0, 22.0, inland)).mul(float(1.0).sub(waterMask)).mul(farFlat);
  const totalDhDx = dhdx.sub(sandSlope.mul(0.62));
  const totalDhDy = dhdy.sub(sandSlope.mul(0.78));
  const normalW = normalize(vec3(totalDhDx.negate(), 1.0, totalDhDy));
  const crest = crestAcc.div(Math.max(weightSum, 1e-4));

  if (vNormal) vNormal.assign(normalW);
  if (vCoastData) vCoastData.assign(vec4(shore.waterDist, shore.restDist, crest, shore.along));
  if (vViewDepth) vViewDepth.assign(camDist);

  return vec3(pos.x.add(dxOrb), pos.y.add(dyOrb), pos.z.add(beachH).add(waveH));
}

/**
 * Fragment stage: warm sunlit dry golden sand with soft wind ripples & subtle
 * quartz sparkle, glossy sky-reflecting wet-sand swash zone, crystal turquoise
 * shallows with animated underwater caustics, Beer-Lambert depth absorption into
 * coastal cerulean, lacy shoreline foam, gentle sun glitter, and Rayleigh/Mie
 * aerial perspective haze.
 */
function buildBeachFragment(
  ctx,
  u,
  vNormal = vec3(0, 1, 0),
  vCoastData = vec4(4.0, 4.0, 0.5, 0.0),
  vViewDepth = float(50.0),
) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vViewDepth, fogDepth);
  const xz = positionWorld.xz;
  const t = u.uTime;
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.beach.fog));

  const nearDetail = float(1.0).sub(smoothstep(24.0, 145.0, viewDist));
  const farFade = float(1.0).sub(smoothstep(60.0, 220.0, viewDist));
  const V = normalize(positionWorld.sub(cameraPosition));
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  // Fine organic shoreline noise so the water's edge laps naturally across sand.
  const edgeNoise = ctx.vnoise(vec2(vCoastData.w.mul(0.11), t.mul(0.16).add(2.3)));
  const waterDist = vCoastData.x.add(edgeNoise.sub(0.5).mul(2.4));
  const restDist = vCoastData.y.add(edgeNoise.sub(0.5).mul(2.0));
  const crest = vCoastData.z;

  // Shared multi-octave rotated surface detail (water micro-ripples + sand grain).
  const chop = ctx.fbm(ROT.mul(vec2(xz.x.mul(0.68).sub(t.mul(0.24)), xz.y.mul(0.76).sub(t.mul(0.46)))));

  // MIDI key reactivity: gentle sunlit aqua sparkle beneath sounding keys.
  const keyX = keyGlow(xz.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  const keyRipple = sin(waterDist.mul(2.4).sub(t.mul(4.2))).mul(keyV).mul(energy.mul(0.6).add(0.4)).mul(0.10).mul(farFade);

  // Perturbed water normal + smooth beach sand normal.
  const vN = normalize(vNormal);
  const flatN = normalize(mix(vec3(0.0, 1.0, 0.0), vN, farFade.mul(0.85).add(0.15)));
  const waterMask = smoothstep(-0.15, 0.65, waterDist);
  const N = normalize(vec3(
    flatN.x.add(chop.sub(0.5).mul(mix(0.08, 0.22, waterMask)).mul(nearDetail)).add(keyRipple.mul(waterMask)),
    flatN.y,
    flatN.z.add(chop.sub(0.5).mul(mix(0.06, 0.18, waterMask)).mul(nearDetail)).add(keyRipple.mul(waterMask)),
  ));

  // Schlick Fresnel + bright coastal sky reflection.
  const ndotv = clamp(dot(N, V.negate()), 0.0, 1.0);
  const fresnel = float(0.02).add(pow(float(1.0).sub(ndotv), 5.0).mul(0.98));
  const R = reflect(V, N);
  const horizonGlow = pow(float(1.0).sub(clamp(R.y, 0.0, 1.0)), 2.4);
  const skyRefl = mix(vec3(0.14, 0.42, 0.72), fogLin.mul(1.05), horizonGlow);

  // --- Sand half: warm dry golden sand + soft wind ripples + glossy wet-sand swash ---
  const ndl = max(dot(N, u.uSunDir), 0.0);
  const H = normalize(u.uSunDir.add(V.negate()));
  const ndh = max(dot(N, H), 0.0);

  const ripplePhase = vCoastData.w.mul(1.85).add(chop.mul(5.2));
  const rippleAA = float(1.0).sub(smoothstep(1.2, 3.0, fwidth(ripplePhase)));
  const sandRipple = sin(ripplePhase).mul(0.5).add(0.5).mul(rippleAA).mul(nearDetail).mul(smoothstep(-0.5, -5.5, restDist));

  // Footprint-damped quartz micro-glints on dry sunlit sand.
  const qCell = floor(xz.mul(4.2));
  const qSparkle = smoothstep(0.95, 0.996, hash12(qCell.add(vec2(7.3, 19.1))))
    .mul(pow(ndh, 22.0)).mul(ndl).mul(nearDetail)
    .mul(float(1.0).sub(smoothstep(0.25, 0.85, fwidth(xz.x.mul(4.2))))).mul(0.45);

  const drySand = mix(vec3(0.76, 0.64, 0.46), vec3(0.92, 0.80, 0.60), chop.mul(0.55).add(0.25))
    .mul(ndl.mul(0.55).add(0.48))
    .mul(float(1.0).sub(sandRipple.mul(0.08)))
    .add(u.uSunColor.mul(qSparkle));

  // Wet sand band stays dark and mirror-glossy where recent swash waves reached.
  const wetMask = smoothstep(-5.8, -0.4, restDist);
  const wetSandBase = mix(vec3(0.34, 0.28, 0.21), skyRefl, fresnel.mul(0.58));
  const sandCol = mix(drySand, wetSandBase, wetMask);

  // --- Ocean half: Beer-Lambert absorption + animated shallow caustics + gentle foam ---
  const openDepth = max(waterDist, 0.0);
  const absorb = exp(openDepth.negate().mul(vec3(0.32, 0.095, 0.048)));
  const deepWater = vec3(0.018, 0.145, 0.305);
  const shallowAqua = vec3(0.085, 0.48, 0.54);

  // Animated sunlit caustics shimmering on the submerged sandy floor in shallow water.
  const causticWave = sin(xz.x.mul(1.15).add(chop.mul(4.6)).sub(t.mul(1.45)))
    .mul(cos(xz.y.mul(1.05).sub(chop.mul(3.8)).add(t.mul(1.18))));
  const caustics = smoothstep(0.42, 0.94, causticWave.mul(0.5).add(0.5))
    .mul(exp(openDepth.negate().mul(0.18))).mul(nearDetail).mul(0.28);

  const seabed = mix(wetSandBase.mul(0.92), shallowAqua, smoothstep(0.0, 2.2, openDepth)).add(vec3(0.24, 0.42, 0.38).mul(caustics));
  const waterBody = mix(deepWater, seabed, clamp(absorb, 0.0, 1.0))
    .mul(crest.mul(0.22).mul(farFade).add(0.86))
    .add(vec3(0.02, 0.07, 0.09).mul(chop).mul(nearDetail));
  const waterCol = mix(waterBody, skyRefl, fresnel.mul(0.76));

  // Lacy shoreline swash foam + soft shallow breaking ripples.
  const swashFoam = float(1.0).sub(smoothstep(0.0, 2.2, openDepth))
    .mul(smoothstep(0.34, 0.72, chop.add(edgeNoise.mul(0.25))))
    .mul(smoothstep(-0.35, 0.15, waterDist));
  const shallowBreaker = smoothstep(0.68, 0.94, crest)
    .mul(smoothstep(1.2, 4.5, openDepth)).mul(float(1.0).sub(smoothstep(6.0, 14.0, openDepth)))
    .mul(smoothstep(0.42, 0.76, chop)).mul(nearDetail).mul(0.68);
  const foam = clamp(max(swashFoam, shallowBreaker), 0.0, 1.0);

  // Gentle sunlit ocean glitter along uSunDir.
  const reflSun = reflect(u.uSunDir.negate(), N);
  const reflDot = max(dot(reflSun, V.negate()), 0.0);
  const glint = pow(reflDot, 120.0);
  const sheen = pow(reflDot, 16.0);
  const glintMask = smoothstep(0.5, 2.8, openDepth).mul(farFade.mul(0.75).add(0.25));

  const col = mix(sandCol, waterCol, waterMask).toVar();
  col.assign(mix(col, vec3(0.92, 0.95, 0.97), foam.mul(0.86)));
  col.addAssign(u.uSunColor.mul(glint.mul(1.05).add(sheen.mul(0.16))).mul(glintMask));
  // Subtle MIDI glitter & aqua shimmer under sounding keys.
  col.addAssign(u.uSunColor.mul(glint).mul(energy).mul(0.12).mul(glintMask));
  col.addAssign(vec3(0.18, 0.56, 0.62).mul(keyV).mul(energy.mul(0.6).add(0.4)).mul(waterMask).mul(0.14));

  // Rayleigh/Mie aerial perspective haze toward BACKDROPS.beach.fog.
  const sunAlign = max(dot(normalize(V.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  col.assign(aerialPerspective(col, fogLin, viewDist, V.y, 78.0, 285.0, sunAlign, vec3(0.95, 0.88, 0.74), 0.84));
  return ctx.finish(col);
}

/** Construct the coastal beach + gentle ocean MeshBasicNodeMaterial. */
function createCoastMaterial(u, waveCount) {
  const vNormal = varying(vec3(0, 1, 0), 'vBeachNormal');
  const vCoastData = varying(vec4(4.0, 4.0, 0.5, 0.0), 'vBeachData');
  const vViewDepth = varying(float(50.0), 'vBeachDepth');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildBeachVertex(createContext(u, false), u, waveCount, vNormal, vCoastData, vViewDepth))();
  mat.colorNode = Fn(() => buildBeachFragment(createContext(u, false), u, vNormal, vCoastData, vViewDepth))();
  // Selective MRT emissive: emits ONLY gentle sun glitter over open water when bloom is enabled.
  setBloomEmissive(mat, Fn(() => {
    const V = normalize(cameraPosition.sub(positionWorld));
    const reflDot = max(dot(reflect(u.uSunDir.negate(), normalize(vNormal)), V.negate()), 0.0);
    const inWater = smoothstep(0.6, 2.5, vCoastData.x);
    const glint = pow(reflDot, 95.0).mul(1.55).mul(inWater).mul(float(1.0).sub(smoothstep(90.0, 255.0, vViewDepth)));
    return vec4(u.uSunColor.mul(glint), 1.0);
  })());
  return mat;
}

export class BeachWorld extends World {
  static id = 'beach';
  static label = BACKDROPS.beach.label;
  static budget = budgetFor('beach');
  static midiUniforms = Object.freeze(['uEnergy', 'uKeyTexture']);

  constructor(options = {}) {
    super(options);
    this._coastMesh = null;
    this._builtTier = -1;
  }

  /** Number of active vertex-stage gentle wave cascades for the current tier. */
  get waveCount() {
    const idx = Math.max(0, Math.min(BEACH_TIERS.length - 1, this._tier | 0));
    return BEACH_TIERS[idx].waves;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('beach:sky', SKY_RADIUS, buildBeachSky, this.uniforms));
    frame.add(createSunDiscMesh('beach:sun', BACKDROPS.beach.sun, SUN_DISTANCE, SUN_RADIUS, buildBeachSun, this.uniforms));
    this._rebuildCoast(this._tier);
  }

  _rebuildCoast(tier) {
    const clamped = Math.max(0, Math.min(BEACH_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._coastMesh) return;

    const frame = this.plateFrame();
    const halfExtent = (frame.userData.plateSize || plateSize(cameraFar())) * 0.5;
    const cfg = BEACH_TIERS[clamped];
    const nextGeo = createCoastGeometry(cfg.segments, halfExtent);
    const nextMat = createCoastMaterial(this.uniforms, cfg.waves);

    if (this._coastMesh) {
      const oldGeo = this._coastMesh.geometry;
      const oldMat = this._coastMesh.material;
      this._coastMesh.geometry = nextGeo;
      this._coastMesh.material = nextMat;
      oldGeo.dispose();
      oldMat.dispose();
    } else {
      const mesh = new THREE.Mesh(nextGeo, nextMat);
      mesh.name = 'beach:coast';
      mesh.renderOrder = 1;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._coastMesh = mesh;
    }
    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(BEACH_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildCoast(clamped);
  }

  /** Zero-allocation per-frame hook (GPU swash, waves & caustics track uTime/uEnergy directly). */
  update(_dt, _ctx) {}

  usage() {
    const waves = this.waveCount;
    return measureBuilders([
      buildBeachSky,
      buildBeachSun,
      (ctx, u) => buildBeachVertex(ctx, u, waves, null, null, null),
      (ctx, u) => buildBeachFragment(ctx, u),
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    this._coastMesh = null;
    this._builtTier = -1;
    super.dispose();
  }
}
