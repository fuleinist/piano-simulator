// Procedural WebGPU/TSL skin & fingernail material for RiggedHand.
// Zero external textures, zero per-frame allocations, and selective MRT bloom
// disabled (`mrtNode = null`) so hands never bleed into backdrop bloom.

import * as THREE from 'three';
import { MeshPhysicalNodeMaterial } from 'three/webgpu';
import {
  clamp,
  color,
  dot,
  float,
  mix,
  normalLocal,
  positionLocal,
  sin,
  smoothstep,
  vec3,
} from 'three/tsl';
import { SKIN } from './handprocedural.js';
import { SKIN_PALETTE } from './handmaterialpolicy.js';

/**
 * Build a procedural TSL `MeshPhysicalNodeMaterial` for realistic hand skin:
 * - Warm wrapped-subsurface tint along dorsal knuckles and fingertips
 * - Subtle skin crease / micro-roughness variation in rig-local metre space
 * - Glossy fingernail tint & clearcoat masked onto dorsal distal tips
 *
 * Falls back cleanly to a cloned `MeshPhysicalMaterial` (`SKIN`) if NodeMaterial
 * is unavailable in the current runtime.
 */
export function createHandSkinMaterial() {
  try {
    const mat = new MeshPhysicalNodeMaterial({
      color: SKIN_PALETTE.baseHex,
      roughness: SKIN_PALETTE.baseRoughness,
      metalness: 0,
      sheen: SKIN_PALETTE.sheen,
      sheenRoughness: SKIN_PALETTE.sheenRoughness,
      sheenColor: new THREE.Color(SKIN_PALETTE.sheenHex),
      clearcoat: SKIN_PALETTE.baseClearcoat,
      clearcoatRoughness: 0.28,
    });

    // Rig-local metre coordinates: WebXR generic-hand spans roughly 0..0.19 m
    // from wrist toward fingertips along -Y (with dorsal side along -Z/+Z).
    const pos = positionLocal;
    const nrm = normalLocal;

    // Normalized distal progression (0 at wrist -> 1 at fingertips).
    const distal = clamp(pos.length().div(float(0.185)), float(0), float(1));
    // Dorsal alignment from local normal magnitude along the back-of-hand axis.
    const dorsal = clamp(dot(nrm, vec3(0, 0, -1)).mul(0.5).add(0.5), float(0), float(1));

    // Procedural micro-crease and knuckle roughness modulation (no textures).
    const waveA = sin(pos.x.mul(160).add(pos.y.mul(110))).mul(0.5).add(0.5);
    const waveB = sin(pos.y.mul(240).sub(pos.z.mul(140))).mul(0.5).add(0.5);
    const micro = waveA.mul(0.6).add(waveB.mul(0.4));

    const knuckleMask = smoothstep(float(0.32), float(0.62), distal)
      .mul(float(1).sub(smoothstep(float(0.68), float(0.85), distal)))
      .mul(dorsal);

    const nailMask = smoothstep(float(0.86), float(0.96), distal)
      .mul(smoothstep(float(0.55), float(0.88), dorsal));

    const baseCol = color(SKIN_PALETTE.baseHex);
    const warmCol = color(SKIN_PALETTE.warmSubsurfaceHex);
    const creaseCol = color(SKIN_PALETTE.creaseHex);
    const nailCol = color(SKIN_PALETTE.nailHex);

    const creaseTone = mix(creaseCol, baseCol, micro.mul(0.35).add(0.65));
    const knuckleTone = mix(creaseTone, warmCol, knuckleMask.mul(0.38).add(distal.mul(0.12)));
    const finalColor = mix(knuckleTone, nailCol, nailMask.mul(0.75));

    const skinRough = mix(
      float(SKIN_PALETTE.baseRoughness).add(micro.sub(0.5).mul(0.06)),
      float(SKIN_PALETTE.knuckleRoughness),
      knuckleMask.mul(0.7),
    );
    const finalRough = clamp(
      mix(skinRough, float(SKIN_PALETTE.nailRoughness), nailMask),
      float(0.18),
      float(0.72),
    );
    const finalClearcoat = clamp(
      mix(float(SKIN_PALETTE.baseClearcoat), float(SKIN_PALETTE.nailClearcoat), nailMask),
      float(0),
      float(1),
    );

    mat.colorNode = finalColor;
    mat.roughnessNode = finalRough;
    mat.clearcoatNode = finalClearcoat;
    mat.mrtNode = null;
    return mat;
  } catch {
    const fallback = SKIN.clone();
    fallback.mrtNode = null;
    return fallback;
  }
}
