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
// The MIDI bus: how much of the keyboard sounds, where on the keyboard that
// sound sits, whether the damper pedal is down, and the 88-key strip itself
// as one data texture.
uniform float uEnergy;
uniform float uPitchBalance;
uniform float uSustain;
uniform sampler2D uKeyTexture;
varying vec3 vWorld;
varying float vFogDepth;

// The keyboard's span, from src/layout.js: 52 white keys of width one,
// centred on x = 0. GLSL cannot import the numbers, so they are written out.
const float BOARD_W = 52.0;
const float X_MIN = -26.0;

// How far along the sounding strip this world x sits: 0..1 across the
// keyboard, and 0 outside it. The bus fills the strip; the shaders read it.
float keyGlow(float worldX) {
  float t = clamp((worldX - X_MIN) / BOARD_W, 0.0, 1.0);
  if (worldX < X_MIN || worldX > X_MIN + BOARD_W) return 0.0;
  return t;
}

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
// and a dither of one level so a dark gradient does not band. Stretching the
// horizon haze past uFogFar keeps ground relief visible close to the skyline
// while still finishing before the far clip at maximum pull-back.
vec4 finish(vec3 linearColor) {
  vec3 c = toSRGB(toneFit(linearColor));
  float fogEnd = min(uFogFar * 2.4, 650.0);
  float f = smoothstep(uFogNear, fogEnd, vFogDepth);
  float fog = f * (2.0 - f);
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
  float d = fbm(pc + 1.15 * q);
  // A fine layer breaks the smooth tops and shears faster downwind for parallax.
  d += 0.16 * (fbm(pc * 2.3 + q + uWind * uDrift * t * 0.18) - 0.5);
  float cover = smoothstep(0.38, 0.65, d);

  // How much cloud stands between a point and the sun. Fewer samples on a
  // phone, and on the lowest tier a single offset sample stands in. The
  // samples read the same moved field as the cover, so the light follows the
  // shapes as they drift.
  float toward;
  if (uMarch > 0) {
    float acc = 0.0;
    for (int i = 1; i <= 8; i++) {
      if (i > uMarch) break;
      acc += fbm(pc + sun2 * float(i) * 0.10 + 1.15 * q);
    }
    toward = acc / float(uMarch);
  } else {
    toward = fbm(pc + sun2 * 0.28 + 1.15 * q);
  }
  // Combine sun occlusion with local crest height above its sunward neighbour.
  float lit = clamp(1.26 - toward * 1.9 + (d - toward) * 1.4, 0.0, 1.0);
  float crest = smoothstep(0.48, 0.80, d);

  vec2 toPoint = normalize(vWorld.xz - cameraPosition.xz);
  float sunAlign = 0.5 + 0.5 * dot(toPoint, sun2);

  vec3 sunLit = uSunColor * (1.42 + 0.68 * crest);
  vec3 midTone = vec3(0.56, 0.33, 0.43);
  vec3 shade = vec3(0.11, 0.09, 0.23);
  vec3 cloud = mix(shade, midTone, smoothstep(0.0, 0.55, lit));
  cloud = mix(cloud, sunLit, smoothstep(0.35, 1.0, lit));
  // Thin backlit edges glow bright toward the low sun.
  float edge = smoothstep(0.38, 0.48, d) * (1.0 - smoothstep(0.48, 0.64, d));
  cloud += uSunColor * edge * (0.35 + 0.85 * pow(sunAlign, 2.0));

  // The MIDI bus answers here, and only here: a warm rim on the sunlit
  // crests as the energy rises, weighted toward whichever end of the
  // keyboard sounds, and a soft underglow through the thin edges where
  // the key strip is lit. Both terms stay small, so the deck keeps its
  // place behind the piano.
  float energy = clamp(uEnergy, 0.0, 1.0);
  float balance = clamp(uPitchBalance, 0.0, 1.0);
  float keyX = keyGlow(vWorld.x);
  float keyV = clamp(texture2D(uKeyTexture, vec2(keyX, 0.5)).r, 0.0, 1.0);
  cloud += uSunColor * smoothstep(0.35, 1.0, lit) * energy * (0.6 + 0.4 * balance) * 0.10;
  cloud += vec3(1.0, 0.72, 0.45) * edge * keyV * energy * 0.12;

  vec3 gap = mix(vec3(0.06, 0.06, 0.16), vec3(1.15, 0.50, 0.22), pow(sunAlign, 1.5) * 0.88);
  vec3 col = mix(gap, cloud, cover);
  // Distant valleys warm softly toward the setting sun.
  col = mix(col, vec3(1.05, 0.56, 0.30), smoothstep(24.0, 140.0, vFogDepth) * pow(sunAlign, 2.0) * 0.26);

  gl_FragColor = finish(col);
}
`;

/**
 * Blue-hour waves rolling onto a dark shore, seen from above. Two crossing
 * swells meet near the keys, reflecting the twilight sky at grazing angles and
 * catching a silver-rose glitter path toward the dusk horizon.
 */
export const OCEAN_FRAG = /* glsl */ `
precision highp float;
${COMMON}
void main() {
  vec2 xz = vWorld.xz;
  float t = uTime;

  // The water line kisses the bottom edge of the overhead view.
  float shoreZ = 16.8 + 2.8 * vnoise(vec2(xz.x * 0.06, 3.7)) + 0.55 * sin(t * 0.45);
  float depth = shoreZ - xz.y;

  // Two crossing swells carried by a slow coastal current.
  float wob = fbm(vec2(xz.x * 0.09, xz.y * 0.045 + t * 0.035)) * 4.2;
  vec2 d1 = vec2(0.16, 0.987);
  vec2 d2 = vec2(-0.36, 0.933);
  float p1 = dot(xz, d1) * 1.45 - t * 0.95 + wob;
  float p2 = dot(xz, d2) * 0.92 - t * 0.62 - wob * 0.45;
  float wave = 0.64 * (sin(p1) * 0.5 + 0.5) + 0.36 * (sin(p2) * 0.5 + 0.5);
  // Multi-octave rotated chop removes grid alignment under the overhead view.
  float chop = fbm(ROT * vec2(xz.x * 0.85 - t * 0.22, xz.y * 0.95 - t * 0.48));

  // Analytical wave normal, softened past the overhead view distance.
  float slopeFade = 1.0 - smoothstep(65.0, 220.0, vFogDepth);
  vec2 slope = (0.34 * cos(p1) * d1 + 0.20 * cos(p2) * d2) * slopeFade;
  vec3 N = normalize(vec3(-slope.x + 0.22 * (chop - 0.5) * slopeFade, 1.0, -slope.y + 0.16 * (chop - 0.5) * slopeFade));
  vec3 V = normalize(vWorld - cameraPosition);

  // Fresnel sky reflection matched to the blue-hour horizon haze.
  float fresnel = 0.04 + 0.96 * pow(clamp(1.0 - max(dot(N, -V), 0.0), 0.0, 1.0), 4.2);
  vec3 R = reflect(V, N);
  float horizonGlow = pow(1.0 - clamp(R.y, 0.0, 1.0), 2.8);
  float duskAlign = max(dot(normalize(R.xz + 1e-5), normalize(uSunDir.xz)), 0.0);
  vec3 skyRefl = mix(vec3(0.04, 0.10, 0.25), vec3(0.16, 0.26, 0.44), horizonGlow);
  skyRefl += vec3(0.36, 0.20, 0.22) * horizonGlow * pow(duskAlign, 2.0);

  vec3 deep = vec3(0.012, 0.045, 0.12);
  vec3 shallow = vec3(0.03, 0.20, 0.30);
  vec3 waterBody = mix(shallow, deep, smoothstep(0.0, 12.0, depth));
  waterBody *= 0.80 + 0.34 * wave;
  waterBody += vec3(0.025, 0.07, 0.10) * chop * slopeFade;
  vec3 water = mix(waterBody, skyRefl, fresnel * 0.86);

  // Foam: lacy crests break in shallow water and along the swash.
  float band = smoothstep(0.0, 3.2, depth) * (1.0 - smoothstep(5.0, 11.0, depth));
  float lace = pow(smoothstep(0.42, 0.76, chop), 1.5);
  float foam = smoothstep(0.72, 0.95, wave) * band * lace;
  foam = max(foam, (1.0 - smoothstep(0.0, 1.4, depth)) * smoothstep(0.45, 0.72, chop));
  foam *= 0.45 + 0.55 * slopeFade;

  // Dual-lobe twilight glitter path along the waves toward the horizon glow.
  vec3 reflSun = reflect(-uSunDir, N);
  float glint = pow(max(dot(reflSun, -V), 0.0), 140.0);
  float sheen = pow(max(dot(reflSun, -V), 0.0), 18.0);
  vec3 glintCol = mix(uSunColor, vec3(1.0, 0.78, 0.68), 0.35);

  vec3 sand = vec3(0.20, 0.20, 0.24) * (0.88 + 0.24 * chop);
  vec3 wetSand = mix(vec3(0.08, 0.10, 0.15), skyRefl, fresnel * 0.45);
  vec3 col = mix(wetSand, sand, smoothstep(-1.6, 0.0, depth + 0.6));
  col = mix(col, water, smoothstep(0.0, 0.6, depth));
  col = mix(col, vec3(0.72, 0.80, 0.90), foam * smoothstep(0.0, 0.3, depth));
  col += glintCol * (glint * 1.15 + sheen * 0.22) * smoothstep(0.4, 2.2, depth);

  // The MIDI bus: the twilight glitter brightens with the energy, and a
  // streak of it lies under the sounding keys. The strip is sampled once
  // at the world x the streak answers to, so the cost is one texture read.
  float energy = clamp(uEnergy, 0.0, 1.0);
  float keyX = keyGlow(xz.x);
  float keyV = clamp(texture2D(uKeyTexture, vec2(keyX, 0.5)).r, 0.0, 1.0);
  col += glintCol * glint * energy * 0.12;
  col += glintCol * sheen * keyV * energy * 0.10;

  gl_FragColor = finish(col);
}
`;

/**
 * The Milky Way seen from above. A tilted band carries the galactic plane
 * with noise for the dust lanes, a warm core and cool edges. One star sits
 * in each cell of a grid, bounded inside its cell so halos never clip into
 * squares. The sky turns about the point under the piano.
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

  vec3 col = vec3(0.002, 0.004, 0.012);

  // The band and its dust.
  vec2 dir = vec2(cos(0.6), sin(0.6));
  float b = dot(p, vec2(-dir.y, dir.x));
  float band = exp(-b * b / 11.0);
  float dust = smoothstep(0.28, 0.64, fbm(p * 0.35 + 3.1));
  vec3 glow = mix(vec3(0.18, 0.30, 0.62), vec3(0.88, 0.66, 0.48), band);
  col += glow * band * (1.0 - 0.86 * dust) * 0.32;
  col += vec3(0.10, 0.06, 0.18) * fbm(p * 0.12 + 7.0) * 0.20;

  // The MIDI bus: a soft bloom lifts the nebula while the damper pedal is
  // down, and the energy and the key strip below steady the twinkle. Both
  // stay small, so the sky keeps its place behind the piano.
  float energy = clamp(uEnergy, 0.0, 1.0);
  float sustain = clamp(uSustain, 0.0, 1.0);
  float keyX = keyGlow(vWorld.x);
  float keyV = clamp(texture2D(uKeyTexture, vec2(keyX, 0.5)).r, 0.0, 1.0);
  col += glow * band * sustain * 0.10;

  // Stars are denser inside the band; jitter and halo stay inside the cell.
  float threshold = 0.85 - 0.09 * band;
  if (h > threshold) {
    vec2 jitter = (vec2(hash12(cell + 7.1), hash12(cell + 3.7)) - 0.5) * 0.42;
    float h2 = hash12(cell + 1.3);
    float r = 0.03 + 0.085 * pow(h2, 8.0);
    float d = length(f - 0.5 - jitter);
    float fw = fwidth(d) + 1e-4;
    float core = smoothstep(r, r - fw * 1.5, d);
    float haloMask = smoothstep(0.28, 0.10, d);
    float halo = exp(-d * d / (r * r * 2.0)) * 0.28 * haloMask;
    float bright = (0.45 + 2.1 * pow(h2, 3.0)) * (0.8 + 0.55 * band);
    float twinkle = 0.86 + 0.14 * sin(uTime * (1.2 + h2 * 2.6) + h * 40.0);
    vec3 tint = mix(vec3(0.68, 0.82, 1.0), vec3(1.0, 0.84, 0.62), hash12(cell + 9.9));
    col += tint * (core + halo) * bright * twinkle;
    // The bus adds a gentle boost where the keys sound.
    col += tint * (core + halo) * bright * twinkle * energy * keyV * 0.12;
  }

  gl_FragColor = finish(col);
}
`;

/**
 * A sand sea in the late afternoon, seen from above. Long dunes run across
 * the wind with golden windward slopes, cool shaded slip faces, and gusts of
 * sand blowing off the backlit crests.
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
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 H = normalize(uSunDir + V);
  float sheen = pow(max(dot(N, H), 0.0), 12.0) * 0.14 * ndl;
  vec3 sand = mix(vec3(0.92, 0.68, 0.39), vec3(1.06, 0.82, 0.52), smoothstep(0.35, 0.95, h));
  vec3 shade = vec3(0.27, 0.24, 0.35);
  vec3 col = mix(shade, sand, 0.24 + 0.76 * ndl) + uSunColor * sheen;
  col *= 1.0 - 0.11 * ripple;

  // Sand blowing off the crests in slow gusts.
  float crest = smoothstep(0.50, 0.72, d) * (1.0 - smoothstep(0.72, 0.82, d));
  vec2 gp = vec2(across * 9.0, along * 1.8 - t * 2.0);
  float grain = vnoise(gp) * 0.6 + vnoise(gp * 2.1 + 5.0) * 0.4;
  float stream = vnoise(vec2(across * 2.4 + 1.5, along * 0.6 - t * 0.4));
  float gust = 0.70 + 0.30 * sin(along * 0.32 - t * 0.55 + stream * 2.4);
  float blow = crest * smoothstep(0.40, 0.78, grain * 0.6 + stream * 0.4) * gust;
  col += uSunColor * crest * 0.14;
  col = mix(col, vec3(1.05, 0.90, 0.68), blow * 0.58);
  // A haze of dust drifts over the troughs.
  col = mix(col, vec3(0.90, 0.76, 0.58), (1.0 - h) * smoothstep(0.52, 0.94, stream) * gust * 0.18);

  // The MIDI bus: the crests catch a little more sun as the energy rises,
  // and the dust haze over the troughs lifts with the sustain pedal. Both
  // stay small, so the sand keeps its place behind the piano.
  float energy = clamp(uEnergy, 0.0, 1.0);
  float sustain = clamp(uSustain, 0.0, 1.0);
  col += uSunColor * crest * energy * 0.12;
  col += vec3(0.90, 0.76, 0.58) * (1.0 - h) * sustain * 0.10;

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
