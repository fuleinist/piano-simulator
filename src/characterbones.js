// Pure canonical humanoid bone adapter for VRM 0.x, VRM 1.0, and generic
// Mixamo / VRoid / MakeHuman / Humanoit skeletons.
//
// Zero Three.js or DOM imports so Node unit tests can verify bone extraction
// across all skeleton formats directly.

export const CORE_BONES = Object.freeze([
  'hips',
  'spine',
  'chest',
  'upperChest',
  'neck',
  'head',
]);

export const ARM_BONES = Object.freeze([
  'leftShoulder',
  'leftUpperArm',
  'leftLowerArm',
  'leftHand',
  'rightShoulder',
  'rightUpperArm',
  'rightLowerArm',
  'rightHand',
]);

export const LEG_BONES = Object.freeze([
  'leftUpperLeg',
  'leftLowerLeg',
  'leftFoot',
  'leftToes',
  'rightUpperLeg',
  'rightLowerLeg',
  'rightFoot',
  'rightToes',
]);

const FINGER_NAMES = Object.freeze(['Thumb', 'Index', 'Middle', 'Ring', 'Little']);
const PHALANX_NAMES = Object.freeze(['Proximal', 'Intermediate', 'Distal']);

export const FINGER_BONES = Object.freeze(
  ['left', 'right'].flatMap((side) =>
    FINGER_NAMES.flatMap((finger) =>
      PHALANX_NAMES.map((phalanx) => `${side}${finger}${phalanx}`),
    ),
  ),
);

export const ALL_CANONICAL_BONES = Object.freeze([
  ...CORE_BONES,
  ...ARM_BONES,
  ...LEG_BONES,
  ...FINGER_BONES,
]);

// Map VRM 1.0 / alias bone keys to our canonical VRM-style bone keys.
const BONE_KEY_ALIASES = Object.freeze({
  leftthumbmetacarpal: 'leftThumbProximal',
  rightthumbmetacarpal: 'rightThumbProximal',
  leftthumbproximal: 'leftThumbProximal',
  rightthumbproximal: 'rightThumbProximal',
  leftthumbintermediate: 'leftThumbIntermediate',
  rightthumbintermediate: 'rightThumbIntermediate',
  leftthumbdistal: 'leftThumbDistal',
  rightthumbdistal: 'rightThumbDistal',
  pelvis: 'hips',
});

const CANONICAL_BY_LOWER = Object.freeze(
  Object.fromEntries(ALL_CANONICAL_BONES.map((k) => [k.toLowerCase(), k])),
);

/** Normalize a VRM humanoid bone key to our canonical camelCase name, or null. */
export function normalizeHumanoidBoneName(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const cleaned = rawKey.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!cleaned) return null;
  if (CANONICAL_BY_LOWER[cleaned]) return CANONICAL_BY_LOWER[cleaned];
  if (BONE_KEY_ALIASES[cleaned]) return BONE_KEY_ALIASES[cleaned];
  return null;
}

// Name-pattern fallback for generic GLB/Mixamo/VRoid/MakeHuman/Humanoit rigs.
const NAME_PATTERNS = Object.freeze([
  ['hips', /(?:^|[:_.\s-])(hips?|pelvis|root_hips|j_bip_c_hips)(?:$|[:_.\s-])/i],
  ['spine', /(?:^|[:_.\s-])(spine|spine0?1|j_bip_c_spine)(?:$|[:_.\s-])/i],
  ['chest', /(?:^|[:_.\s-])(chest|spine1|spine0?2|j_bip_c_chest)(?:$|[:_.\s-])/i],
  ['upperChest', /(?:^|[:_.\s-])(upper_?chest|spine2|spine0?3|j_bip_c_upperchest)(?:$|[:_.\s-])/i],
  ['neck', /(?:^|[:_.\s-])(neck|j_bip_c_neck)(?:$|[:_.\s-])/i],
  ['head', /(?:^|[:_.\s-])(head|j_bip_c_head)(?:$|[:_.\s-])/i],

  ['leftShoulder', /(?:left_?shoulder|clavicle_?l|l_?shoulder|j_bip_l_shoulder)/i],
  ['leftUpperArm', /(?:left_?(?:upper_?)?arm|upperarm_?l|l_?upperarm|j_bip_l_upperarm)/i],
  ['leftLowerArm', /(?:left_?(?:lower_?arm|forearm)|lowerarm_?l|forearm_?l|l_?lowerarm|j_bip_l_lowerarm)/i],
  ['leftHand', /(?:left_?hand|hand_?l|l_?hand|j_bip_l_hand)/i],

  ['rightShoulder', /(?:right_?shoulder|clavicle_?r|r_?shoulder|j_bip_r_shoulder)/i],
  ['rightUpperArm', /(?:right_?(?:upper_?)?arm|upperarm_?r|r_?upperarm|j_bip_r_upperarm)/i],
  ['rightLowerArm', /(?:right_?(?:lower_?arm|forearm)|lowerarm_?r|forearm_?r|r_?lowerarm|j_bip_r_lowerarm)/i],
  ['rightHand', /(?:right_?hand|hand_?r|r_?hand|j_bip_r_hand)/i],

  ['leftUpperLeg', /(?:left_?up_?leg|left_?thigh|thigh_?l|upperleg_?l|j_bip_l_upperleg)/i],
  ['leftLowerLeg', /(?:left_?(?:lower_?)?leg|left_?shin|calf_?l|lowerleg_?l|j_bip_l_lowerleg)/i],
  ['leftFoot', /(?:left_?foot|foot_?l|j_bip_l_foot)/i],
  ['leftToes', /(?:left_?toe|toe_?l|j_bip_l_toebase)/i],

  ['rightUpperLeg', /(?:right_?up_?leg|right_?thigh|thigh_?r|upperleg_?r|j_bip_r_upperleg)/i],
  ['rightLowerLeg', /(?:right_?(?:lower_?)?leg|right_?shin|calf_?r|lowerleg_?r|j_bip_r_lowerleg)/i],
  ['rightFoot', /(?:right_?foot|foot_?r|j_bip_r_foot)/i],
  ['rightToes', /(?:right_?toe|toe_?r|j_bip_r_toebase)/i],
]);

function traverseNodes(root, visit) {
  if (!root) return;
  visit(root);
  const children = root.children;
  if (!Array.isArray(children)) return;
  for (let i = 0; i < children.length; i++) {
    traverseNodes(children[i], visit);
  }
}

/**
 * Determine root Y-rotation needed so the character faces `-Z` (toward the
 * piano keyboard from the seated bench at `+Z`).
 * After GLTFLoader, VRM 0.x models already face `-Z` in bind pose; VRM 1.0
 * and standard glTF 2.0 rigs face `+Z` and need a `Math.PI` Y-rotation.
 */
export function vrmFacingYaw(format) {
  return format === 'vrm0' ? 0 : Math.PI;
}

/**
 * Extract canonical humanoid bone references from a parsed GLTF/VRM payload.
 *
 * Accepts:
 * - `gltfJson`: `gltf.parser?.json` (may contain `extensions.VRMC_vrm` or `extensions.VRM`)
 * - `resolveNode`: `(nodeIndex) => Object3D | null`
 * - `sceneRoot`: root Object3D for fallback name traversal
 */
export function extractHumanoidBones(gltfJson, resolveNode, sceneRoot) {
  const bones = {};
  let format = 'name-fallback';

  const vrm1Bones = gltfJson?.extensions?.VRMC_vrm?.humanoid?.humanBones;
  const vrm0Bones = gltfJson?.extensions?.VRM?.humanoid?.humanBones;

  if (vrm1Bones && typeof vrm1Bones === 'object' && !Array.isArray(vrm1Bones)) {
    format = 'vrm1';
    for (const [rawKey, entry] of Object.entries(vrm1Bones)) {
      const canonical = normalizeHumanoidBoneName(rawKey);
      if (!canonical || bones[canonical]) continue;
      const idx = entry?.node;
      if (typeof idx !== 'number') continue;
      const node = typeof resolveNode === 'function' ? resolveNode(idx) : null;
      if (node) bones[canonical] = node;
    }
    // VRM 1.0 splits thumb into metacarpal/proximal/distal; map proximal -> intermediate when needed.
    for (const side of ['left', 'right']) {
      const meta = vrm1Bones[`${side}ThumbMetacarpal`]?.node;
      const prox = vrm1Bones[`${side}ThumbProximal`]?.node;
      const dist = vrm1Bones[`${side}ThumbDistal`]?.node;
      if (typeof meta === 'number' && typeof prox === 'number' && typeof resolveNode === 'function') {
        const mNode = resolveNode(meta);
        const pNode = resolveNode(prox);
        const dNode = typeof dist === 'number' ? resolveNode(dist) : null;
        if (mNode) bones[`${side}ThumbProximal`] = mNode;
        if (pNode) bones[`${side}ThumbIntermediate`] = pNode;
        if (dNode) bones[`${side}ThumbDistal`] = dNode;
      }
    }
  } else if (Array.isArray(vrm0Bones) && vrm0Bones.length > 0) {
    format = 'vrm0';
    for (const entry of vrm0Bones) {
      const canonical = normalizeHumanoidBoneName(entry?.bone);
      if (!canonical || bones[canonical]) continue;
      const idx = entry?.node;
      if (typeof idx !== 'number') continue;
      const node = typeof resolveNode === 'function' ? resolveNode(idx) : null;
      if (node) bones[canonical] = node;
    }
  }

  // Fallback / gap-fill via bone name matching for non-VRM GLB rigs.
  if (sceneRoot) {
    traverseNodes(sceneRoot, (node) => {
      const name = typeof node?.name === 'string' ? node.name : '';
      if (!name) return;
      for (const [canonical, regex] of NAME_PATTERNS) {
        if (!bones[canonical] && regex.test(name)) {
          bones[canonical] = node;
        }
      }
    });
  }

  const hasArmChain = Boolean(
    bones.leftUpperArm && bones.leftLowerArm && bones.leftHand &&
    bones.rightUpperArm && bones.rightLowerArm && bones.rightHand,
  );

  let fingerCount = 0;
  for (const key of FINGER_BONES) {
    if (bones[key]) fingerCount++;
  }
  const hasFingers = fingerCount >= 20;

  return {
    format,
    bones,
    hasArmChain,
    hasFingers,
    fingerCount,
    mappedCount: Object.keys(bones).length,
  };
}
