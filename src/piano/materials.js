// Procedural PBR & WebGPU/TSL materials and CanvasTexture generators for the 3D piano.
// Uses Three.js MeshPhysicalNodeMaterial (with clean MeshPhysicalMaterial fallback)
// and zero custom GLSL shaders or external assets so it compiles cleanly on both
// WebGPURenderer and WebGL 2 fallback and runs headlessly in Node tests.

import * as THREE from 'three';
import { MeshPhysicalNodeMaterial } from 'three/webgpu';
import {
  clamp,
  color,
  float,
  mix,
  normalLocal,
  positionLocal,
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
 * Procedural TSL case body material with live wood-grain micro-roughness modulation
 * and clearcoat reflection depth. Falls back cleanly to MeshPhysicalMaterial.
 */
function createBodyMaterial(initial, flatWhiteTex, flatBumpTex) {
  const opts = {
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
    const mat = new MeshPhysicalNodeMaterial(opts);
    const uRoughness = uniform(initial.roughness);
    const uWoodGrain = uniform(initial.woodGrain || 0);
    const pos = positionLocal;
    const grainWave = sin(pos.x.mul(1.8).add(sin(pos.z.mul(0.35)).mul(2.4))).mul(0.5).add(0.5);
    const fineGrain = sin(pos.x.mul(7.5).add(pos.y.mul(0.8))).mul(0.5).add(0.5);
    const micro = grainWave.mul(0.65).add(fineGrain.mul(0.35)).sub(0.5);
    mat.roughnessNode = clamp(uRoughness.add(micro.mul(0.08).mul(uWoodGrain)), float(0.05), float(0.95));
    mat.userData._uRoughness = uRoughness;
    mat.userData._uWoodGrain = uWoodGrain;
    return mat;
  } catch {
    return new THREE.MeshPhysicalMaterial(opts);
  }
}

/**
 * Procedural TSL wool hammer felt material with soft physical sheen and
 * crown-to-recess height AO so rounded hammer heads catch warm overhead light
 * while inter-hammer recesses stay softly shaded.
 */
function createHammerFeltMaterial(feltBumpTex) {
  const opts = {
    color: 0xe2dacb,
    bumpMap: feltBumpTex,
    bumpScale: 0.015,
    roughness: 0.90,
    metalness: 0.0,
    sheen: 0.45,
    sheenRoughness: 0.78,
    sheenColor: new THREE.Color(0xf6efe2),
  };
  try {
    const mat = new MeshPhysicalNodeMaterial(opts);
    const pos = positionLocal;
    const nrm = normalLocal;
    // Highlight hammer crown & upper tip while darkening lower shank/inter-hammer sides.
    const crownMask = smoothstep(float(0.0), float(2.6), pos.y).mul(0.55).add(0.45);
    const sideShade = clamp(nrm.y.mul(0.35).add(0.75), float(0.62), float(1.04));
    const feltBase = color(0xe2dacb);
    const feltShadow = color(0x9a8f7e);
    mat.colorNode = mix(feltShadow, feltBase, clamp(crownMask.mul(sideShade), float(0), float(1)));
    return mat;
  } catch {
    return new THREE.MeshPhysicalMaterial(opts);
  }
}

/**
 * Procedural TSL dark hardwood material with subtle vertical cavity AO for
 * recessed interior frames, hammer rail, and under-lid surfaces.
 */
function createDarkWoodMaterial(woodTex) {
  const opts = {
    color: 0x221813,
    map: woodTex,
    roughness: 0.42,
    metalness: 0.03,
    clearcoat: 0.24,
    clearcoatRoughness: 0.32,
  };
  try {
    const mat = new MeshPhysicalNodeMaterial(opts);
    const ao = smoothstep(float(-22.0), float(18.0), positionLocal.y).mul(0.28).add(0.72);
    mat.colorNode = color(0x221813).mul(ao);
    return mat;
  } catch {
    return new THREE.MeshPhysicalMaterial(opts);
  }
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

  const keybedDark = new THREE.MeshStandardMaterial({
    color: 0x070709,
    roughness: 0.9,
    metalness: 0.0,
  });

  const darkWood = createDarkWoodMaterial(woodTex);

  const felt = new THREE.MeshStandardMaterial({
    color: 0x7d0d1a,
    bumpMap: feltBumpTex,
    bumpScale: 0.025,
    roughness: 0.95,
    metalness: 0.0,
  });

  const spruce = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    map: spruceTex,
    roughness: 0.44,
    metalness: 0.02,
    clearcoat: 0.28,
    clearcoatRoughness: 0.30,
  });

  const harp = new THREE.MeshPhysicalMaterial({
    color: 0xc5a04f,
    bumpMap: harpBumpTex,
    bumpScale: 0.012,
    roughness: 0.30,
    metalness: 0.84,
    clearcoat: 0.30,
    clearcoatRoughness: 0.24,
  });

  const brass = new THREE.MeshPhysicalMaterial({
    color: 0xdab65b,
    roughness: 0.20,
    metalness: 0.92,
    clearcoat: 0.38,
    clearcoatRoughness: 0.16,
  });

  const steelString = new THREE.MeshStandardMaterial({
    color: 0xc9ced6,
    roughness: 0.22,
    metalness: 0.92,
  });

  const copperString = new THREE.MeshStandardMaterial({
    color: 0xb66c3e,
    roughness: 0.28,
    metalness: 0.86,
  });

  const hammerFelt = createHammerFeltMaterial(feltBumpTex);

  const whiteKeyBase = new THREE.MeshPhysicalMaterial({
    color: 0xf6f2e7,
    roughness: 0.22,
    metalness: 0.0,
    clearcoat: 0.68,
    clearcoatRoughness: 0.16,
  });

  const blackKeyBase = new THREE.MeshPhysicalMaterial({
    color: 0x16161a,
    roughness: 0.36,
    metalness: 0.04,
    clearcoat: 0.22,
    clearcoatRoughness: 0.42,
  });

  const allMaterials = [
    body, nameboard, keybedDark, darkWood, felt, spruce, harp,
    brass, steelString, copperString, hammerFelt, whiteKeyBase, blackKeyBase,
  ];
  for (const mat of allMaterials) mat.mrtNode = null;

  return {
    body,
    nameboard,
    keybedDark,
    darkWood,
    felt,
    spruce,
    harp,
    brass,
    steelString,
    copperString,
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
  mat.color.set(colorHex || spec.hex);
  mat.roughness = spec.roughness;
  mat.metalness = spec.metalness;
  mat.clearcoat = spec.clearcoat;
  mat.clearcoatRoughness = spec.clearcoatRoughness;
  const grain = spec.woodGrain || 0;
  mat.map = grain > 0 ? materials._textures.woodTex : materials._textures.flatWhiteTex;
  mat.bumpMap = grain > 0 ? materials._textures.woodBumpTex : materials._textures.flatBumpTex;
  mat.bumpScale = 0.018 * grain;
  if (mat.userData._uRoughness) mat.userData._uRoughness.value = spec.roughness;
  if (mat.userData._uWoodGrain) mat.userData._uWoodGrain.value = grain;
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
