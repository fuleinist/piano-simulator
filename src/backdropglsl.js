// The backdrop shaders, as strings. This module imports nothing, so a test
// can read it in Node and a reviewer can read the shaders without the
// renderer around them. The numbers the shaders share with the policy (the
// wind, the drift, the spin) arrive as uniforms from src/backdrop.js.
//
// The plane shader runs into an offscreen target, where three applies no tone
// mapping and no colour space conversion, so the shader applies the stage's
// own ACES fit and sRGB transfer itself. The fog then blends in display
// space, exactly as three's own materials do, so the plane fades into the
// same colour the background shows at the horizon.
//
// The plate hangs PLATE_DROP times deeper than the old floor, so every scene
// is drawn on a plane far below the piano. The shaders keep their scale in
// scene units, so the same shapes read as farther away.

/** The plane in the scene. It passes the world position and the fog depth. */
export const PLANE_VERT = /* glsl */ `
varying vec3 vWorld;
varying float vFogDepth;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  vec4 mv = viewMatrix * world;
  vFogDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}
`;

/** Noise, the tone fit and the fog that every scene shares. */
export const COMMON = /* glsl */ `
uniform float uTime;
uniform int uOctaves;
uniform int uMarch;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
uniform float uExposure;
varying vec3 vWorld;
varying float vFogDepth;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

const mat2 ROT = mat2(0.8, 0.6, -0.6, 0.8);

// Fractal noise with the tier's octave count. A phone drops the top octave
// or two, which softens the detail and costs that much less per pixel.
float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 6; i++) {
    if (i >= uOctaves) break;
    v += a * vnoise(p);
    p = ROT * p * 2.03 + 1.7;
    a *= 0.5;
  }
  return v;
}

// The stage's tone fit: ACES as three applies it, with the renderer's exposure.
vec3 toneFit(vec3 color) {
  const mat3 IN = mat3(
    0.59719, 0.07600, 0.02840,
    0.35458, 0.90834, 0.13383,
    0.04823, 0.01566, 0.83777
  );
  const mat3 OUT = mat3(
     1.60475, -0.10208, -0.00327,
    -0.53108,  1.10813, -0.07276,
    -0.07367, -0.00605,  1.07602
  );
  color *= uExposure / 0.6;
  color = IN * color;
  vec3 a = color * (color + 0.0245786) - 0.000090537;
  vec3 b = color * (0.983729 * color + 0.4329510) + 0.238081;
  color = OUT * (a / b);
  return clamp(color, 0.0, 1.0);
}

vec3 toSRGB(vec3 c) {
  return mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, c * 12.92, vec3(lessThanEqual(c, vec3(0.0031308))));
}

// The output every scene goes through: tone, transfer, fog in display space,
// and a dither of one level so a dark gradient does not band.
vec4 finish(vec3 linearColor) {
  vec3 c = toSRGB(toneFit(linearColor));
  float fog = smoothstep(uFogNear, uFogFar, vFogDepth);
  c = mix(c, uFogColor, fog);
  c += (hash12(gl_FragCoord.xy + fract(uTime) * 17.0) - 0.5) / 255.0;
  return vec4(c, 1.0);
}
`;

/** A flat dark ground, the look the stage had before any backdrop. */
export const OFF_FRAG = /* glsl */ `
precision highp float;
${COMMON}
uniform vec3 uOffColor;
void main() {
  // The ground colour is already a display colour, measured off the lit
  // floor, so it only takes the fog and the dither.
  float fog = smoothstep(uFogNear, uFogFar, vFogDepth);
  vec3 c = mix(uOffColor, uFogColor, fog);
  c += (hash12(gl_FragCoord.xy) - 0.5) / 255.0;
  gl_FragColor = vec4(c, 1.0);
}
`;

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
export const CLOUDS_FRAG = /* glsl */ `
precision highp float;
${COMMON}
uniform vec2 uWind;
uniform float uDrift;
void main() {
  // The cloud shapes are a few units across, so the overhead view holds a
  // dozen of them rather than one flat mass.
  vec2 p = vWorld.xz * 0.12;
  float t = uTime;
  vec2 sun2 = normalize(uSunDir.xz);

  // The deck moves with the wind. The warp follows at a slightly different
  // rate, so the shapes evolve as they drift.
  vec2 pc = p + uWind * uDrift * t;
  vec2 q = vec2(fbm(pc + uWind * uDrift * t * 0.08 + 1.7), fbm(pc + vec2(5.2, 1.3) - uWind * uDrift * t * 0.06));
  float d = fbm(pc + 2.2 * q);
  // A fine layer breaks the smooth tops into billows.
  d += 0.18 * (fbm(pc * 2.6 + q) - 0.5);
  float cover = smoothstep(0.40, 0.66, d);

  // How much cloud stands between a point and the sun. Fewer samples on a
  // phone, and on the lowest tier a single offset sample stands in. The
  // samples read the same moved field as the cover, so the light follows the
  // shapes as they drift.
  float toward;
  if (uMarch > 0) {
    float acc = 0.0;
    for (int i = 1; i <= 8; i++) {
      if (i > uMarch) break;
      acc += fbm(pc + sun2 * float(i) * 0.09 + 2.2 * q);
    }
    toward = acc / float(uMarch);
  } else {
    toward = fbm(pc + sun2 * 0.3 + 2.2 * q);
  }
  float lit = clamp(1.25 - toward * 1.9, 0.0, 1.0);

  vec3 sunLit = uSunColor * 1.45;
  vec3 shade = vec3(0.30, 0.24, 0.42);
  vec3 cloud = mix(shade, sunLit, lit);
  // A thin edge toward the sun is bright all through: the silver lining.
  float edge = smoothstep(0.40, 0.48, d) * (1.0 - smoothstep(0.48, 0.62, d));
  cloud += sunLit * edge * 0.4;

  vec2 toPoint = normalize(vWorld.xz - cameraPosition.xz);
  float haze = 0.5 + 0.5 * dot(toPoint, sun2);
  vec3 gap = mix(vec3(0.12, 0.10, 0.22), vec3(0.95, 0.55, 0.32), haze * 0.8);

  gl_FragColor = finish(mix(gap, cloud, cover));
}
`;

/**
 * Waves rolling onto a beach, seen from above. The shore runs along the
 * bottom of the overhead view, so the deep water sits behind the piano where
 * the note bars glide. A swell rolls toward the shore, and its crests break
 * into foam where the water is shallow. A high sun leaves a glitter path.
 */
export const OCEAN_FRAG = /* glsl */ `
precision highp float;
${COMMON}
void main() {
  vec2 xz = vWorld.xz;
  float t = uTime;

  // The water line wanders along the shore, a few units in front of the
  // keys, so the sand takes the bottom of the overhead view.
  float shoreZ = 9.0 + 1.5 * fbm(vec2(xz.x * 0.08, 3.7));
  float depth = shoreZ - xz.y;

  // The swell: crests every few units, rolling toward the shore (+z).
  float wob = fbm(vec2(xz.x * 0.12, xz.y * 0.05 + t * 0.05)) * 6.0;
  float phase = xz.y * 1.85 - t * 1.6 + wob;
  float wave = sin(phase) * 0.5 + 0.5;
  float chop = vnoise(vec2(xz.x * 1.3, xz.y * 1.3 - t * 0.8));

  vec3 deep = vec3(0.02, 0.12, 0.30);
  vec3 shallow = vec3(0.05, 0.45, 0.55);
  vec3 sand = vec3(0.80, 0.70, 0.52);
  vec3 wetSand = vec3(0.55, 0.48, 0.38);
  vec3 water = mix(shallow, deep, smoothstep(0.0, 9.0, depth));
  // Crests catch the sky; troughs hold the deep colour.
  water *= 0.75 + 0.5 * wave;
  water += vec3(0.04, 0.10, 0.10) * chop;

  // Foam: a crest breaks where the water is shallow, and a lace of foam
  // follows the water's edge.
  float band = smoothstep(0.0, 2.5, depth) * (1.0 - smoothstep(3.5, 7.0, depth));
  float foam = smoothstep(0.66, 0.92, wave) * band * (0.5 + 0.5 * chop);
  foam = max(foam, (1.0 - smoothstep(0.0, 1.2, depth)) * smoothstep(0.3, 0.6, chop));

  // Glitter: the swell's slope tilts the normal, and a high sun reflects.
  vec3 V = normalize(vWorld - cameraPosition);
  vec3 N = normalize(vec3(-0.35 * cos(phase), 1.0, 0.12 * (chop - 0.5)));
  float spec = pow(max(dot(reflect(-uSunDir, N), -V), 0.0), 90.0);

  vec3 col = mix(wetSand, sand, smoothstep(-1.5, 0.0, depth + 0.6));
  col = mix(col, water, smoothstep(0.0, 0.6, depth));
  col = mix(col, vec3(0.95), foam * smoothstep(0.0, 0.3, depth));
  col += uSunColor * spec * 0.8 * smoothstep(0.5, 2.0, depth);

  gl_FragColor = finish(col);
}
`;

/**
 * The Milky Way seen from above. A tilted band carries the galactic plane
 * with noise for the dust lanes, a warm core and cool edges. One star sits
 * in each cell of a grid, present by a threshold, with a power-law brightness
 * and a colour temperature. The core fades with the pixel footprint, so a
 * star smaller than a pixel does not flicker.
 *
 * The sky turns about the point under the piano, one turn in STARS_PERIOD_S
 * seconds. The band and the star grid turn together, because both are read
 * from the turned position.
 */
export const STARS_FRAG = /* glsl */ `
precision highp float;
${COMMON}
uniform float uSpin;
void main() {
  // The slow turn of the sky.
  float a = uTime * uSpin;
  vec2 p = mat2(cos(a), -sin(a), sin(a), cos(a)) * (vWorld.xz * 0.32);
  vec2 cell = floor(p);
  vec2 f = fract(p);
  float h = hash12(cell);

  vec3 col = vec3(0.004, 0.006, 0.018);

  // The band and its dust.
  vec2 dir = vec2(cos(0.6), sin(0.6));
  float b = dot(p, vec2(-dir.y, dir.x));
  float band = exp(-b * b / 12.0);
  float dust = smoothstep(0.30, 0.62, fbm(p * 0.35 + 3.1));
  vec3 glow = mix(vec3(0.35, 0.42, 0.70), vec3(0.90, 0.72, 0.52), band);
  col += glow * band * (1.0 - 0.8 * dust) * 0.30;
  col += vec3(0.14, 0.07, 0.18) * fbm(p * 0.12 + 7.0) * 0.18;

  // Stars are denser inside the band.
  float threshold = 0.86 - 0.08 * band;
  if (h > threshold) {
    vec2 jitter = vec2(hash12(cell + 7.1), hash12(cell + 3.7)) - 0.5;
    float h2 = hash12(cell + 1.3);
    float r = 0.06 + 0.18 * pow(h2, 8.0);
    float d = length(f - 0.5 - jitter * 0.6);
    float fw = fwidth(d) + 1e-4;
    float core = smoothstep(r, r - fw * 1.5, d);
    float halo = exp(-d * d / (r * r * 6.0)) * 0.30;
    float bright = (0.5 + 2.0 * pow(h2, 3.0)) * (0.8 + 0.5 * band);
    float twinkle = 0.85 + 0.15 * sin(uTime * (1.5 + h2 * 3.0) + h * 40.0);
    vec3 tint = mix(vec3(0.70, 0.80, 1.0), vec3(1.0, 0.85, 0.65), hash12(cell + 9.9));
    col += tint * (core + halo) * bright * twinkle;
  }

  gl_FragColor = finish(col);
}
`;

/**
 * A sand sea in the late afternoon, seen from above. Long dunes run across
 * the wind. Each has a long windward slope and a short slip face, so the low
 * sun lights the slope and shades the face. Ripples lie on the slopes and
 * fade where the pixel footprint is wider than a ripple, so the far dunes do
 * not shimmer.
 *
 * Sand blows off the crests. A stream of grain runs along the wind, faster
 * than the crest it leaves, and a pale haze of dust follows the crest lines.
 * The scene costs one fbm and three value noises per pixel, so it is the
 * cheapest of the scenes with relief.
 */
export const DUNES_FRAG = /* glsl */ `
precision highp float;
${COMMON}
uniform vec2 uWind;
void main() {
  vec2 p = vWorld.xz * 0.12;
  float t = uTime;
  // The wind that built the dunes and now carries the sand.
  vec2 wind = normalize(uWind);
  vec2 cross2 = vec2(-wind.y, wind.x);
  float along = dot(p, wind);
  float across = dot(p, cross2);

  // The ridge lines wander, so no two dunes repeat. One dune every 1.7 units
  // of the shader's space, about 14 scene units.
  float wander = fbm(p * 0.55 + 3.3);
  float d = fract(along / 1.7 + wander * 0.9);
  // The profile: a long windward rise to the crest at 0.72, then the slip face.
  float h = smoothstep(0.0, 0.72, d) * (1.0 - smoothstep(0.72, 0.86, d));
  float h2 = smoothstep(0.0, 0.72, d + 0.02) * (1.0 - smoothstep(0.72, 0.86, d + 0.02));
  // The slope in scene units: a dune stands about 2.5 units above its trough.
  float slope = (h2 - h) / 0.02 * 2.5 / 1.7;
  vec2 grad = wind * slope * 0.12;
  vec3 N = normalize(vec3(-grad.x, 1.0, -grad.y));

  // Ripples on the windward slopes: fine stripes across the wind, gone on the
  // slip face and where the footprint is wider than a ripple.
  float rp = across * 26.0 + wander * 8.0;
  float ripple = (0.5 + 0.5 * sin(rp)) * (1.0 - smoothstep(1.2, 3.0, fwidth(rp)));
  ripple *= 1.0 - smoothstep(0.70, 0.76, d);

  float ndl = max(dot(N, uSunDir), 0.0);
  vec3 sand = vec3(0.86, 0.70, 0.46);
  vec3 shade = vec3(0.46, 0.34, 0.30);
  vec3 col = mix(shade, sand, 0.30 + 0.70 * ndl);
  col *= 1.0 - 0.10 * ripple;

  // Sand blowing off the crests. The grain is stretched along the wind and
  // runs downwind. The stream that carries it changes more slowly, and both
  // are strongest just behind a crest.
  float crest = smoothstep(0.50, 0.72, d) * (1.0 - smoothstep(0.72, 0.82, d));
  vec2 gp = vec2(across * 9.0, along * 1.8 - t * 2.0);
  float grain = vnoise(gp) * 0.6 + vnoise(gp * 2.1 + 5.0) * 0.4;
  float stream = vnoise(vec2(across * 2.4 + 1.5, along * 0.6 - t * 0.4));
  float blow = crest * smoothstep(0.42, 0.80, grain * 0.6 + stream * 0.4);
  col = mix(col, vec3(0.98, 0.90, 0.72), blow * 0.55);
  // A haze of dust drifts over the troughs.
  col = mix(col, vec3(0.92, 0.82, 0.66), (1.0 - h) * smoothstep(0.55, 0.95, stream) * 0.14);

  gl_FragColor = finish(col);
}
`;

/** A full-screen quad at the far plane. It shows the backdrop target, blended over the previous scene during a cross-fade, and lets the stage's sky show where the plate is not. */
export const QUAD_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 1.0, 1.0);
}
`;

// The target is clear where the plate is not drawn, which is above the
// horizon. The quad keeps that alpha, so the stage's sky gradient shows there
// and the ground fades into the fog colour at the horizon. A premultiplied
// context clears to no colour, so the target's edge pixels are the plate's
// colour times its coverage: the quad undoes that before it blends, or the
// plate's far edge would show as a dark line.
export const QUAD_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D uCur;
uniform sampler2D uPrev;
uniform float uFade;
varying vec2 vUv;
void main() {
  vec4 prev = texture2D(uPrev, vUv);
  vec4 cur = texture2D(uCur, vUv);
  vec3 prevRgb = prev.rgb / max(prev.a, 1e-4);
  vec3 curRgb = cur.rgb / max(cur.a, 1e-4);
  gl_FragColor = vec4(mix(prevRgb, curRgb, uFade), mix(prev.a, cur.a, uFade));
}
`;
