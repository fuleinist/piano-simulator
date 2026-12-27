// Pure character kinematics, preset catalogue, and camera-occlusion policy.
//
// Zero Three.js, Tone.js, DOM, or storage imports so Node tests can verify
// every preset URL, 88-key arm IK reachability, torso sway, pedal ankle
// articulation, and camera-preset occlusion rule directly.

export const SCENE_UNITS_PER_METER = 1 / 0.0235;

// Matches PLATE_Y in src/backdroppolicy.js (~728.5 mm below white key top).
export const FLOOR_Y = -31.0;

// Standard piano bench seat height (~475 mm above floor, ~254 mm below keys).
export const BENCH_TOP_Y = -10.8;
export const BENCH_WIDTH = 28.0;
export const BENCH_DEPTH = 13.5;

// Seated torso & shoulder anchors aligned with src/handpolicy.js.
export const SHOULDER_X_OFFSET = 7.5;
export const SHOULDER_Z = 22.0;
export const SEATED_PELVIS_Z = 25.0;

// Pedal coordinates in scene units (below keybed front).
export const PEDAL_Y = FLOOR_Y + 3.0;
export const PEDAL_Z = 6.5;
export const PEDAL_X = Object.freeze({
  unaCorda: -3.2,
  sostenuto: 0.0,
  damper: 3.2,
});

// Keyboard bounds (A0 to C8, matching src/layout.js).
export const KEYBOARD_X_MIN = -26.0;
export const KEYBOARD_X_MAX = 26.0;

export const VRM_SAMPLES_CDN_BASE = 'https://cdn.jsdelivr.net/gh/madjin/vrm-samples@master/';
export const VRM_SAMPLES_RAW_BASE = 'https://raw.githubusercontent.com/madjin/vrm-samples/master/';

export const DEFAULT_CHARACTER_PRESET = 'off';

/**
 * Curated on-demand VRM presets from https://github.com/madjin/vrm-samples.
 * Zero binary assets are committed to piano-simulator; models download only
 * when the user explicitly selects a character.
 */
export const CHARACTER_PRESETS = Object.freeze([
  Object.freeze({
    id: 'off',
    label: 'Off',
    i18nKey: 'character.off',
    path: null,
    license: null,
    approxMB: 0,
    defaultHeightM: 1.65,
  }),
  Object.freeze({
    id: 'sample-a',
    label: 'Aria',
    i18nKey: 'character.sampleA',
    path: 'vroid/stable/AvatarSample_A.vrm',
    license: 'CC0 (VRoid Sample)',
    approxMB: 14.4,
    defaultHeightM: 1.62,
  }),
  Object.freeze({
    id: 'sample-b',
    label: 'Kai',
    i18nKey: 'character.sampleB',
    path: 'vroid/stable/AvatarSample_B.vrm',
    license: 'CC0 (VRoid Sample)',
    approxMB: 14.7,
    defaultHeightM: 1.72,
  }),
  Object.freeze({
    id: 'sample-c',
    label: 'Luna',
    i18nKey: 'character.sampleC',
    path: 'vroid/stable/AvatarSample_C.vrm',
    license: 'CC0 (VRoid Sample)',
    approxMB: 12.5,
    defaultHeightM: 1.60,
  }),
  Object.freeze({
    id: 'seed-san',
    label: 'Seed-san',
    i18nKey: 'character.seedSan',
    path: 'Seed-san/vrm/Seed-san.vrm',
    license: 'CC0 (VirtualCast)',
    approxMB: 10.2,
    defaultHeightM: 1.58,
  }),
]);

export const CHARACTER_PRESET_IDS = Object.freeze(CHARACTER_PRESETS.map((p) => p.id));

const PRESET_BY_ID = Object.freeze(
  Object.fromEntries(CHARACTER_PRESETS.map((p) => [p.id, p])),
);

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/** Resolve any preset id (case-insensitive) to a valid preset descriptor. */
export function resolveCharacterPreset(id) {
  if (typeof id !== 'string') return PRESET_BY_ID[DEFAULT_CHARACTER_PRESET];
  const key = id.trim().toLowerCase();
  return PRESET_BY_ID[key] || PRESET_BY_ID[DEFAULT_CHARACTER_PRESET];
}

/** Cycle to the next or previous character preset id. */
export function cycleCharacterPreset(currentId, step = 1) {
  const current = resolveCharacterPreset(currentId);
  const idx = CHARACTER_PRESET_IDS.indexOf(current.id);
  const n = CHARACTER_PRESET_IDS.length;
  const delta = Number.isFinite(step) ? Math.trunc(step) : 1;
  return CHARACTER_PRESET_IDS[((idx + delta) % n + n) % n];
}

/**
 * Primary (jsDelivr CDN) and fallback (GitHub Raw) CORS-enabled URLs for a
 * preset id or descriptor. Returns `null` for `'off'`.
 */
export function characterModelUrls(presetOrId) {
  const preset = typeof presetOrId === 'string'
    ? resolveCharacterPreset(presetOrId)
    : resolveCharacterPreset(presetOrId?.id);
  if (!preset.path) return null;
  return {
    primary: `${VRM_SAMPLES_CDN_BASE}${preset.path}`,
    fallback: `${VRM_SAMPLES_RAW_BASE}${preset.path}`,
  };
}

/**
 * Compute seated character placement and bench geometry in scene units for a
 * given piano body (`'grand'`, `'upright'`, or `'keys'`) and character standing
 * height in metres.
 */
// Reference RiggedHand (public/hands/left.glb) strike fingertip offset from wrist
// in scene units: middle finger strikes ~6.47 u forward (-Z) and ~2.33 u below wrist.
export const RIGGED_HAND_TIP_Y = -2.33;
export const RIGGED_HAND_TIP_Z = -6.47;

/**
 * Compute bounded `(dy, dz)` wrist target offset in scene units so a VRM hand
 * whose palm/finger dimensions differ from `RiggedHand` still places its
 * fingertips on the piano keybed surface and strike depth.
 */
export function handTargetOffset(vrmPalmLen, vrmFingerLen, out = null) {
  const res = out || [0, 0, 0];
  const palm = clamp(Number(vrmPalmLen) || 3.2, 1.5, 6.0);
  const finger = clamp(Number(vrmFingerLen) || 3.4, 1.5, 6.0);
  // Curled piano strike pose projects forward ~72% of finger length and drops ~56%.
  const vrmTipZ = -(palm + finger * 0.72);
  const vrmTipY = -(finger * 0.56);
  res[0] = 0;
  res[1] = clamp(RIGGED_HAND_TIP_Y - vrmTipY, -2.0, 1.5);
  res[2] = clamp(RIGGED_HAND_TIP_Z - vrmTipZ, -3.2, 2.0);
  return res;
}

export function seatedAnchor(pianoModel = 'grand', heightM = 1.65) {
  const h = clamp(Number(heightM) || 1.65, 1.2, 2.2);
  // Subtle seat-distance tweak: uprights sit slightly closer than concert grands,
  // and petite avatars (< 1.65 m) sit proportionally closer so arm IK stays un-clamped.
  const uprightOffset = pianoModel === 'upright' ? -1.0 : 0.0;
  const heightOffset = h < 1.65 ? clamp((h - 1.65) * 14.0, -3.8, 0.0) : 0.0;
  const zOffset = uprightOffset + heightOffset;
  const pelvisZ = SEATED_PELVIS_Z + zOffset;
  const shoulderZ = SHOULDER_Z + zOffset;
  const scale = SCENE_UNITS_PER_METER;

  // Anatomical seated proportions relative to standing height.
  const pelvisY = BENCH_TOP_Y + 2.2;
  const torsoLen = h * 0.30 * scale;
  const shoulderY = pelvisY + torsoLen;
  const upperArmLen = h * 0.186 * scale;
  const forearmLen = h * 0.165 * scale;

  return {
    scale,
    floorY: FLOOR_Y,
    benchTopY: BENCH_TOP_Y,
    benchPos: [0, BENCH_TOP_Y, pelvisZ + 1.5],
    benchWidth: BENCH_WIDTH,
    benchDepth: BENCH_DEPTH,
    pelvisPos: [0, pelvisY, pelvisZ],
    shoulderY,
    shoulderZ,
    shoulderXOffset: SHOULDER_X_OFFSET,
    upperArmLen,
    forearmLen,
    footY: PEDAL_Y,
    footZ: PEDAL_Z,
    showBench: pianoModel !== 'keys',
  };
}

/**
 * Analytical 2-bone arm IK (law of cosines) in scene or rig space.
 *
 * Solves for the elbow position given `shoulder`, `target`, segment lengths
 * `upperLen` and `lowerLen`, and a preferred `poleDir` (hint direction where
 * the elbow bends, e.g. downward-and-outward `[±0.35, -0.85, 0.35]`).
 *
 * Writes into optional `out` object to avoid per-frame allocations in the
 * 60 FPS animation loop.
 */
export function solveTwoBoneIK(shoulder, target, upperLen, lowerLen, poleDir, out = null) {
  const res = out || {
    elbow: [0, 0, 0],
    target: [0, 0, 0],
    reachRatio: 0,
    clamped: false,
  };

  const sx = Number(shoulder?.[0]) || 0;
  const sy = Number(shoulder?.[1]) || 0;
  const sz = Number(shoulder?.[2]) || 0;
  const tx = Number(target?.[0]) || 0;
  const ty = Number(target?.[1]) || 0;
  const tz = Number(target?.[2]) || 0;

  const L1 = Math.max(1e-4, Number(upperLen) || 1e-4);
  const L2 = Math.max(1e-4, Number(lowerLen) || 1e-4);

  let dx = tx - sx;
  let dy = ty - sy;
  let dz = tz - sz;
  const origDist = Math.hypot(dx, dy, dz);
  let rawDist = origDist;
  let degenerate = false;

  // Guard degenerate zero-distance target by pushing along fallback direction.
  if (rawDist < 1e-5) {
    degenerate = true;
    dx = 0;
    dy = -1;
    dz = -1;
    rawDist = Math.SQRT2;
  }

  const maxReach = (L1 + L2) * 0.999;
  const minReach = Math.max(1e-3, Math.abs(L1 - L2) * 1.001);
  const clampedDist = clamp(origDist, minReach, maxReach);
  const clamped = degenerate || origDist > maxReach || origDist < minReach;

  const ux = dx / rawDist;
  const uy = dy / rawDist;
  const uz = dz / rawDist;

  res.target[0] = sx + ux * clampedDist;
  res.target[1] = sy + uy * clampedDist;
  res.target[2] = sz + uz * clampedDist;
  res.reachRatio = origDist / (L1 + L2);
  res.clamped = clamped;

  // Law of cosines: projection `a` along shoulder->target and perpendicular `h`.
  const a = (L1 * L1 - L2 * L2 + clampedDist * clampedDist) / (2 * clampedDist);
  const hSq = Math.max(0, L1 * L1 - a * a);
  const h = Math.sqrt(hSq);

  // Project poleDir orthogonal to the shoulder->target unit axis `u`.
  let px = Number(poleDir?.[0]) || 0;
  let py = Number(poleDir?.[1]);
  if (!Number.isFinite(py)) py = -1;
  let pz = Number(poleDir?.[2]) || 0;

  const pDotU = px * ux + py * uy + pz * uz;
  px -= pDotU * ux;
  py -= pDotU * uy;
  pz -= pDotU * uz;

  let pLen = Math.hypot(px, py, pz);
  if (pLen < 1e-5) {
    // Fallback perpendicular axis when poleDir is collinear with target axis.
    const refX = Math.abs(uy) < 0.9 ? 0 : 1;
    const refY = Math.abs(uy) < 0.9 ? -1 : 0;
    const refZ = 0;
    px = uy * refZ - uz * refY;
    py = uz * refX - ux * refZ;
    pz = ux * refY - uy * refX;
    pLen = Math.hypot(px, py, pz) || 1;
  }
  px /= pLen;
  py /= pLen;
  pz /= pLen;

  res.elbow[0] = sx + ux * a + px * h;
  res.elbow[1] = sy + uy * a + py * h;
  res.elbow[2] = sz + uz * a + pz * h;
  return res;
}

/**
 * Compute natural pianist upper-body sway from left/right wrist X positions
 * (in scene units) and musical energy `[0, 1]`.
 */
export function torsoSway(leftWristX, rightWristX, energy = 0, out = null) {
  const res = out || {
    leanX: 0,
    leanZ: 0,
    spineYaw: 0,
    spinePitch: 0,
    chestRoll: 0,
  };

  const lx = Number.isFinite(leftWristX) ? leftWristX : -SHOULDER_X_OFFSET;
  const rx = Number.isFinite(rightWristX) ? rightWristX : SHOULDER_X_OFFSET;
  const e = clamp(Number(energy) || 0, 0, 1);

  const midX = (lx + rx) * 0.5;
  const normX = Math.tanh(midX / 18);

  // Shift torso gently toward the active register so extreme bass/treble stays reachable.
  res.leanX = normX * 4.8;
  // Subtle forward engagement with playing energy (negative Z is toward keyboard).
  res.leanZ = -(0.6 + e * 1.4);
  // Spine yaw turns slightly toward the hand centroid (radians).
  res.spineYaw = -normX * 0.22;
  // Slight forward pitch while playing, deeper on energetic passages.
  res.spinePitch = 0.08 + e * 0.09;
  // Gentle lateral roll into the direction of travel.
  res.chestRoll = -normX * 0.11;
  return res;
}

/**
 * Compute pianist head gaze target and bounded neck yaw/pitch looking toward
 * the active playing region on the keyboard.
 */
export function headGazeTarget(leftWrist, rightWrist, activeWeight = 0.5, out = null) {
  const res = out || {
    targetX: 0,
    targetY: 0,
    targetZ: 1.5,
    yaw: 0,
    pitch: -0.35,
  };

  const w = clamp(Number(activeWeight), 0, 1);
  const lx = Number.isFinite(leftWrist?.[0]) ? leftWrist[0] : -SHOULDER_X_OFFSET;
  const rx = Number.isFinite(rightWrist?.[0]) ? rightWrist[0] : SHOULDER_X_OFFSET;
  const ly = Number.isFinite(leftWrist?.[1]) ? leftWrist[1] : 1.0;
  const ry = Number.isFinite(rightWrist?.[1]) ? rightWrist[1] : 1.0;
  const lz = Number.isFinite(leftWrist?.[2]) ? leftWrist[2] : 2.0;
  const rz = Number.isFinite(rightWrist?.[2]) ? rightWrist[2] : 2.0;

  const tx = lx * (1 - w) + rx * w;
  const ty = ly * (1 - w) + ry * w;
  const tz = lz * (1 - w) + rz * w;

  res.targetX = clamp(tx, KEYBOARD_X_MIN, KEYBOARD_X_MAX);
  res.targetY = clamp(ty, -2, 8);
  res.targetZ = clamp(tz, -4, 12);

  // Relative to seated head (~[0, 12, 22]) looking toward keyboard (~Z=1.5).
  const dz = Math.max(8, SHOULDER_Z - res.targetZ);
  res.yaw = clamp(-Math.atan2(res.targetX, dz) * 0.72, -0.52, 0.52);
  res.pitch = clamp(-0.32 + (res.targetY - 1.0) * 0.02, -0.55, 0.12);
  return res;
}

/**
 * Compute left/right ankle pitch (radians, positive = toe down) from live
 * piano pedal state `{ unaCorda, sostenuto, damper }` in `[0, 1]`.
 */
export function pedalFootAngles(pedals = null, out = null) {
  const res = out || {
    leftAnklePitch: 0,
    rightAnklePitch: 0,
    leftFootX: PEDAL_X.unaCorda,
    rightFootX: PEDAL_X.damper,
  };

  const unaCorda = clamp(Number(pedals?.unaCorda) || 0, 0, 1);
  const sostenuto = clamp(Number(pedals?.sostenuto) || 0, 0, 1);
  const damper = clamp(Number(pedals?.damper) || 0, 0, 1);

  const leftPress = Math.max(unaCorda, sostenuto);
  // Neutral ankle sits slightly raised above pedal; depressing tilts toe down (~15 deg).
  res.leftAnklePitch = -0.06 + leftPress * 0.26;
  res.rightAnklePitch = -0.06 + damper * 0.26;
  res.leftFootX = sostenuto > unaCorda ? PEDAL_X.sostenuto : PEDAL_X.unaCorda;
  res.rightFootX = PEDAL_X.damper;
  return res;
}

/**
 * Camera-preset occlusion policy so the character never blocks the keyboard in
 * overhead (`top`) or close-up (`close`) camera views, or when the user orbits
 * the camera right into the character's head.
 *
 * The character stays opaque everywhere: fading every material to 0.25 made a
 * freshly loaded avatar read as missing or ghosted, and translucent VRM skin
 * drew with sorting artefacts. Only the head is hidden when it would cover the
 * keys. Any other preset name (for example the free-orbit `free` state) shows
 * the whole character.
 */
export function characterVisibilityPolicy(presetName, cameraPos = null, headPos = null) {
  const preset = typeof presetName === 'string' ? presetName.toLowerCase() : 'perform';

  let showHead = true;
  let showTorso = true;
  const opacity = 1.0;

  if (preset === 'top') {
    // Overhead view needs an unobstructed view of all 88 keys.
    showHead = false;
    showTorso = false;
  } else if (preset === 'close') {
    showHead = false;
    showTorso = false;
  }

  // Distance-based near-clip protection during free orbit.
  if (cameraPos && headPos) {
    const dx = (cameraPos[0] || 0) - (headPos[0] || 0);
    const dy = (cameraPos[1] || 0) - (headPos[1] || 0);
    const dz = (cameraPos[2] || 0) - (headPos[2] || 0);
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 14) {
      showHead = false;
      if (dist < 9) showTorso = false;
    }
  }

  return {
    showCharacter: true,
    showHead,
    showTorso,
    opacity,
  };
}

/**
 * Coordinate visibility between the character rig and standalone `hands.js`.
 * When an active character rig provides fingers, standalone hand meshes are
 * suppressed while `hands.js` keeps running its wrist/finger contact solver.
 */
export function handReplacementMode(characterActive, characterHasFingers, userHandsVisible) {
  const active = Boolean(characterActive);
  const hasFingers = Boolean(characterHasFingers);
  const handsOn = Boolean(userHandsVisible);
  return {
    suppressStandaloneHands: active && hasFingers,
    driveHandsSolver: handsOn || active,
  };
}
