// Pure deterministic MIDI humanizer & rigid-MIDI detector.
// Zero Tone.js, Three.js, or DOM imports so Node tests can verify every
// invariant and pump humanized schedules directly through NoteSchedule.

export const HUMANIZE_MODES = Object.freeze(['off', 'subtle', 'expressive']);
export const DEFAULT_HUMANIZE = 'off';

export const HUMANIZE_PRESETS = Object.freeze({
  off: Object.freeze({
    id: 'off',
    timingMs: 0,
    chordRollMs: 0,
    velocityPct: 0,
    melodyBoost: 0,
  }),
  subtle: Object.freeze({
    id: 'subtle',
    timingMs: 4,
    chordRollMs: 5,
    velocityPct: 0.04,
    melodyBoost: 0.03,
  }),
  expressive: Object.freeze({
    id: 'expressive',
    timingMs: 8,
    chordRollMs: 11,
    velocityPct: 0.08,
    melodyBoost: 0.06,
  }),
});

const CHORD_WINDOW_S = 0.015;
const MIN_DURATION_S = 0.02;

function clamp(value, lo, hi) {
  if (!Number.isFinite(value)) return lo;
  return Math.min(hi, Math.max(lo, value));
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Normalise a humanize mode id, falling back to 'off'. */
export function normaliseHumanizeMode(mode) {
  return (typeof mode === 'string' && HUMANIZE_PRESETS[mode]) ? mode : DEFAULT_HUMANIZE;
}

/**
 * Inspect a note array to estimate whether it comes from a rigid/quantized
 * notation export (flat velocities and exact-grid inter-onset intervals).
 *
 * @param {Array<{ time: number, velocity: number }>} notes
 * @returns {{ rigid: boolean, score: number, velocitySpread: number, gridAlignment: number, noteCount: number }}
 */
export function analyzeRigidMidi(notes) {
  if (!Array.isArray(notes) || notes.length < 4) {
    return { rigid: false, score: 0, velocitySpread: 0, gridAlignment: 0, noteCount: Array.isArray(notes) ? notes.length : 0 };
  }

  let sum = 0;
  let sumSq = 0;
  const uniqueOnsets = [];
  let prevTime = -Infinity;

  for (const n of notes) {
    const v = clamp(n.velocity ?? 0.7, 0, 1);
    sum += v;
    sumSq += v * v;
    const t = Number.isFinite(n.time) ? n.time : 0;
    if (t - prevTime > 0.002) {
      uniqueOnsets.push(t);
      prevTime = t;
    }
  }

  const mean = sum / notes.length;
  const variance = Math.max(0, sumSq / notes.length - mean * mean);
  const velocitySpread = Math.sqrt(variance);

  // Check how many inter-onset intervals are exact integer multiples of the
  // shortest common rhythmic step (within 2 ms).
  const iois = [];
  for (let i = 1; i < uniqueOnsets.length; i++) {
    const dt = uniqueOnsets[i] - uniqueOnsets[i - 1];
    if (dt >= 0.03 && dt <= 2.0) iois.push(dt);
  }

  let gridAlignment = 0;
  if (iois.length >= 2) {
    const sorted = [...iois].sort((a, b) => a - b);
    const baseStep = sorted[Math.floor(sorted.length * 0.15)];
    if (baseStep > 0.02) {
      let aligned = 0;
      for (const dt of iois) {
        const ratio = dt / baseStep;
        const err = Math.abs(ratio - Math.round(ratio)) * baseStep;
        if (err <= 0.003) aligned++;
      }
      gridAlignment = aligned / iois.length;
    }
  }

  // Flat velocity (stdDev < 0.04) + high grid alignment (> 0.85) -> rigid export.
  const flatVelScore = clamp(1 - velocitySpread / 0.06, 0, 1);
  const score = clamp(flatVelScore * 0.55 + gridAlignment * 0.45, 0, 1);
  const rigid = velocitySpread < 0.045 && gridAlignment >= 0.8;

  return {
    rigid,
    score,
    velocitySpread,
    gridAlignment,
    noteCount: notes.length,
  };
}

/**
 * Non-destructively humanize a sorted note array for playback scheduling.
 *
 * Guarantees:
 * - Deterministic for a given `(notes, mode, seed)`.
 * - Never mutates input note objects.
 * - Preserves exact note count and multiset of MIDI pitches.
 * - Keeps all times >= 0, durations >= 0.02 s, velocities in (0, 1],
 *   and output sorted by `(time, midi)`.
 *
 * @param {Array<{ midi: number, time: number, duration: number, velocity: number, melody?: boolean }>} notes
 * @param {{ mode?: 'off'|'subtle'|'expressive', seed?: number }} [options]
 * @returns {Array<object>}
 */
export function humanizeNotes(notes, { mode = DEFAULT_HUMANIZE, seed = 0x48554d41 } = {}) {
  if (!Array.isArray(notes) || notes.length === 0) return [];
  const preset = HUMANIZE_PRESETS[normaliseHumanizeMode(mode)];
  if (preset.id === 'off') {
    return notes.map((n) => ({ ...n }));
  }

  const rand = mulberry32(seed);
  const timingS = preset.timingMs / 1000;
  const chordRollS = preset.chordRollMs / 1000;

  // Group near-simultaneous notes into chord clusters so chords roll gently
  // from bottom to top instead of randomly flamming against each other.
  const sortedIdx = notes
    .map((n, idx) => ({ n, idx }))
    .sort((a, b) => a.n.time - b.n.time || a.n.midi - b.n.midi);

  const out = new Array(notes.length);
  let i = 0;
  while (i < sortedIdx.length) {
    const clusterStart = sortedIdx[i].n.time;
    const cluster = [sortedIdx[i]];
    i++;
    while (i < sortedIdx.length && sortedIdx[i].n.time - clusterStart <= CHORD_WINDOW_S) {
      cluster.push(sortedIdx[i]);
      i++;
    }

    // Sort cluster low-to-high for natural upward micro-roll.
    cluster.sort((a, b) => a.n.midi - b.n.midi);

    // Shared group micro-timing offset (triangular distribution centered at 0).
    const groupOffset = ((rand() + rand()) - 1) * timingS;
    const rollStep = cluster.length > 1 ? chordRollS / (cluster.length - 1) : 0;

    for (let k = 0; k < cluster.length; k++) {
      const src = cluster[k].n;
      const microJitter = (rand() * 2 - 1) * (timingS * 0.25);
      const rollOffset = k * rollStep;
      const newTime = Math.max(0, (Number.isFinite(src.time) ? src.time : 0) + groupOffset + rollOffset + microJitter);

      const baseVel = clamp(src.velocity ?? 0.7, 0.02, 1);
      const velScale = 1 + ((rand() + rand()) - 1) * preset.velocityPct;
      const melodyLift = src.melody ? preset.melodyBoost : 0;
      const newVel = clamp(baseVel * velScale + melodyLift, 0.02, 1);

      const newDur = Math.max(MIN_DURATION_S, Number.isFinite(src.duration) ? src.duration : MIN_DURATION_S);

      out[cluster[k].idx] = {
        ...src,
        time: newTime,
        duration: newDur,
        velocity: newVel,
      };
    }
  }

  out.sort((a, b) => a.time - b.time || a.midi - b.midi);
  return out;
}
