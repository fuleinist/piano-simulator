import { materialReflectionMask } from '../reflectionpolicy.js';
// Procedural PBR and WebGPU/TSL materials and CanvasTexture generators for the 3D piano.
// Key visible surfaces (case body, hammer felt, recessed interior wood/spruce, and keys)
// use MeshPhysicalNodeMaterial with procedural TSL shading and a clean try/catch fallback
// to MeshPhysicalMaterial so every surface compiles on both WebGPURenderer and WebGL 2
// and runs headlessly in Node tests.

import * as THREE from 'three';
import { MeshPhysicalNodeMaterial } from 'three/webgpu';
import {
  clamp,
  color,
  float,
  mix,
  positionLocal,
  positionWorld,
  sin,
  smoothstep,
  uniform,
} from 'three/tsl';
import {
  CUSTOM_FINISH_SPEC, PIANO_FINISH_BY_ID, DEFAULT_PIANO_FINISH, clampOpacity,
} from '../pianopolicy.js';

function makeNeutralDataTexture(r, g, b, srgb = false) {
  const data = new Uint8Array([r, g, b, 255]);
  const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makeProceduralCanvasTexture(width, height, draw, { repeatX = 1, repeatY = 1, srgb = true } = {}) {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  draw(ctx, width, height);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

// Deterministic pseudo-random helper so procedural grain never flickers or varies.
function hash2(x, y) {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return n - Math.floor(n);
}

function createWoodGrainTextures() {
  const albedo = makeProceduralCanvasTexture(256, 256, (ctx, w, h) => {
    const img = ctx.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      const ny = y / h;
      for (let x = 0; x < w; x++) {
        const nx = x / w;
        const warp = Math.sin(ny * Math.PI * 2) * 0.14 + Math.sin(nx * Math.PI * 4 + ny * Math.PI * 2) * 0.05;
        const rings = Math.sin((nx * 18 + warp * 12) * Math.PI);
        const fine = Math.sin((nx * 64 + warp * 24) * Math.PI) * 0.5 + 0.5;
        const pore = hash2(Math.floor(nx * 128), Math.floor(ny * 32)) > 0.94 ? -0.14 : 0;
        // Bright neutral-warm carrier modulated by material.color so Walnut,
        // Mahogany, and Satin Oak share one procedural grain texture.
        const v = Math.min(1, Math.max(0.55, 0.84 + rings * 0.11 + (fine - 0.5) * 0.08 + pore));
        const idx = (y * w + x) * 4;
        d[idx] = Math.round(v * 255);
        d[idx + 1] = Math.round(v * 247);
        d[idx + 2] = Math.round(v * 236);
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }, { repeatX: 2, repeatY: 2, srgb: true });

  const bump = makeProceduralCanvasTexture(256, 256, (ctx, w, h) => {
    const img = ctx.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      const ny = y / h;
      for (let x = 0; x < w; x++) {
        const nx = x / w;
        const warp = Math.sin(ny * Math.PI * 2) * 0.14;
        const fiber = Math.sin((nx * 64 + warp * 24) * Math.PI) * 0.35 + 0.5;
        const pore = hash2(Math.floor(nx * 128), Math.floor(ny * 32)) > 0.94 ? -0.35 : 0;
        const g = Math.round(Math.min(1, Math.max(0, fiber + pore)) * 255);
        const idx = (y * w + x) * 4;
        d[idx] = g;
        d[idx + 1] = g;
        d[idx + 2] = g;
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }, { repeatX: 2, repeatY: 2, srgb: false });

  return { albedo, bump };
}

function createSpruceTexture() {
  return makeProceduralCanvasTexture(256, 256, (ctx, w, h) => {
    const img = ctx.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const nx = x / w;
        const ny = y / h;
        const grain = Math.sin(nx * Math.PI * 46) * 0.5 + 0.5;
        const band = Math.sin(nx * Math.PI * 10 + Math.sin(ny * Math.PI * 2) * 0.4) * 0.5 + 0.5;
        const ray = Math.sin(ny * Math.PI * 28) * 0.03;
        const tone = 0.78 + grain * 0.12 + band * 0.08 + ray;
        const idx = (y * w + x) * 4;
        d[idx] = Math.min(255, Math.round(234 * tone));
        d[idx + 1] = Math.min(255, Math.round(196 * tone));
        d[idx + 2] = Math.min(255, Math.round(132 * tone));
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }, { repeatX: 3, repeatY: 2, srgb: true });
}

function createHarpBumpTexture() {
  return makeProceduralCanvasTexture(128, 128, (ctx, w, h) => {
    const img = ctx.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const n = 0.42 + hash2(x, y) * 0.24;
        const v = Math.round(n * 255);
        const idx = (y * w + x) * 4;
        d[idx] = v;
        d[idx + 1] = v;
        d[idx + 2] = v;
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }, { repeatX: 4, repeatY: 4, srgb: false });
}

function createFeltBumpTexture() {
  return makeProceduralCanvasTexture(128, 128, (ctx, w, h) => {
    const img = ctx.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const n = 0.35 + hash2(x * 1.7, y * 1.7) * 0.45;
        const v = Math.round(n * 255);
        const idx = (y * w + x) * 4;
        d[idx] = v;
        d[idx + 1] = v;
        d[idx + 2] = v;
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }, { repeatX: 8, repeatY: 1, srgb: false });
}

/**
 * Create the procedural TSL piano case body material with live-updatable uniforms
 * for wood-grain banding and micro-roughness variation (`±0.04`).
 * Falls back cleanly to `MeshPhysicalMaterial` when NodeMaterial is unavailable.
 */
function createBodyMaterial(initial, flatWhiteTex, flatBumpTex) {
  const baseParams = {
    color: new THREE.Color(initial.hex),
    map: flatWhiteTex,
    bumpMap: flatBumpTex,
    bumpScale: 0,
    roughness: initial.roughness,
    metalness: initial.metalness,
    clearcoat: initial.clearcoat,
    clearcoatRoughness: initial.clearcoatRoughness,
  };

  try {
    const mat = new MeshPhysicalNodeMaterial(baseParams);
    const uBodyColor = uniform(new THREE.Color(initial.hex));
    const uWoodGrain = uniform(initial.woodGrain || 0);
    const uBaseRoughness = uniform(initial.roughness);

    // Seamless 3D wood-grain banding and fine pore micro-roughness in local space.
    const p = positionLocal;
    const warp = sin(p.z.mul(0.24).add(p.y.mul(0.18))).mul(0.65)
      .add(sin(p.x.mul(0.11).sub(p.z.mul(0.19))).mul(0.35));
    const rings = sin(p.x.mul(1.35).add(p.y.mul(0.45)).add(warp.mul(2.1))).mul(0.5).add(0.5);
    const fineFiber = sin(p.x.mul(5.8).add(p.z.mul(2.4)).add(warp.mul(3.6))).mul(0.5).add(0.5);
    const grainTone = mix(
      float(1.0),
      float(0.84).add(rings.mul(0.18)).add(fineFiber.sub(0.5).mul(0.08)),
      uWoodGrain,
    );
    const microRoughOffset = rings.sub(0.5).mul(0.05).add(fineFiber.sub(0.5).mul(0.03)).mul(uWoodGrain);

    mat.colorNode = uBodyColor.mul(grainTone);
    mat.roughnessNode = clamp(uBaseRoughness.add(microRoughOffset), float(0.06), float(0.85));
    mat.userData._tslUniforms = { uBodyColor, uWoodGrain, uBaseRoughness };
    mat.mrtNode = null;
    return mat;
  } catch {
    const fallback = new THREE.MeshPhysicalMaterial(baseParams);
    fallback.mrtNode = null;
    return fallback;
  }
}

/**
 * Create the light natural wood hammer material (maple/hornbeam tone) with TSL
 * procedural wood-grain fiber, crown highlights, and inter-hammer recess AO.
 */
function createHammerFeltMaterial(woodTex, woodBumpTex) {
  const baseParams = {
    color: 0xdcc29a,
    map: woodTex,
    bumpMap: woodBumpTex,
    bumpScale: 0.012,
    roughness: 0.54,
    metalness: 0.02,
    sheen: 0.22,
    sheenRoughness: 0.70,
    sheenColor: new THREE.Color(0xf2e2c4),
  };

  try {
    const mat = new MeshPhysicalNodeMaterial(baseParams);
    const p = positionLocal;

    // Hammer crown sits higher along +Y in local sculpted hammer space while
    // side walls (larger |x|) face neighbouring hammers in the tight 88-hammer row.
    const heightAo = smoothstep(float(-0.4), float(2.2), p.y).mul(0.18).add(0.82);
    const sideRecess = float(1.0).sub(smoothstep(float(0.12), float(0.32), p.x.abs()).mul(0.16));
    const grain = sin(p.y.mul(14.0).add(sin(p.x.mul(9.0)).mul(0.8)).add(p.z.mul(6.0))).mul(0.5).add(0.5);
    const crownTint = mix(color(0xcca97a), color(0xe8d4b2), smoothstep(float(0.4), float(2.4), p.y));

    mat.colorNode = crownTint.mul(heightAo).mul(sideRecess).mul(grain.mul(0.10).add(0.95));
    mat.roughnessNode = clamp(float(0.54).add(grain.sub(0.5).mul(0.08)), float(0.44), float(0.66));
    mat.mrtNode = null;
    return mat;
  } catch {
    const fallback = new THREE.MeshPhysicalMaterial(baseParams);
    fallback.mrtNode = null;
    return fallback;
  }
}

/**
 * Create the interior dark-wood material (hammer rail, recessed panels, action rods)
 * with subtle TSL cavity depth darkening in the recessed upright bay and under-lid area.
 */
function createDarkWoodMaterial(woodTex, { cavityShade = false } = {}) {
  const baseParams = {
    color: 0x1b1411,
    map: woodTex,
    roughness: 0.44,
    metalness: 0.03,
    clearcoat: 0.22,
    clearcoatRoughness: 0.35,
  };

  try {
    const mat = new MeshPhysicalNodeMaterial(baseParams);
    const wp = positionWorld;
    const lp = positionLocal;

    // Vertical and depth cavity shading deeper inside the rim/cabinet (-Z, low Y) and under upper overhangs.
    const depthAo = smoothstep(float(-22.0), float(-6.0), wp.z).mul(0.24).add(0.76);
    // Opt-in: a world-Y darkening multiplies every exterior panel built from this material
    // (the Upright front and side accents reach down to y = -24). Only the Grand interior
    // rim walls pass the flag, so the Upright exterior keeps its finish.
    const verticalShade = cavityShade
      ? smoothstep(float(3.4), float(9.4), wp.y).mul(0.42).add(0.58)
      : float(1.0);
    const overhangAo = float(1.0).sub(smoothstep(float(14.5), float(19.5), wp.y).mul(0.18));
    const grain = sin(lp.x.mul(1.8).add(lp.y.mul(0.7))).mul(0.5).add(0.5);

    mat.colorNode = color(0x1f1713).mul(depthAo).mul(verticalShade).mul(overhangAo).mul(grain.mul(0.14).add(0.92));
    mat.roughnessNode = clamp(float(0.44).add(grain.sub(0.5).mul(0.06)), float(0.32), float(0.62));
    mat.mrtNode = null;
    return mat;
  } catch {
    const fallback = new THREE.MeshPhysicalMaterial(baseParams);
    fallback.mrtNode = null;
    return fallback;
  }
}

/**
 * Create the Sitka spruce soundboard material with procedural grain and interior
 * cavity AO so recessed soundboard corners fall softly into shadow under the lid/bay.
 */
function createSpruceMaterial(spruceTex) {
  const baseParams = {
    color: 0xffffff,
    map: spruceTex,
    roughness: 0.46,
    metalness: 0.02,
    clearcoat: 0.26,
    clearcoatRoughness: 0.32,
  };

  try {
    const mat = new MeshPhysicalNodeMaterial(baseParams);
    const wp = positionWorld;
    const lp = positionLocal;

    const grain = sin(lp.x.mul(4.2).add(sin(lp.y.mul(0.45)).mul(0.8))).mul(0.5).add(0.5);
    const band = sin(lp.x.mul(1.1).add(lp.y.mul(0.25))).mul(0.5).add(0.5);
    const grainTone = float(0.86).add(grain.mul(0.10)).add(band.mul(0.06));
    // Soft cavity vignette near bay top overhang and deep rear walls.
    const topAo = float(1.0).sub(smoothstep(float(14.0), float(19.2), wp.y).mul(0.22));
    const sideAo = float(1.0).sub(smoothstep(float(20.0), float(30.0), wp.x.abs()).mul(0.14));

    mat.colorNode = color(0xdfbe84).mul(grainTone).mul(topAo).mul(sideAo);
    mat.roughnessNode = clamp(float(0.46).add(grain.sub(0.5).mul(0.06)), float(0.36), float(0.60));
    mat.mrtNode = null;
    return mat;
  } catch {
    const fallback = new THREE.MeshPhysicalMaterial(baseParams);
    fallback.mrtNode = null;
    return fallback;
  }
}

/**
 * Create white and black key base materials using MeshPhysicalNodeMaterial.
 * Leaves `colorNode` and `emissiveNode` unset so per-key `mat.color` lerp and
 * `mat.emissive` highlights in `src/piano.js` + `src/keylight.js` stay 100% intact.
 */
function createKeyBaseMaterials() {
  const whiteParams = {
    color: 0xf6f2e7,
    roughness: 0.22,
    metalness: 0.0,
    clearcoat: 0.35,
    clearcoatRoughness: 0.14,
  };
  const blackParams = {
    color: 0x0d0e12,
    roughness: 0.48,
    metalness: 0.0,
    clearcoat: 0.0,
    clearcoatRoughness: 0.0,
    specularIntensity: 0.35,
    envMapIntensity: 0.25,
  };

  let whiteKeyBase;
  try {
    whiteKeyBase = new MeshPhysicalNodeMaterial(whiteParams);
    const wp = positionLocal;
    const polish = sin(wp.x.mul(7.0).add(wp.z.mul(2.8))).mul(0.5).add(0.5);
    whiteKeyBase.roughnessNode = clamp(float(0.22).add(polish.sub(0.5).mul(0.04)), float(0.16), float(0.30));
    whiteKeyBase.mrtNode = null;
  } catch {
    whiteKeyBase = new THREE.MeshPhysicalMaterial(whiteParams);
    whiteKeyBase.mrtNode = null;
  }

  let blackKeyBase;
  try {
    blackKeyBase = new MeshPhysicalNodeMaterial(blackParams);
    const bp = positionLocal;
    const satin = sin(bp.x.mul(11.0).add(bp.z.mul(5.5))).mul(0.5).add(0.5);
    // Satin ebony micro-roughness in [0.44, 0.52] with restrained specular/IBL so
    // flat black-key tops stay deep ebony from high/top-down views while bevels catch soft rim light.
    blackKeyBase.roughnessNode = clamp(float(0.48).add(satin.sub(0.5).mul(0.08)), float(0.44), float(0.52));
    blackKeyBase.mrtNode = null;
  } catch {
    blackKeyBase = new THREE.MeshPhysicalMaterial(blackParams);
    blackKeyBase.mrtNode = null;
  }

  return { whiteKeyBase, blackKeyBase };
}

/**
 * Create the procedural PBR/TSL material kit shared across the piano keys and case.
 * Every material keeps `mrtNode = null` so selective MRT bloom never halos the piano.
 */
export function createPianoMaterials() {
  const flatWhiteTex = makeNeutralDataTexture(255, 255, 255, true);
  const flatBumpTex = makeNeutralDataTexture(128, 128, 128, false);
  const wood = createWoodGrainTextures();
  const woodTex = wood.albedo || flatWhiteTex;
  const woodBumpTex = wood.bump || flatBumpTex;
  const spruceTex = createSpruceTexture() || flatWhiteTex;
  const harpBumpTex = createHarpBumpTexture() || flatBumpTex;
  const feltBumpTex = createFeltBumpTexture() || flatBumpTex;

  const textures = new Set([
    flatWhiteTex, flatBumpTex, woodTex, woodBumpTex, spruceTex, harpBumpTex, feltBumpTex,
  ]);

  const initial = PIANO_FINISH_BY_ID[DEFAULT_PIANO_FINISH];

  // Always attach non-null map & bumpMap (1x1 neutral for lacquer vs procedural
  // grain for wood) so switching finishes never toggles shader defines or stalls playback.
  const body = createBodyMaterial(initial, flatWhiteTex, flatBumpTex);

  const nameboard = new THREE.MeshPhysicalMaterial({
    color: 0x0e1016,
    roughness: 0.24,
    metalness: 0.08,
    clearcoat: 0.85,
    clearcoatRoughness: 0.16,
  });
  body.userData.reflectionMask = materialReflectionMask({
    roughness: initial.roughness,
    clearcoat: initial.clearcoat,
  });
  nameboard.userData.reflectionMask = materialReflectionMask({
    roughness: nameboard.roughness,
    clearcoat: nameboard.clearcoat,
  });

  const keybedDark = new THREE.MeshStandardMaterial({
    color: 0x070709,
    roughness: 0.9,
    metalness: 0.0,
  });

  const darkWood = createDarkWoodMaterial(woodTex);
  const darkWoodInterior = createDarkWoodMaterial(woodTex, { cavityShade: true });

  const felt = new THREE.MeshStandardMaterial({
    color: 0x7d0d1a,
    bumpMap: feltBumpTex,
    bumpScale: 0.025,
    roughness: 0.95,
    metalness: 0.0,
  });
  keybedDark.userData.reflectionMask = 0;
  felt.userData.reflectionMask = 0;

  const spruce = createSpruceMaterial(spruceTex);

  const harp = new THREE.MeshPhysicalMaterial({
    color: 0xc5a04f,
    bumpMap: harpBumpTex,
    bumpScale: 0.012,
    roughness: 0.32,
    metalness: 0.82,
    clearcoat: 0.28,
    clearcoatRoughness: 0.25,
  });

  const brass = new THREE.MeshPhysicalMaterial({
    color: 0xdab65b,
    roughness: 0.22,
    metalness: 0.92,
    clearcoat: 0.35,
    clearcoatRoughness: 0.18,
  });

  const steelString = new THREE.MeshStandardMaterial({
    color: 0xc9ced6,
    roughness: 0.24,
    metalness: 0.92,
  });

  const copperString = new THREE.MeshStandardMaterial({
    color: 0xb66c3e,
    roughness: 0.30,
    metalness: 0.86,
  });

  const bluedSteel = new THREE.MeshStandardMaterial({
    color: 0x1c2028,
    roughness: 0.28,
    metalness: 0.88,
  });

  const hammerFelt = createHammerFeltMaterial(woodTex, woodBumpTex);
  const { whiteKeyBase, blackKeyBase } = createKeyBaseMaterials();

  const allMaterials = [
    body, nameboard, keybedDark, darkWood, darkWoodInterior, felt, spruce, harp,
    brass, steelString, copperString, bluedSteel, hammerFelt, whiteKeyBase, blackKeyBase,
  ];
  for (const mat of allMaterials) mat.mrtNode = null;

  return {
    body,
    nameboard,
    keybedDark,
    darkWood,
    darkWoodInterior,
    felt,
    spruce,
    harp,
    brass,
    steelString,
    copperString,
    bluedSteel,
    hammerFelt,
    whiteKeyBase,
    blackKeyBase,
    _textures: {
      flatWhiteTex,
      flatBumpTex,
      woodTex,
      woodBumpTex,
      all: [...textures],
    },
    _all: allMaterials,
  };
}

/**
 * Update the shared body material in place for a finish preset or custom colour.
 * Zero geometry rebuild and zero shader-define toggles so playback never stalls.
 */
export function applyBodyFinish(materials, finishSpec, colorHex) {
  const spec = finishSpec || CUSTOM_FINISH_SPEC;
  const mat = materials.body;
  const resolvedHex = colorHex || spec.hex;
  mat.color.set(resolvedHex);
  mat.roughness = spec.roughness;
  mat.metalness = spec.metalness;
  mat.clearcoat = spec.clearcoat;
  mat.clearcoatRoughness = spec.clearcoatRoughness;
  mat.userData.reflectionMask = materialReflectionMask({ roughness: spec.roughness, clearcoat: spec.clearcoat });
  const grain = spec.woodGrain || 0;
  mat.map = grain > 0 ? materials._textures.woodTex : materials._textures.flatWhiteTex;
  mat.bumpMap = grain > 0 ? materials._textures.woodBumpTex : materials._textures.flatBumpTex;
  mat.bumpScale = 0.018 * grain;

  const uniforms = mat.userData && mat.userData._tslUniforms;
  if (uniforms) {
    uniforms.uBodyColor.value.set(resolvedHex);
    uniforms.uWoodGrain.value = grain;
    uniforms.uBaseRoughness.value = spec.roughness;
  }
}

/**
 * Apply a uniform `[0, 1]` opacity across all piano case, interior, key, and
 * octave-label materials in place. Keeps `depthWrite` enabled for solid/translucent
 * piano parts so internal faces do not sort-bleed through the case while alpha
 * blends cleanly over the 3D backdrop.
 */
export function applyPianoOpacity(materials, keyList, labelMaterials, opacity) {
  if (!materials) return;
  const alpha = clampOpacity(opacity, 1);
  const isTransparent = alpha < 0.999;

  const applyMat = (mat) => {
    if (!mat) return;
    if (mat.transparent !== isTransparent) {
      mat.transparent = isTransparent;
      mat.needsUpdate = true;
    }
    mat.opacity = alpha;
    mat.depthWrite = alpha > 0.001;
  };

  for (let i = 0; i < materials._all.length; i++) applyMat(materials._all[i]);
  if (keyList) {
    for (let i = 0; i < keyList.length; i++) applyMat(keyList[i].mat);
  }
  if (labelMaterials) {
    for (let i = 0; i < labelMaterials.length; i++) {
      const mat = labelMaterials[i];
      if (!mat) continue;
      mat.transparent = true;
      mat.depthWrite = false;
      mat.opacity = alpha;
    }
  }
}

/** Dispose every material and procedural texture owned by a piano material kit. */
export function disposePianoMaterials(materials) {
  if (!materials) return;
  for (const mat of materials._all) mat.dispose();
  for (const tex of materials._textures.all) tex.dispose();
}
