// Dynamic key-label policy: note pitch-class names, active-key selection, and
// anchor geometry for the note-name + finger-number badges shown while playing.
// Pure module: no Three.js and no DOM imports, so Node tests run it directly.

import {
  BLACK_TOP, KEY_BACK_Z, MIDI_MAX, MIDI_MIN, isBlack, keyX,
} from './layout.js';

/** Maximum simultaneous active key labels rendered in one frame. */
export const MAX_LABELS = 24;

/** Twelve pitch-class labels in chromatic order (no octave digit). */
export const PITCH_CLASSES = Object.freeze([
  'C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B',
]);

/** Valid pianist finger numbers (1 = thumb .. 5 = pinky). */
export const FINGERS = Object.freeze([1, 2, 3, 4, 5]);

/**
 * Hand-coded palette matching the piano simulator's left/right colour language
 * (bright cyan/blue for Left Hand, warm amber/orange for Right Hand).
 */
export const LABEL_COLORS = Object.freeze({
  L: Object.freeze({
    text: '#6be6ff',
    badgeFill: '#5cdcf5',
    badgeStroke: '#0d141d',
    badgeText: '#0d141d',
  }),
  R: Object.freeze({
    text: '#ffc25c',
    badgeFill: '#ffbb52',
    badgeStroke: '#1a1208',
    badgeText: '#1a1208',
  }),
});

/**
 * Spatial anchor constants in keyboard scene units (1 unit = 1 white-key width).
 * - The note letter sits on the dark fallboard strip just behind KEY_BACK_Z.
 * - The circular finger badge sits directly below it near the upper end of the
 *   key, elevated above BLACK_TOP so badges on white keys never clip adjacent
 *   black keys.
 */
export const NOTE_LABEL_Z = KEY_BACK_Z - 0.56;
export const NOTE_LABEL_Y = BLACK_TOP + 0.14;
export const BADGE_Z = KEY_BACK_Z + 0.68;
export const BADGE_Y = BLACK_TOP + 0.08;
export const NOTE_LABEL_SIZE = 0.86;
export const BADGE_SIZE = 0.88;

/**
 * Pitch-class name without octave (e.g. 60 -> 'C', 61 -> 'C#', 62 -> 'D').
 * Returns '' for non-finite input.
 */
export function notePitchClass(midi) {
  if (!Number.isFinite(midi)) return '';
  const pc = ((Math.round(midi) % 12) + 12) % 12;
  return PITCH_CLASSES[pc];
}

/** Normalise a hand value to 'L' or 'R' (falls back to 'R' when unknown). */
export function normaliseHand(hand) {
  return hand === 'L' ? 'L' : 'R';
}

/** Normalise a finger number to an integer in 1..5, or null when missing. */
export function normaliseFinger(finger) {
  const n = Math.round(Number(finger));
  return n >= 1 && n <= 5 ? n : null;
}

/**
 * Anchor positions in scene space for one MIDI key's note label and finger badge.
 * Both sit along the key's X centre; black keys nudge the badge slightly forward
 * if needed while keeping the vertical column aligned with the note letter.
 */
export function labelAnchors(midi) {
  const x = keyX(midi);
  const black = isBlack(midi);
  return {
    x,
    noteY: NOTE_LABEL_Y,
    noteZ: NOTE_LABEL_Z,
    badgeY: black ? BADGE_Y + 0.04 : BADGE_Y,
    badgeZ: BADGE_Z,
  };
}

/**
 * Collect the currently sounding key labels at piece time `t` (seconds).
 *
 * Expects `notes` sorted by ascending `time` (as produced by `assignFingering`).
 * Only notes with `note.time <= t && t <= note.time + note.duration` are active.
 * If the same MIDI key has overlapping active notes (e.g. a quick re-strike),
 * the most recently started note wins.
 *
 * Results are ordered by ascending MIDI pitch and capped at `MAX_LABELS`.
 *
 * @param {Array<{midi: number, time: number, duration: number, hand?: string, finger?: number}>} notes
 * @param {number} t
 * @returns {Array<{midi: number, label: string, finger: number|null, hand: 'L'|'R', x: number, noteY: number, noteZ: number, badgeY: number, badgeZ: number}>}
 */
export function activeKeyLabels(notes, t) {
  if (!Array.isArray(notes) || !notes.length || !Number.isFinite(t)) return [];

  const byMidi = new Map();
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (!n || !Number.isFinite(n.time) || !Number.isFinite(n.midi)) continue;
    if (n.midi < MIDI_MIN || n.midi > MIDI_MAX) continue;
    const start = n.time;
    const end = start + (Number.isFinite(n.duration) ? Math.max(0, n.duration) : 0);
    if (t < start || t > end) continue;

    const prev = byMidi.get(n.midi);
    if (!prev || start >= prev.time) {
      byMidi.set(n.midi, n);
    }
  }

  if (!byMidi.size) return [];

  const midis = [...byMidi.keys()].sort((a, b) => a - b);
  const count = Math.min(midis.length, MAX_LABELS);
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const midi = midis[i];
    const n = byMidi.get(midi);
    const anchors = labelAnchors(midi);
    out[i] = {
      midi,
      label: notePitchClass(midi),
      finger: normaliseFinger(n.finger),
      hand: normaliseHand(n.hand),
      ...anchors,
    };
  }
  return out;
}
