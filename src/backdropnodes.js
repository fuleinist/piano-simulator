import {
  Color,
  DataTexture,
  LinearFilter,
  LinearSRGBColorSpace,
  MeshBasicNodeMaterial,
  RedFormat,
  RGBAFormat,
  UnsignedByteType,
  Vector2,
  Vector3,
} from 'three/webgpu';
import {
  Break,
  Fn,
  If,
  Loop,
  abs,
  atan,
  cameraPosition,
  clamp,
  cos,
  dot,
  exp,
  float,
  floor,
  fract,
  fwidth,
  getCurrentStack,
  int,
  length,
  lessThanEqual,
  mat2,
  mat3,
  max,
  min,
  mix,
  negate,
  normalize,
  positionLocal,
  positionView,
  positionWorld,
  pow,
  reflect,
  screenCoordinate,
  screenUV,
  select,
  setCurrentStack,
  sin,
  smoothstep,
  sqrt,
  stack,
  step,
  texture,
  uniform,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';

// The backdrop scenes as three.js TSL node materials for WebGPURenderer.
// This module touches no browser globals (no window, document, navigator or
// matchMedia), so node --test imports it cleanly.
//
// Each plane material draws into an offscreen target, where the renderer
// applies no tone mapping and no colour space conversion, so the node graph
// applies the stage's own ACES fit and sRGB transfer itself. Fog then blends
// in display space, matching the stage's horizon sky.
//
// The plate hangs five times deeper than the old floor, so every scene is
// drawn on a plane far below the piano. The node graphs keep their scale in
// scene units, so the same shapes read as farther away.

/** Scene order matching BACKDROP_ORDER in src/backdroppolicy.js. */
export const SCENE_IDS = ['off', 'clouds', 'ocean', 'stars', 'dunes', 'impasto', 'swirl', 'stage'];

// The keyboard's span, from src/layout.js: 52 white keys of width one,
// centred on x = 0.
const BOARD_W = 52.0;
const X_MIN = -26.0;

// The stage ground colour when no backdrop is active (0x232327 in display sRGB).
const OFF_GROUND = 0x232327;

// Policy defaults matching src/backdroppolicy.js (WIND, cloudDrift, starsSpinRate).
const DEFAULT_WIND = [0.923, 0.385];
const DEFAULT_DRIFT = 0.12;
const DEFAULT_SPIN = (2 * Math.PI) / 360;

// Octave rotation matrix matching GLSL `mat2(0.8, 0.6, -0.6, 0.8)` (column-major:
// col0 = (0.8, 0.6), col1 = (-0.6, 0.8), so ROT * vec2(1, 0) = vec2(0.8, 0.6)).
// Three.js Matrix2 accepts row-major arguments and stores column-major elements,
// which WGSL/GLSL emit in column-major order.
const ROT = mat2(0.8, -0.6, 0.6, 0.8);

// ACES RRT+ODT fit matrices matching GLSL toneFit() (column-major in shader,
// passed row-major to Three.js Matrix3 so `.elements` matches GLSL verbatim).
const ACES_IN = mat3(
  0.59719, 0.35458, 0.04823,
  0.07600, 0.90834, 0.01566,
  0.02840, 0.13383, 0.83777,
);

const ACES_OUT = mat3(
  1.60475, -0.53108, -0.07367,
  -0.10208, 1.10813, -0.00605,
  -0.00327, -0.07276, 1.07602,
);

// Exact inverses of ACES_OUT and ACES_IN (row-major arguments -> column-major
// storage), used by the composite quad so WebGPURenderer's full-screen
// _renderOutput (ACESFilmicToneMapping + sRGB) round-trips the plate's already
// tone-mapped, sRGB-encoded pixels back to the exact display colour finish()
// produced.
const ACES_OUT_INV = mat3(
  0.643038, 0.311187, 0.045775,
  0.059269, 0.931436, 0.009295,
  0.005962, 0.063929, 0.930118,
);

const ACES_IN_INV = mat3(
  1.764741, -0.675778, -0.088963,
  -0.147028, 1.160252, -0.013224,
  -0.036337, -0.162436, 1.198773,
);

// Stand-in for the key strip when no MIDI bus is present: one dark byte, so
// the sampler reads black wherever a scene looks it up.
function fallbackKeyTexture() {
  const tex = new DataTexture(new Uint8Array([0]), 1, 1, RedFormat, UnsignedByteType);
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

// Stand-in RGBA texture for the composite quad when a caller omits a target.
function fallbackRgbaTexture() {
  const tex = new DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, RGBAFormat, UnsignedByteType);
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Create one shared set of TSL uniform nodes writable each frame via `.value`
 * by src/backdrop.js, matching the GLSL uniform table.
 */
export function createUniforms({ keyTexture = null } = {}) {
  const offColor = new Color().setRGB(
    ((OFF_GROUND >> 16) & 255) / 255,
    ((OFF_GROUND >> 8) & 255) / 255,
    (OFF_GROUND & 255) / 255,
    LinearSRGBColorSpace,
  );
  const keyNode = keyTexture && keyTexture.isTextureNode
    ? keyTexture
    : texture(keyTexture || fallbackKeyTexture()).setName('uKeyTexture');

  return {
    uTime: uniform(0, 'float').setName('uTime'),
    uOctaves: uniform(5, 'int').setName('uOctaves'),
    uMarch: uniform(8, 'int').setName('uMarch'),
    uSunDir: uniform(new Vector3(0, 1, 0)).setName('uSunDir'),
    uSunColor: uniform(new Color(1, 1, 1)).setName('uSunColor'),
    uFogColor: uniform(new Color(0, 0, 0)).setName('uFogColor'),
    uFogNear: uniform(70, 'float').setName('uFogNear'),
    uFogFar: uniform(160, 'float').setName('uFogFar'),
    uExposure: uniform(1, 'float').setName('uExposure'),
    uOffColor: uniform(offColor).setName('uOffColor'),
    uWind: uniform(new Vector2(DEFAULT_WIND[0], DEFAULT_WIND[1])).setName('uWind'),
    uDrift: uniform(DEFAULT_DRIFT, 'float').setName('uDrift'),
    uSpin: uniform(DEFAULT_SPIN, 'float').setName('uSpin'),
    uEnergy: uniform(0, 'float').setName('uEnergy'),
    uPitchBalance: uniform(0.5, 'float').setName('uPitchBalance'),
    uSustain: uniform(0, 'float').setName('uSustain'),
    uKeyTexture: keyNode,
    uThemeMix: uniform(1, 'float').setName('uThemeMix'),
  };
}

// ---------------------------------------------------------------------------
// Shared TSL building blocks (COMMON equivalent)
// ---------------------------------------------------------------------------

// How far along the sounding strip this world x sits: 0..1 across the
// keyboard, and 0 outside it. The bus fills the strip; the scenes read it.
const keyGlow = Fn(([worldX]) => {
  const t = clamp(worldX.sub(X_MIN).div(BOARD_W), 0.0, 1.0);
  const outside = worldX.lessThan(X_MIN).or(worldX.greaterThan(X_MIN + BOARD_W));
  return select(outside, float(0.0), t);
}).setLayout({
  name: 'keyGlow',
  type: 'float',
  inputs: [{ name: 'worldX', type: 'float' }],
});

const hash12 = Fn(([p]) => {
  const p3 = fract(vec3(p.x, p.y, p.x).mul(0.1031)).toVar();
  p3.addAssign(dot(p3, p3.yzx.add(33.33)));
  return fract(p3.x.add(p3.y).mul(p3.z));
}).setLayout({
  name: 'hash12',
  type: 'float',
  inputs: [{ name: 'p', type: 'vec2' }],
});

const vnoiseFn = Fn(([p]) => {
  const i = floor(p);
  const fRaw = fract(p);
  const f = fRaw.mul(fRaw).mul(float(3.0).sub(fRaw.mul(2.0)));
  const a = hash12(i);
  const b = hash12(i.add(vec2(1.0, 0.0)));
  const c = hash12(i.add(vec2(0.0, 1.0)));
  const d = hash12(i.add(vec2(1.0, 1.0)));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}).setLayout({
  name: 'vnoise',
  type: 'float',
  inputs: [{ name: 'p', type: 'vec2' }],
});

// Fractal noise with the tier's octave count. A phone drops the top octave
// or two, which softens the detail and costs that much less per pixel.
const fbmFn = Fn(([pIn, octaves]) => {
  const p = vec2(pIn).toVar();
  const v = float(0.0).toVar();
  const a = float(0.5).toVar();
  Loop(6, ({ i }) => {
    If(i.greaterThanEqual(octaves), () => {
      Break();
    });
    v.addAssign(a.mul(vnoiseFn(p)));
    p.assign(ROT.mul(p).mul(2.03).add(1.7));
    a.mulAssign(0.5);
  });
  return v;
}).setLayout({
  name: 'fbm',
  type: 'float',
  inputs: [
    { name: 'pIn', type: 'vec2' },
    { name: 'octaves', type: 'int' },
  ],
});

// The stage's tone fit: ACES as three applies it, with the renderer's exposure.
const toneFit = Fn(([colorIn, exposure]) => {
  const scaled = colorIn.mul(exposure.div(0.6));
  const c = ACES_IN.mul(scaled);
  const a = c.mul(c.add(0.0245786)).sub(0.000090537);
  const b = c.mul(c.mul(0.983729).add(0.4329510)).add(0.238081);
  return clamp(ACES_OUT.mul(a.div(b)), 0.0, 1.0);
}).setLayout({
  name: 'toneFit',
  type: 'vec3',
  inputs: [
    { name: 'colorIn', type: 'vec3' },
    { name: 'exposure', type: 'float' },
  ],
});

const toSRGB = Fn(([c]) => {
  const hi = pow(c, vec3(1.0 / 2.4)).mul(1.055).sub(0.055);
  const lo = c.mul(12.92);
  return select(lessThanEqual(c, vec3(0.0031308)), lo, hi);
}).setLayout({
  name: 'toSRGB',
  type: 'vec3',
  inputs: [{ name: 'c', type: 'vec3' }],
});

const fromSRGB = Fn(([cIn]) => {
  const c = clamp(cIn, 0.0, 1.0);
  const hi = pow(c.add(0.055).div(1.055), vec3(2.4));
  const lo = c.div(12.92);
  return select(lessThanEqual(c, vec3(0.04045)), lo, hi);
}).setLayout({
  name: 'fromSRGB',
  type: 'vec3',
  inputs: [{ name: 'cIn', type: 'vec3' }],
});

// Exact analytic inverse of Three.js's ACESFilmicToneMapping RRT+ODT fit.
const invToneFit = Fn(([lin, exposure]) => {
  const y = min(ACES_OUT_INV.mul(lin), vec3(0.999));
  const a = vec3(1.0).sub(y.mul(0.983729));
  const b = vec3(0.0245786).sub(y.mul(0.4329510));
  const c = vec3(0.000090537).add(y.mul(0.238081)).negate();
  const disc = max(b.mul(b).sub(a.mul(c).mul(4.0)), vec3(0.0));
  const v = b.negate().add(sqrt(disc)).div(a.mul(2.0));
  return max(ACES_IN_INV.mul(v).mul(float(0.6).div(max(exposure, 1e-4))), vec3(0.0));
}).setLayout({
  name: 'invToneFit',
  type: 'vec3',
  inputs: [
    { name: 'lin', type: 'vec3' },
    { name: 'exposure', type: 'float' },
  ],
});

// The output every scene goes through: tone, transfer, fog in display space,
// and a dither of one level so a dark gradient does not band. Stretching the
// horizon haze past uFogFar keeps ground relief visible close to the skyline
// while still finishing before the far clip at maximum pull-back.
function finish(linearColor, uniforms) {
  const fogDepth = negate(positionView.z);
  const cBase = toSRGB(toneFit(linearColor, uniforms.uExposure));
  const fogEnd = min(uniforms.uFogFar.mul(2.4), 650.0);
  const f = smoothstep(uniforms.uFogNear, fogEnd, fogDepth);
  const fog = f.mul(float(2.0).sub(f));
  const cFog = mix(cBase, uniforms.uFogColor, fog);
  const dither = hash12(screenCoordinate.xy.add(fract(uniforms.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(cFog.add(dither), 1.0);
}

// ---------------------------------------------------------------------------
// Build-time instrumentation context
// ---------------------------------------------------------------------------

// Each scene builder receives a context whose helpers emit real TSL nodes when
// building a material and eagerly walk every branch and loop body once when
// measuring sceneCost() / sceneUsage().
function createContext(uniforms, measure) {
  const cost = { fbm: 0, vnoise: 0, loops: 0, textures: 0 };
  const midiUniforms = new Set();
  const samplers = new Set();
  let keyReads = 0;

  return {
    cost,
    midiUniforms,
    samplers,
    get keyReads() { return keyReads; },

    fbm(p) {
      cost.fbm += 1;
      return fbmFn(p, uniforms.uOctaves);
    },

    vnoise(p) {
      cost.vnoise += 1;
      return vnoiseFn(p);
    },

    loop(params, bodyFn) {
      cost.loops += 1;
      if (measure) {
        bodyFn({ i: int(0) });
        return null;
      }
      return Loop(params, bodyFn);
    },

    if(cond, thenFn) {
      if (measure) {
        thenFn();
        const chain = {
          ElseIf(_c, f) { f(); return chain; },
          Else(f) { f(); return chain; },
        };
        return chain;
      }
      return If(cond, thenFn);
    },

    break() {
      if (!measure) Break();
    },

    midi(name) {
      midiUniforms.add(name);
      return uniforms[name];
    },

    sampleKey(uv) {
      cost.textures += 1;
      keyReads += 1;
      samplers.add('uKeyTexture');
      midiUniforms.add('uKeyTexture');
      return texture(uniforms.uKeyTexture, uv);
    },

    finish(linearColor) {
      return finish(linearColor, uniforms);
    },
  };
}

// ---------------------------------------------------------------------------
// Scene builders (one per entry in SCENE_IDS)
// ---------------------------------------------------------------------------

/** A flat dark ground, the look the stage had before any backdrop. */
function buildOff(_ctx, u) {
  // The ground colour is already a display colour, measured off the lit
  // floor, so it only takes the fog and the dither.
  const fogDepth = negate(positionView.z);
  const fog = smoothstep(u.uFogNear, u.uFogFar, fogDepth);
  const c = mix(u.uOffColor, u.uFogColor, fog);
  const dither = hash12(screenCoordinate.xy).sub(0.5).div(255.0);
  return vec4(c.add(dither), 1.0);
}

/**
 * A golden-hour cloud deck seen from above, far below the piano. Two warped
 * noise fields make the cloud shapes. The light comes from a low sun: a sample
 * toward the sun tells a thin edge from a thick body, so the tops catch warm
 * light and the bodies keep a violet shade. The gaps show the ground far
 * below, hazed toward the sun.
 *
 * The deck drifts downwind at CLOUD_DRIFT scene units a second. Its warp
 * follows at a slightly different rate, so the shapes keep growing and
 * dissolving as they move, the way a real deck does, instead of scrolling as
 * one picture. The drift costs no extra noise samples: every field is sampled
 * at the moved position.
 */
function buildClouds(ctx, u) {
  const fogDepth = negate(positionView.z);
  // The cloud shapes are a few units across, so the overhead view holds a
  // dozen of them rather than one flat mass.
  const p = positionWorld.xz.mul(0.12);
  const t = u.uTime;
  const sun2 = normalize(u.uSunDir.xz);

  // The deck moves with the wind. The warp follows at a slightly different
  // rate, so the shapes evolve as they drift.
  const drift = u.uWind.mul(u.uDrift).mul(t);
  const pc = p.add(drift);
  const q = vec2(
    ctx.fbm(pc.add(drift.mul(0.08)).add(1.7)),
    ctx.fbm(pc.add(vec2(5.2, 1.3)).sub(drift.mul(0.06))),
  );
  const d = ctx.fbm(pc.add(q.mul(1.15))).toVar();
  // A fine layer breaks the smooth tops and shears faster downwind for parallax.
  d.addAssign(ctx.fbm(pc.mul(2.3).add(q).add(drift.mul(0.18))).sub(0.5).mul(0.16));
  const cover = smoothstep(0.38, 0.65, d);

  // How much cloud stands between a point and the sun. Fewer samples on a
  // phone, and on the lowest tier a single offset sample stands in. The
  // samples read the same moved field as the cover, so the light follows the
  // shapes as they drift.
  const toward = float(0.0).toVar();
  ctx.if(u.uMarch.greaterThan(0), () => {
    const acc = float(0.0).toVar();
    ctx.loop({ start: 1, end: 8, type: 'int', condition: '<=' }, ({ i }) => {
      ctx.if(i.greaterThan(u.uMarch), () => {
        ctx.break();
      });
      acc.addAssign(ctx.fbm(pc.add(sun2.mul(float(i)).mul(0.10)).add(q.mul(1.15))));
    });
    toward.assign(acc.div(float(u.uMarch)));
  }).Else(() => {
    toward.assign(ctx.fbm(pc.add(sun2.mul(0.28)).add(q.mul(1.15))));
  });

  // Combine sun occlusion with local crest height above its sunward neighbour.
  const lit = clamp(float(1.26).sub(toward.mul(1.9)).add(d.sub(toward).mul(1.4)), 0.0, 1.0);
  const crest = smoothstep(0.48, 0.80, d);

  const toPoint = normalize(positionWorld.xz.sub(cameraPosition.xz));
  const sunAlign = max(dot(toPoint, sun2).mul(0.5).add(0.5), 0.0);

  const sunLit = u.uSunColor.mul(crest.mul(0.68).add(1.42));
  const midTone = vec3(0.56, 0.33, 0.43);
  const shade = vec3(0.11, 0.09, 0.23);
  const cloud = mix(shade, midTone, smoothstep(0.0, 0.55, lit)).toVar();
  cloud.assign(mix(cloud, sunLit, smoothstep(0.35, 1.0, lit)));
  // Thin backlit edges glow bright toward the low sun.
  const edge = smoothstep(0.38, 0.48, d).mul(float(1.0).sub(smoothstep(0.48, 0.64, d)));
  const sunAlign2 = sunAlign.mul(sunAlign);
  cloud.addAssign(u.uSunColor.mul(edge).mul(sunAlign2.mul(0.85).add(0.35)));

  // The MIDI bus answers here, and only here: a warm rim on the sunlit
  // crests as the energy rises, weighted toward whichever end of the
  // keyboard sounds, and a soft underglow through the thin edges where
  // the key strip is lit. Both terms stay small, so the deck keeps its
  // place behind the piano.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const keyX = keyGlow(positionWorld.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  cloud.addAssign(u.uSunColor.mul(smoothstep(0.35, 1.0, lit)).mul(energy).mul(balance.mul(0.4).add(0.6)).mul(0.10));
  cloud.addAssign(vec3(1.0, 0.72, 0.45).mul(edge).mul(keyV).mul(energy).mul(0.12));

  const gap = mix(vec3(0.06, 0.06, 0.16), vec3(1.15, 0.50, 0.22), pow(sunAlign, 1.5).mul(0.88));
  const col = mix(gap, cloud, cover);
  // Distant valleys warm softly toward the setting sun.
  const out = mix(col, vec3(1.05, 0.56, 0.30), smoothstep(24.0, 140.0, fogDepth).mul(sunAlign2).mul(0.26));

  return ctx.finish(out);
}

/**
 * Blue-hour waves rolling onto a dark shore, seen from above. Two crossing
 * swells meet near the keys, reflecting the twilight sky at grazing angles and
 * catching a silver-rose glitter path toward the dusk horizon.
 */
function buildOcean(ctx, u) {
  const fogDepth = negate(positionView.z);
  const xz = positionWorld.xz;
  const t = u.uTime;

  // The water line kisses the bottom edge of the overhead view.
  const shoreZ = float(16.8).add(ctx.vnoise(vec2(xz.x.mul(0.06), 3.7)).mul(2.8)).add(sin(t.mul(0.45)).mul(0.55));
  const depth = shoreZ.sub(xz.y);

  // Two crossing swells carried by a slow coastal current.
  const wob = ctx.fbm(vec2(xz.x.mul(0.09), xz.y.mul(0.045).add(t.mul(0.035)))).mul(4.2);
  const d1 = vec2(0.16, 0.987);
  const d2 = vec2(-0.36, 0.933);
  const p1 = dot(xz, d1).mul(1.45).sub(t.mul(0.95)).add(wob);
  const p2 = dot(xz, d2).mul(0.92).sub(t.mul(0.62)).sub(wob.mul(0.45));
  const wave = sin(p1).mul(0.5).add(0.5).mul(0.64).add(sin(p2).mul(0.5).add(0.5).mul(0.36));
  // Multi-octave rotated chop removes grid alignment under the overhead view.
  const chop = ctx.fbm(ROT.mul(vec2(xz.x.mul(0.85).sub(t.mul(0.22)), xz.y.mul(0.95).sub(t.mul(0.48)))));

  // Analytical wave normal, softened past the overhead view distance.
  const slopeFade = float(1.0).sub(smoothstep(65.0, 220.0, fogDepth));
  const slope = d1.mul(cos(p1).mul(0.34)).add(d2.mul(cos(p2).mul(0.20))).mul(slopeFade);
  const N = normalize(vec3(
    slope.x.negate().add(chop.sub(0.5).mul(0.22).mul(slopeFade)),
    1.0,
    slope.y.negate().add(chop.sub(0.5).mul(0.16).mul(slopeFade)),
  ));
  const V = normalize(positionWorld.sub(cameraPosition));

  // Fresnel sky reflection matched to the blue-hour horizon haze.
  const fresnel = float(0.04).add(pow(clamp(float(1.0).sub(max(dot(N, V.negate()), 0.0)), 0.0, 1.0), 4.2).mul(0.96));
  const R = reflect(V, N);
  const horizonGlow = pow(float(1.0).sub(clamp(R.y, 0.0, 1.0)), 2.8);
  const duskAlign = max(dot(normalize(R.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  const skyRefl = mix(vec3(0.04, 0.10, 0.25), vec3(0.16, 0.26, 0.44), horizonGlow)
    .add(vec3(0.36, 0.20, 0.22).mul(horizonGlow).mul(duskAlign.mul(duskAlign)));

  const deep = vec3(0.012, 0.045, 0.12);
  const shallow = vec3(0.03, 0.20, 0.30);
  const waterBody = mix(shallow, deep, smoothstep(0.0, 12.0, depth))
    .mul(wave.mul(0.34).add(0.80))
    .add(vec3(0.025, 0.07, 0.10).mul(chop).mul(slopeFade));
  const water = mix(waterBody, skyRefl, fresnel.mul(0.86));

  // Foam: lacy crests break in shallow water and along the swash.
  const band = smoothstep(0.0, 3.2, depth).mul(float(1.0).sub(smoothstep(5.0, 11.0, depth)));
  const lace = pow(smoothstep(0.42, 0.76, chop), 1.5);
  const foamCrest = smoothstep(0.72, 0.95, wave).mul(band).mul(lace);
  const foamSwash = float(1.0).sub(smoothstep(0.0, 1.4, depth)).mul(smoothstep(0.45, 0.72, chop));
  const foam = max(foamCrest, foamSwash).mul(slopeFade.mul(0.55).add(0.45));

  // Dual-lobe twilight glitter path along the waves toward the horizon glow.
  const reflSun = reflect(u.uSunDir.negate(), N);
  const reflDot = max(dot(reflSun, V.negate()), 0.0);
  const glint = pow(reflDot, 140.0);
  const sheen = pow(reflDot, 18.0);
  const glintCol = mix(u.uSunColor, vec3(1.0, 0.78, 0.68), 0.35);

  const sand = vec3(0.20, 0.20, 0.24).mul(chop.mul(0.24).add(0.88));
  const wetSand = mix(vec3(0.08, 0.10, 0.15), skyRefl, fresnel.mul(0.45));
  const col = mix(wetSand, sand, smoothstep(-1.6, 0.0, depth.add(0.6))).toVar();
  col.assign(mix(col, water, smoothstep(0.0, 0.6, depth)));
  col.assign(mix(col, vec3(0.72, 0.80, 0.90), foam.mul(smoothstep(0.0, 0.3, depth))));
  col.addAssign(glintCol.mul(glint.mul(1.15).add(sheen.mul(0.22))).mul(smoothstep(0.4, 2.2, depth)));

  // The MIDI bus: the twilight glitter brightens with the energy, and a
  // streak of it lies under the sounding keys. The strip is sampled once
  // at the world x the streak answers to, so the cost is one texture read.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const keyX = keyGlow(xz.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  col.addAssign(glintCol.mul(glint).mul(energy).mul(0.12));
  col.addAssign(glintCol.mul(sheen).mul(keyV).mul(energy).mul(0.10));

  return ctx.finish(col);
}

/**
 * The Milky Way seen from above. A tilted band carries the galactic plane
 * with noise for the dust lanes, a warm core and cool edges. One star sits
 * in each cell of a grid, bounded inside its cell so halos never clip into
 * squares. The sky turns about the point under the piano.
 */
function buildStars(ctx, u) {
  // The slow turn of the sky.
  const a = u.uTime.mul(u.uSpin);
  const p = mat2(cos(a), negate(sin(a)), sin(a), cos(a)).mul(positionWorld.xz.mul(0.32));
  const cell = floor(p);
  const f = fract(p);
  const h = hash12(cell);

  const col = vec3(0.002, 0.004, 0.012).toVar();

  // The band and its dust.
  const dir = vec2(cos(float(0.6)), sin(float(0.6)));
  const b = dot(p, vec2(dir.y.negate(), dir.x));
  const band = exp(b.mul(b).negate().div(11.0));
  const dust = smoothstep(0.28, 0.64, ctx.fbm(p.mul(0.35).add(3.1)));
  const glow = mix(vec3(0.18, 0.30, 0.62), vec3(0.88, 0.66, 0.48), band);
  col.addAssign(glow.mul(band).mul(float(1.0).sub(dust.mul(0.86))).mul(0.32));
  col.addAssign(vec3(0.10, 0.06, 0.18).mul(ctx.fbm(p.mul(0.12).add(7.0))).mul(0.20));

  // The MIDI bus: a soft bloom lifts the nebula while the damper pedal is
  // down, and the energy and the key strip below steady the twinkle. Both
  // stay small, so the sky keeps its place behind the piano.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  const keyX = keyGlow(positionWorld.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  col.addAssign(glow.mul(band).mul(sustain).mul(0.10));

  // Stars are denser inside the band; jitter and halo stay inside the cell.
  const threshold = float(0.85).sub(band.mul(0.09));
  ctx.if(h.greaterThan(threshold), () => {
    const jitter = vec2(hash12(cell.add(7.1)), hash12(cell.add(3.7))).sub(0.5).mul(0.42);
    const h2 = hash12(cell.add(1.3));
    const r = float(0.03).add(pow(h2, 8.0).mul(0.085));
    const d = length(f.sub(0.5).sub(jitter));
    const fw = fwidth(d).add(1e-4);
    // Ascending smoothstep edges (1 - smoothstep(lo, hi, x)) match GLSL
    // smoothstep(hi, lo, x) identically while remaining well-defined in WGSL.
    const core = float(1.0).sub(smoothstep(r.sub(fw.mul(1.5)), r, d));
    const haloMask = float(1.0).sub(smoothstep(0.10, 0.28, d));
    const halo = exp(d.mul(d).negate().div(r.mul(r).mul(2.0))).mul(0.28).mul(haloMask);
    const bright = pow(h2, 3.0).mul(2.1).add(0.45).mul(band.mul(0.55).add(0.8));
    const twinkle = sin(u.uTime.mul(h2.mul(2.6).add(1.2)).add(h.mul(40.0))).mul(0.14).add(0.86);
    const tint = mix(vec3(0.68, 0.82, 1.0), vec3(1.0, 0.84, 0.62), hash12(cell.add(9.9)));
    const starLight = tint.mul(core.add(halo)).mul(bright).mul(twinkle);
    col.addAssign(starLight);
    // The bus adds a gentle boost where the keys sound.
    col.addAssign(starLight.mul(energy).mul(keyV).mul(0.12));
  });

  return ctx.finish(col);
}

/**
 * A sand sea in the late afternoon, seen from above. Long dunes run across
 * the wind with golden windward slopes, cool shaded slip faces, and gusts of
 * sand blowing off the backlit crests.
 */
function buildDunes(ctx, u) {
  const p = positionWorld.xz.mul(0.12);
  const t = u.uTime;
  // The wind that built the dunes and now carries the sand.
  const wind = normalize(u.uWind);
  const cross2 = vec2(wind.y.negate(), wind.x);
  const along = dot(p, wind);
  const across = dot(p, cross2);

  // The ridge lines wander, so no two dunes repeat. One dune every 1.7 units
  // of the shader's space, about 14 scene units.
  const wander = ctx.fbm(p.mul(0.55).add(3.3));
  const d = fract(along.div(1.7).add(wander.mul(0.9)));
  // The profile: a long windward rise to the crest at 0.72, then the slip face.
  const h = smoothstep(0.0, 0.72, d).mul(float(1.0).sub(smoothstep(0.72, 0.86, d)));
  const dOff = d.add(0.02);
  const h2 = smoothstep(0.0, 0.72, dOff).mul(float(1.0).sub(smoothstep(0.72, 0.86, dOff)));
  // The slope in scene units: a dune stands about 2.5 units above its trough.
  const slope = h2.sub(h).div(0.02).mul(2.5).div(1.7);
  const grad = wind.mul(slope).mul(0.12);
  const N = normalize(vec3(grad.x.negate(), 1.0, grad.y.negate()));

  // Ripples on the windward slopes: fine stripes across the wind, gone on the
  // slip face and where the footprint is wider than a ripple.
  const rp = across.mul(26.0).add(wander.mul(8.0));
  const ripple = sin(rp).mul(0.5).add(0.5)
    .mul(float(1.0).sub(smoothstep(1.2, 3.0, fwidth(rp))))
    .mul(float(1.0).sub(smoothstep(0.70, 0.76, d)));

  const ndl = max(dot(N, u.uSunDir), 0.0);
  const V = normalize(cameraPosition.sub(positionWorld));
  const H = normalize(u.uSunDir.add(V));
  const sheen = pow(max(dot(N, H), 0.0), 12.0).mul(0.14).mul(ndl);
  const sand = mix(vec3(0.92, 0.68, 0.39), vec3(1.06, 0.82, 0.52), smoothstep(0.35, 0.95, h));
  const shade = vec3(0.27, 0.24, 0.35);
  const col = mix(shade, sand, ndl.mul(0.76).add(0.24))
    .add(u.uSunColor.mul(sheen))
    .mul(float(1.0).sub(ripple.mul(0.11)))
    .toVar();

  // Sand blowing off the crests in slow gusts.
  const crest = smoothstep(0.50, 0.72, d).mul(float(1.0).sub(smoothstep(0.72, 0.82, d)));
  const gp = vec2(across.mul(9.0), along.mul(1.8).sub(t.mul(2.0)));
  const grain = ctx.vnoise(gp).mul(0.6).add(ctx.vnoise(gp.mul(2.1).add(5.0)).mul(0.4));
  const stream = ctx.vnoise(vec2(across.mul(2.4).add(1.5), along.mul(0.6).sub(t.mul(0.4))));
  const gust = sin(along.mul(0.32).sub(t.mul(0.55)).add(stream.mul(2.4))).mul(0.30).add(0.70);
  const blow = crest.mul(smoothstep(0.40, 0.78, grain.mul(0.6).add(stream.mul(0.4)))).mul(gust);
  col.addAssign(u.uSunColor.mul(crest).mul(0.14));
  col.assign(mix(col, vec3(1.05, 0.90, 0.68), blow.mul(0.58)));
  // A haze of dust drifts over the troughs.
  col.assign(mix(col, vec3(0.90, 0.76, 0.58), float(1.0).sub(h).mul(smoothstep(0.52, 0.94, stream)).mul(gust).mul(0.18)));

  // The MIDI bus: the crests catch a little more sun as the energy rises,
  // and the dust haze over the troughs lifts with the sustain pedal. Both
  // stay small, so the sand keeps its place behind the piano.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  col.addAssign(u.uSunColor.mul(crest).mul(energy).mul(0.12));
  col.addAssign(vec3(0.90, 0.76, 0.58).mul(float(1.0).sub(h)).mul(sustain).mul(0.10));

  return ctx.finish(col);
}

/**
 * An oil-paint flow-field seen from above. Painterly strokes follow a curl
 * noise field whose turbulence rises with uEnergy, while the palette shifts
 * from warm burnt sienna to cool Prussian indigo with uPitchBalance. Dark,
 * subdued mid-tones keep the keybed, hands and note bars clear.
 */
function buildImpasto(ctx, u) {
  const p = positionWorld.xz.mul(0.11);
  const t = u.uTime.mul(0.055);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);

  // Curl of a slowly drifting potential field; energy boosts stroke curl gain.
  const pt = p.add(vec2(t, t.mul(0.62)));
  const eps = 0.08;
  const n0 = ctx.fbm(pt);
  const nx = ctx.fbm(pt.add(vec2(eps, 0.0)));
  const ny = ctx.fbm(pt.add(vec2(0.0, eps)));
  const curl = vec2(ny.sub(n0), nx.sub(n0).negate()).div(eps);

  const curlGain = energy.mul(0.85).add(0.45);
  const flowP = p.add(curl.mul(curlGain).mul(0.52));
  const dir = normalize(curl.add(vec2(1e-4, 0.0)));
  const perp = vec2(dir.y.negate(), dir.x);

  // Anisotropic brush-stroke coordinates aligned with the local curl flow.
  const strokeUv = vec2(dot(flowP, dir).mul(0.72).sub(t.mul(1.1)), dot(flowP, perp).mul(3.6));
  const stroke = ctx.fbm(strokeUv.add(curl.mul(0.22)));
  const bristle = ctx.fbm(strokeUv.mul(vec2(1.4, 3.1)).add(4.1));

  // Thick oil impasto relief lit by the gallery key light.
  const grad = vec2(nx.sub(n0), ny.sub(n0)).div(eps);
  const N = normalize(vec3(
    grad.x.mul(-0.24).sub(bristle.sub(0.5).mul(0.42)),
    1.0,
    grad.y.mul(-0.24),
  ));
  const V = normalize(cameraPosition.sub(positionWorld));
  const H = normalize(u.uSunDir.add(V));
  const spec = pow(max(dot(N, H), 0.0), 20.0).mul(energy.mul(0.10).add(0.14));

  // Colour temperature shifts from warm ochre (bass) to cool indigo (treble).
  const cool = smoothstep(0.15, 0.85, balance);
  const darkBase = mix(vec3(0.032, 0.024, 0.022), vec3(0.020, 0.025, 0.042), cool);
  const midPigment = mix(vec3(0.145, 0.072, 0.038), vec3(0.045, 0.082, 0.145), cool);
  const highlightPigment = mix(vec3(0.24, 0.135, 0.068), vec3(0.085, 0.155, 0.235), cool);

  const load = smoothstep(0.25, 0.75, stroke);
  const ridge = smoothstep(0.42, 0.84, bristle);
  const col = mix(darkBase, midPigment, load).toVar();
  col.assign(mix(col, highlightPigment, ridge.mul(0.65)));
  col.addAssign(u.uSunColor.mul(spec).mul(ridge.mul(0.55).add(0.45)));

  // Subdue the area directly under the keybed and bars for readability.
  // Squaring with x * x avoids WGSL pow(negative, 2.0) NaN on negative world coords.
  const kx = positionWorld.x.div(32.0);
  const kz = positionWorld.z.add(5.0).div(14.0);
  const keyZone = exp(kx.mul(kx).negate().sub(kz.mul(kz)));
  col.mulAssign(float(1.0).sub(keyZone.mul(0.18)));

  return ctx.finish(col);
}

/**
 * A night sky of stylised swirling vortices, keeping the Milky Way darkness
 * of the stars scene so falling note bars stay readable. Vortices expand with
 * uSustain (damper pedal) and pulse softly where uKeyTexture reports a strike.
 */
function buildSwirl(ctx, u) {
  const p = positionWorld.xz.mul(0.075);
  const t = u.uTime;
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);

  const col = vec3(0.002, 0.004, 0.012).toVar();

  // Deep Milky Way dust band and nebula backdrop.
  const bd = dot(p, vec2(-0.55, 0.83));
  const band = exp(bd.mul(bd).negate().div(2.2));
  const dust = ctx.fbm(p.mul(1.1).add(vec2(t.mul(0.015), t.mul(-0.01))));
  const nebula = ctx.fbm(p.mul(0.45).add(vec2(4.2, 1.8)).sub(t.mul(0.01)));
  col.addAssign(
    mix(vec3(0.05, 0.09, 0.22), vec3(0.18, 0.13, 0.16), band)
      .mul(band)
      .mul(float(1.0).sub(dust.mul(0.65)))
      .mul(0.35),
  );
  col.addAssign(vec3(0.04, 0.03, 0.10).mul(nebula).mul(0.24));

  // Primary vortex lattice (bounded inside each cell so edges never clip).
  const c1 = floor(p);
  const f1 = fract(p).sub(0.5);
  const j1 = vec2(hash12(c1.add(1.3)), hash12(c1.add(7.9))).sub(0.5).mul(0.20);
  const d1 = f1.sub(j1);
  const r1 = length(d1);
  const maxR1 = sustain.mul(0.12).add(0.24).mul(hash12(c1.add(3.1)).mul(0.22).add(0.78));
  const dir1 = select(hash12(c1.add(5.7)).greaterThan(0.5), float(1.0), float(-1.0));
  const a1 = atan(d1.y, d1.x);
  const sp1 = sin(
    a1.mul(3.0)
      .add(dir1.mul(r1.mul(11.5).div(max(maxR1, 0.05)).sub(t.mul(0.9))))
      .add(hash12(c1.add(9.2)).mul(6.283)),
  );
  const mask1 = float(1.0).sub(smoothstep(0.02, maxR1, r1)).mul(smoothstep(0.01, 0.06, r1));
  const rib1 = smoothstep(-0.15, 0.78, sp1).mul(mask1).mul(dust.mul(0.45).add(0.55));

  // Secondary offset vortex lattice for overlapping eddies.
  const p2 = p.mul(0.58).add(vec2(0.37, 0.61));
  const c2 = floor(p2);
  const f2 = fract(p2).sub(0.5);
  const j2 = vec2(hash12(c2.add(11.1)), hash12(c2.add(4.3))).sub(0.5).mul(0.18);
  const d2 = f2.sub(j2);
  const r2 = length(d2);
  const maxR2 = sustain.mul(0.12).add(0.25).mul(hash12(c2.add(2.9)).mul(0.22).add(0.78));
  const dir2 = select(hash12(c2.add(8.4)).greaterThan(0.5), float(1.0), float(-1.0));
  const a2 = atan(d2.y, d2.x);
  const sp2 = sin(
    a2.mul(2.0)
      .add(dir2.mul(r2.mul(9.5).div(max(maxR2, 0.05)).sub(t.mul(0.65))))
      .add(hash12(c2.add(6.1)).mul(6.283)),
  );
  const mask2 = float(1.0).sub(smoothstep(0.02, maxR2, r2)).mul(smoothstep(0.01, 0.06, r2));
  const rib2 = smoothstep(-0.15, 0.78, sp2).mul(mask2).mul(nebula.mul(0.45).add(0.55));

  const swirlEnergy = clamp(rib1.add(rib2.mul(0.85)), 0.0, 1.0);
  const swirlCol = mix(vec3(0.07, 0.14, 0.34), vec3(0.16, 0.26, 0.50), swirlEnergy);
  col.addAssign(swirlCol.mul(swirlEnergy).mul(sustain.mul(0.24).add(0.38)));

  // Struck-key pulse from uKeyTexture, bounded near the keyboard band.
  const keyX = keyGlow(positionWorld.x);
  const inBoard = step(X_MIN, positionWorld.x).mul(step(positionWorld.x, X_MIN + BOARD_W));
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0).mul(inBoard);
  const kz = positionWorld.z.div(16.0);
  const keyBand = exp(kz.mul(kz).negate());
  col.addAssign(
    mix(vec3(0.24, 0.46, 0.88), vec3(0.75, 0.62, 0.42), band.mul(0.35))
      .mul(keyV)
      .mul(keyBand)
      .mul(swirlEnergy.mul(0.22).add(0.14)),
  );

  // Pinpoint starfield in the dark spaces between swirl ribbons.
  const sp = positionWorld.xz.mul(0.32);
  const sc = floor(sp);
  const sf = fract(sp);
  const sh = hash12(sc.add(19.7));
  ctx.if(sh.greaterThan(0.86), () => {
    const sj = vec2(hash12(sc.add(23.1)), hash12(sc.add(29.3))).sub(0.5).mul(0.42);
    const sd = length(sf.sub(0.5).sub(sj));
    const sr = float(0.025).add(pow(hash12(sc.add(31.7)), 6.0).mul(0.06));
    const star = float(1.0).sub(smoothstep(0.0, sr, sd)).mul(float(1.0).sub(swirlEnergy.mul(0.65)));
    col.addAssign(vec3(0.72, 0.84, 1.0).mul(star).mul(hash12(sc.add(37.9)).mul(0.45).add(0.45)));
  });

  return ctx.finish(col);
}

/**
 * A dark concert void with subtle volumetric light pillars standing over the
 * active keys from uKeyTexture and faint stage-floor reflections. Near-black
 * floor rising into a mid-grey horizon haze.
 */
function buildStage(ctx, u) {
  const xz = positionWorld.xz;
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  // Near-black brushed concert stage floor.
  const grain = ctx.fbm(vec2(xz.x.mul(0.35), xz.y.mul(0.08)));
  const air = ctx.fbm(vec2(xz.x.mul(0.14), xz.y.mul(0.14).sub(u.uTime.mul(0.05))));
  const col = vec3(0.007, 0.008, 0.012).mul(grain.mul(0.5).add(0.75)).toVar();
  // Subtle stage haze breath when the piano sounds.
  col.addAssign(vec3(0.010, 0.012, 0.018).mul(energy).mul(air));

  // Faint stage-floor reflection streaks aligned to each active key.
  const V = normalize(positionWorld.sub(cameraPosition));
  const fresnel = pow(clamp(float(1.0).sub(max(dot(vec3(0.0, 1.0, 0.0), V.negate()), 0.0)), 0.0, 1.0), 1.8);
  const kx = keyGlow(xz.x);
  const inBoard = step(X_MIN, xz.x).mul(step(xz.x, X_MIN + BOARD_W));
  const keyHere = clamp(ctx.sampleKey(vec2(kx, 0.5)).r, 0.0, 1.0).mul(inBoard);
  const beamCol = mix(vec3(0.95, 0.80, 0.62), vec3(0.66, 0.82, 1.0), kx);
  const reflFade = exp(abs(xz.y.add(2.0)).mul(-0.085));
  col.addAssign(beamCol.mul(keyHere).mul(reflFade).mul(grain.mul(0.55).add(0.45)).mul(fresnel.mul(0.075).add(0.045)));

  // Volumetric light pillars standing over active keys behind the keybed.
  const C = cameraPosition;
  const D = positionWorld.sub(C);
  const s0 = float(0.0).toVar();
  const s1 = float(1.0).toVar();
  ctx.if(abs(D.z).greaterThan(1e-4), () => {
    const za = float(-5.0).sub(C.z).div(D.z);
    const zb = float(0.5).sub(C.z).div(D.z);
    s0.assign(max(s0, min(za, zb)));
    s1.assign(min(s1, max(za, zb)));
  }).ElseIf(C.z.lessThan(-5.0).or(C.z.greaterThan(0.5)), () => {
    s0.assign(1.0);
    s1.assign(0.0);
  });
  ctx.if(D.y.lessThan(-1e-4), () => {
    s0.assign(max(s0, float(20.0).sub(C.y).div(D.y)));
  }).ElseIf(C.y.greaterThan(20.0), () => {
    s0.assign(1.0);
    s1.assign(0.0);
  });

  const pillar = vec3(0.0).toVar();
  ctx.if(s1.greaterThan(s0), () => {
    const ds = s1.sub(s0).div(6.0);
    const stepLen = length(D).mul(ds);
    ctx.loop(6, ({ i }) => {
      const s = s0.add(float(i).add(0.5).mul(ds));
      const P = C.add(D.mul(s));
      const px = keyGlow(P.x);
      const pIn = step(X_MIN, P.x).mul(step(P.x, X_MIN + BOARD_W));
      const pv = clamp(ctx.sampleKey(vec2(px, 0.5)).r, 0.0, 1.0).mul(pIn);
      const pz = P.z.add(2.0).mul(0.55);
      const zMask = exp(pz.mul(pz).negate());
      const yFade = smoothstep(-8.5, -3.0, P.y).mul(float(1.0).sub(smoothstep(4.0, 20.0, P.y)));
      const pCol = mix(vec3(0.95, 0.80, 0.62), vec3(0.66, 0.82, 1.0), px);
      pillar.addAssign(pCol.mul(pv).mul(zMask).mul(yFade).mul(stepLen));
    });
    col.addAssign(pillar.mul(air.mul(0.56).add(0.72)).mul(0.032));
  });

  return ctx.finish(col);
}

const BUILDERS = {
  off: buildOff,
  clouds: buildClouds,
  ocean: buildOcean,
  stars: buildStars,
  dunes: buildDunes,
  impasto: buildImpasto,
  swirl: buildSwirl,
  stage: buildStage,
};

function requireBuilder(id) {
  const builder = BUILDERS[id];
  if (!builder) throw new Error(`Unknown backdrop scene id: ${String(id)}`);
  return builder;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Build a MeshBasicNodeMaterial for one backdrop scene. The material is unlit,
 * does not take the stage's fog twice, and is not tone mapped a second time:
 * the node graph already applies its own ACES fit and sRGB transfer for the
 * offscreen target.
 */
export function createSceneMaterial(id, uniforms = createUniforms()) {
  const builder = requireBuilder(id);
  const material = new MeshBasicNodeMaterial({
    depthWrite: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  material.colorNode = Fn(() => {
    const ctx = createContext(uniforms, false);
    return builder(ctx, uniforms);
  })();
  return material;
}

/**
 * Build the far-plane composite quad material. The target is clear where the
 * plate is not drawn (above the horizon). The quad un-premultiplies each
 * target by dividing colour by max(alpha, 1e-4), blends previous and current
 * with uThemeMix, and mixes both alphas so the stage sky shows above the plate.
 */
export function createCompositeMaterial(uniforms = null, { current = null, previous = null } = {}) {
  const uCur = current && current.isTextureNode
    ? current
    : texture(current || fallbackRgbaTexture()).setName('uCur');
  const uPrev = previous && previous.isTextureNode
    ? previous
    : texture(previous || fallbackRgbaTexture()).setName('uPrev');
  const uThemeMix = uniforms && uniforms.uThemeMix && uniforms.uThemeMix.isNode
    ? uniforms.uThemeMix
    : uniform(1, 'float').setName('uThemeMix');
  const uExposure = uniforms && uniforms.uExposure && uniforms.uExposure.isNode
    ? uniforms.uExposure
    : uniform(1.06, 'float').setName('uExposure');

  // WebGPURenderer normalises RenderTargetTexture sampling to top-down UV
  // coordinates (v = 0 at top, v = 1 at bottom) on both WebGPU and WebGL2
  // backends, so flip Y relative to clip-space positionLocal.y (-1 bottom..+1 top).
  const vUv = varying(
    vec2(positionLocal.x.mul(0.5).add(0.5), float(0.5).sub(positionLocal.y.mul(0.5))),
    'vUv',
  );

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: false,
    toneMapped: false,
    lights: false,
  });
  material.vertexNode = vec4(positionLocal.xy, 1.0, 1.0);
  material.colorNode = Fn(() => {
    const prev = texture(uPrev, vUv);
    const cur = texture(uCur, vUv);
    const prevRgb = prev.rgb.div(max(prev.a, 1e-4));
    const curRgb = cur.rgb.div(max(cur.a, 1e-4));
    // Each plate shader already applied toneFit + toSRGB + display-space fog,
    // and cross-fades in display space. Under WebGPURenderer the main stage
    // pass runs ACESFilmicToneMapping + sRGB over the whole frameBufferTarget
    // (ignoring material.toneMapped = false), so pre-invert that transfer here
    // so the final canvas matches the plate target's display colour 1:1.
    const displayRgb = mix(prevRgb, curRgb, uThemeMix);
    const linearRgb = invToneFit(fromSRGB(displayRgb), uExposure);
    return vec4(linearRgb, mix(prev.a, cur.a, uThemeMix));
  })();
  material.userData.uniforms = { uCur, uPrev, uThemeMix };
  return material;
}

/**
 * Build a tone-map-neutral `scene.backgroundNode` for WebGPURenderer.
 *
 * WebGLBackground sets `toneMapped = false` for SRGBColorSpace 2D textures and
 * Color clears, whereas WebGPURenderer runs ACESFilmicToneMapping over the
 * entire frameBufferTarget (including `scene.background`). Pre-inverting the
 * ACES fit here restores exact 1:1 WebGL sky/background colours.
 *
 * For a Texture source, returns `{ node, textureNode }` so the caller can swap
 * `textureNode.value` in place without shader recompilation.
 */
export function createBackgroundNode(source, uniforms = null) {
  const uExposure = uniforms && uniforms.uExposure && uniforms.uExposure.isNode
    ? uniforms.uExposure
    : uniform(1.06, 'float').setName('uExposure');

  if (source && source.isTexture) {
    const textureNode = texture(source, screenUV.flipY());
    const node = vec4(invToneFit(textureNode.rgb, uExposure), 1.0);
    return { node, textureNode };
  }
  const colorUniform = uniform(source).setName('uBgColor');
  const node = vec4(invToneFit(colorUniform, uExposure), 1.0);
  return { node, colorUniform };
}

/**
 * Run an instrumented build of `id` and return the MIDI uniforms, sampler names
 * and texture reads the scene body actually builds, alongside its sample cost.
 */
export function sceneUsage(id, uniforms = createUniforms()) {
  const builder = requireBuilder(id);
  const ctx = createContext(uniforms, true);
  const prevStack = getCurrentStack();
  setCurrentStack(stack());
  try {
    builder(ctx, uniforms);
  } finally {
    setCurrentStack(prevStack);
  }
  return {
    cost: { ...ctx.cost },
    midiUniforms: [...ctx.midiUniforms],
    samplers: [...ctx.samplers],
    keyReads: ctx.keyReads,
  };
}

/**
 * Build-time sample cost for a scene: `{ fbm, vnoise, loops, textures }`,
 * measured by resetting and running the module's instrumented scene builder.
 */
export function sceneCost(id, uniforms = createUniforms()) {
  return sceneUsage(id, uniforms).cost;
}
