// Hands: chord model, two controllers, opacity control, and the facade the player talks to.
//
// Two controllers share one chord model:
//   - RiggedHand drives the generic-hand skeleton from public/hands/. It poses
//     bones through src/handrig.js and places the wrist from a contact solve.
//   - ProceduralHand keeps the original primitive hands. It stays available as
//     a fallback and as the A/B reference.
//
// Flags: ?hands=procedural skips the GLB load, ?hands=debug adds skeletons.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkeleton } from 'three/addons/utils/SkeletonUtils.js';
import { keyX, keyTopY, keyTopAtX, isBlack, keyStrikeRange } from './layout.js';
import { buildChords } from './chords.js';
import { buildHand, SKIN, NAIL, FAN_PER_UNIT, MAX_FAN } from './handprocedural.js';
import { createHandSkinMaterial } from './handmaterial.js';
import {
  SCALE, REST_CURLS, STRIKE_CURLS, TIP_PAD, buildRig, poseChain, solveContact,
  fingerTip, fingerTipInto, chooseFingers, placeFingers, reachRange,
  OUTER_SPLAY_MAX_RAD, MIN_TIP_GAP,
} from './handrig.js';
import {
  travelLead, easeInOut, blendPose,
  ANCHOR_ERROR_MAX, WRIST_SPRING_OMEGA, PRELIFT_CURLS,
  wristArcHeight, sampleWristPosition, sampleWristHermite, chordWaypointVelocity,
  stepCriticallyDamped, phalanxStrikeWeights,
  keyDipDepth, wristPressOffset, velocityStrikeScale,
  isFingerSustaining, transitionProgress, solveFingerAnchor, anchorReachWeight,
  wristShapingOffset,
  PHRASE_PEAK_MIN_RISE,
} from './motion.js';
import {
  FOREARM_LENGTH_M, FOREARM_WRIST_RADIUS_M, FOREARM_CUFF_RADIUS_M,
  FOREARM_OVAL_X, FOREARM_OVAL_Y,
  SUIT_SLEEVE_PALETTE, SUIT_BUTTON_RADIUS_M, SUIT_BUTTON_THICKNESS_M,
  MAX_WRIST_YAW, shoulderWristYaw, chordGeometryWristYaw,
  detectArpeggioFrames, stabilizeArpeggioWrist,
  blackKeyWristPitch, forearmFadeAlpha, suitButtonTransforms,
  stabilizePhraseWristZ, forearmRotation, smoothForearmRoll, FOREARM_ROLL_OMEGA,
  rotateWristOffset, wristRotationCompensation,
  SYMPATHETIC_PHALANX_WEIGHTS, SYMPATHETIC_MIN_CLEARANCE,
  sympatheticFingerCoupling, clampSympatheticByClearance,
  ANTICIPATION_SPREAD_GAIN, ANTICIPATION_MAX_ABD_DELTA,
  CROSSING_WRIST_ARCH_Y, CROSSING_PRONATION_RAD, CROSSING_THUMB_TUCK_RAD,
  HOLD_BREATH_MIN_DURATION_S,
  fingerAnticipationWeight, crossingPrepEnvelope, detectScaleCrossing,
  fingerTouchProfile, wristHoldFollowThrough, idleFingerHoldRelaxation,
} from './handpolicy.js';
import { DEFAULT_MODEL_OPACITY, clampOpacity, formatOpacityPercent } from './pianopolicy.js';

// Scene forward, the axis a palm rolls about.
const FORWARD_AXIS = new THREE.Vector3(0, 0, 1);
const UP_AXIS = new THREE.Vector3(0, 1, 0);
const RIGHT_AXIS = new THREE.Vector3(1, 0, 0);

// 1x64 vertical alpha gradient so the lower forearm fades smoothly into the backdrop.
function buildForearmAlphaMap() {
  const height = 64;
  const data = new Uint8Array(height * 4);
  for (let y = 0; y < height; y++) {
    // CylinderGeometry UV v=1 at top (wrist) and v=0 at bottom (cuff end).
    const t = 1 - y / (height - 1);
    const a = Math.round(forearmFadeAlpha(t, 1) * 255);
    const idx = y * 4;
    data[idx] = a;
    data[idx + 1] = a;
    data[idx + 2] = a;
    data[idx + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, 1, height, THREE.RGBAFormat);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

// Dedicated black tailored suit jacket sleeve and glossy cuff-button materials.
function createSuitSleeveMaterial(alphaMap) {
  const mat = new THREE.MeshPhysicalMaterial({
    color: SUIT_SLEEVE_PALETTE.fabricHex,
    roughness: SUIT_SLEEVE_PALETTE.fabricRoughness,
    metalness: SUIT_SLEEVE_PALETTE.fabricMetalness,
    sheen: SUIT_SLEEVE_PALETTE.fabricSheen,
    sheenRoughness: SUIT_SLEEVE_PALETTE.fabricSheenRoughness,
    sheenColor: new THREE.Color(SUIT_SLEEVE_PALETTE.fabricSheenHex),
    alphaMap,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  mat.mrtNode = null;
  return mat;
}

function createSuitButtonMaterial() {
  const mat = new THREE.MeshPhysicalMaterial({
    color: SUIT_SLEEVE_PALETTE.buttonHex,
    roughness: SUIT_SLEEVE_PALETTE.buttonRoughness,
    metalness: SUIT_SLEEVE_PALETTE.buttonMetalness,
    clearcoat: SUIT_SLEEVE_PALETTE.buttonClearcoat,
    clearcoatRoughness: SUIT_SLEEVE_PALETTE.buttonClearcoatRoughness,
  });
  mat.mrtNode = null;
  return mat;
}

// Tailored black suit jacket sleeve in rig metre space with a crisp cuff hem
// and 4 glossy cuff buttons along the outer (ulnar/pinky) seam.
function buildForearmMesh(rig, sleeveMat, buttonMat) {
  const group = new THREE.Group();
  group.name = 'forearm-suit-sleeve';

  const sleeveGeo = new THREE.CylinderGeometry(
    FOREARM_WRIST_RADIUS_M,
    FOREARM_CUFF_RADIUS_M,
    FOREARM_LENGTH_M,
    24,
    1,
    true,
  );
  sleeveGeo.scale(FOREARM_OVAL_X, 1, FOREARM_OVAL_Y);
  // Shift top cap (y = +L/2) to origin so the sleeve extends along -Y.
  sleeveGeo.translate(0, -FOREARM_LENGTH_M * 0.5, 0);

  const sleeve = new THREE.Mesh(sleeveGeo, sleeveMat);
  sleeve.name = 'suit-sleeve-fabric';
  sleeve.castShadow = false;
  sleeve.receiveShadow = true;
  sleeve.frustumCulled = false;
  group.add(sleeve);

  // Subtle rounded cuff hem right at the wrist opening so the sleeve reads tailored.
  const hemGeo = new THREE.TorusGeometry(FOREARM_WRIST_RADIUS_M, 0.0022, 8, 24);
  hemGeo.rotateX(Math.PI / 2);
  hemGeo.scale(FOREARM_OVAL_X, 1, FOREARM_OVAL_Y);
  const hem = new THREE.Mesh(hemGeo, sleeveMat);
  hem.name = 'suit-sleeve-hem';
  hem.castShadow = false;
  hem.receiveShadow = true;
  hem.frustumCulled = false;
  group.add(hem);

  // Four glossy cuff buttons along the outer ulnar (pinky-side) seam.
  if (buttonMat) {
    const ulnarSign = -(rig.thumbSign || -1);
    const btnGeo = new THREE.CylinderGeometry(
      SUIT_BUTTON_RADIUS_M,
      SUIT_BUTTON_RADIUS_M * 1.06,
      SUIT_BUTTON_THICKNESS_M,
      14,
    );
    const up = new THREE.Vector3(0, 1, 0);
    const nrm = new THREE.Vector3();
    for (const [idx, b] of suitButtonTransforms(ulnarSign).entries()) {
      const btn = new THREE.Mesh(btnGeo, buttonMat);
      btn.name = `suit-cuff-button-${idx + 1}`;
      btn.position.set(b.position[0], b.position[1], b.position[2]);
      nrm.set(b.normal[0], b.normal[1], b.normal[2]).normalize();
      btn.quaternion.setFromUnitVectors(up, nrm);
      btn.castShadow = false;
      btn.receiveShadow = true;
      btn.frustumCulled = false;
      group.add(btn);
    }
  }

  // Map cylinder +Y to rig.forward (so -Y extends behind wrist),
  // +X to rig.lateral, and +Z to -rig.normal (back of hand).
  const basis = new THREE.Matrix4().makeBasis(
    new THREE.Vector3().fromArray(rig.lateral),
    new THREE.Vector3().fromArray(rig.forward),
    new THREE.Vector3().fromArray(rig.normal).negate(),
  );
  group.quaternion.setFromRotationMatrix(basis);
  const wristLocal = rig.worldPos.get('wrist');
  if (wristLocal) group.position.fromArray(wristLocal);
  return group;
}
const SHADOW_OPACITY_THRESHOLD = 0.25;
const OPACITY_STYLE_ID = 'model-opacity-styles';

const params = new URLSearchParams(
  typeof window !== 'undefined' && window.location ? window.location.search : '',
);
const flag = params.get('hands') || 'rigged';
const USE_PROCEDURAL = flag === 'procedural';
const SHOW_SKELETON = flag === 'debug';

// Strike curls live in handrig so the solver and the pose share one source.
const STRIKE_CURL = STRIKE_CURLS;

function ensureOpacityStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(OPACITY_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = OPACITY_STYLE_ID;
  style.textContent = [
    '.opacity-control { display: block; margin: 8px 0 4px; font-size: 12px; color: var(--muted); }',
    '.opacity-control .opacity-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 3px; }',
    '.opacity-control .val { font-variant-numeric: tabular-nums; color: var(--text); font-size: 11px; }',
    '.opacity-control input[type="range"] { width: 100%; accent-color: var(--accent); margin: 0; }',
    '.opacity-control.indented { margin: 2px 0 8px 20px; }',
  ].join('\n');
  document.head.appendChild(style);
}

// Quaternion from a row-major 3x3 rotation matrix.
function quatFromMatrix(m) {
  const matrix = new THREE.Matrix4().set(
    m[0], m[1], m[2], 0,
    m[3], m[4], m[5], 0,
    m[6], m[7], m[8], 0,
    0, 0, 0, 1,
  );
  return new THREE.Quaternion().setFromRotationMatrix(matrix);
}

// --- Chords ---------------------------------------------------------------
// The grouping lives in src/chords.js so Node tests can import it.
// Re-export keeps the previous public surface so existing importers do not break.
export { buildChords } from './chords.js';

// --- Procedural controller (fallback) -------------------------------------
class ProceduralHand {
  constructor(side, materials = {}) {
    const built = buildHand(side, materials);
    this.kind = 'procedural';
    this.root = built.root;
    this.fingers = built.fingers;
    this.side = side;
    this.chords = [];
    this.pos = new THREE.Vector3(0, 3, 9);
    this.vel = new THREE.Vector3();
    this.spread = 1;
    this.tipPositions = new Float32Array(15);
    this.tipPositions.fill(Number.NaN);
    this._procTipVec = new THREE.Vector3();
    this.bob = Math.random() * 6;
    this.idx = 0;
    this.visible = true;
  }

  load(notes, hand) {
    this.chords = buildChords(notes, hand);
    this.idx = 0;
    if (this.chords.length) {
      this.pos.set(this.chords[0].wristX, 3, this.chords[0].strikeZ + 4.7);
    }
  }

  seek(t) {
    this.idx = 0;
    while (this.idx + 1 < this.chords.length && this.chords[this.idx + 1].time <= t + 0.12) this.idx++;
    const c = this.chords[this.idx];
    if (c) {
      this.pos.set(c.wristX, c.keyTop + 2.15, c.strikeZ + 4.7);
      this.vel.set(0, 0, 0);
      this.spread = c.spread;
    }
  }

  update(t, dt) {
    while (this.idx + 1 < this.chords.length && this.chords[this.idx + 1].time <= t + 0.12) this.idx++;
    const c = this.chords[this.idx];
    if (!c) { this.root.visible = false; return; }
    this.root.visible = this.visible;
    const active = t >= c.time - 0.04 && t <= c.end + 0.1;
    const next = this.chords[this.idx + 1];

    // Anticipatory lift: raise the wrist while travelling a long way.
    const travel = next ? Math.abs(next.wristX - c.wristX) : 0;
    const lift = active ? 0 : Math.min(1.2, travel * 0.12);

    const targetX = c.wristX;
    const targetZ = c.strikeZ + 4.7;
    const targetY = c.keyTop + 2.15 + lift + (active ? -0.25 : 0.15);

    // Critically-damped spring toward the target (fast, natural settle).
    const w = 14;
    const acc = new THREE.Vector3(
      (targetX - this.pos.x) * w * w - this.vel.x * 2 * w,
      (targetY - this.pos.y) * w * w - this.vel.y * 2 * w,
      (targetZ - this.pos.z) * w * w - this.vel.z * 2 * w,
    );
    this.vel.addScaledVector(acc, dt);
    this.pos.addScaledVector(this.vel, dt);

    this.spread += (c.spread - this.spread) * Math.min(1, dt * 10);
    const bob = Math.sin(t * 1.7 + this.bob) * 0.05;
    this.root.position.set(this.pos.x, this.pos.y + bob, this.pos.z);
    this.root.rotation.z = THREE.MathUtils.clamp(-this.vel.x * 0.02, -0.18, 0.18) * this.side;
    this.root.rotation.y = THREE.MathUtils.clamp(this.vel.x * 0.015, -0.15, 0.15) * this.side;
    this.root.rotation.x = active ? 0.06 : 0.0;

    this._curl(t, dt, c, active);
  }

  _curl(t, dt, c, active) {
    for (const f of [1, 2, 3, 4, 5]) {
      const finger = this.fingers[f];
      const note = c.fingers[f];
      const striking = active && note && t >= note.time - 0.03;
      const joints = finger.joints;
      const rest = finger.rest;
      if (finger.isThumb) {
        // Aim the thumb at its key when it plays; tuck it back at rest. The
        // base joint stays put, so the thumb swings instead of sliding out of
        // the palm.
        const thumb = joints[0];
        thumb.position.x = -1.95 * this.side;
        if (striking) {
          const base = thumb.getWorldPosition(new THREE.Vector3());
          const target = new THREE.Vector3(keyX(note.midi), keyTopY(note.midi) + 0.12, isBlack(note.midi) ? 0.1 : 1.9);
          const dir = target.sub(base).normalize();
          const inv = this.root.getWorldQuaternion(new THREE.Quaternion()).invert();
          dir.applyQuaternion(inv);
          const aim = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, -1), dir);
          thumb.quaternion.slerp(aim, Math.min(1, dt * 16));
        } else {
          const yaw = this.side * (0.5 + (this.spread - 1) * 0.25);
          const restQ = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.4, yaw, this.side * -0.2));
          thumb.quaternion.slerp(restQ, Math.min(1, dt * 8));
        }
        const dip = striking ? 0.3 : 0;
        finger.curl[1] += (rest[1] + dip - finger.curl[1]) * Math.min(1, dt * 16);
        joints[1].rotation.x = -finger.curl[1];
      } else {
        for (let k = 0; k < joints.length; k++) {
          const dip = striking ? (k === 0 ? 0.32 : k === 1 ? 0.42 : 0.3) : 0;
          const target = rest[k] + dip;
          finger.curl[k] += (target - finger.curl[k]) * Math.min(1, dt * (striking ? 26 : 12));
          joints[k].rotation.x = -finger.curl[k];
        }
        // Fan the finger at its knuckle. The knuckle keeps its place, so the
        // palm holds its width while the finger opens away from the others.
        const baseX = { 2: -1.0, 3: 0.0, 4: 1.0, 5: 2.0 }[f];
        finger.mcp.position.x = baseX * this.side;
        const fan = THREE.MathUtils.clamp(
          (baseX - 0.5) * (this.spread - 1) * FAN_PER_UNIT, -MAX_FAN, MAX_FAN);
        finger.mcp.rotation.y = -fan * this.side;
      }
    }
    this.root.updateMatrixWorld(true);
    for (let i = 0; i < 5; i++) {
      const finger = this.fingers[i + 1];
      const leaf = finger?.joints?.[finger.joints.length - 1];
      if (leaf) {
        leaf.getWorldPosition(this._procTipVec);
        this.tipPositions[i * 3] = this._procTipVec.x;
        this.tipPositions[i * 3 + 1] = this._procTipVec.y;
        this.tipPositions[i * 3 + 2] = this._procTipVec.z;
      } else {
        this.tipPositions[i * 3] = Number.NaN;
        this.tipPositions[i * 3 + 1] = Number.NaN;
        this.tipPositions[i * 3 + 2] = Number.NaN;
      }
    }
  }
}

// --- Rigged controller ----------------------------------------------------
// Issue #109: the sustaining-tip anchor used to drop in a single frame at note
// release, snapping a held fingertip up to ~3.7 u in one 60 fps step. The pin
// now fades out across the last ANCHOR_FADE_S of the held note: _pose blends
// the solved pin toward the strike pose with this weight, so the tip leaves the
// key over several frames.
const ANCHOR_FADE_S = 0.08;

// End time of a note, mirroring motion.js noteEndTime (kept private there).
function noteEndForFade(note) {
  if (!note) return -Infinity;
  if (Number.isFinite(note.end)) return note.end;
  if (Number.isFinite(note.time) && Number.isFinite(note.duration)) return note.time + note.duration;
  return -Infinity;
}

/**
 * Weight of the sustaining fingertip anchor solve at song time `t` for
 * `finger` during chord transition `tr` (`{ from, to }`): 1 while the note is
 * held, smoothstep-ramped to 0 across the final ANCHOR_FADE_S before the held
 * note ends. Mirrors the striking/sustaining predicates of `_sustainedAnchor`
 * (and `_curl`) so the hard-null strike case keeps priority and the two never
 * disagree about which note is sustaining.
 */
export function sustainingAnchorWeight(tr, finger, t) {
  const c = tr?.to;
  if (!c) return 0;
  const prev = tr.from !== c ? tr.from : null;
  const note = c.fingers?.[finger];
  const active = t >= c.time - 0.04 && t <= c.end + 0.1;
  const sustainingCurrent = isFingerSustaining(c, finger, t);
  const striking = active && note && t >= note.time - 0.03
    && (sustainingCurrent || t <= note.time + 0.06);
  if (striking) return 0;
  let end = -Infinity;
  if (prev) {
    if (isFingerSustaining(prev, finger, t)) {
      end = noteEndForFade(prev.fingers?.[finger]);
    } else if (prev.sustained?.[finger]
      && isFingerSustaining({ fingers: prev.sustained }, finger, t)) {
      end = noteEndForFade(prev.sustained[finger]);
    }
  }
  if (!Number.isFinite(end) && c.sustained?.[finger]
    && isFingerSustaining({ fingers: c.sustained }, finger, t)) {
    end = noteEndForFade(c.sustained[finger]);
  }
  // Issue #109: _sustainedAnchor drops the anchor as soon as the new chord's
  // note strikes (t >= note.time - 0.03), not when the held note ends. Fading
  // out at the held note's end would still leave weight > 0 on the drop frame,
  // snapping the tip. Cap the fade at that cancel time so it reaches ~0 first.
  let fadeEnd = end;
  if (note && Number.isFinite(note.time) && t <= note.time + 0.06) {
    fadeEnd = Math.min(end, note.time - 0.03);
  }
  if (!Number.isFinite(fadeEnd) || t >= fadeEnd) return 0;
  const fadeStart = fadeEnd - ANCHOR_FADE_S;
  if (t <= fadeStart) return 1;
  const u = (fadeEnd - t) / ANCHOR_FADE_S;
  return u * u * (3 - 2 * u);
}

export class RiggedHand {
  constructor(side, gltf, { skin = SKIN, forearm = null, button = null } = {}) {
    this.kind = 'rigged';
    this.side = side === 'R' ? 1 : -1;
    this.chords = [];
    this.pos = new THREE.Vector3(0, 3, 9);
    this.vel = new THREE.Vector3();
    this.bob = Math.random() * 6;
    this.idx = 0;
    this.visible = true;

    this.root = new THREE.Group();
    // Bones stay in metres; the group scales the whole rig into scene units.
    this.root.scale.setScalar(SCALE);
    const model = cloneSkeleton(gltf.scene);
    this._skinnedMeshes = [];
    model.traverse((o) => {
      if (o.isMesh || o.isSkinnedMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
        o.frustumCulled = false;
        o.material = skin;
        if (o.isSkinnedMesh) this._skinnedMeshes.push(o);
      }
    });
    this.root.add(model);

    // Read the bind pose off the loaded skeleton. Joints are in metres, in
    // armature space; handrig converts them to scene units.
    const joints = [];
    this.bones = {};
    model.traverse((o) => {
      if (!o.isBone) return;
      this.bones[o.name] = o;
      joints.push({
        name: o.name,
        parent: o.parent && o.parent.isBone ? o.parent.name : null,
        translation: o.position.toArray(),
        rotation: o.quaternion.toArray(),
      });
    });
    if (joints.length < 20) throw new Error(`hand-${side} skeleton has ${joints.length} joints`);

    this.rig = buildRig({ source: `hand-${side}`, joints });
    this.calibration = quatFromMatrix(this.rig.rotation);
    this._invCalibration = this.calibration.clone().invert();
    this._sceneTilt = new THREE.Quaternion();
    this.wristModel = new THREE.Vector3()
      .fromArray(this.rig.worldPos.get('wrist'))
      .multiplyScalar(SCALE);
    this.tilt = new THREE.Quaternion();
    this.rollQuat = new THREE.Quaternion();
    this._yawQuat = new THREE.Quaternion();
    this._pitchQuat = new THREE.Quaternion();
    this._extraQuat = new THREE.Quaternion();
    this._invExtraQuat = new THREE.Quaternion();
    this._anchorRel = new THREE.Vector3();
    this._anchorTarget = [0, 0, 0];
    this._activeAnchors = { 1: null, 2: null, 3: null, 4: null, 5: null };
    this._anchorWeight = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    this._lastPinnedCurls = { 1: null, 2: null, 3: null, 4: null, 5: null };
    this._lastPinnedAbd = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    this._lastAnchorChord = null;
    this._lastAnchorTime = NaN;
    this._target = new THREE.Vector3();
    this._offset = new THREE.Vector3();
    this._tiltEuler = new THREE.Euler();
    this._tiltY = 0;
    this._tiltZ = 0;
    this._hermitePos = [0, 0, 0];
    this._hermiteVel = [0, 0, 0];
    this._idleHoverY = 0;
    this._idleHoverVy = 0;
    // Issue #204 Phase 2: scratch state for the inter-chord curvilinear wrist
    // shaping so RiggedHand.update() allocates nothing per frame.
    this._shapeOut = new Float32Array(3);
    this._shapeY = 0;
    this._shapeZ = 0;
    // Zero-allocation scratch for the per-frame transition descriptor and the
    // two critically damped spring steps (idle hover, forearm roll).
    this._tr = { from: null, to: null, s: 1, lead: 0 };
    this._hoverScratch = new Float64Array(2);
    this._rollScratch = new Float64Array(2);
    // Phase 1 natural-finger scratch buffers (zero hot-path allocations).
    this._fingerWeights = new Float32Array(5);
    this._fingerPreLifts = new Float32Array(5);
    this._activeMask = new Uint8Array(5);
    this._fingerMode = new Uint8Array(5);
    this._sympOut = new Float32Array(5);
    this._phalanxW = [
      new Float32Array(3),
      new Float32Array(3),
      new Float32Array(3),
      new Float32Array(3),
      new Float32Array(3),
    ];
    this._phalanxMeta = { preLift: 0, baseWeight: 0 };
    this._sympBaseCurls = [
      new Float32Array(2),
      new Float32Array(3),
      new Float32Array(3),
      new Float32Array(3),
      new Float32Array(3),
    ];
    this._sympCandCurls = [
      new Float32Array(2),
      new Float32Array(3),
      new Float32Array(3),
      new Float32Array(3),
      new Float32Array(3),
    ];
    this._sympTipBuf = new Float32Array(3);
    this._sympTipVec = new THREE.Vector3();
    this._sympApplied = new Float32Array(5);
    this._poseAbduction = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    // Phase 2 crossing kinematics scalars (zero hot-path allocations).
    this._crossingArchY = 0;
    this._crossingPronation = 0;
    this._crossingThumbTuck = 0;
    // Phase 3 articulation & hold drop-roll breathing scratch buffers (zero hot-path allocations).
    this._touchProfile = { preLiftScale: 1, archBias: 0, releaseScale: 1, wristDropDip: 0 };
    this._fingerArchBias = new Float32Array(5);
    this._holdBreathBuf = [0, 0];
    this._holdBreathY = 0;
    this._holdBreathPitch = 0;
    this._holdIdleRelax = 0;
    this._forteDropY = 0;
    this._staccatoReboundY = 0;
    this._holdBasePitchQuat = new THREE.Quaternion();
    this._holdBaseQuat = new THREE.Quaternion();
    this._holdAnchorTipBuf = new Float32Array(3);
    this._holdAnchorVec = new THREE.Vector3();
    this.roll = 0;
    this._rollPos = 0;
    this._rollVel = 0;
    this.wristYaw = 0;
    this.wristPitch = 0;
    this.palmRelax = 0;
    // Phase 4: preallocated world-space fingertip positions (5 fingers x [x, y, z]).
    this.tipPositions = new Float32Array(15);
    this.tipPositions.fill(Number.NaN);
    this._tipWorldBuf = new Float32Array(3);
    this._tipWorldVec = new THREE.Vector3();
    this._basePoseAbduction = new Float32Array(6);

    if (forearm) {
      this.forearm = buildForearmMesh(this.rig, forearm, button);
      model.add(this.forearm);
    }

    this.curls = {};
    for (const finger of [1, 2, 3, 4, 5]) this.curls[finger] = REST_CURLS[finger].slice();
    this.abduction = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };

    if (SHOW_SKELETON) {
      this.helper = new THREE.SkeletonHelper(model);
      this.helper.material.depthTest = false;
      this.root.add(this.helper);
    }
  }

  load(notes, hand) {
    this.chords = buildChords(notes, hand);
    this.idx = 0;

    // Track active sustaining notes across chords so overlapping voices anchor
    // the wrist solve and record world-space fingertip targets without gating travel.
    const activeNotes = new Map();
    const isRight = hand === 'R';
    const tmpYaw = new THREE.Quaternion();
    const tmpPitch = new THREE.Quaternion();
    const tmpRoll = new THREE.Quaternion();
    const tmpExtra = new THREE.Quaternion();
    const tmpVec = new THREE.Vector3();

    // Solve each chord once: wrist position plus per-finger abduction.
    for (const c of this.chords) {
      // The beam search picks fingers by a generic hand model. Where this rig
      // cannot span the keys with that choice, spread the notes over a wider
      // finger set instead of leaving the thumb short of its key.
      const ordered = Object.values(c.fingers).sort((a, b) => a.midi - b.midi);
      const midis = ordered.map((n) => n.midi);
      const chosen = chooseFingers(this.rig, midis, hand, ordered.map((n) => n.finger));
      if (chosen.some((f, i) => f !== ordered[i].finger)) {
        c.fingers = {};
        ordered.forEach((n, i) => { n.finger = chosen[i]; c.fingers[chosen[i]] = n; });
      }

      // Collect fingers still sustaining from earlier chords and not re-struck here.
      const sustained = {};
      for (const [f, info] of activeNotes.entries()) {
        const n = info.note;
        const nEnd = Number.isFinite(n.end) ? n.end : (n.time + (n.duration || 0));
        if (nEnd <= c.time + 0.015) {
          activeNotes.delete(f);
          continue;
        }
        if (!c.fingers[f]) sustained[f] = info;
      }

      // Solve at the strike pose, so a pressed finger meets the key surface and
      // the relaxed pose rests just above it.
      const struckEntries = Object.entries(c.fingers).map(([finger, note]) => ({
        finger: Number(finger),
        midi: note.midi,
        curls: REST_CURLS[finger].map((v, i) => v + STRIKE_CURL[finger][i]),
      }));

      // Include reachable sustaining fingers in the contact solve so overlapping
      // inner voices do not yank the wrist out of reach of a held key.
      const sustainedEntries = [];
      for (const [f, info] of Object.entries(sustained)) {
        const fn = Number(f);
        const m = info.note.midi;
        let orderOk = true;
        for (const se of struckEntries) {
          const bad = isRight
            ? ((fn < se.finger && m > se.midi) || (fn > se.finger && m < se.midi))
            : ((fn < se.finger && m < se.midi) || (fn > se.finger && m > se.midi));
          if (bad) { orderOk = false; break; }
        }
        if (orderOk) {
          sustainedEntries.push({
            finger: fn,
            midi: m,
            curls: REST_CURLS[fn].map((v, i) => v + STRIKE_CURL[fn][i]),
          });
        }
      }

      let entries = struckEntries;
      let solve = solveContact(this.rig, struckEntries);
      if (sustainedEntries.length) {
        const combined = [...struckEntries, ...sustainedEntries].sort((a, b) => a.finger - b.finger);
        const combSolve = solveContact(this.rig, combined);
        if (combSolve.maxResidual <= Math.max(1.2, solve.maxResidual + 0.8)) {
          entries = combined;
          solve = combSolve;
        }
      }

      c.entries = entries;
      c.solve = solve;
      c.sustained = {};
      for (const [f, info] of Object.entries(sustained)) c.sustained[f] = info.note;
      c.hasSustained = Object.keys(c.sustained).length > 0;

      // Each tip clears its OWN key, not the highest key of the chord: a
      // thumb on a white key must not be lifted to the height of a black one.
      const base = Math.max(solve.wrist[1], c.keyTop + 1.6);
      const lift = Math.max(0, ...solve.tips.map((tip, i) =>
        keyTopY(entries[i].midi) + 0.02 - tip[1]));
      c.lift = lift + (base - solve.wrist[1]);

      // Keep wrist Z aligned with sustaining fingers' pinned world anchors,
      // clamped so every newly struck finger remains inside its key strike zone.
      let wristZ = solve.wrist[2];
      if (sustainedEntries.length) {
        let dzSum = 0;
        let dzCount = 0;
        for (const se of sustainedEntries) {
          const idxInEntries = entries.findIndex((e) => e.finger === se.finger);
          const anchor = sustained[se.finger]?.anchorWorld;
          if (idxInEntries >= 0 && anchor && solve.tips[idxInEntries]) {
            dzSum += anchor[2] - solve.tips[idxInEntries][2];
            dzCount++;
          }
        }
        if (dzCount > 0) {
          let dz = dzSum / dzCount;
          for (const se of struckEntries) {
            const idxInEntries = entries.findIndex((e) => e.finger === se.finger);
            if (idxInEntries < 0 || !solve.tips[idxInEntries]) continue;
            const tipZ = solve.tips[idxInEntries][2];
            const [zMin, zMax] = keyStrikeRange(se.midi);
            dz = Math.max(zMin - 0.6 - tipZ, Math.min(zMax + 0.3 - tipZ, dz));
          }
          wristZ += dz;
        }
      }
      const baseWrist = [solve.wrist[0], base + lift, wristZ];
      c._baseWrist = baseWrist;
      // The strike pose the solve settled on, so the rendered curl matches it.
      c.strikeCurls = solve.curls;
      // Resting fingers straighten to hover above the keys beneath them.
      c.idleCurls = solve.idleCurls;
      // Shoulder-anchored radial/ulnar wrist yaw + diagonal chord-geometry yaw
      // (clamped to ±(MAX_WRIST_YAW + 0.08)) and subtle black-key pitch.
      const yawLimit = MAX_WRIST_YAW + 0.08;
      const combinedYaw = shoulderWristYaw(baseWrist[0], this.side)
        + chordGeometryWristYaw(entries, this.side);
      c.wristYaw = Math.max(-yawLimit, Math.min(yawLimit, combinedYaw)) || 0;
      let blackCount = 0;
      for (const e of entries) if (isBlack(e.midi)) blackCount++;
      c.wristPitch = blackKeyWristPitch(entries.length ? blackCount / entries.length : 0);

      // Compensate wrist position for post-solve yaw/pitch so rotating the
      // hand around the wrist keeps the fingertips anchored on their keys.
      const unrolledOffsets = entries.map((e) => {
        const curls = (solve.curls && solve.curls[e.finger]) || e.curls;
        return fingerTip(this.rig, e.finger, curls, solve.spread[e.finger] || 0, 0);
      });
      const solvedOffsets = entries.map((e) => {
        const curls = (solve.curls && solve.curls[e.finger]) || e.curls;
        return fingerTip(this.rig, e.finger, curls, solve.spread[e.finger] || 0, solve.roll || 0);
      });
      c._unrolledOffsets = unrolledOffsets;
      c._solvedOffsets = solvedOffsets;
      const initRotOffsets = unrolledOffsets.map((off) =>
        rotateWristOffset(off, c.wristYaw, c.wristPitch, (solve.roll || 0) * this.rig.rollSign),
      );
      const initComp = wristRotationCompensation(solvedOffsets, initRotOffsets);
      c.wrist = new THREE.Vector3(
        baseWrist[0] + initComp[0],
        baseWrist[1] + initComp[1],
        baseWrist[2] + initComp[2],
      );

      // Pre-compute chord velocity & black-key profile for key-dip tracking.
      const chordNotes = Object.values(c.fingers);
      const velSum = chordNotes.reduce((acc, n) => acc + (Number.isFinite(n.velocity) ? n.velocity : 0.8), 0);
      c.avgVelocity = chordNotes.length ? velSum / chordNotes.length : 0.8;
      c.allBlack = chordNotes.length > 0 && chordNotes.every((n) => isBlack(n.midi));
      c.pressDip = Math.max(TIP_PAD, keyDipDepth(c.avgVelocity, c.allBlack) * 0.55);

      // Record preliminary world-space fingertip anchors for Loop 1 sustain Z alignment.
      tmpYaw.setFromAxisAngle(UP_AXIS, c.wristYaw || 0);
      tmpPitch.setFromAxisAngle(RIGHT_AXIS, c.wristPitch || 0);
      tmpRoll.setFromAxisAngle(FORWARD_AXIS, (solve.roll || 0) * this.rig.rollSign);
      tmpExtra.copy(tmpYaw).multiply(tmpPitch).multiply(tmpRoll);
      for (const [f, n] of Object.entries(c.fingers)) {
        const fn = Number(f);
        const scale = velocityStrikeScale(n.velocity);
        const rest = (c.idleCurls && c.idleCurls[fn]) || REST_CURLS[fn];
        const baseStrike = (c.strikeCurls && c.strikeCurls[fn]) || rest.map((v, i) => v + STRIKE_CURL[fn][i]);
        const strikeCurl = baseStrike.map((v, i) => rest[i] + (v - rest[i]) * scale);
        const tipLocal = fingerTip(this.rig, fn, strikeCurl, solve.spread[fn] || 0, 0);
        tmpVec.fromArray(tipLocal).applyQuaternion(tmpExtra);
        const anchor = [
          c.wrist.x + tmpVec.x,
          c.wrist.y - c.pressDip + tmpVec.y,
          c.wrist.z + tmpVec.z,
        ];
        activeNotes.set(fn, { note: n, anchorWorld: anchor });
      }
    }

    // Phase 3 & 4: bidirectional forearm pronation/supination (phrase-smoothed),
    // exact wrist-pivot compensation for (yaw, pitch, totalRoll), and
    // phrase-level wrist-Z stabilization (250 ms window).
    // Computed before Hermite waypoint velocities so Z tangents match the
    // stabilized plane and update()/_pose() allocate nothing per frame.
    if (this.chords.length) {
      const pinZFlags = this.chords.map((c, i) => {
        const next = i + 1 < this.chords.length ? this.chords[i + 1] : null;
        let sustainsNext = false;
        if (next) {
          for (const n of Object.values(c.fingers)) {
            if (noteEndForFade(n) > next.time + 0.015) { sustainsNext = true; break; }
          }
        }
        return Object.keys(c.sustained || {}).length > 0 || sustainsNext;
      });

      // Phase 1 (#204): broken-chord / arpeggio hand-frame stabilization.
      // Pulls wrist X/Z toward the arpeggio frame centroid while clamping strictly
      // inside each chord's reachRange() and keyStrikeRange(), then re-places
      // finger abductions so fingertips stay locked on their key strike points.
      const arpeggioFrames = detectArpeggioFrames(this.chords, this.side);
      if (arpeggioFrames.length) {
        const arpInput = this.chords.map((c, i) => ({
          wristX: c._baseWrist[0],
          wristZ: c._baseWrist[2],
          pinZ: pinZFlags[i],
          entries: c.entries,
        }));
        const arpStable = stabilizeArpeggioWrist(arpInput, arpeggioFrames, (_desc, i) => {
          const c = this.chords[i];
          const midis = c.entries.map((e) => e.midi);
          const fingers = c.entries.map((e) => e.finger);
          const r = reachRange(this.rig, midis, fingers);
          let zMin = -Infinity;
          let zMax = Infinity;
          for (let k = 0; k < c.entries.length; k++) {
            const [rMin, rMax] = keyStrikeRange(c.entries[k].midi);
            const tipZ = c._baseWrist[2] + c._solvedOffsets[k][2];
            const dzMin = (rMin - 0.35) - tipZ;
            const dzMax = (rMax + 0.25) - tipZ;
            if (c._baseWrist[2] + dzMin > zMin) zMin = c._baseWrist[2] + dzMin;
            if (c._baseWrist[2] + dzMax < zMax) zMax = c._baseWrist[2] + dzMax;
          }
          return {
            xMin: r.lo <= r.hi ? r.lo : c._baseWrist[0],
            xMax: r.lo <= r.hi ? r.hi : c._baseWrist[0],
            zMin: zMin <= zMax ? zMin : c._baseWrist[2],
            zMax: zMin <= zMax ? zMax : c._baseWrist[2],
          };
        });
        const yawLimit = MAX_WRIST_YAW + 0.08;
        for (let i = 0; i < this.chords.length; i++) {
          const c = this.chords[i];
          const nextX = arpStable[i].wristX;
          const nextZ = arpStable[i].wristZ;
          if (Math.abs(nextX - c._baseWrist[0]) > 1e-5 || Math.abs(nextZ - c._baseWrist[2]) > 1e-5) {
            c._baseWrist[0] = nextX;
            c._baseWrist[2] = nextZ;
            const items = c.entries.map((e) => ({
              finger: e.finger,
              midi: e.midi,
              curls: (c.strikeCurls && c.strikeCurls[e.finger]) || e.curls,
            }));
            const spread = placeFingers(
              this.rig, items, c.solve.roll || 0, c._baseWrist[0], c.solve.palmRelax || 0,
            );
            c.solve.spread = spread.abduction;
            const combinedYaw = shoulderWristYaw(c._baseWrist[0], this.side)
              + chordGeometryWristYaw(c.entries, this.side);
            c.wristYaw = Math.max(-yawLimit, Math.min(yawLimit, combinedYaw)) || 0;
            c._unrolledOffsets = c.entries.map((e) => {
              const curls = (c.strikeCurls && c.strikeCurls[e.finger]) || e.curls;
              return fingerTip(this.rig, e.finger, curls, c.solve.spread[e.finger] || 0, 0);
            });
            c._solvedOffsets = c.entries.map((e) => {
              const curls = (c.strikeCurls && c.strikeCurls[e.finger]) || e.curls;
              return fingerTip(this.rig, e.finger, curls, c.solve.spread[e.finger] || 0, c.solve.roll || 0);
            });
          }
        }
      }

      const rawRoll = new Array(this.chords.length);
      const rollTimes = new Array(this.chords.length);
      for (let i = 0; i < this.chords.length; i++) {
        const c = this.chords[i];
        const prev = i > 0 ? this.chords[i - 1] : null;
        const gap = prev ? (c.time - prev.time) : Infinity;
        rawRoll[i] = forearmRotation(c.fingers, prev ? prev.fingers : null, gap, pinZFlags[i]);
        rollTimes[i] = c.time;
      }
      // Phase 4: filter the per-chord roll targets in song time so note-rate
      // alternations do not rock the wrist at the note rate.
      const stableRoll = smoothForearmRoll(rawRoll, rollTimes);
      // Keep sustained / Z-pinned chords strictly flat (zero forearm roll);
      // rawRoll[i] is already 0 for pinned chords so neighbours never inherit
      // roll from them, and zeroing stableRoll[i] prevents neighbour roll from
      // leaking back into a pinned chord.
      for (let i = 0; i < this.chords.length; i++) {
        if (pinZFlags[i]) stableRoll[i] = 0;
      }

      const zDescriptors = new Array(this.chords.length);
      for (let i = 0; i < this.chords.length; i++) {
        const c = this.chords[i];
        c.forearmRoll = stableRoll[i];
        c.totalRoll = Math.max(-0.36, Math.min(0.36, (c.solve.roll || 0) + c.forearmRoll));

        // Compensate c.wrist for the final combined (wristYaw, wristPitch, totalRoll)
        // rotation so active fingertips stay locked on their solved key contacts.
        const rotOffsets = c._unrolledOffsets.map((off) =>
          rotateWristOffset(off, c.wristYaw, c.wristPitch, c.totalRoll * this.rig.rollSign),
        );
        const comp = wristRotationCompensation(c._solvedOffsets, rotOffsets);
        c.wrist.set(
          c._baseWrist[0] + comp[0],
          c._baseWrist[1] + comp[1],
          c._baseWrist[2] + comp[2],
        );

        let hasBlack = false;
        for (const e of c.entries) if (isBlack(e.midi)) { hasBlack = true; break; }
        const rotatedTips = rotOffsets.map((off) => [
          c.wrist.x + off[0],
          c.wrist.y + off[1],
          c.wrist.z + off[2],
        ]);
        zDescriptors[i] = {
          time: c.time,
          wristX: c.wrist.x,
          wristZ: c.wrist.z,
          entries: c.entries,
          tips: rotatedTips,
          hasBlack,
          pinZ: pinZFlags[i],
        };
      }

      const stableZ = stabilizePhraseWristZ(zDescriptors, keyStrikeRange);
      const finalActiveAnchors = new Map();
      for (let i = 0; i < this.chords.length; i++) {
        const c = this.chords[i];
        c.wrist.z = stableZ[i];

        // Compute final struck world-space fingertip anchors using the
        // compensated, Z-stabilized wrist and final totalRoll.
        tmpYaw.setFromAxisAngle(UP_AXIS, c.wristYaw || 0);
        tmpPitch.setFromAxisAngle(RIGHT_AXIS, c.wristPitch || 0);
        tmpRoll.setFromAxisAngle(FORWARD_AXIS, (c.totalRoll || 0) * this.rig.rollSign);
        tmpExtra.copy(tmpYaw).multiply(tmpPitch).multiply(tmpRoll);
        c.tipAnchors = {};
        for (const [f, n] of Object.entries(c.fingers)) {
          const fn = Number(f);
          const scale = velocityStrikeScale(n.velocity);
          const rest = (c.idleCurls && c.idleCurls[fn]) || REST_CURLS[fn];
          const baseStrike = (c.strikeCurls && c.strikeCurls[fn]) || rest.map((v, i) => v + STRIKE_CURL[fn][i]);
          const strikeCurl = baseStrike.map((v, i) => rest[i] + (v - rest[i]) * scale);
          const tipLocal = fingerTip(this.rig, fn, strikeCurl, c.solve.spread[fn] || 0, 0);
          tmpVec.fromArray(tipLocal).applyQuaternion(tmpExtra);
          const anchor = [
            c.wrist.x + tmpVec.x,
            c.wrist.y - c.pressDip + tmpVec.y,
            c.wrist.z + tmpVec.z,
          ];
          c.tipAnchors[fn] = anchor;
          finalActiveAnchors.set(fn, anchor);
        }
        for (const f of Object.keys(c.sustained || {})) {
          const fn = Number(f);
          if (finalActiveAnchors.has(fn)) c.tipAnchors[fn] = finalActiveAnchors.get(fn);
        }

        // Store the mean unrolled active-finger tip offset once on load so
        // _preparePose() can cancel any runtime forearm-roll follower lag in
        // O(1) with zero per-frame allocations.
        const nOff = c._unrolledOffsets ? c._unrolledOffsets.length : 0;
        if (nOff > 0) {
          let mx = 0, my = 0, mz = 0;
          for (let k = 0; k < nOff; k++) {
            mx += c._unrolledOffsets[k][0];
            my += c._unrolledOffsets[k][1];
            mz += c._unrolledOffsets[k][2];
          }
          c._tipMeanOff = [mx / nOff, my / nOff, mz / nOff];
        } else {
          c._tipMeanOff = null;
        }

        delete c._baseWrist;
        delete c._unrolledOffsets;
        delete c._solvedOffsets;
      }
    }

    // Precompute carry-through wrist velocities, phrase-peak flags, and
    // per-finger next-onset times once on load so update() and _curl()
    // allocate nothing per frame.
    const chordMeanPitch = (ch) => {
      if (!ch || !ch.fingers) return NaN;
      let sum = 0;
      let count = 0;
      for (const f of [1, 2, 3, 4, 5]) {
        const n = ch.fingers[f];
        if (n && Number.isFinite(n.midi)) { sum += n.midi; count++; }
      }
      return count > 0 ? sum / count : NaN;
    };
    for (let i = 0; i < this.chords.length; i++) {
      const prev = i > 0 ? this.chords[i - 1] : null;
      const cur = this.chords[i];
      const next = i + 1 < this.chords.length ? this.chords[i + 1] : null;
      cur.wristVel = chordWaypointVelocity(prev, cur, next);
      const curMidi = chordMeanPitch(cur);
      const prevMidi = chordMeanPitch(prev);
      const nextMidi = chordMeanPitch(next);
      cur.isPhrasePeak = Number.isFinite(curMidi)
        && Number.isFinite(prevMidi)
        && Number.isFinite(nextMidi)
        && (curMidi - prevMidi) >= PHRASE_PEAK_MIN_RISE
        && (curMidi - nextMidi) >= PHRASE_PEAK_MIN_RISE;
    }
    const nextOnset = { 1: Infinity, 2: Infinity, 3: Infinity, 4: Infinity, 5: Infinity };
    const nextSpread = { 1: null, 2: null, 3: null, 4: null, 5: null };
    for (let i = this.chords.length - 1; i >= 0; i--) {
      const cur = this.chords[i];
      const next = i + 1 < this.chords.length ? this.chords[i + 1] : null;
      cur.nextFingerTime = {
        1: nextOnset[1],
        2: nextOnset[2],
        3: nextOnset[3],
        4: nextOnset[4],
        5: nextOnset[5],
      };
      cur.nextFingerSpread = {
        1: nextSpread[1],
        2: nextSpread[2],
        3: nextSpread[3],
        4: nextSpread[4],
        5: nextSpread[5],
      };
      cur.crossingPrep = next ? detectScaleCrossing(cur, next, isRight ? 'R' : 'L') : null;
      // Phase 3: precompute chord velocity, unobstructed hold duration, and touch profile.
      let maxVel = 0;
      for (const f of [1, 2, 3, 4, 5]) {
        const n = cur.fingers[f];
        if (n && Number.isFinite(n.velocity) && n.velocity > maxVel) maxVel = n.velocity;
      }
      cur.chordVelocity = maxVel > 0 ? maxVel : 0.7;
      const nextDeparture = next
        ? next.time - travelLead(next.wrist.distanceTo(cur.wrist), next.time - cur.time)
        : cur.end;
      const holdStop = Math.min(cur.end, nextDeparture);
      cur.holdDuration = Math.max(0, holdStop - cur.time);
      cur.chordTouchProfile = fingerTouchProfile(
        cur.chordVelocity,
        Math.max(0, cur.end - cur.time),
        next ? (next.time - cur.time) : Infinity,
      );
      for (const f of [1, 2, 3, 4, 5]) {
        if (cur.fingers[f]) {
          nextOnset[f] = cur.fingers[f].time;
          nextSpread[f] = cur.solve?.spread?.[f] ?? null;
        }
      }
    }

    if (this.chords.length) {
      this.pos.copy(this.chords[0].wrist);
      this.seek(this.chords[0].time);
    }
  }

  // How long, in song time, the hand takes to move to chord `i`. The window
  // ends at the chord's own time, so the fingers arrive as the note sounds,
  // and it is sized to the distance the wrist actually travels.
  _lead(i) {
    const c = this.chords[i];
    const prev = i > 0 ? this.chords[i - 1] : null;
    if (!c || !prev) return 0;
    return travelLead(c.wrist.distanceTo(prev.wrist), c.time - prev.time);
  }

  // Pick the chord the hand is playing or moving to. Never freeze on a single
  // sustaining finger so overlapping inner voices are never skipped.
  _advance(t) {
    while (this.idx + 1 < this.chords.length
      && this.chords[this.idx + 1].time - t <= this._lead(this.idx + 1)) this.idx++;
  }

  // Where the pose is along the travel: the chord it left, the chord it is
  // reaching for, and how far it has got along its uncompressed song-time window.
  _transition(t) {
    const to = this.chords[this.idx];
    const from = this.idx > 0 ? this.chords[this.idx - 1] : null;
    const tr = this._tr;
    tr.from = from || to;
    tr.to = to;
    if (!from) {
      tr.s = 1;
      tr.lead = 0;
      return tr;
    }
    tr.lead = this._lead(this.idx);
    tr.s = transitionProgress(from, to, tr.lead, t);
    return tr;
  }

  seek(t) {
    this.idx = 0;
    this._advance(t);
    const c = this.chords[this.idx];
    if (!c) return;
    const tr = this._transition(t);
    const active = t >= c.time - 0.04 && t <= c.end + 0.1;
    // Land on the exact Hermite path the frame loop drives so a seek matches playback.
    sampleWristHermite(
      tr.from.wrist, tr.to.wrist, tr.from.wristVel, tr.to.wristVel,
      tr.s, tr.lead, this._hermitePos, this._hermiteVel,
    );
    const fromDip = tr.from.pressDip ?? TIP_PAD;
    const toDip = tr.to.pressDip ?? TIP_PAD;
    const idleHover = (!active && tr.s >= 1) ? (toDip + 0.12) : 0;
    this._idleHoverY = idleHover;
    this._idleHoverVy = 0;
    if (tr.from !== tr.to && tr.s > 0 && tr.s < 1) {
      wristShapingOffset(tr.from, tr.to, tr.s, this.side, this._shapeOut);
      this._shapeY = this._shapeOut[1];
      this._shapeZ = this._shapeOut[2];
    } else {
      this._shapeY = 0;
      this._shapeZ = 0;
    }
    // Phase 2: scale-crossing arch/pronation/tuck must match update() so a
    // seek lands on the same wrist height and finger posture as playback.
    const cross = tr.from !== tr.to ? tr.from.crossingPrep : null;
    if (cross && tr.to.time > tr.from.time) {
      const u = (t - tr.from.time) / (tr.to.time - tr.from.time);
      const env = crossingPrepEnvelope(u);
      this._crossingArchY = env * CROSSING_WRIST_ARCH_Y;
      this._crossingPronation = env * CROSSING_PRONATION_RAD * (cross.kind === 'thumb-under' ? 1 : -0.6);
      this._crossingThumbTuck = env * (cross.kind === 'thumb-under' ? CROSSING_THUMB_TUCK_RAD : 0);
    } else {
      this._crossingArchY = 0;
      this._crossingPronation = 0;
      this._crossingThumbTuck = 0;
    }
    // Same addition order as update() so seek(t) and update(t, 0) agree bit-for-bit.
    const yOff = wristPressOffset(tr.s, fromDip, toDip, tr.lead) + idleHover + this._crossingArchY + this._shapeY;
    this.pos.set(this._hermitePos[0], this._hermitePos[1] + yOff, this._hermitePos[2] + this._shapeZ);
    this.vel.set(this._hermiteVel[0], this._hermiteVel[1], this._hermiteVel[2]);
    this._tiltY = 0;
    this._tiltZ = 0;
    this.tilt.identity();
    for (const finger of [1, 2, 3, 4, 5]) {
      this.curls[finger] = REST_CURLS[finger].slice();
      this._anchorWeight[finger] = 0;
      this._lastPinnedCurls[finger] = null;
      this._lastPinnedAbd[finger] = 0;
    }
    this._sympApplied.fill(0);
    this._holdBreathY = 0;
    this._holdBreathPitch = 0;
    this._holdIdleRelax = 0;
    this._forteDropY = 0;
    this._staccatoReboundY = 0;
    this._fingerArchBias.fill(0);
    this._preparePose(tr, 0, t);
    this._pose(tr, t, 0);
    this._place();
  }

  update(t, dt) {
    this._advance(t);
    const c = this.chords[this.idx];
    if (!c) { this.root.visible = false; return; }
    this.root.visible = this.visible;

    const tr = this._transition(t);
    const active = t >= c.time - 0.04 && t <= c.end + 0.1;

    // Velocity-continuous cubic Hermite trajectory in song time: lands with
    // 0.0 mm arrival lag at every note onset (even on fast 60-90 ms passages
    // and >1x playback speeds) while preserving organic lateral momentum across
    // consecutive same-direction chords.
    sampleWristHermite(
      tr.from.wrist, tr.to.wrist, tr.from.wristVel, tr.to.wristVel,
      tr.s, tr.lead, this._hermitePos, this._hermiteVel,
    );
    const fromDip = tr.from.pressDip ?? TIP_PAD;
    const toDip = tr.to.pressDip ?? TIP_PAD;
    const idleHoverTarget = (!active && tr.s >= 1) ? (toDip + 0.12) : 0;
    if (dt > 0) {
      const [hy, hvy] = stepCriticallyDamped(
        this._idleHoverY, this._idleHoverVy, idleHoverTarget, dt, WRIST_SPRING_OMEGA, this._hoverScratch,
      );
      this._idleHoverY = hy;
      this._idleHoverVy = hvy;
    } else {
      this._idleHoverY = idleHoverTarget;
      this._idleHoverVy = 0;
    }
    // Phase 2: smooth scale-crossing wrist arch, pronation pivot, and thumb tuck
    // scaled by sin(pi * u) over [from.time, to.time] so all offsets vanish at onset.
    const cross = tr.from !== tr.to ? tr.from.crossingPrep : null;
    if (cross && tr.to.time > tr.from.time) {
      const u = (t - tr.from.time) / (tr.to.time - tr.from.time);
      const env = crossingPrepEnvelope(u);
      this._crossingArchY = env * CROSSING_WRIST_ARCH_Y;
      this._crossingPronation = env * CROSSING_PRONATION_RAD * (cross.kind === 'thumb-under' ? 1 : -0.6);
      this._crossingThumbTuck = env * (cross.kind === 'thumb-under' ? CROSSING_THUMB_TUCK_RAD : 0);
    } else {
      this._crossingArchY = 0;
      this._crossingPronation = 0;
      this._crossingThumbTuck = 0;
    }
    // Phase 3: hold "drop-and-float" breathing for sustained chords (> 0.25 s),
    // brief forte post-impact absorption, and crisp staccato rebound.
    if (tr.s >= 1 && t > c.time) {
      const holdElapsed = t - c.time;
      if (c.holdDuration > HOLD_BREATH_MIN_DURATION_S && holdElapsed < c.holdDuration) {
        wristHoldFollowThrough(holdElapsed, c.holdDuration, c.chordVelocity, this._holdBreathBuf);
        this._holdBreathY = this._holdBreathBuf[0];
        this._holdBreathPitch = this._holdBreathBuf[1];
        this._holdIdleRelax = idleFingerHoldRelaxation(holdElapsed, c.holdDuration);
      } else {
        this._holdBreathY = 0;
        this._holdBreathPitch = 0;
        this._holdIdleRelax = 0;
      }
      const tp = c.chordTouchProfile;
      const chordDur = Math.max(0, c.end - c.time);
      if (tp && tp.wristDropDip > 0 && c.holdDuration <= HOLD_BREATH_MIN_DURATION_S) {
        const dropDur = Math.min(0.14, Math.max(0.05, chordDur));
        if (holdElapsed < dropDur) {
          this._forteDropY = tp.wristDropDip * Math.sin(Math.PI * (holdElapsed / dropDur));
        } else {
          this._forteDropY = 0;
        }
      } else {
        this._forteDropY = 0;
      }
      if (chordDur > 0 && chordDur < 0.08 && t >= c.end) {
        const rebElapsed = t - c.end;
        const rebDur = 0.06;
        this._staccatoReboundY = rebElapsed < rebDur
          ? 0.07 * Math.sin(Math.PI * (rebElapsed / rebDur))
          : 0;
      } else {
        this._staccatoReboundY = 0;
      }
    } else {
      this._holdBreathY = 0;
      this._holdBreathPitch = 0;
      this._holdIdleRelax = 0;
      this._forteDropY = 0;
      this._staccatoReboundY = 0;
    }
    // Issue #204 Phase 2: curvilinear wrist shaping (U / inverted-U) over the
    // inter-chord travel. The offset is exactly 0 at s = 0 and s = 1, so the
    // fingertip landing error stays 0; the caller-owned buffer keeps the
    // hot path allocation-free.
    if (tr.from !== tr.to && tr.s > 0 && tr.s < 1) {
      wristShapingOffset(tr.from, tr.to, tr.s, this.side, this._shapeOut);
      this._shapeY = this._shapeOut[1];
      this._shapeZ = this._shapeOut[2];
    } else {
      this._shapeY = 0;
      this._shapeZ = 0;
    }
    const yOff = wristPressOffset(tr.s, fromDip, toDip, tr.lead)
      + this._idleHoverY
      + this._crossingArchY
      + this._holdBreathY
      - this._forteDropY
      + this._staccatoReboundY
      + this._shapeY;
    this.pos.set(this._hermitePos[0], this._hermitePos[1] + yOff, this._hermitePos[2] + this._shapeZ);
    this.vel.set(this._hermiteVel[0], this._hermiteVel[1], this._hermiteVel[2]);

    // Smoothly bank the wrist off analytical travel velocity and ease gently
    // during strikes (no binary snaps at chord boundaries).
    // Computed before `_pose()` so sustaining-tip IK accounts for `this.tilt` exactly.
    const hasSustained = Boolean(tr.to.hasSustained);
    const travelEnv = (tr.lead > 0 && tr.s > 0 && tr.s < 1) ? Math.sin(Math.PI * tr.s) : 0;
    const tiltScale = travelEnv * ((active || hasSustained) ? 0.35 : 1.0);
    const targetTiltY = THREE.MathUtils.clamp(this.vel.x * 0.005, -0.05, 0.05) * this.side * tiltScale;
    const targetTiltZ = THREE.MathUtils.clamp(-this.vel.x * 0.02, -0.18, 0.18) * this.side * tiltScale;
    const tiltRate = dt > 0 ? Math.min(1, dt * (tiltScale < 0.25 ? 24 : 12)) : 1;
    this._tiltY += (targetTiltY - this._tiltY) * tiltRate;
    this._tiltZ += (targetTiltZ - this._tiltZ) * tiltRate;
    this._tiltEuler.set(0, this._tiltY, this._tiltZ);
    this.tilt.setFromEuler(this._tiltEuler);

    this._preparePose(tr, dt, t);
    this._curl(t, dt, tr, active);
    this._pose(tr, t, dt);
    this._place();
  }

  _rawSustainedAnchor(tr, finger, t) {
    const c = tr.to;
    const prev = tr.from !== tr.to ? tr.from : null;
    const note = c.fingers[finger];
    const active = t >= c.time - 0.04 && t <= c.end + 0.1;
    const sustainingCurrent = isFingerSustaining(c, finger, t);
    const striking = active && note && t >= note.time - 0.03
      && (sustainingCurrent || t <= note.time + 0.06);
    if (striking) return null;
    const sustainingPrev = prev && (
      isFingerSustaining(prev, finger, t)
      || Boolean(prev.sustained?.[finger] && isFingerSustaining({ fingers: prev.sustained }, finger, t))
    );
    if (sustainingPrev) return prev.tipAnchors?.[finger] || null;
    const sustainingHeld = Boolean(c.sustained?.[finger] && isFingerSustaining({ fingers: c.sustained }, finger, t));
    if (sustainingHeld) return c.tipAnchors?.[finger] || null;
    return null;
  }

  _sustainedAnchor(tr, finger, t) {
    if (tr?.to === this._lastAnchorChord && t === this._lastAnchorTime) {
      return this._activeAnchors[finger] || null;
    }
    const anchor = this._rawSustainedAnchor(tr, finger, t);
    if (!anchor || sustainingAnchorWeight(tr, finger, t) <= 0) return null;
    this._anchorRel
      .set(anchor[0] - this.pos.x, anchor[1] - this.pos.y, anchor[2] - this.pos.z)
      .applyQuaternion(this._invExtraQuat);
    this._anchorTarget[0] = this._anchorRel.x;
    this._anchorTarget[1] = this._anchorRel.y;
    this._anchorTarget[2] = this._anchorRel.z;
    const solved = solveFingerAnchor(
      this.rig,
      finger,
      this.curls[finger],
      this.abduction[finger],
      this._anchorTarget,
    );
    return anchorReachWeight(solved.error) > 0 ? anchor : null;
  }

  _curl(t, dt, tr, active) {
    const c = tr.to;
    const prev = tr.from !== tr.to ? tr.from : null;

    // Pass 1: sample phalanx-staggered envelopes and classify active/idle mask.
    for (let fIdx = 0; fIdx < 5; fIdx++) {
      const finger = fIdx + 1;
      const note = c.fingers[finger];
      const sustainingPrevRaw = Boolean(prev && (
        isFingerSustaining(prev, finger, t)
        || Boolean(prev.sustained?.[finger] && isFingerSustaining({ fingers: prev.sustained }, finger, t))
      ));

      const pw = this._phalanxW[fIdx];
      let preLift = 0;
      let baseWeight = 0;
      if (note) {
        const noteEnd = noteEndForFade(note);
        const nextTime = c.nextFingerTime ? c.nextFingerTime[finger] : Infinity;
        const noteDur = Math.max(0, noteEnd - note.time);
        const nextGap = Number.isFinite(nextTime) && nextTime > note.time ? nextTime - note.time : Infinity;
        fingerTouchProfile(note.velocity, noteDur, nextGap, this._touchProfile);
        this._fingerArchBias[fIdx] = this._touchProfile.archBias;
        phalanxStrikeWeights(
          note.time, noteEnd, nextTime, t, sustainingPrevRaw, pw, this._phalanxMeta, this._touchProfile,
        );
        preLift = this._phalanxMeta.preLift;
        baseWeight = this._phalanxMeta.baseWeight;
      } else {
        this._fingerArchBias[fIdx] = 0;
        pw[0] = 0;
        pw[1] = 0;
        pw[2] = 0;
      }

      const striking = Boolean(note && (pw[0] > 0 || pw[1] > 0 || pw[2] > 0 || preLift > 0));
      const sustainingPrev = !striking && sustainingPrevRaw;
      const sustainingHeld = !striking && !sustainingPrev
        && Boolean(c.sustained?.[finger] && isFingerSustaining({ fingers: c.sustained }, finger, t));

      this._fingerMode[fIdx] = striking ? 1 : sustainingPrev ? 2 : sustainingHeld ? 3 : 0;
      this._activeMask[fIdx] = (striking || sustainingPrev || sustainingHeld) ? 1 : 0;
      this._fingerWeights[fIdx] = (sustainingPrev || sustainingHeld) ? 1 : baseWeight;
      this._fingerPreLifts[fIdx] = preLift;
    }

    // Anatomical tendon coupling: idle neighbors sympathetically dip/lift.
    sympatheticFingerCoupling(this._fingerWeights, this._fingerPreLifts, this._activeMask, this._sympOut);

    // Pass 2: apply per-phalanx strike curves and idle sympathetic offsets.
    for (let fIdx = 0; fIdx < 5; fIdx++) {
      const finger = fIdx + 1;
      const mode = this._fingerMode[fIdx];
      const rest = (c.idleCurls && c.idleCurls[finger]) || REST_CURLS[finger];
      const solved = c.strikeCurls && c.strikeCurls[finger];
      const curCurls = this.curls[finger];
      const rate = dt > 0
        ? Math.min(1, dt * (mode === 1 ? 65 : (mode === 2 || mode === 3) ? 24 : 20))
        : 1;

      if (mode === 1) {
        this._sympApplied[fIdx] = 0;
        const note = c.fingers[finger];
        const scale = velocityStrikeScale(note.velocity);
        const liftOff = PRELIFT_CURLS[finger];
        const preLift = this._fingerPreLifts[fIdx];
        const pw = this._phalanxW[fIdx];
        const strikeDelta = STRIKE_CURL[finger];
        const archBias = this._fingerArchBias[fIdx];
        for (let i = 0; i < curCurls.length; i++) {
          const baseStrikeVal = solved ? solved[i] : (rest[i] + strikeDelta[i]);
          const pIdx = (curCurls.length === 2 && i === 1) ? 2 : i;
          // Phase 3: balanced per-joint arch shaping (MCP vs PIP) preserves tip landing.
          let archOffset = 0;
          if (archBias !== 0) {
            if (curCurls.length === 2) {
              archOffset = i === 0 ? archBias * 0.35 : -archBias * 0.35;
            } else {
              archOffset = i === 0 ? archBias * 0.45 : i === 1 ? -archBias * 0.55 : archBias * 0.10;
            }
          }
          const strikeVal = rest[i] + (baseStrikeVal - rest[i]) * scale + archOffset;
          const liftedRest = rest[i] + (liftOff[i] || 0) * preLift;
          const tgt = liftedRest + (strikeVal - liftedRest) * pw[pIdx];
          curCurls[i] += (tgt - curCurls[i]) * rate;
        }
      } else if (mode === 2 || mode === 3) {
        this._sympApplied[fIdx] = 0;
        const target = mode === 2
          ? ((prev.strikeCurls && prev.strikeCurls[finger]) || rest)
          : (solved || rest);
        for (let i = 0; i < curCurls.length; i++) {
          curCurls[i] += (target[i] - curCurls[i]) * rate;
        }
      } else {
        const idleRelax = this._anchorWeight[finger] > 0 ? 0 : this._holdIdleRelax;
        let symp = this._anchorWeight[finger] > 0 ? 0 : (this._sympOut[fIdx] + idleRelax);
        const prevSymp = this._sympApplied[fIdx];
        // Undo any previous sympathetic offset on a scratch copy so clearance is
        // evaluated against the exact base pose this frame would reach without coupling.
        const base = this._sympBaseCurls[fIdx];
        const cand = this._sympCandCurls[fIdx];
        const abd = this._poseAbduction[finger] || 0;
        const tipVec = this._sympTipVec;

        for (let i = 0; i < curCurls.length; i++) {
          const pIdx = (curCurls.length === 2 && i === 1) ? 2 : i;
          const w = SYMPATHETIC_PHALANX_WEIGHTS[pIdx];
          const curBase = curCurls[i] - prevSymp * w;
          base[i] = curBase + (rest[i] - curBase) * rate;
        }

        // Phase 3: ensure an idle, non-anchored finger never clips a key
        // while unwinding from a prior strike or during key-dip across spans.
        if (this._anchorWeight[finger] <= 0) {
          this._worldTip(finger, base, abd, tipVec);
          const surfY = keyTopAtX(tipVec.x, tipVec.z);
          if (tipVec.y < surfY + SYMPATHETIC_MIN_CLEARANCE) {
            // Check zero-curl (straight) first; if straight clears, bisect curl scale
            // in [0, 1]; otherwise extend gently at MCP/CMC (distal joints at 0) so
            // straight fingers (such as a low idle thumb during key-dip) still clear.
            for (let i = 0; i < curCurls.length; i++) cand[i] = 0;
            this._worldTip(finger, cand, abd, tipVec);
            if (tipVec.y >= keyTopAtX(tipVec.x, tipVec.z) + SYMPATHETIC_MIN_CLEARANCE) {
              let lo = 0, hi = 1;
              for (let k = 0; k < 8; k++) {
                const mid = (lo + hi) * 0.5;
                for (let i = 0; i < curCurls.length; i++) cand[i] = base[i] * mid;
                this._worldTip(finger, cand, abd, tipVec);
                if (tipVec.y >= keyTopAtX(tipVec.x, tipVec.z) + SYMPATHETIC_MIN_CLEARANCE) lo = mid;
                else hi = mid;
              }
              for (let i = 0; i < curCurls.length; i++) base[i] *= lo;
            } else {
              for (let i = 1; i < curCurls.length; i++) cand[i] = 0;
              let lo = 0;
              let hi = -0.35;
              cand[0] = hi;
              this._worldTip(finger, cand, abd, tipVec);
              if (tipVec.y >= keyTopAtX(tipVec.x, tipVec.z) + SYMPATHETIC_MIN_CLEARANCE) {
                for (let k = 0; k < 8; k++) {
                  const mid = (lo + hi) * 0.5;
                  cand[0] = mid;
                  this._worldTip(finger, cand, abd, tipVec);
                  if (tipVec.y >= keyTopAtX(tipVec.x, tipVec.z) + SYMPATHETIC_MIN_CLEARANCE) hi = mid;
                  else lo = mid;
                }
              }
              base[0] = hi;
              for (let i = 1; i < curCurls.length; i++) base[i] = 0;
            }
            if (symp > 0) symp = 0;
          }
        }

        if (symp !== 0) {
          this._worldTip(finger, base, abd, tipVec);
          const baseX = tipVec.x;
          const baseY = tipVec.y;
          const baseZ = tipVec.z;
          const baseSurfaceY = keyTopAtX(baseX, baseZ);

          let nextSymp = prevSymp + (symp - prevSymp) * rate;
          if (symp > 0 && nextSymp > symp) nextSymp = symp;
          if (symp < 0 && nextSymp < symp) nextSymp = symp;

          for (let i = 0; i < curCurls.length; i++) {
            const pIdx = (curCurls.length === 2 && i === 1) ? 2 : i;
            cand[i] = base[i] + nextSymp * SYMPATHETIC_PHALANX_WEIGHTS[pIdx];
          }
          this._worldTip(finger, cand, abd, tipVec);
          const candSurfaceY = keyTopAtX(tipVec.x, tipVec.z);

          if (nextSymp > 0) {
            const surfaceY = Math.max(baseSurfaceY, candSurfaceY);
            nextSymp = clampSympatheticByClearance(nextSymp, baseY, tipVec.y, surfaceY);
            if (nextSymp > 0) {
              for (let i = 0; i < curCurls.length; i++) {
                const pIdx = (curCurls.length === 2 && i === 1) ? 2 : i;
                cand[i] = base[i] + nextSymp * SYMPATHETIC_PHALANX_WEIGHTS[pIdx];
              }
              this._worldTip(finger, cand, abd, tipVec);
              const verifySurfaceY = Math.max(surfaceY, keyTopAtX(tipVec.x, tipVec.z));
              if (tipVec.y < verifySurfaceY + SYMPATHETIC_MIN_CLEARANCE) {
                nextSymp = 0;
              }
            }
          } else if (nextSymp < 0) {
            // Ensure upward pre-lift does not swing the tip backward into a black key.
            if (candSurfaceY > baseSurfaceY && tipVec.y < candSurfaceY + SYMPATHETIC_MIN_CLEARANCE) {
              nextSymp = 0;
            }
          }
          symp = nextSymp;
        } else {
          symp = prevSymp * (1 - rate);
          if (Math.abs(symp) < 1e-4) symp = 0;
          if (symp > 0) {
            this._worldTip(finger, base, abd, tipVec);
            const baseY = tipVec.y;
            const baseSurfaceY = keyTopAtX(tipVec.x, tipVec.z);
            for (let i = 0; i < curCurls.length; i++) {
              const pIdx = (curCurls.length === 2 && i === 1) ? 2 : i;
              cand[i] = base[i] + symp * SYMPATHETIC_PHALANX_WEIGHTS[pIdx];
            }
            this._worldTip(finger, cand, abd, tipVec);
            const surfaceY = Math.max(baseSurfaceY, keyTopAtX(tipVec.x, tipVec.z));
            symp = clampSympatheticByClearance(symp, baseY, tipVec.y, surfaceY);
            if (symp > 0) {
              for (let i = 0; i < curCurls.length; i++) {
                const pIdx = (curCurls.length === 2 && i === 1) ? 2 : i;
                cand[i] = base[i] + symp * SYMPATHETIC_PHALANX_WEIGHTS[pIdx];
              }
              this._worldTip(finger, cand, abd, tipVec);
              const verifySurfaceY = Math.max(surfaceY, keyTopAtX(tipVec.x, tipVec.z));
              if (tipVec.y < verifySurfaceY + SYMPATHETIC_MIN_CLEARANCE) {
                symp = 0;
              }
            }
          }
        }

        if (this._anchorWeight[finger] > 0) {
          symp = 0;
        } else if (symp !== 0) {
          for (let i = 0; i < curCurls.length; i++) {
            const pIdx = (curCurls.length === 2 && i === 1) ? 2 : i;
            cand[i] = base[i] + symp * SYMPATHETIC_PHALANX_WEIGHTS[pIdx];
          }
          this._worldTip(finger, cand, abd, tipVec);
          const minClear = SYMPATHETIC_MIN_CLEARANCE + Math.abs(this._crossingPronation) * 2.2;
          if (tipVec.y < keyTopAtX(tipVec.x, tipVec.z) + minClear) {
            symp = 0;
          }
        }
        this._sympApplied[fIdx] = symp;
        for (let i = 0; i < curCurls.length; i++) {
          const pIdx = (curCurls.length === 2 && i === 1) ? 2 : i;
          curCurls[i] = base[i] + symp * SYMPATHETIC_PHALANX_WEIGHTS[pIdx];
        }
      }
    }
  }

  _worldTip(finger, curls, abduction, outVec) {
    const tip = fingerTipInto(this.rig, finger, curls, abduction, 0, this._sympTipBuf, this.palmRelax);
    return outVec.set(tip[0], tip[1], tip[2]).applyQuaternion(this._extraQuat).add(this.pos);
  }

  _preparePose(tr, dt = 0, t = tr.to.time) {
    const eased = easeInOut(tr.s);
    // The spread and the palm roll travel with the hand. The press stays with
    // the note: `_curl` animates each strike off its own onset, so a finger
    // whose note starts a little after the chord holds its relaxed pose.
    const pose = blendPose(
      { abduction: tr.from.solve.spread },
      { abduction: tr.to.solve.spread },
      eased,
    );
    for (let f = 1; f <= 5; f++) {
      let abduction = pose.abduction[f] || 0;
      this._basePoseAbduction[f] = abduction;
      // Phase 2: anticipatory pre-spread for idle, non-sustaining fingers and
      // early thumb-under CMC tuck before onset (applied before `_curl()` so
      // sympathetic tip-clearance clamps evaluate the exact final abduction).
      const isIdle = !tr.to.fingers[f] && !tr.to.sustained?.[f];
      if (isIdle && this._anchorWeight[f] <= 0) {
        const nextT = tr.to.nextFingerTime?.[f];
        const nextAbd = tr.to.nextFingerSpread?.[f];
        if (Number.isFinite(nextT) && Number.isFinite(nextAbd)) {
          const w = fingerAnticipationWeight(nextT - t);
          if (w > 0) {
            const rawDelta = (nextAbd - abduction) * w * ANTICIPATION_SPREAD_GAIN;
            abduction += Math.max(-ANTICIPATION_MAX_ABD_DELTA, Math.min(ANTICIPATION_MAX_ABD_DELTA, rawDelta));
          }
        }
        if (f === 1 && this._crossingThumbTuck > 0) {
          abduction += this._crossingThumbTuck * (-this.rig.thumbSign);
        }
      }
      this._poseAbduction[f] = abduction;
    }
    const rollFrom = tr.from.totalRoll ?? (tr.from.solve.roll || 0);
    const rollTo = tr.to.totalRoll ?? (tr.to.solve.roll || 0);
    const targetRoll = rollFrom + (rollTo - rollFrom) * eased;
    // Phase 4: let the forearm roll follow its phrase-smoothed target with
    // inertia instead of snapping to it, so the wrist rocks organically.
    if (dt > 0) {
      const [rp, rv] = stepCriticallyDamped(this._rollPos, this._rollVel, targetRoll, dt, FOREARM_ROLL_OMEGA, this._rollScratch);
      this._rollPos = rp;
      this._rollVel = rv;
    } else {
      this._rollPos = targetRoll;
      this._rollVel = 0;
    }
    this.roll = this._rollPos;

    const yawFrom = tr.from.wristYaw || 0;
    const yawTo = tr.to.wristYaw || 0;
    this.wristYaw = yawFrom + (yawTo - yawFrom) * eased;

    const pitchFrom = tr.from.wristPitch || 0;
    const pitchTo = tr.to.wristPitch || 0;
    const baseWristPitch = pitchFrom + (pitchTo - pitchFrom) * eased;
    this.wristPitch = baseWristPitch + this._holdBreathPitch;

    // Cancel any runtime tip drift caused by the critically damped forearm
    // roll follower lagging behind `targetRoll`. Because `c.wrist` is
    // pre-compensated for `c.totalRoll` and rotation is linear, shifting
    // `this.pos` by R(yaw, pitch, targetRoll)*mean - R(yaw, pitch, roll)*mean
    // restores exact active-fingertip landing accuracy in O(1) with zero
    // per-frame allocations.
    const rollLag = targetRoll - (this.roll || 0);
    if (Math.abs(rollLag) > 1e-6) {
      const mFrom = tr.from._tipMeanOff;
      const mTo = tr.to._tipMeanOff;
      if (mFrom && mTo) {
        const mx = mFrom[0] + (mTo[0] - mFrom[0]) * eased;
        const my = mFrom[1] + (mTo[1] - mFrom[1]) * eased;
        const sign = this.rig.rollSign;
        const rTgt = targetRoll * sign;
        const rAct = (this.roll || 0) * sign;
        const ct = Math.cos(rTgt), st = Math.sin(rTgt);
        const ca = Math.cos(rAct), sa = Math.sin(rAct);
        let dx = mx * (ct - ca) - my * (st - sa);
        let dy = mx * (st - sa) + my * (ct - ca);
        let dz = 0;
        if (baseWristPitch !== 0) {
          const cp = Math.cos(baseWristPitch), sp = Math.sin(baseWristPitch);
          const ny = dy * cp - dz * sp;
          const nz = dy * sp + dz * cp;
          dy = ny;
          dz = nz;
        }
        if (this.wristYaw !== 0) {
          const cy = Math.cos(this.wristYaw), sy = Math.sin(this.wristYaw);
          const nx = dx * cy + dz * sy;
          const nz = -dx * sy + dz * cy;
          dx = nx;
          dz = nz;
        }
        this.pos.x += dx;
        this.pos.y += dy;
        this.pos.z += dz;
      }
    }

    const relaxFrom = tr.from.solve?.palmRelax || 0;
    const relaxTo = tr.to.solve?.palmRelax || 0;
    this.palmRelax = relaxFrom + (relaxTo - relaxFrom) * eased;

    this.rollQuat.setFromAxisAngle(FORWARD_AXIS, ((this.roll || 0) + this._crossingPronation) * this.rig.rollSign);
    this._yawQuat.setFromAxisAngle(UP_AXIS, this.wristYaw || 0);
    this._holdBasePitchQuat.setFromAxisAngle(RIGHT_AXIS, baseWristPitch);
    this._holdBaseQuat
      .copy(this._yawQuat)
      .multiply(this._holdBasePitchQuat)
      .multiply(this.rollQuat)
      .multiply(this.tilt);
    this._pitchQuat.setFromAxisAngle(RIGHT_AXIS, this.wristPitch || 0);
    this._extraQuat
      .copy(this._yawQuat)
      .multiply(this._pitchQuat)
      .multiply(this.rollQuat)
      .multiply(this.tilt);
    this._invExtraQuat.copy(this._extraQuat).invert();

    // Phase 3: clamp idle abduction offsets (anticipation / outer sympathetic splay)
    // against world-space keyTopAtX clearance so idle tips never clip raised black keys.
    const tipVec = this._sympTipVec;
    const cTo = tr.to;
    for (let f = 1; f <= 5; f++) {
      const isIdle = !cTo.fingers[f] && !cTo.sustained?.[f];
      if (!isIdle || this._anchorWeight[f] > 0) continue;
      const curAbd = this._poseAbduction[f] || 0;
      const baseAbd = this._basePoseAbduction[f] || 0;
      const rest = (cTo.idleCurls && cTo.idleCurls[f]) || REST_CURLS[f];
      this._worldTip(f, rest, curAbd, tipVec);
      const curClear = tipVec.y - keyTopAtX(tipVec.x, tipVec.z);
      if (curClear < SYMPATHETIC_MIN_CLEARANCE) {
        if (Math.abs(curAbd - baseAbd) > 1e-6) {
          this._worldTip(f, rest, baseAbd, tipVec);
          const baseClear = tipVec.y - keyTopAtX(tipVec.x, tipVec.z);
          if (baseClear > curClear) {
            this._poseAbduction[f] = baseAbd;
            if (baseClear >= SYMPATHETIC_MIN_CLEARANCE) continue;
          }
        }
        // Bounded pull-back (<= OUTER_SPLAY_MAX_RAD) toward neutral if an outer
        // finger splayed onto a raised black key, preserving MIN_TIP_GAP.
        if (f === 1 || f === 2 || f === 4 || f === 5) {
          const cur = this._poseAbduction[f] || 0;
          if (Math.abs(cur) > 1e-4) {
            const pull = Math.sign(cur) * Math.min(Math.abs(cur), OUTER_SPLAY_MAX_RAD);
            const candAbd = cur - pull;
            this._worldTip(f, rest, candAbd, tipVec);
            const candX = tipVec.x;
            const candClear = tipVec.y - keyTopAtX(candX, tipVec.z);
            if (candClear > curClear) {
              let gapOk = true;
              if (f > 1) {
                const prevRest = (cTo.idleCurls && cTo.idleCurls[f - 1]) || REST_CURLS[f - 1];
                this._worldTip(f - 1, prevRest, this._poseAbduction[f - 1] || 0, tipVec);
                if (Math.abs(candX - tipVec.x) < MIN_TIP_GAP) gapOk = false;
              }
              if (gapOk && f < 5) {
                const nextRest = (cTo.idleCurls && cTo.idleCurls[f + 1]) || REST_CURLS[f + 1];
                this._worldTip(f + 1, nextRest, this._poseAbduction[f + 1] || 0, tipVec);
                if (Math.abs(candX - tipVec.x) < MIN_TIP_GAP) gapOk = false;
              }
              if (gapOk) this._poseAbduction[f] = candAbd;
            }
          }
        }
      }
    }
  }

  _pose(tr, t = tr.to.time, dt = 0) {
    this._lastAnchorChord = tr.to;
    this._lastAnchorTime = t;
    for (const finger of [1, 2, 3, 4, 5]) {
      // Every finger takes its place from the ordered solve, so idle fingers
      // fan out with the playing ones instead of staying put and colliding.
      let curls = this.curls[finger];
      let abduction = this._poseAbduction[finger];
      this._activeAnchors[finger] = null;

      // Pin any reachable sustaining fingertip to its held world-space key
      // anchor while the wrist travels or other fingers strike.
      const anchor = this._rawSustainedAnchor(tr, finger, t);
      const timeWeight = anchor ? sustainingAnchorWeight(tr, finger, t) : 0;
      let targetWeight = 0;
      let pinnedCurls = null;
      let pinnedAbd = 0;

      if (anchor && timeWeight > 0) {
        this._anchorRel
          .set(anchor[0] - this.pos.x, anchor[1] - this.pos.y, anchor[2] - this.pos.z)
          .applyQuaternion(this._invExtraQuat);
        this._anchorTarget[0] = this._anchorRel.x;
        this._anchorTarget[1] = this._anchorRel.y;
        this._anchorTarget[2] = this._anchorRel.z;
        const solved = solveFingerAnchor(
          this.rig,
          finger,
          curls,
          abduction,
          this._anchorTarget,
        );
        // Issue #110: fade and skip the pin when the IK residual exceeds
        // ANCHOR_ERROR_MAX so long wrist travel does not pin a finger to an
        // unreachable key. Combines with Issue #109's release-end fade.
        const reachWeight = anchorReachWeight(solved.error);
        targetWeight = timeWeight * reachWeight;
        if (targetWeight > 0) {
          pinnedCurls = solved.curls;
          pinnedAbd = solved.abduction;
          this._lastPinnedCurls[finger] = solved.curls;
          this._lastPinnedAbd[finger] = solved.abduction;
        }
      }

      // Slew-limit anchor weight changes in both directions over ANCHOR_FADE_S
      // so a fast wrist shift crossing ANCHOR_ERROR_MAX neither snaps out nor
      // snaps in during a single frame.
      const prevW = this._anchorWeight[finger];
      let weight = targetWeight;
      if (dt > 0) {
        const maxDelta = dt / ANCHOR_FADE_S;
        if (targetWeight < prevW) {
          weight = Math.max(targetWeight, prevW - maxDelta);
        } else if (targetWeight > prevW) {
          weight = Math.min(targetWeight, prevW + maxDelta);
        }
      }
      this._anchorWeight[finger] = weight;

      if (weight > 0) {
        const refCurls = pinnedCurls || this._lastPinnedCurls[finger];
        const refAbd = pinnedCurls ? pinnedAbd : this._lastPinnedAbd[finger];
        if (refCurls) {
          if (weight >= 1) {
            curls = refCurls;
            abduction = refAbd;
          } else {
            curls = refCurls.map((v, i) => curls[i] + (v - curls[i]) * weight);
            abduction += (refAbd - abduction) * weight;
          }
          if (anchor && targetWeight > 0) {
            if (weight >= 1) {
              this._activeAnchors[finger] = anchor;
            } else {
              const tip = fingerTip(this.rig, finger, curls, abduction, 0);
              const gap = Math.hypot(
                tip[0] - this._anchorTarget[0],
                tip[1] - this._anchorTarget[1],
                tip[2] - this._anchorTarget[2],
              );
              if (gap < ANCHOR_ERROR_MAX) this._activeAnchors[finger] = anchor;
            }
          }
        }
      } else {
        this._lastPinnedCurls[finger] = null;
      }

      // Phase 3: keep currently held struck fingertips strictly locked on the key
      // surface while the wrist performs hold drop-roll breathing or forte absorption.
      const holdDy = this._holdBreathY - this._forteDropY;
      if (
        weight <= 0
        && (Math.abs(holdDy) > 1e-5 || Math.abs(this._holdBreathPitch) > 1e-5)
        && this._fingerMode[finger - 1] === 1
      ) {
        const heldNote = tr.to.fingers[finger];
        if (heldNote && t >= heldNote.time && t <= noteEndForFade(heldNote) - 0.012) {
          const tipLocal = fingerTipInto(this.rig, finger, curls, abduction, 0, this._holdAnchorTipBuf);
          this._holdAnchorVec
            .set(tipLocal[0], tipLocal[1], tipLocal[2])
            .applyQuaternion(this._holdBaseQuat);
          const anchorX = this.pos.x + this._holdAnchorVec.x;
          const anchorY = (this.pos.y - holdDy) + this._holdAnchorVec.y;
          const anchorZ = this.pos.z + this._holdAnchorVec.z;
          this._anchorRel
            .set(anchorX - this.pos.x, anchorY - this.pos.y, anchorZ - this.pos.z)
            .applyQuaternion(this._invExtraQuat);
          this._anchorTarget[0] = this._anchorRel.x;
          this._anchorTarget[1] = this._anchorRel.y;
          this._anchorTarget[2] = this._anchorRel.z;
          const solved = solveFingerAnchor(this.rig, finger, curls, abduction, this._anchorTarget);
          if (anchorReachWeight(solved.error) > 0) {
            curls = solved.curls;
            abduction = solved.abduction;
          }
        }
      }

      this.abduction[finger] = abduction;
      for (const bone of poseChain(this.rig, finger, curls, abduction, this.palmRelax).bones) {
        const target = this.bones[bone.name];
        if (!target) continue;
        target.position.fromArray(bone.localPosition);
        target.quaternion.fromArray(bone.localQuaternion);
      }
      const tipOff = fingerTipInto(
        this.rig, finger, curls, abduction, 0, this._tipWorldBuf, this.palmRelax,
      );
      this._tipWorldVec.set(tipOff[0], tipOff[1], tipOff[2])
        .applyQuaternion(this._extraQuat)
        .add(this.pos);
      const tIdx = (finger - 1) * 3;
      this.tipPositions[tIdx] = this._tipWorldVec.x;
      this.tipPositions[tIdx + 1] = this._tipWorldVec.y;
      this.tipPositions[tIdx + 2] = this._tipWorldVec.z;
    }
  }

  _place() {
    // Pronation turns the palm about the forward axis; shoulder-anchored yaw
    // and black-key pitch turn gently around the wrist pivot in scene space.
    const roll = this.roll || 0;
    this.rollQuat.setFromAxisAngle(FORWARD_AXIS, roll * this.rig.rollSign);
    this._yawQuat.setFromAxisAngle(UP_AXIS, this.wristYaw || 0);
    this._pitchQuat.setFromAxisAngle(RIGHT_AXIS, this.wristPitch || 0);
    const q = this.root.quaternion
      .copy(this._yawQuat)
      .multiply(this._pitchQuat)
      .multiply(this.rollQuat)
      .multiply(this.tilt)
      .multiply(this.calibration);
    this._offset.copy(this.wristModel).applyQuaternion(q);
    this.root.position.copy(this.pos).sub(this._offset);
    // Flush world transforms and skeleton bone matrices every frame so
    // WebGPURenderer's SkinnedMesh stays locked to `this.root` and `this.forearm`.
    this.root.updateMatrixWorld(true);
    for (const mesh of this._skinnedMeshes) {
      if (mesh.skeleton) mesh.skeleton.update();
    }
  }
}

// --- Facade ---------------------------------------------------------------
export class Hands {
  constructor(scene, options = {}) {
    this.scene = scene;
    this._skinMat = createHandSkinMaterial();
    this._skinMat.mrtNode = null;
    // Dedicated NodeMaterial instances for each rigged SkinnedMesh so WebGPU
    // never shares compiled SkinningNode state across ProceduralHand or L/R.
    this._riggedSkinMats = [];
    this._nailMat = NAIL.clone();
    this._nailMat.mrtNode = null;
    this._forearmAlphaMap = buildForearmAlphaMap();
    this._forearmMat = createSuitSleeveMaterial(this._forearmAlphaMap);
    this._buttonMat = createSuitButtonMaterial();
    this._opacity = clampOpacity(options.opacity, DEFAULT_MODEL_OPACITY);
    this._opacityEl = null;
    this._opacityInput = null;
    this._opacityVal = null;

    this.L = new ProceduralHand(-1, { skin: this._skinMat, nail: this._nailMat });
    this.R = new ProceduralHand(1, { skin: this._skinMat, nail: this._nailMat });
    scene.add(this.L.root);
    scene.add(this.R.root);
    this.visible = true;
    this.notes = null;
    this.upgraded = false;

    this._applyOpacity();
    this._mountOpacityControl();

    if (!USE_PROCEDURAL && typeof window !== 'undefined') this._upgrade();
  }

  _applyOpacity() {
    const alpha = this._opacity;
    const isTransparent = alpha < 0.999;
    for (const mat of [this._skinMat, ...this._riggedSkinMats, this._nailMat, this._buttonMat]) {
      if (mat.transparent !== isTransparent) {
        mat.transparent = isTransparent;
        mat.needsUpdate = true;
      }
      mat.opacity = alpha;
      mat.depthWrite = alpha > 0.001;
    }
    this._forearmMat.opacity = alpha;

    const allowShadow = alpha >= SHADOW_OPACITY_THRESHOLD;
    for (const hand of [this.L, this.R]) {
      hand.root.traverse((o) => {
        if (!(o.isMesh || o.isSkinnedMesh)) return;
        if (o.userData._origCastShadow === undefined) {
          o.userData._origCastShadow = o.castShadow;
        }
        o.castShadow = allowShadow ? o.userData._origCastShadow : false;
      });
    }

    this._syncVisibility();
  }

  _syncVisibility() {
    const show = this.visible && this._opacity > 0.001;
    this.L.visible = show;
    this.R.visible = show;
    this.L.root.visible = show;
    this.R.root.visible = show;
  }

  _mountOpacityControl() {
    if (typeof document === 'undefined') return;
    const existing = document.getElementById('handOpacity');
    if (existing) {
      this._opacityInput = existing;
      this._opacityVal = document.getElementById('handOpacityVal');
      this._syncOpacityUI();
      return;
    }
    const anchor = document.getElementById('handsToggle');
    const hostRow = anchor && anchor.closest ? anchor.closest('label') : null;
    if (!hostRow || !hostRow.parentElement) return;

    ensureOpacityStyles();
    const wrapper = document.createElement('label');
    wrapper.className = 'opacity-control indented';
    wrapper.setAttribute('for', 'handOpacity');

    const head = document.createElement('span');
    head.className = 'opacity-head';
    const title = document.createElement('span');
    title.textContent = 'Hand opacity';
    const val = document.createElement('span');
    val.id = 'handOpacityVal';
    val.className = 'val';
    head.append(title, val);

    const input = document.createElement('input');
    input.id = 'handOpacity';
    input.type = 'range';
    input.min = '0';
    input.max = '100';
    input.step = '1';
    input.setAttribute('aria-label', 'Hand model opacity');
    input.addEventListener('input', (e) => {
      this.setOpacity(Number(e.target.value) / 100);
    });

    wrapper.append(head, input);
    hostRow.after(wrapper);
    this._opacityEl = wrapper;
    this._opacityInput = input;
    this._opacityVal = val;
    this._syncOpacityUI();
  }

  _syncOpacityUI() {
    const pct = Math.round(this._opacity * 100);
    if (this._opacityInput) this._opacityInput.value = String(pct);
    if (this._opacityVal) this._opacityVal.textContent = formatOpacityPercent(this._opacity);
  }

  // Swap in the rigged hands once both GLBs arrive. On any failure the
  // procedural hands stay, so the app never renders without hands.
  async _upgrade() {
    try {
      const loader = new GLTFLoader();
      const base = `${import.meta.env?.BASE_URL ?? '/'}hands/`;
      const [left, right] = await Promise.all([
        loader.loadAsync(`${base}left.glb`),
        loader.loadAsync(`${base}right.glb`),
      ]);
      const skinL = createHandSkinMaterial();
      skinL.mrtNode = null;
      const skinR = createHandSkinMaterial();
      skinR.mrtNode = null;
      this._riggedSkinMats = [skinL, skinR];
      const L = new RiggedHand('L', left, { skin: skinL, forearm: this._forearmMat, button: this._buttonMat });
      const R = new RiggedHand('R', right, { skin: skinR, forearm: this._forearmMat, button: this._buttonMat });

      for (const hand of [this.L, this.R]) this.scene.remove(hand.root);
      this.L = L;
      this.R = R;
      this.scene.add(L.root);
      this.scene.add(R.root);
      this.upgraded = true;
      this._applyOpacity();

      if (this.notes) {
        L.load(this.notes, 'L');
        R.load(this.notes, 'R');
      }
    } catch (error) {
      console.warn('[hands] rigged asset unavailable, keeping the procedural hands', error);
    }
  }

  load(notes) {
    this.notes = notes;
    this.L.load(notes, 'L');
    this.R.load(notes, 'R');
  }

  seek(t) { this.L.seek(t); this.R.seek(t); }

  /**
   * Copy active world-space fingertip coordinates (`[x, y, z, ...]`) for both
   * hands into caller-owned `out` (`Float32Array` of length >= 30) and return
   * the number of tips written (`0..10`). Zero hot-path allocations.
   */
  fillTipPositions(out) {
    if (!out || !this.visible || this._opacity <= 0.001) return 0;
    let count = 0;
    for (let h = 0; h < 2; h++) {
      const hand = h === 0 ? this.L : this.R;
      if (!hand || !hand.root?.visible || !hand.chords?.length || !hand.tipPositions) continue;
      const src = hand.tipPositions;
      for (let f = 0; f < 5; f++) {
        const sIdx = f * 3;
        const x = src[sIdx];
        if (!Number.isFinite(x)) continue;
        const dIdx = count * 3;
        if (dIdx + 2 >= out.length) return count;
        out[dIdx] = x;
        out[dIdx + 1] = src[sIdx + 1];
        out[dIdx + 2] = src[sIdx + 2];
        count++;
      }
    }
    return count;
  }

  // Centre of the playing hands, for a camera that follows the player.
  centerX() {
    if (!this.visible || this._opacity <= 0.001) return null;
    const xs = [this.L, this.R].filter((h) => h.chords.length).map((h) => h.pos.x);
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  }

  update(t, dt) {
    if (!this.visible || this._opacity <= 0.001) {
      this.L.root.visible = false;
      this.R.root.visible = false;
      return;
    }
    this.L.update(t, dt);
    this.R.update(t, dt);
  }

  setVisible(v) {
    this.visible = Boolean(v);
    this._syncVisibility();
  }

  /** Set hand model opacity in `[0, 1]` for both procedural and rigged hands. */
  setOpacity(value) {
    const next = clampOpacity(value, this._opacity);
    this._opacity = next;
    this._applyOpacity();
    this._syncOpacityUI();
    return this._opacity;
  }

  /** Current hand opacity in `[0, 1]`. */
  getOpacity() {
    return this._opacity;
  }

  dispose() {
    if (this._opacityEl) {
      this._opacityEl.remove();
      this._opacityEl = null;
    }
    this._opacityInput = null;
    this._opacityVal = null;
    this._skinMat.dispose();
    for (const mat of this._riggedSkinMats) mat.dispose();
    this._riggedSkinMats = [];
    this._nailMat.dispose();
    this._forearmMat.dispose();
    this._forearmAlphaMap.dispose();
    this._buttonMat.dispose();
    if (this.scene) {
      this.scene.remove(this.L.root);
      this.scene.remove(this.R.root);
    }
  }
}
