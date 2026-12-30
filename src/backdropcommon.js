import {
  Color, DataTexture, LinearFilter, LinearSRGBColorSpace, MeshBasicNodeMaterial,
  RedFormat, RGBAFormat, UnsignedByteType, Vector2, Vector3,
} from 'three/webgpu';
import {
  Break, Fn, If, Loop, abs, clamp, dot, exp, float, floor, fract, getCurrentStack, int,
  lessThanEqual, mat2, mat3, max, min, mix, negate, positionLocal, positionView,
  pow, screenCoordinate, screenUV, select, setCurrentStack, smoothstep, sqrt,
  stack, texture, uniform, varying, vec2, vec3, vec4,
} from 'three/tsl';

// Shared TSL building blocks, uniforms, composite quad, background node,
// build-time instrumentation, atmosphere/scattering helpers and world registry
// factory for backdrop worlds. Touches no browser globals (no window, document,
// navigator or matchMedia), so node --test imports it cleanly.

// The keyboard's span, from src/layout.js: 52 white keys of width one,
// centred on x = 0.
export const BOARD_W = 52.0;
export const X_MIN = -26.0;

// The stage ground colour when no backdrop is active (0x232327 in display sRGB).
export const OFF_GROUND = 0x232327;

// Policy defaults matching src/backdroppolicy.js (WIND, cloudDrift, starsSpinRate).
const DEFAULT_WIND = [0.923, 0.385];
const DEFAULT_DRIFT = 0.12;
const DEFAULT_SPIN = (2 * Math.PI) / 360;

// Octave rotation matrix matching GLSL `mat2(0.8, 0.6, -0.6, 0.8)` (column-major:
// col0 = (0.8, 0.6), col1 = (-0.6, 0.8), so ROT * vec2(1, 0) = vec2(0.8, 0.6)).
// Three.js Matrix2 accepts row-major arguments and stores column-major elements,
// which WGSL/GLSL emit in column-major order.
export const ROT = mat2(0.8, -0.6, 0.6, 0.8);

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
export function fallbackKeyTexture() {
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
export const keyGlow = Fn(([worldX]) => {
  const t = clamp(worldX.sub(X_MIN).div(BOARD_W), 0.0, 1.0);
  const outside = worldX.lessThan(X_MIN).or(worldX.greaterThan(X_MIN + BOARD_W));
  return select(outside, float(0.0), t);
}).setLayout({
  name: 'keyGlow',
  type: 'float',
  inputs: [{ name: 'worldX', type: 'float' }],
});

export const hash12 = Fn(([p]) => {
  const p3 = fract(vec3(p.x, p.y, p.x).mul(0.1031)).toVar();
  p3.addAssign(dot(p3, p3.yzx.add(33.33)));
  return fract(p3.x.add(p3.y).mul(p3.z));
}).setLayout({
  name: 'hash12',
  type: 'float',
  inputs: [{ name: 'p', type: 'vec2' }],
});

export const vnoiseFn = Fn(([p]) => {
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
export const fbmFn = Fn(([pIn, octaves]) => {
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

// ---------------------------------------------------------------------------
// Shared Atmospheric Scattering & Aerial Perspective Helpers
// (inspired by Threejs-Awesome-Graphics-Agent-Skills:
//  threejs-atmosphere-aerial-perspective & threejs-volumetric-clouds)
// ---------------------------------------------------------------------------

/**
 * Henyey-Greenstein phase function normalised so isotropic scattering (g = 0)
 * evaluates to 1.0. Positive `g` (e.g. 0.65) concentrates forward silver-lining
 * scattering toward the sun; negative `g` models soft back-scatter.
 */
export const hgPhase = Fn(([cosTheta, g]) => {
  const g2 = g.mul(g);
  const denom = max(float(1.0).add(g2).sub(g.mul(2.0).mul(cosTheta)), 1e-3);
  return float(1.0).sub(g2).div(pow(denom, 1.5));
}).setLayout({
  name: 'hgPhase',
  type: 'float',
  inputs: [
    { name: 'cosTheta', type: 'float' },
    { name: 'g', type: 'float' },
  ],
});

/**
 * Physically motivated Rayleigh optical-depth sky ramp + Henyey-Greenstein Mie
 * sun-aureole scattering in scene-linear space (zero external LUT downloads).
 */
export function atmosphereScattering(dir, sunDir, botLin, midLin, topLin, glowLin, mieG = 0.68) {
  const elev = clamp(dir.y, 0.0, 1.0);
  // Optical depth air-mass proxy: denser near the horizon, thinning smoothly to zenith.
  const rayleighT = float(1.0).sub(exp(elev.negate().mul(4.8)));
  const zenithT = float(1.0).sub(exp(elev.negate().mul(1.85)));
  const lo = mix(botLin, midLin, smoothstep(0.0, 0.72, rayleighT));
  const sky = mix(lo, topLin, smoothstep(0.14, 0.94, zenithT));

  const cosTheta = clamp(dot(dir, sunDir), -1.0, 1.0);
  const mie = clamp(hgPhase(cosTheta, float(mieG)).mul(0.095), 0.0, 1.45);
  const sunAureole = pow(max(cosTheta, 0.0), 24.0).mul(0.38);
  const horizonGate = smoothstep(-0.08, 0.16, dir.y);
  return sky.add(glowLin.mul(mie.add(sunAureole)).mul(horizonGate));
}

/**
 * Depth- and elevation-coupled Rayleigh/Mie aerial perspective haze in linear
 * space: blends distant terrain/water/clouds into `fogLin` with warm forward
 * sun in-scattering so horizon transitions read with physical atmospheric depth.
 */
export function aerialPerspective(
  linearCol,
  fogLin,
  viewDist,
  rayY,
  nearDist,
  farDist,
  sunAlign,
  inscatterCol,
  maxHaze = 0.86,
) {
  const distT = smoothstep(nearDist, farDist, viewDist);
  const grazing = pow(float(1.0).sub(clamp(abs(rayY), 0.0, 1.0)), 5.0).mul(0.52);
  const optical = clamp(distT.add(grazing), 0.0, 1.0);
  const scatter = fogLin.add(inscatterCol.mul(sunAlign.mul(sunAlign)).mul(distT).mul(0.26));
  return mix(linearCol, scatter, optical.mul(maxHaze));
}

// The stage's tone fit: ACES as three applies it, with the renderer's exposure.
export const toneFit = Fn(([colorIn, exposure]) => {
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

export const toSRGB = Fn(([c]) => {
  const hi = pow(c, vec3(1.0 / 2.4)).mul(1.055).sub(0.055);
  const lo = c.mul(12.92);
  return select(lessThanEqual(c, vec3(0.0031308)), lo, hi);
}).setLayout({
  name: 'toSRGB',
  type: 'vec3',
  inputs: [{ name: 'c', type: 'vec3' }],
});

export const fromSRGB = Fn(([cIn]) => {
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
export const invToneFit = Fn(([lin, exposure]) => {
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
export function finish(linearColor, uniforms) {
  const fogDepth = negate(positionView.z);
  const cBase = toSRGB(toneFit(linearColor, uniforms.uExposure));
  const fogEnd = min(uniforms.uFogFar.mul(2.4), 650.0);
  const f = smoothstep(uniforms.uFogNear, fogEnd, fogDepth);
  const fog = f.mul(float(2.0).sub(f));
  const cFog = mix(cBase, uniforms.uFogColor, fog);
  const dither = hash12(screenCoordinate.xy.add(fract(uniforms.uTime).mul(17.0))).sub(0.5).div(255.0);
  return vec4(cFog.add(dither), 1.0);
}

// Build-time instrumentation context & plate material builder

export function createContext(uniforms, measure) {
  const cost = { fbm: 0, vnoise: 0, loops: 0, textures: 0 };
  const midiUniforms = new Set();
  const samplers = new Set();
  let keyReads = 0;

  return {
    cost,
    midiUniforms,
    samplers,
    get keyReads() { return keyReads; },
    fbm(p) { cost.fbm += 1; return fbmFn(p, uniforms.uOctaves); },
    vnoise(p) { cost.vnoise += 1; return vnoiseFn(p); },
    loop(params, bodyFn) {
      cost.loops += 1;
      if (measure) { bodyFn({ i: int(0) }); return null; }
      return Loop(params, bodyFn);
    },
    if(cond, thenFn) {
      if (measure) {
        thenFn();
        const chain = { ElseIf(_c, f) { f(); return chain; }, Else(f) { f(); return chain; } };
        return chain;
      }
      return If(cond, thenFn);
    },
    break() { if (!measure) Break(); },
    midi(name) { midiUniforms.add(name); return uniforms[name]; },
    sampleKey(uv) {
      cost.textures += 1;
      keyReads += 1;
      samplers.add('uKeyTexture');
      midiUniforms.add('uKeyTexture');
      return texture(uniforms.uKeyTexture, uv);
    },
    finish(linearColor) { return finish(linearColor, uniforms); },
  };
}

export function createPlateMaterial(builder, uniforms = createUniforms()) {
  const material = new MeshBasicNodeMaterial({ depthWrite: true, fog: false, toneMapped: false, lights: false });
  material.colorNode = Fn(() => builder(createContext(uniforms, false), uniforms))();
  return material;
}

export function measureBuilder(builder, uniforms = createUniforms()) {
  const ctx = createContext(uniforms, true);
  const prevStack = getCurrentStack();
  setCurrentStack(stack());
  try { builder(ctx, uniforms); } finally { setCurrentStack(prevStack); }
  return { cost: { ...ctx.cost }, midiUniforms: [...ctx.midiUniforms], samplers: [...ctx.samplers], keyReads: ctx.keyReads };
}

// ---------------------------------------------------------------------------
// Composite quad & background node
// ---------------------------------------------------------------------------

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
  const uTemporalMix = uniform(0, 'float').setName('uTemporalMix');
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
    const effectiveMix = uThemeMix.sub(uTemporalMix.mul(smoothstep(0.99, 1.0, uThemeMix)));
    const displayRgb = mix(prevRgb, curRgb, effectiveMix);
    const linearRgb = invToneFit(fromSRGB(displayRgb), uExposure);
    return vec4(linearRgb, mix(prev.a, cur.a, uThemeMix));
  })();
  material.userData.uniforms = { uCur, uPrev, uThemeMix, uTemporalMix };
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

/** Build an immutable id -> WorldClass registry from a plain map or ordered entries. */
export function createWorldRegistry(entries) {
  const map = new Map(Array.isArray(entries) ? entries : Object.entries(entries));
  const ids = Object.freeze([...map.keys()]);
  return Object.freeze({
    ids,
    has(id) { return map.has(id); },
    get(id) {
      const WorldClass = map.get(id);
      if (!WorldClass) throw new Error(`Unknown backdrop world id: ${String(id)}`);
      return WorldClass;
    },
    create(id, options = {}) {
      const WorldClass = this.get(id);
      return new WorldClass({ ...options, id });
    },
  });
}
