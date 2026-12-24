import * as THREE from 'three';
import { skyShare, SKY_HORIZON } from './backdroppolicy.js';

// Procedural sky backdrop textures and PMREM environment maps.
// Extracted verbatim from src/backdrop.js so the orchestrator stays free of
// sky texture synthesis maths.

/** An sRGB hex as the 0..1 floats the shaders blend in display space. */
export function displayRGB(hex) {
  return [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
}

function clamp01(x) {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function smoothstep(a, b, x) {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}

function hash2(x, y) {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function vnoise2(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);
  return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uy;
}

/** Sample the sky gradient and horizon glow in display sRGB at screen UV (u, v). */
function skySample(u, v, bg) {
  const top = displayRGB(bg.top);
  const bottom = displayRGB(bg.bottom);
  const mid = bg.mid !== undefined
    ? displayRGB(bg.mid)
    : [(top[0] + bottom[0]) * 0.5, (top[1] + bottom[1]) * 0.5, (top[2] + bottom[2]) * 0.5];
  const t = skyShare(v);
  if (t <= 0) return [bottom[0], bottom[1], bottom[2]];

  // Hermite ramps keep slope zero at SKY_HORIZON, avoiding a horizon Mach band.
  const s1 = smoothstep(0, 0.72, t);
  const s2 = smoothstep(0.22, 1, t);
  const col = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const lo = bottom[c] + (mid[c] - bottom[c]) * s1;
    col[c] = lo + (top[c] - lo) * s2;
  }

  const g = bg.glow;
  if (g) {
    const hFade = smoothstep(0, 0.24, t);
    const dx = (u - g.x) / g.rx;
    const dy = (v - g.y) / g.ry;
    let w = Math.exp(-(dx * dx + dy * dy)) * g.strength * hFade;
    if (g.disc > 0) {
      const dist = Math.hypot((u - g.x) * (16 / 9), v - g.y);
      const corona = Math.exp(-(dist * dist) / (g.disc * g.disc * 5.0)) * 0.65;
      const core = smoothstep(g.disc * 1.4, g.disc * 0.4, dist) * 0.95;
      w += (corona + core) * hFade;
    }
    const gc = displayRGB(g.color);
    for (let c = 0; c < 3; c++) {
      // Exponential shoulder avoids hard clipping around the sun or moon core.
      col[c] = 1 - (1 - col[c]) * Math.exp(-w * gc[c] * 1.8);
    }
  }
  return col;
}

/** A 2D sky texture: atmospheric vertical ramp, directional glow and dither. */
export function gradientTexture(bg) {
  const w = 512, h = 256;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const v = y / (h - 1);
    const ditherScale = v > SKY_HORIZON ? 1 : 0;
    for (let x = 0; x < w; x++) {
      const col = skySample(x / (w - 1), v, bg);
      const dither = ditherScale * (hash2(x, y) - 0.5) / 255;
      const i = (y * w + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round(255 * (col[0] + dither))));
      data[i + 1] = Math.min(255, Math.max(0, Math.round(255 * (col[1] + dither))));
      data[i + 2] = Math.min(255, Math.max(0, Math.round(255 * (col[2] + dither))));
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** A night sky texture: moon glow, diagonal Milky Way dust band and pinpoint stars. */
export function starMapTexture(bg) {
  const w = 1024, h = 512;
  const data = new Uint8Array(w * h * 4);
  const floatBuf = new Float32Array(w * h * 3);

  for (let y = 0; y < h; y++) {
    const v = y / (h - 1);
    const t = skyShare(v);
    const hFade = smoothstep(0, 0.05, t);
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1);
      const col = skySample(u, v, bg);
      if (t > 0) {
        // Diagonal Milky Way sweeping from lower-center-right above the horizon.
        const axis = (u - 0.54) * 1.78 - (v - SKY_HORIZON) * 1.15;
        const band = Math.exp(-(axis * axis) / 0.11);
        const coreBand = Math.exp(-(axis * axis) / 0.028);
        const dust = smoothstep(
          0.32,
          0.68,
          0.65 * vnoise2(u * 14 + 2.1, v * 10 + 1.3) + 0.35 * vnoise2(u * 29 + 5.7, v * 21 + 3.4),
        );
        const rift = Math.exp(-(axis * axis) / 0.018) * dust;
        const neb = vnoise2(u * 5.5 + 8.0, v * 4.5 + 3.0);
        const mwFade = hFade * (1 - 0.72 * rift);
        // Sapphire outer halo warming to dusty rose-gold in the galactic core.
        const rMw = (0.14 * band + 0.44 * coreBand + 0.06 * neb * band) * mwFade;
        const gMw = (0.22 * band + 0.34 * coreBand + 0.04 * neb * band) * mwFade;
        const bMw = (0.48 * band + 0.30 * coreBand + 0.10 * neb * band) * mwFade;
        col[0] += rMw * 0.42;
        col[1] += gMw * 0.42;
        col[2] += bMw * 0.42;
      }
      const p = (y * w + x) * 3;
      floatBuf[p] = col[0];
      floatBuf[p + 1] = col[1];
      floatBuf[p + 2] = col[2];
    }
  }

  let seed = 17;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const g = bg.glow;
  const starCount = 2200;
  for (let s = 0; s < starCount; s++) {
    const u = rand();
    const v = SKY_HORIZON + rand() * (1 - SKY_HORIZON);
    const t = skyShare(v);
    const hFade = smoothstep(0, 0.05, t);
    if (hFade <= 0) continue;

    // Keep the face of the moon clear of foreground stars.
    if (g && g.disc > 0) {
      const distMoon = Math.hypot((u - g.x) * (16 / 9), v - g.y);
      if (distMoon < g.disc * 1.7) continue;
    }

    const axis = (u - 0.54) * 1.78 - (v - SKY_HORIZON) * 1.15;
    const band = Math.exp(-(axis * axis) / 0.11);
    // Concentrate faint stars inside the Milky Way band.
    if (rand() > 0.35 + 0.65 * band) continue;

    const px = u * (w - 1);
    const py = v * (h - 1);
    const ix = Math.round(px);
    const iy = Math.round(py);
    const mag = Math.pow(rand(), 5.5);
    const bright = (0.22 + 0.95 * mag) * hFade * (0.75 + 0.45 * band);
    const sigma = 0.52 + 0.48 * mag;
    const inv2s2 = 1 / (2 * sigma * sigma);
    const temp = rand();
    const sr = temp < 0.4 ? 0.78 + 0.22 * temp : 1.0;
    const sg = temp < 0.4 ? 0.86 + 0.14 * temp : 0.96 - 0.16 * (temp - 0.4);
    const sb = temp < 0.4 ? 1.0 : 0.98 - 0.34 * (temp - 0.4);

    for (let dy = -2; dy <= 2; dy++) {
      const yy = iy + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -2; dx <= 2; dx++) {
        const xx = ix + dx;
        if (xx < 0 || xx >= w) continue;
        const ddx = xx - px, ddy = yy - py;
        const k = Math.exp(-(ddx * ddx + ddy * ddy) * inv2s2) * bright;
        const p = (yy * w + xx) * 3;
        floatBuf[p] += sr * k;
        floatBuf[p + 1] += sg * k;
        floatBuf[p + 2] += sb * k;
      }
    }
  }

  for (let y = 0; y < h; y++) {
    const v = y / (h - 1);
    const ditherScale = v > SKY_HORIZON ? 1 : 0;
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 3;
      const dither = ditherScale * (hash2(x, y) - 0.5) / 255;
      const i = (y * w + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round(255 * (floatBuf[p] + dither))));
      data[i + 1] = Math.min(255, Math.max(0, Math.round(255 * (floatBuf[p + 1] + dither))));
      data[i + 2] = Math.min(255, Math.max(0, Math.round(255 * (floatBuf[p + 2] + dither))));
      data[i + 3] = 255;
    }
  }

  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** A sky-over-ground environment map aligned with the scene's sun, so clearcoat reflections carry the sky and sun glow. */
export function environmentMap(pmrem, b) {
  const w = 16, h = 32;
  const data = new Uint8Array(w * h * 4);
  const top = displayRGB(b.background.top);
  const bottom = displayRGB(b.background.bottom);
  const ground = displayRGB(b.hemi.ground);
  const keyCol = displayRGB(b.key.color);
  const sun = b.sun || b.key.pos;
  const sunLen = Math.hypot(sun[0], sun[1], sun[2]) || 1;
  const sx = sun[0] / sunLen, sy = sun[1] / sunLen, sz = sun[2] / sunLen;

  for (let y = 0; y < h; y++) {
    const v = y / (h - 1);
    const elev = (v - 0.5) * Math.PI;
    const cosE = Math.cos(elev), sinE = Math.sin(elev);
    for (let x = 0; x < w; x++) {
      const phi = (x / w - 0.5) * 2 * Math.PI;
      const dx = cosE * Math.cos(phi);
      const dy = sinE;
      const dz = cosE * Math.sin(phi);
      const align = Math.max(0, dx * sx + dy * sy + dz * sz);
      const sunGlow = Math.pow(align, 6) * 0.45;
      const j = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        const base = v < 0.5
          ? ground[c] + (bottom[c] - ground[c]) * smoothstep(0, 0.5, v)
          : bottom[c] + (top[c] - bottom[c]) * smoothstep(0.5, 1, v);
        const lit = Math.min(1, base + keyCol[c] * sunGlow);
        data[j + c] = Math.round(255 * lit);
      }
      data[j + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.needsUpdate = true;
  const env = pmrem.fromEquirectangular(tex).texture;
  tex.dispose();
  return env;
}

/** Build sky background textures and PMREM environments for every non-off backdrop. */
export function buildSkyAssets(pmrem, backdrops) {
  const backgrounds = {};
  const environments = {};
  let firstSky = null;
  for (const [name, b] of Object.entries(backdrops)) {
    if (name === 'off') continue;
    backgrounds[name] = b.background.stars
      ? starMapTexture(b.background)
      : gradientTexture(b.background);
    if (!firstSky) firstSky = backgrounds[name];
    environments[name] = environmentMap(pmrem, b);
  }
  return { backgrounds, environments, firstSky };
}

/** Recolour the stage lights, fog, sky background and PMREM environment for a backdrop. */
export function applyStageAtmosphere({ scene, lights, backgrounds, environments, offBg, skyBg, homeEnvironment, id, spec }) {
  if (lights) {
    const { hemi, key, rim, warm, treble } = lights;
    key.color.setHex(spec.key.color);
    key.intensity = spec.key.intensity;
    key.position.set(...spec.key.pos);
    hemi.color.setHex(spec.hemi.sky);
    hemi.groundColor.setHex(spec.hemi.ground);
    hemi.intensity = spec.hemi.intensity;
    rim.color.setHex(spec.rim.color);
    rim.intensity = spec.rim.intensity;
    if (spec.rim.pos) rim.position.set(...spec.rim.pos);
    warm.color.setHex(spec.warm.color);
    warm.intensity = spec.warm.intensity;
    if (treble && spec.treble) {
      treble.color.setHex(spec.treble.color);
      treble.intensity = spec.treble.intensity;
      if (spec.treble.pos) treble.position.set(...spec.treble.pos);
    }
  }
  if (!scene) return;
  scene.environmentIntensity = spec.environmentIntensity;
  if (scene.fog) scene.fog.color.setHex(spec.fog);
  if (id === 'off') {
    scene.background = new THREE.Color(spec.background.top);
    scene.backgroundNode = offBg.node;
    scene.environment = homeEnvironment;
    return;
  }
  if (backgrounds[id]) scene.background = backgrounds[id];
  if (skyBg && backgrounds[id]) {
    skyBg.textureNode.value = backgrounds[id];
    scene.backgroundNode = skyBg.node;
  }
  if (environments[id]) scene.environment = environments[id];
}
