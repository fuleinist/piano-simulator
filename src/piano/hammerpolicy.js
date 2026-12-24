// Pure hammer action kinematics and escapement physics policy.
// Zero three.js or DOM imports so Node unit tests verify throw timing,
// string strike rebound, backcheck hold, release return, and una corda offsets.

export const HAMMER_COUNT = 88;

export const HAMMER_PHASE = Object.freeze({
  REST: 0,
  THROW: 1,
  REBOUND: 2,
  CHECK: 3,
  RETURN: 4,
});

/**
 * Physical timing and rebound constants modeling a real piano escapement action:
 * - Throw reaches strike (angle = 1.0 normalized) in ~18..38 ms depending on velocity
 * - On impact, the hammer rebounds immediately rather than sticking to the string
 * - While the key remains held, the backcheck catches the hammer at ~28% travel
 * - On key release, the hammer returns smoothly to rest (angle = 0)
 */
export const HAMMER_PHYSICS = Object.freeze({
  minThrowSpeed: 26.0, // normalized units/s at velocity = 0 (~38 ms)
  maxThrowSpeed: 56.0, // normalized units/s at velocity = 1 (~18 ms)
  reboundRestitution: 0.48,
  reboundGravity: 34.0,
  backcheckRatio: 0.28,
  checkStiffness: 24.0,
  returnSpeed: 14.0,
  settleEps: 1e-3,
  maxDt: 0.05,
  grandStrikeAngle: 0.08, // rad subtle upward strike impulse from string-contact rest pose
  uprightStrikeAngle: -0.44, // rad backward (-Z) toward vertical strings
  grandUnaCordaShiftX: 0.14, // lateral hammer shift when CC67 is depressed
  uprightUnaCordaRestRatio: 0.16, // rest-rail forward tilt reducing throw distance
});

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

/**
 * Allocate an 88-slot hammer state bank once at Piano construction time.
 * Every field is a primitive so `stepHammerBank` runs with zero allocations.
 */
export function createHammerBank(count = HAMMER_COUNT) {
  const n = Math.max(1, Math.floor(count));
  const slots = new Array(n);
  for (let i = 0; i < n; i++) {
    slots[i] = {
      phase: HAMMER_PHASE.REST,
      angle: 0, // normalized [0..1] fraction of strikeAngle
      angularVel: 0,
      velocity: 0,
      keyHeld: false,
    };
  }
  return { count: n, slots };
}

/**
 * Trigger a hammer throw for key index `0..87` with normalized MIDI velocity `0..1`.
 * Safe to call mid-motion (supports rapid trills and repeated notes).
 */
export function triggerHammer(bank, index, velocity = 0.8) {
  if (!bank || index < 0 || index >= bank.count) return false;
  const v = clamp(velocity, 0, 1);
  const s = bank.slots[index];
  s.keyHeld = true;
  s.velocity = v;
  s.phase = HAMMER_PHASE.THROW;
  const speed = HAMMER_PHYSICS.minThrowSpeed
    + (HAMMER_PHYSICS.maxThrowSpeed - HAMMER_PHYSICS.minThrowSpeed) * v;
  s.angularVel = Math.max(s.angularVel, speed);
  return true;
}

/**
 * Release a key so a hammer held in backcheck transitions to RETURN.
 */
export function releaseHammer(bank, index) {
  if (!bank || index < 0 || index >= bank.count) return false;
  const s = bank.slots[index];
  s.keyHeld = false;
  if (s.phase === HAMMER_PHASE.CHECK) {
    s.phase = HAMMER_PHASE.RETURN;
  }
  return true;
}

/**
 * Advance all 88 hammer slots by `dt` seconds (zero per-frame allocations).
 * Returns `true` if any hammer angle changed this step.
 */
export function stepHammerBank(bank, dt) {
  if (!bank || !Number.isFinite(dt) || dt <= 0) return false;
  const step = Math.min(dt, HAMMER_PHYSICS.maxDt);
  const slots = bank.slots;
  const n = bank.count;
  let dirty = false;

  for (let i = 0; i < n; i++) {
    const s = slots[i];
    if (s.phase === HAMMER_PHASE.REST) continue;

    const prev = s.angle;
    if (s.phase === HAMMER_PHASE.THROW) {
      s.angle += s.angularVel * step;
      if (s.angle >= 1) {
        s.angle = 1;
        // Immediate escapement rebound off the string.
        s.angularVel = -Math.abs(s.angularVel) * HAMMER_PHYSICS.reboundRestitution;
        s.phase = HAMMER_PHASE.REBOUND;
      }
    } else if (s.phase === HAMMER_PHASE.REBOUND) {
      s.angularVel -= HAMMER_PHYSICS.reboundGravity * step;
      s.angle += s.angularVel * step;
      const floorTarget = s.keyHeld ? HAMMER_PHYSICS.backcheckRatio : 0;
      if (s.angle <= floorTarget) {
        s.angle = floorTarget;
        s.angularVel = 0;
        s.phase = s.keyHeld ? HAMMER_PHASE.CHECK : HAMMER_PHASE.REST;
      }
    } else if (s.phase === HAMMER_PHASE.CHECK) {
      if (!s.keyHeld) {
        s.phase = HAMMER_PHASE.RETURN;
      } else {
        const diff = HAMMER_PHYSICS.backcheckRatio - s.angle;
        if (Math.abs(diff) > HAMMER_PHYSICS.settleEps) {
          s.angle += diff * Math.min(1, HAMMER_PHYSICS.checkStiffness * step);
        } else {
          s.angle = HAMMER_PHYSICS.backcheckRatio;
        }
      }
    } else if (s.phase === HAMMER_PHASE.RETURN) {
      if (s.keyHeld) {
        s.phase = HAMMER_PHASE.CHECK;
      } else {
        s.angle -= s.angle * Math.min(1, HAMMER_PHYSICS.returnSpeed * step);
        if (s.angle <= HAMMER_PHYSICS.settleEps) {
          s.angle = 0;
          s.angularVel = 0;
          s.phase = HAMMER_PHASE.REST;
        }
      }
    }

    if (Math.abs(s.angle - prev) > 1e-6 || s.phase !== HAMMER_PHASE.REST) {
      dirty = true;
    }
  }

  return dirty;
}

/**
 * Pure una corda (CC67 soft pedal) offset descriptor for Grand and Upright actions:
 * - Grand: shifts hammer rail laterally along +X
 * - Upright: tilts rest rail closer to the vertical strings
 */
export function unaCordaOffset(model, depth = 0) {
  const d = clamp(depth, 0, 1);
  if (model === 'upright') {
    return {
      shiftX: 0,
      restRatio: d * HAMMER_PHYSICS.uprightUnaCordaRestRatio,
    };
  }
  return {
    shiftX: d * HAMMER_PHYSICS.grandUnaCordaShiftX,
    restRatio: 0,
  };
}
