// Pure VRM 0.x (`VRM.secondaryAnimation`) and VRM 1.0 (`VRMC_springBone`)
// spring-bone and collider schema parser.
//
// Zero Three.js or DOM imports so Node unit tests can verify parsing,
// semantic classification (hair / chest / clothing), and real-world parameter
// guardrails directly.

const DEFAULT_GRAVITY_DIR = Object.freeze([0, -1, 0]);

/**
 * Conservative real-world clamping limits per semantic spring group so poorly
 * authored custom VRM files remain physically plausible and never jitter.
 */
export const SPRING_GROUP_LIMITS = Object.freeze({
  hair: Object.freeze({
    stiffnessMin: 0.05,
    stiffnessMax: 4.0,
    dragMin: 0.15,
    dragMax: 0.95,
    gravityMin: 0.0,
    gravityMax: 2.5,
    hitRadiusMax: 0.25,
  }),
  chest: Object.freeze({
    stiffnessMin: 0.25,
    stiffnessMax: 4.0,
    dragMin: 0.05,
    dragMax: 0.95,
    gravityMin: 0.0,
    gravityMax: 1.5,
    hitRadiusMax: 0.20,
  }),
  clothing: Object.freeze({
    stiffnessMin: 0.05,
    stiffnessMax: 4.0,
    dragMin: 0.20,
    dragMax: 0.95,
    gravityMin: 0.0,
    gravityMax: 2.5,
    hitRadiusMax: 0.30,
  }),
  other: Object.freeze({
    stiffnessMin: 0.05,
    stiffnessMax: 4.0,
    dragMin: 0.15,
    dragMax: 0.95,
    gravityMin: 0.0,
    gravityMax: 2.5,
    hitRadiusMax: 0.25,
  }),
});

const HAIR_REGEX = /(?:hair|ahoge|bang|bangs|ponytail|twintail|twin_?tail|braid|lock|fringe|sideburn|ear|tail|kami)/i;
const CHEST_REGEX = /(?:bust|breast|boob|oppai|mune|chest_?(?:l|r|sec|spring))/i;
const CLOTHING_REGEX = /(?:skirt|dress|coat|cape|ribbon|tie|scarf|sleeve|collar|cloth|apron|belt|hem|frill|hood|jacket|sash)/i;

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function parseVec3(raw, fallback) {
  let x;
  let y;
  let z;
  if (Array.isArray(raw) && raw.length >= 3) {
    x = Number(raw[0]);
    y = Number(raw[1]);
    z = Number(raw[2]);
  } else if (raw && typeof raw === 'object') {
    x = Number(raw.x);
    y = Number(raw.y);
    z = Number(raw.z);
  }
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
    return [x, y, z];
  }
  return [fallback[0], fallback[1], fallback[2]];
}

function normalizeVec3(vec, fallback) {
  const len = Math.hypot(vec[0], vec[1], vec[2]);
  if (!Number.isFinite(len) || len < 1e-6) {
    return [fallback[0], fallback[1], fallback[2]];
  }
  return [vec[0] / len, vec[1] / len, vec[2] / len];
}

/**
 * Classify a spring-bone chain into a semantic group (`'hair'`, `'chest'`,
 * `'clothing'`, or `'other'`) from its comment/name, joint bone names, and
 * optional ancestor humanoid hints.
 */
export function classifySpringGroup(label = '', boneNames = [], ancestorHint = '') {
  const combined = [label, ...boneNames].filter(Boolean).join(' ');
  if (CHEST_REGEX.test(combined)) return 'chest';
  if (HAIR_REGEX.test(combined)) return 'hair';
  if (CLOTHING_REGEX.test(combined)) return 'clothing';

  const hint = typeof ancestorHint === 'string' ? ancestorHint.toLowerCase() : '';
  if (hint === 'head' || hint === 'neck') return 'hair';
  if (hint === 'hips' || hint === 'leftupperleg' || hint === 'rightupperleg') return 'clothing';
  return 'other';
}

/**
 * Clamp raw VRM spring-bone parameters into physically stable bounds for a
 * given semantic group.
 */
export function clampSpringParams(raw = {}, group = 'other') {
  const limits = SPRING_GROUP_LIMITS[group] || SPRING_GROUP_LIMITS.other;

  // VRM 0.x official spec uses the misspelled key `stiffiness`.
  const rawStiffness = raw.stiffness !== undefined ? raw.stiffness : raw.stiffiness;
  const stiffnessNum = Number(rawStiffness);
  const dragNum = Number(raw.dragForce);
  const gravityNum = Number(raw.gravityPower);
  const hitRadiusNum = Number(raw.hitRadius);

  const stiffness = clamp(
    Number.isFinite(stiffnessNum) ? stiffnessNum : 1.0,
    limits.stiffnessMin,
    limits.stiffnessMax,
  );
  const dragForce = clamp(
    Number.isFinite(dragNum) ? dragNum : 0.4,
    limits.dragMin,
    limits.dragMax,
  );
  const gravityPower = clamp(
    Number.isFinite(gravityNum) ? gravityNum : 0.0,
    limits.gravityMin,
    limits.gravityMax,
  );
  const hitRadius = clamp(
    Number.isFinite(hitRadiusNum) ? hitRadiusNum : 0.02,
    0.0,
    limits.hitRadiusMax,
  );
  const gravityDir = normalizeVec3(
    parseVec3(raw.gravityDir, DEFAULT_GRAVITY_DIR),
    DEFAULT_GRAVITY_DIR,
  );

  return {
    stiffness,
    dragForce,
    gravityPower,
    gravityDir,
    hitRadius,
  };
}

function findAncestorHint(node, boneSetMap) {
  if (!node || !boneSetMap || boneSetMap.size === 0) return '';
  let cur = node.parent || null;
  let guard = 0;
  while (cur && guard < 32) {
    const key = boneSetMap.get(cur);
    if (key) return key;
    cur = cur.parent || null;
    guard++;
  }
  return '';
}

function buildBoneLookupMap(bones) {
  const map = new Map();
  if (!bones || typeof bones !== 'object') return map;
  for (const [key, obj] of Object.entries(bones)) {
    if (obj) map.set(obj, key);
  }
  return map;
}

function collectSubtreeNames(node, out, depth = 0) {
  if (!node || depth > 24) return;
  if (typeof node.name === 'string' && node.name) out.push(node.name);
  if (Array.isArray(node.children)) {
    for (let i = 0; i < node.children.length; i++) {
      collectSubtreeNames(node.children[i], out, depth + 1);
    }
  }
}

function expandVrm0Chain(rootNode, params, outJoints, visited) {
  if (!rootNode || visited.has(rootNode)) return;
  visited.add(rootNode);

  const children = Array.isArray(rootNode.children) ? rootNode.children : [];
  const primaryChild = children.length > 0 ? children[0] : null;

  outJoints.push({
    node: rootNode,
    childNode: primaryChild,
    isLeaf: !primaryChild,
    stiffness: params.stiffness,
    dragForce: params.dragForce,
    gravityPower: params.gravityPower,
    gravityDir: params.gravityDir,
    hitRadius: params.hitRadius,
  });

  for (let i = 0; i < children.length; i++) {
    expandVrm0Chain(children[i], params, outJoints, visited);
  }
}

function parseVrm0SpringBones(secAnim, resolveNode, boneLookup) {
  const colliders = [];
  const colliderGroupToIndices = [];

  const rawGroups = Array.isArray(secAnim.colliderGroups) ? secAnim.colliderGroups : [];
  for (let g = 0; g < rawGroups.length; g++) {
    const cg = rawGroups[g];
    const indices = [];
    const hostNode = typeof cg?.node === 'number' ? resolveNode(cg.node) : null;
    const rawCols = Array.isArray(cg?.colliders) ? cg.colliders : [];
    if (hostNode) {
      for (let c = 0; c < rawCols.length; c++) {
        const col = rawCols[c];
        const radius = clamp(Number(col?.radius) || 0, 0, 1.0);
        if (radius <= 0) continue;
        const offset = parseVec3(col?.offset, [0, 0, 0]);
        const idx = colliders.length;
        colliders.push({
          node: hostNode,
          shape: 'sphere',
          offset,
          radius,
          tail: null,
        });
        indices.push(idx);
      }
    }
    colliderGroupToIndices.push(indices);
  }

  const chains = [];
  const rawBoneGroups = Array.isArray(secAnim.boneGroups) ? secAnim.boneGroups : [];
  for (let b = 0; b < rawBoneGroups.length; b++) {
    const bg = rawBoneGroups[b];
    if (!bg || !Array.isArray(bg.bones) || bg.bones.length === 0) continue;

    const rootNodes = [];
    for (let i = 0; i < bg.bones.length; i++) {
      const idx = bg.bones[i];
      if (typeof idx !== 'number') continue;
      const node = resolveNode(idx);
      if (node) rootNodes.push(node);
    }
    if (rootNodes.length === 0) continue;

    const names = [];
    for (let i = 0; i < rootNodes.length; i++) {
      collectSubtreeNames(rootNodes[i], names);
    }
    const hint = findAncestorHint(rootNodes[0], boneLookup);
    const group = classifySpringGroup(bg.comment || '', names, hint);
    const params = clampSpringParams(bg, group);

    const colliderIndices = [];
    if (Array.isArray(bg.colliderGroups)) {
      for (let i = 0; i < bg.colliderGroups.length; i++) {
        const cgIdx = bg.colliderGroups[i];
        const mapped = colliderGroupToIndices[cgIdx];
        if (mapped) {
          for (let j = 0; j < mapped.length; j++) colliderIndices.push(mapped[j]);
        }
      }
    }

    const centerNode = typeof bg.center === 'number' && bg.center >= 0
      ? resolveNode(bg.center)
      : null;

    const joints = [];
    const visited = new Set();
    for (let i = 0; i < rootNodes.length; i++) {
      expandVrm0Chain(rootNodes[i], params, joints, visited);
    }
    if (joints.length === 0) continue;

    chains.push({
      name: typeof bg.comment === 'string' && bg.comment ? bg.comment : `vrm0-group-${b}`,
      group,
      centerNode,
      colliderIndices,
      joints,
    });
  }

  return { format: 'vrm0', chains, colliders };
}

function parseVrm1SpringBones(vrmcSpring, resolveNode, boneLookup) {
  const colliders = [];
  const rawColliders = Array.isArray(vrmcSpring.colliders) ? vrmcSpring.colliders : [];
  const rawIndexToCleanIndex = new Map();

  for (let i = 0; i < rawColliders.length; i++) {
    const col = rawColliders[i];
    const hostNode = typeof col?.node === 'number' ? resolveNode(col.node) : null;
    if (!hostNode || !col?.shape) continue;

    if (col.shape.capsule) {
      const cap = col.shape.capsule;
      const radius = clamp(Number(cap.radius) || 0, 0, 1.0);
      if (radius <= 0) continue;
      const cleanIdx = colliders.length;
      colliders.push({
        node: hostNode,
        shape: 'capsule',
        offset: parseVec3(cap.offset, [0, 0, 0]),
        tail: parseVec3(cap.tail, [0, 0, 0]),
        radius,
      });
      rawIndexToCleanIndex.set(i, cleanIdx);
    } else if (col.shape.sphere) {
      const sph = col.shape.sphere;
      const radius = clamp(Number(sph.radius) || 0, 0, 1.0);
      if (radius <= 0) continue;
      const cleanIdx = colliders.length;
      colliders.push({
        node: hostNode,
        shape: 'sphere',
        offset: parseVec3(sph.offset, [0, 0, 0]),
        tail: null,
        radius,
      });
      rawIndexToCleanIndex.set(i, cleanIdx);
    }
  }

  const colliderGroupToIndices = [];
  const rawGroups = Array.isArray(vrmcSpring.colliderGroups) ? vrmcSpring.colliderGroups : [];
  for (let g = 0; g < rawGroups.length; g++) {
    const cg = rawGroups[g];
    const mapped = [];
    if (Array.isArray(cg?.colliders)) {
      for (let i = 0; i < cg.colliders.length; i++) {
        const cleanIdx = rawIndexToCleanIndex.get(cg.colliders[i]);
        if (cleanIdx !== undefined) mapped.push(cleanIdx);
      }
    }
    colliderGroupToIndices.push(mapped);
  }

  const chains = [];
  const rawSprings = Array.isArray(vrmcSpring.springs) ? vrmcSpring.springs : [];
  for (let s = 0; s < rawSprings.length; s++) {
    const sp = rawSprings[s];
    const rawJoints = Array.isArray(sp?.joints) ? sp.joints : [];
    if (rawJoints.length === 0) continue;

    const resolvedJoints = [];
    for (let i = 0; i < rawJoints.length; i++) {
      const rj = rawJoints[i];
      if (typeof rj?.node !== 'number') continue;
      const node = resolveNode(rj.node);
      if (node) resolvedJoints.push({ raw: rj, node });
    }
    if (resolvedJoints.length === 0) continue;

    const names = resolvedJoints.map((j) => j.node.name || '').filter(Boolean);
    const hint = findAncestorHint(resolvedJoints[0].node, boneLookup);
    const group = classifySpringGroup(sp.name || '', names, hint);

    const colliderIndices = [];
    if (Array.isArray(sp.colliderGroups)) {
      for (let i = 0; i < sp.colliderGroups.length; i++) {
        const mapped = colliderGroupToIndices[sp.colliderGroups[i]];
        if (mapped) {
          for (let j = 0; j < mapped.length; j++) colliderIndices.push(mapped[j]);
        }
      }
    }

    const centerNode = typeof sp.center === 'number' && sp.center >= 0
      ? resolveNode(sp.center)
      : null;

    const joints = [];
    if (resolvedJoints.length === 1) {
      const only = resolvedJoints[0];
      const params = clampSpringParams(only.raw, group);
      joints.push({
        node: only.node,
        childNode: null,
        isLeaf: true,
        ...params,
      });
    } else {
      // In VRM 1.0, each joint aims at the next joint in the spring list;
      // the final entry acts as the tail endpoint.
      for (let i = 0; i < resolvedJoints.length - 1; i++) {
        const curr = resolvedJoints[i];
        const next = resolvedJoints[i + 1];
        const params = clampSpringParams(curr.raw, group);
        joints.push({
          node: curr.node,
          childNode: next.node,
          isLeaf: false,
          ...params,
        });
      }
    }

    if (joints.length === 0) continue;
    chains.push({
      name: typeof sp.name === 'string' && sp.name ? sp.name : `vrm1-spring-${s}`,
      group,
      centerNode,
      colliderIndices,
      joints,
    });
  }

  return { format: 'vrm1', chains, colliders };
}

/**
 * Extract normalized VRM 0.x or VRM 1.0 spring-bone chains and colliders from
 * a parsed glTF JSON object and node resolver.
 */
export function extractSpringBones(gltfJson, resolveNode, { bones = null } = {}) {
  if (!gltfJson || typeof resolveNode !== 'function') {
    return { format: 'none', chains: [], colliders: [] };
  }

  const boneLookup = buildBoneLookupMap(bones);
  const vrm1 = gltfJson?.extensions?.VRMC_springBone;
  if (vrm1 && typeof vrm1 === 'object' && Array.isArray(vrm1.springs)) {
    return parseVrm1SpringBones(vrm1, resolveNode, boneLookup);
  }

  const vrm0 = gltfJson?.extensions?.VRM?.secondaryAnimation;
  if (vrm0 && typeof vrm0 === 'object' && Array.isArray(vrm0.boneGroups)) {
    return parseVrm0SpringBones(vrm0, resolveNode, boneLookup);
  }

  return { format: 'none', chains: [], colliders: [] };
}
