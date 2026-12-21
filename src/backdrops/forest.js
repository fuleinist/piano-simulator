import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn, attribute, cameraPosition, clamp, cos, dot, exp, float, floor, fract,
  fwidth, length, max, mix, mod, negate, normalize, positionLocal,
  positionView, positionWorld, pow, screenCoordinate, sin, smoothstep, uniform,
  uv, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { BACKDROPS, PLATE_Y, budgetFor, cameraFar, plateSize } from '../backdroppolicy.js';
import {
  ROT, aerialPerspective, atmosphereScattering, createContext, hash12,
  toSRGB, toneFit,
} from '../backdropcommon.js';
import {
  World, billboardBasisPlate, createSkyDomeMesh, createSunDiscMesh,
  hexToSceneLinear, measureBuilders,
} from './base.js';

// 3D snowing pine forest fly-through built inside the plate's own frame
// (+X across the keyboard, +Y toward the horizon = world -Z, +Z up = world +Y).
// Inspired by a magical winter twilight sleigh flight over snow-laden evergreens:
//   - Pastel twilight/dawn sky dome (dusky indigo zenith into lavender-rose and
//     warm glowing peach-gold winter clouds) with a veiled horizon glow disc.
//   - Scrolling 3D undulating snowy forest floor anchored to the same flight
//     speed as the trees.
//   - Two instanced layers of true procedural 3D multi-tier sculpted pine/spruce
//     trees (scalloped drooping snow-laden bough whorls + cool frosted-blue
//     undersides + trunks) moving continuously backward along plate -Y (world +Z)
//     so the piano feels like it is flying forward over the forest canopy.
//   - Flight-coupled 3D snow-storm layer: low-frequency gust surges (0.15–0.3 Hz)
//     modulate snow speed, lateral crosswind, flake size, opacity, and view-space
//     velocity-aligned streak length driven by the flight vector uniform.
//     Pure ambient clock (zero MIDI reactivity).

const SKY_RADIUS = 560;
const SUN_DISTANCE = 520;
const SUN_RADIUS = 86;

/** Backward forest fly-through speed in scene units per second (along plate -Y = world +Z). */
export const FLY_SPEED = 14.0;
/** Calm snowfall downward speed in scene units per second (along plate -Z = world -Y). */
export const SNOW_FALL_SPEED = 9.5;
/** Base snow backward fly-through speed in scene units per second (along -uFlightDir). */
export const SNOW_FLY_SPEED = 22.0;
/** Primary low-frequency snow-storm gust frequency in Hz (within 0.15–0.3 Hz). */
export const GUST_FREQ_HZ = 0.22;
/** Secondary harmonic frequency in Hz for organic non-repeating storm surges. */
export const GUST_BEAT_HZ = 0.15;
/** Additional backward snow speed along -uFlightDir at peak gust surge. */
export const STORM_SPEED_BOOST = 22.0;
/** Peak lateral crosswind speed (scene units/sec) coupled to the gust envelope. */
export const STORM_CROSSWIND = 11.5;
/** Maximum view-space billboard streak aspect ratio at full storm velocity. */
export const STREAK_LENGTH_MAX = 4.6;
/** Scrolling forest wrap depth along plate Y, from behind the camera to the horizon. */
export const FOREST_Y_MIN = -100;
export const FOREST_SPAN_Y = 340;
export const FAR_Y_MIN = -80;
export const FAR_SPAN_Y = 440;

/**
 * Low-frequency storm gust envelope in `[0, 1]` driven by `0.15–0.3 Hz` waves
 * and coupled to forward flight strength (`flightFactor = flightSpeed / FLY_SPEED`).
 * Calm troughs settle near `0` (gentle fall), while surges swell toward `1`.
 */
export function evaluateGustEnvelope(timeS, flightFactor = 1.0) {
  const f = Math.max(0, Math.min(2, Number.isFinite(flightFactor) ? flightFactor : 1));
  if (f <= 0) return 0;
  const t = Number.isFinite(timeS) ? timeS : 0;
  const primary = Math.sin(t * Math.PI * 2 * GUST_FREQ_HZ);
  const beat = Math.sin(t * Math.PI * 2 * GUST_BEAT_HZ + 1.35);
  const raw = Math.max(0, Math.min(1, 0.5 + 0.34 * primary + 0.24 * beat));
  const smooth = raw * raw * (3 - 2 * raw);
  const burst = smooth * smooth;
  return Math.max(0, Math.min(1, burst * Math.min(1.35, f)));
}

/** Adaptive quality tiers: scale ground grid, tree geometry detail, tree count, and snow particles. */
const FOREST_TIERS = Object.freeze([
  { groundSegs: 96, nearCount: 360, nearTiers: 4, nearRadial: 8, farCount: 300, snowCount: 1024 },
  { groundSegs: 68, nearCount: 240, nearTiers: 3, nearRadial: 8, farCount: 200, snowCount: 768 },
  { groundSegs: 44, nearCount: 140, nearTiers: 3, nearRadial: 6, farCount: 100, snowCount: 512 },
]);

function makeRng(seed) {
  let s = seed | 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Graded snowy forest floor mesh dense near the piano and reaching `±halfExtent`. */
function createSnowGroundGeometry(segments, halfExtent) {
  const geo = new THREE.PlaneGeometry(2, 2, segments, segments);
  const pos = geo.attributes.position;
  const nearX = 64;
  const nearY = 60;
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
 * Procedural 3D multi-tier snow-laden evergreen pine/spruce geometry in plate frame
 * (`+Z` is up from `0` at base to `1.0` at spire tip; unit base radius in XY).
 *
 * Each bough tier has a rounded snowy upper shoulder, scalloped drooping frond
 * rim, and closed inner underside so trees read as solid sculpted 3D evergreens
 * from every camera preset (`top`, `perform`, `front`, `side`, `close`).
 *
 * Vertex attributes:
 *   - `position`: local 3D coordinates (unit height 0..1, unit radius ~1)
 *   - `normal`: outward-facing 3D surface normals (for snow-mantle & sun lighting)
 *   - `aTreePart`: vec2(isFoliage [0=trunk, 1=bough], tierSnowProfile [0=underside, 0.5=rim, 1=crown])
 */
export function createPineTreeGeometry(tiers = 4, radialSegs = 8, withTrunk = true) {
  const positions = [];
  const normals = [];
  const meta = [];
  const indices = [];

  const pushVert = (x, y, z, nx, ny, nz, isFoliage, tierV) => {
    const idx = positions.length / 3;
    const nLen = Math.hypot(nx, ny, nz) || 1;
    positions.push(x, y, z);
    normals.push(nx / nLen, ny / nLen, nz / nLen);
    meta.push(isFoliage, tierV);
    return idx;
  };

  // Optional tapered woody trunk at the base, sunk slightly below z=0 to anchor in snow.
  if (withTrunk) {
    const trunkSegs = 6;
    const rBot = 0.11;
    const rTop = 0.055;
    const zBot = -0.06;
    const zTop = 0.26;
    const baseIdx = positions.length / 3;
    for (let i = 0; i <= trunkSegs; i++) {
      const ang = (i / trunkSegs) * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      pushVert(ca * rBot, sa * rBot, zBot, ca, sa, 0.12, 0.0, 0.0);
      pushVert(ca * rTop, sa * rTop, zTop, ca, sa, 0.12, 0.0, 0.35);
    }
    for (let i = 0; i < trunkSegs; i++) {
      const a = baseIdx + i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, c, b, b, c, d);
    }
  }

  // Stacked scalloped bough whorls from bottom to spire tip.
  const baseZ = withTrunk ? 0.14 : 0.0;
  const canopySpan = 1.0 - baseZ;

  for (let t = 0; t < tiers; t++) {
    const frac = t / tiers;
    const nextFrac = (t + 1) / tiers;
    // Generous vertical overlap between tiers creates lush layered snow boughs.
    const zBot = baseZ + frac * canopySpan * 0.88;
    const zTop = t === tiers - 1
      ? 1.0
      : baseZ + (nextFrac * 0.88 + 0.18) * canopySpan;
    const tierH = Math.max(0.12, zTop - zBot);

    const rOuter = 1.0 - frac * 0.64;
    const rShoulder = rOuter * 0.56;
    const zShoulder = zBot + tierH * 0.56;
    const zUnder = zBot + tierH * 0.06;
    const tierPhase = t * 1.17;
    const lobes = Math.max(4, Math.floor(radialSegs / 2));

    // Apex vertex for this tier's crown.
    const apexIdx = pushVert(0, 0, zTop, 0, 0, 1, 1.0, 1.0);

    // Shoulder ring (plump snow-laden upper contour).
    const shoulderStart = positions.length / 3;
    for (let i = 0; i <= radialSegs; i++) {
      const ang = (i / radialSegs) * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const wave = 1.0 + 0.08 * Math.cos(ang * lobes + tierPhase);
      const r = rShoulder * wave;
      pushVert(ca * r, sa * r, zShoulder, ca * 0.55, sa * 0.55, 0.84, 1.0, 0.85);
    }

    // Outer scalloped drooping bough rim (top-facing vertices).
    const rimTopStart = positions.length / 3;
    for (let i = 0; i <= radialSegs; i++) {
      const ang = (i / radialSegs) * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const lobe = Math.cos(ang * lobes + tierPhase);
      const r = rOuter * (1.0 + 0.16 * lobe);
      const droop = -0.032 * lobe;
      pushVert(ca * r, sa * r, zBot + droop, ca * 0.78, sa * 0.78, 0.62, 1.0, 0.55);
    }

    // Apex -> shoulder fan (radialSegs tris) + shoulder -> rim quad strip (2 * radialSegs tris).
    for (let i = 0; i < radialSegs; i++) {
      const s0 = shoulderStart + i;
      const s1 = shoulderStart + i + 1;
      const r0 = rimTopStart + i;
      const r1 = rimTopStart + i + 1;
      indices.push(apexIdx, s0, s1);
      indices.push(s0, r0, s1, s1, r0, r1);
    }

    // Closed shadowed bough underside skirt on detailed near trees (gives crisp frosty underside).
    if (withTrunk) {
      const rimBotStart = positions.length / 3;
      for (let i = 0; i <= radialSegs; i++) {
        const ang = (i / radialSegs) * Math.PI * 2;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const lobe = Math.cos(ang * lobes + tierPhase);
        const r = rOuter * (1.0 + 0.16 * lobe);
        const droop = -0.032 * lobe;
        pushVert(ca * r, sa * r, zBot + droop, ca * 0.42, sa * 0.42, -0.90, 1.0, 0.12);
      }
      const underCenterIdx = pushVert(0, 0, zUnder, 0, 0, -1, 1.0, 0.0);
      for (let i = 0; i < radialSegs; i++) {
        const b0 = rimBotStart + i;
        const b1 = rimBotStart + i + 1;
        // Downward-facing fan from rim to inner underside center (radialSegs tris).
        indices.push(b0, underCenterIdx, b1);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('aTreePart', new THREE.Float32BufferAttribute(meta, 2));
  geo.setIndex(indices);
  return geo;
}

/**
 * Shared analytic rolling snowy hill heightfield in plate XY, scrolling backward
 * along plate -Y at `FLY_SPEED` so the ground and every tree trunk glide in lockstep.
 */
function evalSnowGroundHeight(px, py, t) {
  const scrollY = py.add(t.mul(FLY_SPEED));
  const h1 = sin(px.mul(0.024).add(scrollY.mul(0.018))).mul(1.85);
  const h2 = cos(px.mul(0.019).sub(scrollY.mul(0.027)).add(1.1)).mul(1.35);
  const h3 = sin(px.mul(0.052).add(scrollY.mul(0.044)).sub(0.6)).mul(0.55);
  // Subtle valley depression along the central flight corridor beneath the piano.
  const corridorValley = exp(pow(px.div(36.0), 2.0).negate()).mul(-1.4);
  return h1.add(h2).add(h3).add(corridorValley);
}

/** Build the pastel winter twilight/dawn sky dome with warm sunlit clouds. */
function buildForestSky(ctx, u) {
  const bg = BACKDROPS.forest.background;
  const topLin = vec3(...hexToSceneLinear(bg.top));
  const midLin = vec3(...hexToSceneLinear(bg.mid));
  const botLin = vec3(...hexToSceneLinear(bg.bottom));
  const glowLin = vec3(...hexToSceneLinear(bg.glow.color));

  const dir = normalize(positionWorld.sub(cameraPosition));
  const elev = clamp(dir.y, 0.0, 1.0);
  const sunDir = normalize(u.uSunDir);
  const sunDot = max(dot(dir, sunDir), 0.0);

  const skyLin = atmosphereScattering(dir, sunDir, botLin, midLin, topLin, glowLin, 0.64).toVar();

  // Perspective-projected dreamy pastel winter cloud deck drifting gently backward.
  const proj = dir.xz.div(elev.add(0.18));
  const drift = vec2(u.uTime.mul(0.008), u.uTime.mul(0.032));
  const cloudP = ROT.mul(proj.mul(0.46)).add(drift);
  const nMain = ctx.fbm(cloudP);
  const nWisp = ctx.vnoise(proj.mul(1.15).add(drift.mul(1.4)));
  const density = nMain.mul(0.76).add(nWisp.mul(0.24));

  const horizonGate = smoothstep(0.01, 0.14, elev);
  const cloudAlpha = smoothstep(0.36, 0.74, density).mul(horizonGate).mul(0.84);

  // Soft pastel cloud palette matching the twilight sleigh photo: warm peach-gold
  // glowing cloud bellies, soft rose-lavender midtones, and powder-blue shadows.
  const peachGlow = vec3(1.18, 0.80, 0.62);
  const roseTint = vec3(0.86, 0.68, 0.76);
  const blueShade = vec3(0.30, 0.42, 0.66);
  const warmWeight = clamp(pow(sunDot, 1.5).mul(0.78).add(smoothstep(0.42, 0.66, density).mul(0.28)), 0.0, 1.0);
  const litCloud = mix(roseTint, peachGlow, smoothstep(0.22, 0.82, warmWeight));
  const cloudCol = mix(blueShade, litCloud, clamp(warmWeight.mul(0.82).add(0.22), 0.0, 1.0));
  skyLin.assign(mix(skyLin, cloudCol, cloudAlpha));

  const skySrgb = toSRGB(toneFit(skyLin, u.uExposure));
  // Generous icy winter mist band along the horizon so distant snowy treetops dissolve softly.
  const hazeBell = exp(elev.mul(elev).negate().mul(34.0)).mul(0.84)
    .add(float(1.0).sub(smoothstep(0.0, 0.12, elev)).mul(0.16));
  const col = mix(skySrgb, u.uFogColor, clamp(hazeBell, 0.0, 1.0));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(col.add(dither), 1.0);
}

/** Build the soft veiled winter dawn/twilight sun glow disc along BACKDROPS.forest.sun. */
function buildForestSun(_ctx, u) {
  const glowLin = hexToSceneLinear(BACKDROPS.forest.background.glow.color);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const halo = exp(r.mul(r).negate().mul(3.8)).mul(0.52);
  const core = smoothstep(0.24, 0.04, r).mul(0.68);
  const rimFade = smoothstep(1.0, 0.45, r);
  const intensity = halo.add(core);

  const discLin = mix(vec3(...glowLin), u.uSunColor.mul(1.65), smoothstep(0.45, 0.0, r)).mul(intensity.add(0.32));
  const cBase = toSRGB(toneFit(discLin, u.uExposure));
  const dither = hash12(screenCoordinate.xy.add(fract(u.uTime).mul(17.0))).sub(0.5).div(255.0);
  const alpha = clamp(intensity.mul(rimFade), 0.0, 1.0);
  return vec4(cBase.add(dither), alpha);
}

/** Vertex stage for the scrolling undulating snowy forest floor. */
function buildGroundVertex(_ctx, u, vNormal, vData) {
  const pos = positionLocal;
  const t = u.uTime;

  const worldBase = vec3(pos.x, float(PLATE_Y), pos.y.negate());
  const camDist = length(worldBase.sub(cameraPosition));
  const horizonFlat = float(1.0).sub(smoothstep(80.0, 260.0, camDist));

  const eps = 0.6;
  const hc = evalSnowGroundHeight(pos.x, pos.y, t).mul(horizonFlat);
  const hx = evalSnowGroundHeight(pos.x.add(eps), pos.y, t).mul(horizonFlat);
  const hy = evalSnowGroundHeight(pos.x, pos.y.add(eps), t).mul(horizonFlat);

  const dhdx = hx.sub(hc).div(eps);
  const dhdy = hy.sub(hc).div(eps);
  const normalW = normalize(vec3(dhdx.negate(), 1.0, dhdy));

  if (vNormal) vNormal.assign(normalW);
  if (vData) vData.assign(vec3(hc, camDist, horizonFlat));
  return vec3(pos.x, pos.y, pos.z.add(hc));
}

/** Fragment stage for the snowy forest floor with scrolling drifts, icy shadow troughs, and snow sparkles. */
function buildGroundFragment(ctx, u, vNormal = vec3(0, 1, 0), vData = vec3(0, 50, 1)) {
  const fogDepth = negate(positionView.z);
  const viewDist = max(vData.y, fogDepth);
  const t = u.uTime;
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.forest.fog));

  const nearDetail = float(1.0).sub(smoothstep(28.0, 165.0, viewDist));
  const V = normalize(cameraPosition.sub(positionWorld));
  // Scroll snow micro-texture backward in lockstep with the forest fly-through.
  const scrollZ = positionWorld.z.sub(t.mul(FLY_SPEED));
  const driftTex = ctx.fbm(ROT.mul(vec2(positionWorld.x.mul(0.065), scrollZ.mul(0.065))));

  const N = normalize(vNormal.add(vec3(driftTex.sub(0.5).mul(0.18).mul(nearDetail), 0.0, driftTex.sub(0.5).mul(0.18).mul(nearDetail))));
  const sunDir = normalize(u.uSunDir);
  const ndl = max(dot(N, sunDir), 0.0);
  const H = normalize(sunDir.add(V));
  const ndh = max(dot(N, H), 0.0);

  // Subtle crystalline snow glints on near drifts, anti-aliased against shimmer.
  const glintCell = vec2(positionWorld.x.mul(2.4), scrollZ.mul(2.4));
  const glintHash = hash12(floor(glintCell).add(vec2(7.3, 19.1)));
  const glintAA = float(1.0).sub(smoothstep(0.3, 0.9, fwidth(glintCell.x)));
  const snowGlint = smoothstep(0.955, 0.996, glintHash).mul(pow(ndh, 18.0)).mul(nearDetail).mul(glintAA).mul(0.55);

  const shadowSnow = vec3(0.36, 0.49, 0.69);
  const sunlitSnow = vec3(0.94, 0.95, 1.00);
  const warmTint = vec3(1.04, 0.90, 0.82);

  const lit = mix(sunlitSnow, warmTint, pow(ndl, 2.0).mul(0.38));
  const col = mix(shadowSnow, lit, smoothstep(0.08, 0.86, ndl).mul(0.76).add(0.24))
    .add(u.uSunColor.mul(snowGlint))
    .toVar();

  const sunAlign = max(dot(normalize(V.xz.negate().add(1e-5)), normalize(sunDir.xz)), 0.0);
  col.assign(aerialPerspective(col, fogLin, viewDist, V.y, 64.0, 240.0, sunAlign, vec3(1.0, 0.84, 0.72), 0.88));
  return ctx.finish(col);
}

function createSnowGroundMaterial(u) {
  const vNormal = varying(vec3(0, 1, 0), 'vForestGroundNormal');
  const vData = varying(vec3(0, 50, 1), 'vForestGroundData');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildGroundVertex(createContext(u, false), u, vNormal, vData))();
  mat.colorNode = Fn(() => buildGroundFragment(createContext(u, false), u, vNormal, vData))();
  return mat;
}

/**
 * Vertex stage for instanced 3D snow-laden pine trees flying continuously backward
 * along plate -Y (world +Z) so the piano glides forward over the snowy canopy.
 */
function buildTreeVertex(_ctx, u, yMin, spanY, vNormal, vTreeData) {
  const aPos = attribute('aTreePos', 'vec4'); // baseX, baseY, height, radius
  const aMeta = attribute('aTreeMeta', 'vec4'); // yaw, phase, snowAmount, colorVar
  const aPart = attribute('aTreePart', 'vec2'); // isFoliage, tierV

  const t = u.uTime;
  const wx = aPos.x;
  // Scroll backward along plate -Y (= world +Z) and wrap seamlessly at horizon/rear.
  const wy = float(yMin).add(mod(aPos.y.sub(t.mul(FLY_SPEED)).sub(yMin), spanY));

  // Smooth emerge at horizon (+yMax) and sink far behind camera (yMin) to prevent popping.
  const yMax = yMin + spanY;
  const frontFade = smoothstep(yMax, yMax - 42.0, wy);
  const backFade = smoothstep(yMin, yMin + 24.0, wy);
  const wrapScale = frontFade.mul(backFade);

  // Anchor tree trunk onto the scrolling snowy ground heightfield.
  const worldBase = vec3(wx, float(PLATE_Y), wy.negate());
  const camDist = length(worldBase.sub(cameraPosition));
  const horizonFlat = float(1.0).sub(smoothstep(80.0, 260.0, camDist));
  const groundZ = evalSnowGroundHeight(wx, wy, t).mul(horizonFlat);

  // Gentle wind sway increasing smoothly toward the snowy spire tip.
  const hNorm = clamp(positionLocal.z, 0.0, 1.0);
  const swayAmp = hNorm.mul(hNorm).mul(0.55);
  const swayX = sin(t.mul(1.35).add(aMeta.y)).mul(swayAmp);
  const swayY = cos(t.mul(1.05).add(aMeta.y.mul(1.3))).mul(swayAmp.mul(0.65));

  // Rotate local tree geometry by per-instance yaw around plate +Z.
  const ca = cos(aMeta.x);
  const sa = sin(aMeta.x);
  const lx = positionLocal.x.mul(aPos.w).mul(wrapScale);
  const ly = positionLocal.y.mul(aPos.w).mul(wrapScale);
  const lz = positionLocal.z.mul(aPos.z).mul(wrapScale);

  const rx = lx.mul(ca).sub(ly.mul(sa)).add(swayX);
  const ry = lx.mul(sa).add(ly.mul(ca)).add(swayY);

  // Transform local plate normal (nx, ny, nz) by yaw, then to world space (x, +z, -y).
  const nLocal = attribute('normal', 'vec3');
  const nrx = nLocal.x.mul(ca).sub(nLocal.y.mul(sa));
  const nry = nLocal.x.mul(sa).add(nLocal.y.mul(ca));
  const normalW = normalize(vec3(nrx, nLocal.z, nry.negate()));

  if (vNormal) vNormal.assign(normalW);
  if (vTreeData) vTreeData.assign(vec4(aPart.x, aPart.y, hNorm, aMeta.z));

  return vec3(wx.add(rx), wy.add(ry), groundZ.add(lz));
}

/**
 * Fragment stage for 3D snow-laden pine trees: thick powdery white-to-icy-blue snow
 * caps on upward-facing bough tops, cool frosty evergreen-slate undersides, warm
 * peach-gold twilight rim light, low valley mist, and aerial perspective into fog.
 */
function buildTreeFragment(ctx, u, vNormal = vec3(0, 1, 0), vTreeData = vec4(1, 0.7, 0.5, 0.9), isFar = false) {
  const isFoliage = vTreeData.x;
  const tierV = vTreeData.y;
  const hNorm = vTreeData.z;
  const snowAmt = vTreeData.w;

  const fogDepth = negate(positionView.z);
  const N = normalize(vNormal);
  const V = normalize(cameraPosition.sub(positionWorld));
  const sunDir = normalize(u.uSunDir);
  const fogLin = vec3(...hexToSceneLinear(BACKDROPS.forest.fog));

  const ndl = max(dot(N, sunDir), 0.0);
  const upDot = clamp(N.y, -1.0, 1.0);

  // Subtle organic snow-clump noise so bough snow mantles feel feathery and sculpted.
  const clump = isFar
    ? float(0.55)
    : ctx.vnoise(vec2(positionWorld.x.mul(0.28).add(hNorm.mul(3.2)), positionWorld.z.mul(0.28).sub(u.uTime.mul(FLY_SPEED * 0.28))));

  // Thick snow mantle covers upward-facing boughs & crown spires; undersides stay cool slate-pine.
  const snowScore = upDot.mul(0.85).add(tierV.mul(0.55)).add(hNorm.mul(0.22)).add(clump.sub(0.5).mul(0.28)).mul(snowAmt);
  const snowMask = smoothstep(0.36, 0.74, snowScore).mul(isFoliage);

  // Frosted evergreen pine underside (deep slate-blue-teal matching the reference winter forest).
  const pineDark = vec3(0.06, 0.14, 0.24);
  const pineFrost = vec3(0.22, 0.35, 0.52);
  const pineCol = mix(pineDark, pineFrost, smoothstep(-0.35, 0.55, ndl).mul(0.65).add(hNorm.mul(0.25)));

  // Powdery snow mantle: icy periwinkle-blue in shade, luminous warm-white in twilight sunlight.
  const snowShade = vec3(0.42, 0.56, 0.78);
  const snowLit = vec3(0.98, 0.96, 1.02);
  const snowWarmRim = vec3(1.12, 0.86, 0.72);
  const rim = pow(float(1.0).sub(max(dot(N, V), 0.0)), 2.5).mul(max(dot(V.negate(), sunDir), 0.0).mul(0.65).add(0.35));
  const snowCol = mix(snowShade, snowLit, smoothstep(0.05, 0.82, ndl).mul(0.74).add(0.26))
    .add(snowWarmRim.mul(rim).mul(0.26));

  // Frosted cedar trunk at the base.
  const barkCol = mix(vec3(0.08, 0.06, 0.06), vec3(0.18, 0.14, 0.13), ndl);

  const foliageCol = mix(pineCol, snowCol, snowMask);
  const col = mix(barkCol, foliageCol, smoothstep(0.2, 0.8, isFoliage)).toVar();

  // Soft low-altitude misty valley veil near the bases of trees (matching the foggy lower forest).
  const baseMist = float(1.0).sub(smoothstep(0.0, 0.42, hNorm)).mul(isFar ? 0.52 : 0.34);
  col.assign(mix(col, fogLin, baseMist));

  // Aerial perspective dissolving distant trees seamlessly into the winter horizon mist.
  const sunAlign = max(dot(normalize(V.xz.negate().add(1e-5)), normalize(sunDir.xz)), 0.0);
  const nearFog = isFar ? 40.0 : 62.0;
  const farFog = isFar ? 215.0 : 245.0;
  const maxHaze = isFar ? 0.92 : 0.86;
  col.assign(aerialPerspective(col, fogLin, fogDepth, V.y, nearFog, farFog, sunAlign, vec3(1.0, 0.84, 0.74), maxHaze));
  return ctx.finish(col);
}

function createTreeMaterial(u, yMin, spanY, isFar) {
  const vNormal = varying(vec3(0, 1, 0), isFar ? 'vFarTreeNormal' : 'vNearTreeNormal');
  const vTreeData = varying(vec4(1, 0.7, 0.5, 0.9), isFar ? 'vFarTreeData' : 'vNearTreeData');
  const mat = new MeshBasicNodeMaterial({
    depthWrite: true, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => buildTreeVertex(createContext(u, false), u, yMin, spanY, vNormal, vTreeData))();
  mat.colorNode = Fn(() => buildTreeFragment(createContext(u, false), u, vNormal, vTreeData, isFar))();
  return mat;
}

/** Populate an InstancedMesh of 3D snow-laden pines with stratified organic placement. */
function createForestLayerMesh(name, geometry, material, count, {
  seed, xSpread, yMin, spanY, corridorHalfW = 30, farOnly = false,
}) {
  const posArr = new Float32Array(count * 4);
  const metaArr = new Float32Array(count * 4);
  const rand = makeRng(seed);

  const mesh = new THREE.InstancedMesh(geometry, material, count);
  mesh.name = name;
  mesh.renderOrder = farOnly ? 1 : 2;
  mesh.frustumCulled = false;

  const cols = Math.max(1, Math.round(Math.sqrt(count * (xSpread * 2 / spanY))));
  const rows = Math.max(1, Math.ceil(count / cols));
  const cellW = (xSpread * 2) / cols;
  const cellH = spanY / rows;
  const idMat = new THREE.Matrix4();

  for (let i = 0; i < count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    let x = -xSpread + (col + 0.12 + rand() * 0.76) * cellW;
    const y = yMin + ((row + 0.12 + rand() * 0.76) % rows) * cellH;

    // Push far-layer trees out onto the outer flanks or deep horizon so they frame the near forest.
    if (farOnly && Math.abs(x) < 135 && y < 145) {
      x = (x < 0 ? -1 : 1) * (135 + rand() * (xSpread - 135));
    }

    // Keep trees directly beneath the central piano corridor clear of the keys/body,
    // while flanking pines rise taller to frame the flying piano majestically.
    const inCorridor = Math.abs(x) < corridorHalfW;
    const height = farOnly
      ? 18.0 + rand() * 11.5
      : (inCorridor ? 13.0 + rand() * 5.2 : 16.5 + rand() * 9.5);
    const radius = height * (0.28 + rand() * 0.08);

    const o = i * 4;
    posArr.set([x, y, height, radius], o);
    metaArr.set([
      rand() * Math.PI * 2,
      rand() * 62.83,
      0.82 + rand() * 0.24,
      rand(),
    ], o);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geometry.setAttribute('aTreePos', new THREE.InstancedBufferAttribute(posArr, 4));
  geometry.setAttribute('aTreeMeta', new THREE.InstancedBufferAttribute(metaArr, 4));
  return mesh;
}

/**
 * Fragment stage for velocity-aligned snow-storm streaks & bokeh flakes.
 * The vertex stage already stretches the billboard along the view-space projected
 * velocity vector, so an isotropic soft radial profile in UV space produces crisp
 * tapered snow streaks in storm surges and soft round bokeh flakes in calm lulls.
 */
function buildSnowFragment(ctx, u, vUvNode = uv(), vMetaNode = vec4(1.0, 1.0, 1.0, 0.0), uGust = float(0.0)) {
  const p = vUvNode.sub(0.5).mul(2.0);
  const r2 = dot(p, p);
  const disc = pow(clamp(float(1.0).sub(r2), 0.0, 1.0), mix(float(1.75), float(1.35), uGust));
  const twinkle = sin(u.uTime.mul(2.4).add(vMetaNode.w)).mul(0.14).add(0.92);

  const gustLift = uGust.mul(0.22).add(1.0);
  const snowCol = mix(vec3(0.92, 0.96, 1.05), vec3(1.12, 1.00, 0.92), vMetaNode.z.mul(0.35))
    .mul(twinkle)
    .mul(gustLift);
  const fin = ctx.finish(snowCol);
  const alpha = clamp(disc.mul(vMetaNode.x).mul(vMetaNode.y), 0.0, 0.95);
  return vec4(fin.rgb, alpha);
}

function createSnowMaterial(u, storm) {
  const vUv = varying(uv(), 'vSnowUv');
  const vMeta = varying(vec4(1.0, 1.0, 1.0, 0.0), 'vSnowMeta');
  const mat = new MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: true, fog: false, toneMapped: false, lights: false,
  });

  mat.positionNode = Fn(() => {
    const aPos = attribute('aSnowPos', 'vec4'); // baseX, baseY, baseZ, size
    const aMeta = attribute('aSnowMeta', 'vec4'); // speedMult, phase, opacity, warmBias

    const t = u.uTime;
    const xSpan = float(300.0);
    const yMin = float(-65.0);
    const ySpan = float(265.0);
    const zMin = float(6.0);
    const zSpan = float(68.0);

    const speedMult = aMeta.x;
    const fallMult = speedMult.mul(0.75).add(0.35);
    const gust = storm.uGust;

    // Integrate smooth flight-driven travel + organic gust-modulated lateral flutter.
    const flutterAmp = float(1.0).add(gust.mul(0.85));
    const flutterX = sin(t.mul(1.15).add(aMeta.y)).mul(2.8).add(cos(t.mul(0.62).add(aMeta.y.mul(1.7))).mul(1.4)).mul(flutterAmp);
    const wx = mod(aPos.x.add(storm.uSnowTravel.x.mul(speedMult)).add(flutterX).add(xSpan.mul(0.5)), xSpan).sub(xSpan.mul(0.5));
    const wy = yMin.add(mod(aPos.y.add(storm.uSnowTravel.y.mul(speedMult)).sub(yMin), ySpan));
    const wz = zMin.add(mod(aPos.z.add(storm.uSnowTravel.z.mul(fallMult)).sub(zMin), zSpan));

    // Smooth boundary fade so flakes never pop at the edges of the snow volume or near the lens.
    const fadeY = smoothstep(yMin, yMin.add(28.0), wy).mul(smoothstep(yMin.add(ySpan), yMin.add(ySpan).sub(36.0), wy));
    const fadeZ = smoothstep(zMin, zMin.add(8.0), wz).mul(smoothstep(zMin.add(zSpan), zMin.add(zSpan).sub(10.0), wz));
    const worldP = vec3(wx, float(PLATE_Y).add(wz), wy.negate());
    const camDist = length(worldP.sub(cameraPosition));
    const nearClipFade = smoothstep(6.0, 16.0, camDist);

    // Project instantaneous flake velocity (flight vector + gust crosswind + fall) into camera view space
    // so every billboard stretches along its true projected motion in every preset (including top view).
    const basis = billboardBasisPlate();
    const swirlVelX = cos(t.mul(1.15).add(aMeta.y)).mul(2.2).mul(flutterAmp);
    const velPlate = vec3(
      storm.uSnowVel.x.mul(speedMult).add(swirlVelX),
      storm.uSnowVel.y.mul(speedMult),
      storm.uSnowVel.z.mul(fallMult),
    );
    const vxView = dot(velPlate, basis.right);
    const vyView = dot(velPlate, basis.up);
    const vProjLen = length(vec2(vxView, vyView));
    const safeLen = max(vProjLen, float(0.001));
    const hasProj = smoothstep(0.5, 3.0, vProjLen);
    const streakDirX = mix(float(0.0), vxView.div(safeLen), hasProj);
    const streakDirY = mix(float(-1.0), vyView.div(safeLen), hasProj);

    const streakAxis = basis.right.mul(streakDirX).add(basis.up.mul(streakDirY));
    const perpAxis = basis.right.mul(streakDirY.negate()).add(basis.up.mul(streakDirX));

    // Stretch length grows with projected storm speed & gust envelope; calm lulls keep soft round flakes.
    const flightFactor = clamp(storm.uFlightSpeed.div(float(FLY_SPEED)), 0.0, 2.0);
    const speedStretch = smoothstep(8.0, 44.0, vProjLen).mul(float(STREAK_LENGTH_MAX - 1.0));
    const streakMult = float(1.0).add(speedStretch.mul(float(0.32).add(gust.mul(0.68)).mul(clamp(flightFactor, 0.25, 1.5))));
    const baseSize = aPos.w.mul(float(1.0).add(gust.mul(0.28)));
    const widthSz = baseSize.mul(float(1.0).sub(smoothstep(1.6, float(STREAK_LENGTH_MAX), streakMult).mul(0.18)));
    const lengthSz = baseSize.mul(streakMult);

    // Opacity swells during storm bursts and relaxes in calm intervals.
    const stormOpacity = aMeta.z.mul(float(0.76).add(gust.mul(0.36)));

    vUv.assign(uv());
    vMeta.assign(vec4(stormOpacity, fadeY.mul(fadeZ).mul(nearClipFade), aMeta.w, aMeta.y));
    return vec3(wx, wy, wz)
      .add(perpAxis.mul(positionLocal.x.mul(widthSz)))
      .add(streakAxis.mul(positionLocal.y.mul(lengthSz)));
  })();

  mat.colorNode = Fn(() => buildSnowFragment(createContext(u, false), u, vUv, vMeta, storm.uGust))();
  return mat;
}

function createSnowMesh(count, material) {
  const geo = new THREE.PlaneGeometry(1, 1);
  const posArr = new Float32Array(count * 4);
  const metaArr = new Float32Array(count * 4);
  const rand = makeRng(20261225);

  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.name = 'forest:snow';
  mesh.userData.isParticles = true;
  mesh.renderOrder = 4;
  mesh.frustumCulled = false;

  const idMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    posArr.set([
      (rand() - 0.5) * 300,
      -65 + rand() * 265,
      6 + rand() * 68,
      0.34 + rand() * 0.72,
    ], o);
    metaArr.set([
      0.75 + rand() * 0.55,
      rand() * 62.83,
      0.48 + rand() * 0.46,
      rand(),
    ], o);
    mesh.setMatrixAt(i, idMat);
  }
  mesh.instanceMatrix.needsUpdate = true;
  geo.setAttribute('aSnowPos', new THREE.InstancedBufferAttribute(posArr, 4));
  geo.setAttribute('aSnowMeta', new THREE.InstancedBufferAttribute(metaArr, 4));
  return mesh;
}

export class ForestWorld extends World {
  static id = 'forest';
  static label = BACKDROPS.forest.label;
  static budget = budgetFor('forest');
  static midiUniforms = Object.freeze([]);

  constructor(options = {}) {
    super(options);
    this._groundMesh = null;
    this._groundMat = null;
    this._nearTreesMesh = null;
    this._nearTreesMat = null;
    this._farTreesMesh = null;
    this._farTreesMat = null;
    this._snowMesh = null;
    this._snowMat = null;
    this._builtTier = -1;

    // Flight-coupled snow-storm uniforms (allocated once, mutated in-place per frame).
    this._stormTime = 0;
    this._flightSpeed = FLY_SPEED;
    this._flightDir = new THREE.Vector3(0, 1, 0);
    this.stormUniforms = {
      uFlightDir: uniform(new THREE.Vector3(0, 1, 0)),
      uFlightSpeed: uniform(FLY_SPEED),
      uGust: uniform(0.0),
      uSnowVel: uniform(new THREE.Vector3(0, -SNOW_FLY_SPEED, -SNOW_FALL_SPEED)),
      uSnowTravel: uniform(new THREE.Vector3(0, 0, 0)),
    };
  }

  /**
   * Update the forward flight vector (in plate frame, where +Y = forward toward
   * the horizon / world -Z) and flight speed that drive the snow-storm direction
   * and gust strength. Zero allocations.
   */
  setFlight(dirX = 0, dirY = 1, dirZ = 0, speed = FLY_SPEED) {
    const len = Math.hypot(dirX, dirY, dirZ);
    if (len > 1e-5) {
      this._flightDir.set(dirX / len, dirY / len, dirZ / len);
    } else {
      this._flightDir.set(0, 1, 0);
    }
    this._flightSpeed = Math.max(0, Number.isFinite(speed) ? speed : FLY_SPEED);
    this.stormUniforms.uFlightDir.value.copy(this._flightDir);
    this.stormUniforms.uFlightSpeed.value = this._flightSpeed;
  }

  _build() {
    const frame = this.plateFrame();
    this._group.add(frame);
    frame.add(createSkyDomeMesh('forest:sky', SKY_RADIUS, buildForestSky, this.uniforms));
    frame.add(createSunDiscMesh('forest:sun', BACKDROPS.forest.sun, SUN_DISTANCE, SUN_RADIUS, buildForestSun, this.uniforms));

    this._groundMat = createSnowGroundMaterial(this.uniforms);
    this._nearTreesMat = createTreeMaterial(this.uniforms, FOREST_Y_MIN, FOREST_SPAN_Y, false);
    this._farTreesMat = createTreeMaterial(this.uniforms, FAR_Y_MIN, FAR_SPAN_Y, true);
    this._snowMat = createSnowMaterial(this.uniforms, this.stormUniforms);

    this._rebuildTierContent(this._tier);
  }

  _rebuildTierContent(tier) {
    const clamped = Math.max(0, Math.min(FOREST_TIERS.length - 1, tier | 0));
    if (this._builtTier === clamped && this._groundMesh) return;

    const frame = this.plateFrame();
    const halfExtent = (frame.userData.plateSize || plateSize(cameraFar())) * 0.5;
    const cfg = FOREST_TIERS[clamped];

    // 1. Scrolling snowy forest floor.
    const nextGroundGeo = createSnowGroundGeometry(cfg.groundSegs, halfExtent);
    if (this._groundMesh) {
      const oldGeo = this._groundMesh.geometry;
      this._groundMesh.geometry = nextGroundGeo;
      oldGeo.dispose();
    } else {
      const mesh = new THREE.Mesh(nextGroundGeo, this._groundMat);
      mesh.name = 'forest:ground';
      mesh.renderOrder = 0;
      mesh.frustumCulled = false;
      frame.add(mesh);
      this._groundMesh = mesh;
    }

    // 2. Hero & mid-ground 3D snow-laden pine forest.
    if (this._nearTreesMesh) {
      frame.remove(this._nearTreesMesh);
      this._nearTreesMesh.geometry.dispose();
    }
    const nearGeo = createPineTreeGeometry(cfg.nearTiers, cfg.nearRadial, true);
    this._nearTreesMesh = createForestLayerMesh('forest:trees:near', nearGeo, this._nearTreesMat, cfg.nearCount, {
      seed: 20261221,
      xSpread: 185,
      yMin: FOREST_Y_MIN,
      spanY: FOREST_SPAN_Y,
      corridorHalfW: 30,
      farOnly: false,
    });
    frame.add(this._nearTreesMesh);

    // 3. Distant misty silhouette pine forest flanks & horizon.
    if (this._farTreesMesh) {
      frame.remove(this._farTreesMesh);
      this._farTreesMesh.geometry.dispose();
    }
    const farGeo = createPineTreeGeometry(3, 6, false);
    this._farTreesMesh = createForestLayerMesh('forest:trees:far', farGeo, this._farTreesMat, cfg.farCount, {
      seed: 20261222,
      xSpread: 330,
      yMin: FAR_Y_MIN,
      spanY: FAR_SPAN_Y,
      corridorHalfW: 30,
      farOnly: true,
    });
    frame.add(this._farTreesMesh);

    // 4. Falling & rushing 3D snow-storm layer.
    if (this._snowMesh) {
      frame.remove(this._snowMesh);
      this._snowMesh.geometry.dispose();
    }
    this._snowMesh = createSnowMesh(cfg.snowCount, this._snowMat);
    frame.add(this._snowMesh);

    this._builtTier = clamped;
  }

  setTier(tier) {
    const clamped = Math.max(0, Math.min(FOREST_TIERS.length - 1, tier | 0));
    this._tier = clamped;
    if (this._built && !this._disposed) this._rebuildTierContent(clamped);
  }

  /**
   * Zero-allocation per-frame update driving the flight-coupled snow-storm
   * gust envelope (0.15–0.3 Hz), lateral crosswind, and integrated travel.
   */
  update(dt, _ctx) {
    const step = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.1) : 0;
    this._stormTime += step;

    const flightFactor = Math.max(0, Math.min(2, this._flightSpeed / FLY_SPEED));
    const gust = evaluateGustEnvelope(this._stormTime, flightFactor);

    // Slowly shifting lateral crosswind coupled to the gust surge so bursts slant naturally.
    const crossWave = Math.sin(this._stormTime * Math.PI * 2 * 0.085 + 0.6);
    const crossSpeed = crossWave * STORM_CROSSWIND * gust * flightFactor;
    const headwindSpeed = (SNOW_FLY_SPEED + STORM_SPEED_BOOST * gust) * flightFactor;
    const fallSpeed = SNOW_FALL_SPEED + 4.5 * gust;

    const fx = this._flightDir.x;
    const fy = this._flightDir.y;
    const fz = this._flightDir.z;
    const horizLen = Math.hypot(fx, fy) || 1;
    // Perpendicular horizontal vector in plate XY for crosswind.
    const px = -fy / horizLen;
    const py = fx / horizLen;

    const vx = -fx * headwindSpeed + px * crossSpeed;
    const vy = -fy * headwindSpeed + py * crossSpeed;
    const vz = -fz * headwindSpeed - fallSpeed;

    this.stormUniforms.uFlightDir.value.set(fx, fy, fz);
    this.stormUniforms.uFlightSpeed.value = this._flightSpeed;
    this.stormUniforms.uGust.value = gust;
    this.stormUniforms.uSnowVel.value.set(vx, vy, vz);

    if (step > 0) {
      const travel = this.stormUniforms.uSnowTravel.value;
      travel.x += vx * step;
      travel.y += vy * step;
      travel.z += vz * step;
    }
  }

  usage() {
    return measureBuilders([
      buildForestSky,
      buildForestSun,
      (ctx, u) => buildGroundVertex(ctx, u, null, null),
      (ctx, u) => buildGroundFragment(ctx, u),
      (ctx, u) => buildTreeVertex(ctx, u, FOREST_Y_MIN, FOREST_SPAN_Y, null, null),
      (ctx, u) => buildTreeFragment(ctx, u, undefined, undefined, false),
      (ctx, u) => buildSnowFragment(ctx, u, undefined, undefined, this.stormUniforms.uGust),
    ], this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }

  dispose() {
    this._groundMesh = null;
    this._groundMat = null;
    this._nearTreesMesh = null;
    this._nearTreesMat = null;
    this._farTreesMesh = null;
    this._farTreesMat = null;
    this._snowMesh = null;
    this._snowMat = null;
    this._builtTier = -1;
    super.dispose();
  }
}
