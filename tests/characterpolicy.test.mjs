import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  SCENE_UNITS_PER_METER,
  FLOOR_Y,
  BENCH_TOP_Y,
  SHOULDER_X_OFFSET,
  SHOULDER_Z,
  KEYBOARD_X_MIN,
  KEYBOARD_X_MAX,
  VRM_SAMPLES_CDN_BASE,
  VRM_SAMPLES_RAW_BASE,
  DEFAULT_CHARACTER_PRESET,
  CHARACTER_PRESETS,
  CHARACTER_PRESET_IDS,
  resolveCharacterPreset,
  cycleCharacterPreset,
  characterModelUrls,
  seatedAnchor,
  benchColliderBounds,
  SEATED_CLOTHING_POLICY,
  seatedSkirtRestBias,
  computeSkirtRingConstraint,
  pedalTargets,
  handTargetOffset,
  solveTwoBoneIK,
  torsoSway,
  torsoBreathing,
  headGazeTarget,
  pedalFootAngles,
  characterVisibilityPolicy,
  handReplacementMode,
} from '../src/characterpolicy.js';

describe('characterpolicy presets and madjin/vrm-samples URLs', () => {
  it('defaults to off and exposes curated VRM presets', () => {
    assert.equal(DEFAULT_CHARACTER_PRESET, 'off');
    assert.equal(CHARACTER_PRESET_IDS[0], 'off');
    assert.ok(CHARACTER_PRESETS.length >= 5);
    assert.equal(resolveCharacterPreset(null).id, 'off');
    assert.equal(resolveCharacterPreset('unknown-id').id, 'off');
    assert.equal(resolveCharacterPreset('SAMPLE-A').id, 'sample-a');
  });

  it('cycles forward and backward cleanly across all presets', () => {
    let id = DEFAULT_CHARACTER_PRESET;
    const seen = [];
    for (let i = 0; i < CHARACTER_PRESET_IDS.length; i++) {
      id = cycleCharacterPreset(id, 1);
      seen.push(id);
    }
    assert.equal(id, DEFAULT_CHARACTER_PRESET);
    assert.equal(new Set(seen).size, CHARACTER_PRESET_IDS.length);
    assert.equal(cycleCharacterPreset('off', -1), CHARACTER_PRESET_IDS[CHARACTER_PRESET_IDS.length - 1]);
  });

  it('builds CORS-enabled jsDelivr primary and GitHub Raw fallback URLs', () => {
    assert.equal(characterModelUrls('off'), null);
    for (const preset of CHARACTER_PRESETS) {
      if (preset.id === 'off') continue;
      const urls = characterModelUrls(preset.id);
      assert.ok(urls, `expected URLs for ${preset.id}`);
      assert.ok(urls.primary.startsWith(VRM_SAMPLES_CDN_BASE));
      assert.ok(urls.fallback.startsWith(VRM_SAMPLES_RAW_BASE));
      assert.ok(urls.primary.endsWith('.vrm'));
      assert.ok(urls.fallback.endsWith('.vrm'));
    }
  });
});

describe('seatedAnchor', () => {
  it('aligns floor, bench height, and pedal targets with piano keybed geometry', () => {
    const grand = seatedAnchor('grand', 1.65);
    const upright = seatedAnchor('upright', 1.65);
    const keysOnly = seatedAnchor('keys', 1.65);

    assert.equal(grand.floorY, FLOOR_Y);
    assert.equal(grand.benchTopY, BENCH_TOP_Y);
    assert.equal(grand.scale, SCENE_UNITS_PER_METER);
    assert.equal(grand.showBench, true);
    assert.equal(keysOnly.showBench, false);
    assert.ok(upright.pelvisPos[2] < grand.pelvisPos[2], 'upright sits slightly closer');
    assert.ok(grand.shoulderY > 0, 'seated shoulders are above white key surface (y=0)');
    assert.ok(grand.thighRadius >= 2.6 && grand.thighRadius <= 3.8, 'thigh radius seats hips flush on bench');
    assert.ok(grand.benchPos[2] < grand.pelvisPos[2], 'bench centers slightly forward under thighs');

    const petite = seatedAnchor('grand', 1.42);
    assert.ok(petite.pelvisPos[2] < grand.pelvisPos[2] - 2.0, 'petite avatars sit closer so arm/leg IK stay un-clamped');

    const gp = pedalTargets('grand');
    const up = pedalTargets('upright');
    const kp = pedalTargets('keys');
    assert.equal(gp.hasPedals, true);
    assert.equal(up.hasPedals, true);
    assert.equal(kp.hasPedals, false);
    assert.ok(gp.pedalTipZ < up.pedalTipZ, 'grand lyre pedals sit deeper under the piano than upright pedals');
    assert.ok(gp.pedalTopY > FLOOR_Y && up.pedalTopY > FLOOR_Y, 'pedal spoons sit above FLOOR_Y');
  });

  it('computes bounded wrist target offsets for shorter VRM hands', () => {
    const shortHand = handTargetOffset(2.4, 2.85);
    assert.ok(shortHand[1] < 0, 'lowers wrist slightly for shorter fingers');
    assert.ok(shortHand[2] < -1.0, 'advances wrist forward so fingertips reach key strike depth');
    const longHand = handTargetOffset(3.5, 3.6);
    assert.ok(Math.abs(longHand[2]) < Math.abs(shortHand[2]), 'longer hands need less forward shift');
  });
});

describe('solveTwoBoneIK', () => {
  it('satisfies exact bone segment lengths across reachable targets', () => {
    const shoulder = [-SHOULDER_X_OFFSET, 11.5, SHOULDER_Z];
    const L1 = 13.0;
    const L2 = 12.0;
    const pole = [-0.4, -0.85, 0.3];

    for (const target of [
      [-14, 1.5, 5.5],
      [-7.5, 2.0, 6.0],
      [0, 1.8, 5.0],
      [-20, 1.2, 7.0],
    ]) {
      const res = solveTwoBoneIK(shoulder, target, L1, L2, pole);
      const d1 = Math.hypot(
        res.elbow[0] - shoulder[0],
        res.elbow[1] - shoulder[1],
        res.elbow[2] - shoulder[2],
      );
      const d2 = Math.hypot(
        res.target[0] - res.elbow[0],
        res.target[1] - res.elbow[1],
        res.target[2] - res.elbow[2],
      );
      assert.ok(Math.abs(d1 - L1) < 1e-3, `upper arm length drift: ${d1} vs ${L1}`);
      assert.ok(Math.abs(d2 - L2) < 1e-3, `forearm length drift: ${d2} vs ${L2}`);
      assert.ok(res.elbow[1] < shoulder[1], 'elbow bends downward along pole vector');
    }
  });

  it('handles full 88-key range (A0 to C8) with torso sway and zero NaNs', () => {
    const anchor = seatedAnchor('grand', 1.65);
    const out = { elbow: [0, 0, 0], target: [0, 0, 0], reachRatio: 0, clamped: false };
    const sway = { leanX: 0, leanZ: 0, spineYaw: 0, spinePitch: 0, chestRoll: 0 };

    for (let x = KEYBOARD_X_MIN; x <= KEYBOARD_X_MAX; x += 2) {
      torsoSway(x - 4, x + 4, 0.5, sway);
      const shoulder = [
        sway.leanX + SHOULDER_X_OFFSET,
        anchor.shoulderY,
        anchor.shoulderZ + sway.leanZ,
      ];
      const res = solveTwoBoneIK(
        shoulder,
        [x, 1.5, 5.5],
        anchor.upperArmLen,
        anchor.forearmLen,
        [0.4, -0.85, 0.3],
        out,
      );
      assert.equal(res, out, 'reuses output object without allocating');
      for (const v of [...res.elbow, ...res.target, res.reachRatio]) {
        assert.ok(Number.isFinite(v), `expected finite IK value at x=${x}`);
      }
    }
  });

  it('clamps over-extended and zero-distance targets safely without NaN', () => {
    const over = solveTwoBoneIK([0, 10, 20], [100, 10, -50], 12, 11, [0, -1, 0]);
    assert.equal(over.clamped, true);
    assert.ok(over.reachRatio > 1);
    assert.ok(over.elbow.every(Number.isFinite));

    const zero = solveTwoBoneIK([0, 10, 20], [0, 10, 20], 12, 11, [0, -1, 0]);
    assert.equal(zero.clamped, true);
    assert.ok(zero.elbow.every(Number.isFinite));
  });
});

describe('upper-body dynamics, gaze, and pedals', () => {
  it('computes symmetric torso sway and bounded gaze', () => {
    const left = torsoSway(-22, -10, 0.8);
    const right = torsoSway(10, 22, 0.8);
    assert.ok(Math.abs(left.leanX + right.leanX) < 1e-9);
    assert.ok(Math.abs(left.spineYaw + right.spineYaw) < 1e-9);
    assert.ok(left.leanX < 0 && right.leanX > 0);
    assert.ok(left.leanZ < 0);

    const gazeL = headGazeTarget([-24, 1, 2], [-18, 1, 2], 0.5);
    const gazeR = headGazeTarget([18, 1, 2], [24, 1, 2], 0.5);
    assert.ok(gazeL.yaw > 0 && gazeR.yaw < 0);
    assert.ok(Math.abs(gazeL.yaw) <= 0.52);
    assert.ok(gazeL.pitch <= 0.12 && gazeL.pitch >= -0.55);
  });

  it('computes bounded breathing and chord-strike micro-motion without allocating', () => {
    const out = { spinePitch: 0, chestPitch: 0 };
    const calm = torsoBreathing(0, 0, 0, out);
    assert.equal(calm, out);
    assert.equal(calm.spinePitch, 0);
    assert.equal(calm.chestPitch, 0);

    const struck = torsoBreathing(1.0, 0.8, 1.0, out);
    assert.ok(struck.chestPitch > 0.01 && struck.chestPitch <= 0.06);
    assert.ok(struck.spinePitch > 0.01 && struck.spinePitch <= 0.06);
  });

  it('articulates ankles smoothly for damper, una corda, and sostenuto pedals', () => {
    const rest = pedalFootAngles({ unaCorda: 0, sostenuto: 0, damper: 0 });
    const pressed = pedalFootAngles({ unaCorda: 0, sostenuto: 1, damper: 1 });
    assert.ok(pressed.rightAnklePitch > rest.rightAnklePitch);
    assert.ok(pressed.leftAnklePitch > rest.leftAnklePitch);
    assert.equal(pressed.leftFootX, 0.0, 'left foot shifts to sostenuto when active');
  });
});

describe('camera occlusion and hand replacement policy', () => {
  it('hides head and torso in top and close views and when camera orbits near head', () => {
    const perform = characterVisibilityPolicy('perform', [0, 36, 103], [0, 14, 19]);
    assert.equal(perform.showHead, true);
    assert.equal(perform.showTorso, true);
    assert.equal(perform.opacity, 1.0);

    const top = characterVisibilityPolicy('top', [0, 60, 0], [0, 14, 19]);
    assert.equal(top.showHead, false);
    assert.equal(top.showTorso, false);
    assert.equal(top.opacity, 1.0, 'top view must not fade the character to a ghost');

    const close = characterVisibilityPolicy('close', [6, 16, 20], [0, 14, 19]);
    assert.equal(close.showHead, false);
    assert.equal(close.opacity, 1.0);

    const free = characterVisibilityPolicy('free', [0, 40, 60], [0, 14, 19]);
    assert.equal(free.showHead, true);
    assert.equal(free.opacity, 1.0);

    const nearHead = characterVisibilityPolicy('perform', [1, 15, 22], [0, 14, 19]);
    assert.equal(nearHead.showHead, false);
  });

  it('keeps hand solver active while suppressing standalone hand meshes when character has fingers', () => {
    assert.deepEqual(handReplacementMode(false, false, true), {
      suppressStandaloneHands: false,
      driveHandsSolver: true,
    });
    assert.deepEqual(handReplacementMode(true, true, false), {
      suppressStandaloneHands: true,
      driveHandsSolver: true,
    });
    assert.deepEqual(handReplacementMode(true, false, true), {
      suppressStandaloneHands: false,
      driveHandsSolver: true,
    });
  });

  it('stays pure with zero Three.js, Tone.js, or DOM references', () => {
    const src = readFileSync(new URL('../src/characterpolicy.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]three/);
    assert.doesNotMatch(src, /from\s+['"]tone/);
    assert.doesNotMatch(src, /\b(document|window|localStorage)\b/);
  });
});

describe('seated clothing bench collider policy', () => {
  it('computes finite bench AABB bounds for grand/upright and disables for keys', () => {
    const grand = seatedAnchor('grand', 1.62);
    const out = { enabled: false, min: [0, 0, 0], max: [0, 0, 0], topY: 0, frontZ: 0, backZ: 0 };
    const b = benchColliderBounds(grand, out);
    assert.equal(b, out, 'must reuse caller-supplied out object');
    assert.equal(b.enabled, true);
    assert.equal(b.max[1], grand.benchTopY);
    assert.equal(b.min[1], grand.benchTopY - SEATED_CLOTHING_POLICY.benchThickness);
    assert.ok(b.frontZ < grand.benchPos[2] && b.backZ > grand.benchPos[2]);
    assert.ok(Math.abs((b.max[0] - b.min[0]) - grand.benchWidth) < 1e-6);
    assert.ok(Math.abs((b.max[2] - b.min[2]) - grand.benchDepth) < 1e-6);

    const upright = seatedAnchor('upright', 1.62);
    const bu = benchColliderBounds(upright);
    assert.equal(bu.enabled, true);
    assert.ok(bu.frontZ < b.frontZ, 'upright bench sits closer to piano than grand');

    const keys = seatedAnchor('keys', 1.62);
    const bk = benchColliderBounds(keys);
    assert.equal(bk.enabled, false, 'keys-only mode hides bench and disables bench collider');
  });

  it('keeps SEATED_CLOTHING_POLICY guardrails within physically stable bounds', () => {
    assert.ok(SEATED_CLOTHING_POLICY.gravityFloor >= 0.25 && SEATED_CLOTHING_POLICY.gravityFloor <= 0.8);
    assert.ok(SEATED_CLOTHING_POLICY.stiffnessScale > 0.1 && SEATED_CLOTHING_POLICY.stiffnessScale < 1.0);
    assert.ok(SEATED_CLOTHING_POLICY.settleSteps >= 12 && SEATED_CLOTHING_POLICY.settleSteps <= 60);
  });
});

describe('Phase 2 seated skirt rest-pose bias and circumferential ring cohesion policy', () => {
  it('computes directional seated skirt rest bias with depth decay and zero allocation', () => {
    const out = { pitchForward: 0, flareX: 0, flareZ: 0, weight: 0 };

    // Front chain (-Z) pitches forward over seated thighs and decays toward the hem.
    const front0 = seatedSkirtRestBias(0, -1, 0, SEATED_CLOTHING_POLICY, out);
    assert.equal(front0, out, 'must reuse caller-supplied out object');
    assert.ok(front0.pitchForward > 0.3, `expected positive forward pitch (${front0.pitchForward})`);
    assert.equal(front0.flareX, 0);
    assert.equal(front0.flareZ, 0);
    const rootPitch = front0.pitchForward;

    const front1 = seatedSkirtRestBias(0, -1, 1, SEATED_CLOTHING_POLICY, out);
    assert.ok(front1.pitchForward > 0 && front1.pitchForward < rootPitch * 0.6, 'hem bias must decay down the chain');

    // Back chain (+Z) flares gently backward over the bench cushion.
    const back0 = seatedSkirtRestBias(0, 1, 0, SEATED_CLOTHING_POLICY);
    assert.equal(back0.pitchForward, 0);
    assert.ok(back0.flareZ > 0.15, `expected positive back flare (${back0.flareZ})`);

    // Left (-X) and right (+X) side chains flare symmetrically outward.
    const left0 = seatedSkirtRestBias(-1, 0, 0, SEATED_CLOTHING_POLICY);
    const right0 = seatedSkirtRestBias(1, 0, 0, SEATED_CLOTHING_POLICY);
    assert.ok(left0.flareX < 0 && right0.flareX > 0);
    assert.ok(Math.abs(left0.flareX + right0.flareX) < 1e-9);
  });

  it('computes dead-banded, stability-bounded circumferential skirt ring corrections', () => {
    const rest = 10.0;
    // Inside dead-band: zero correction.
    assert.equal(computeSkirtRingConstraint(rest, rest, SEATED_CLOTHING_POLICY), 0);
    assert.equal(computeSkirtRingConstraint(rest * 1.1, rest, SEATED_CLOTHING_POLICY), 0);
    assert.equal(computeSkirtRingConstraint(rest * 0.8, rest, SEATED_CLOTHING_POLICY), 0);

    // Over-stretched: positive pull-together correction, bounded <= 0.35.
    const stretchCorr = computeSkirtRingConstraint(rest * 2.0, rest, SEATED_CLOTHING_POLICY);
    assert.ok(stretchCorr > 0 && stretchCorr <= 0.35, `stretchCorr=${stretchCorr}`);

    // Over-compressed: negative push-apart correction, bounded >= -0.35.
    const compCorr = computeSkirtRingConstraint(rest * 0.3, rest, SEATED_CLOTHING_POLICY);
    assert.ok(compCorr < 0 && compCorr >= -0.35, `compCorr=${compCorr}`);

    // Degenerate inputs stay safe.
    assert.equal(computeSkirtRingConstraint(0, rest, SEATED_CLOTHING_POLICY), 0);
    assert.equal(computeSkirtRingConstraint(NaN, rest, SEATED_CLOTHING_POLICY), 0);
  });
});
