// Hand split tests. Run: node --test tests/fingering.test.mjs
//
// The rule under test comes from how a score divides the hands: the lower staff
// is the left hand and the upper staff is the right hand, whatever the pitch and
// whatever the clef. A MIDI track stands in for a staff, so a track that names
// its hand must keep all of its notes, and only a file with no staff evidence
// may fall back to the register and continuity rules.
import test from 'node:test';
import assert from 'node:assert/strict';

import { splitHands, assignFingering, markMelody } from '../src/fingering.js';

const note = (over) => ({ midi: 60, time: 0, duration: 0.5, velocity: 0.6, track: 0, ...over });

const hands = (notes) => notes.map((n) => n.hand);
const at = (out, midi) => out.filter((n) => n.midi === midi).map((n) => n.hand);

test('a named left-hand track keeps a chord above middle C on the left', () => {
  // Moonlight-style accompaniment: the lower staff climbs over middle C.
  const out = splitHands([
    note({ midi: 60, track: 1, trackName: 'Piano left' }),
    note({ midi: 64, track: 1, trackName: 'Piano left' }),
    note({ midi: 67, track: 1, trackName: 'Piano left' }),
  ]);
  assert.deepEqual(hands(out), ['L', 'L', 'L']);
});

test('a named right-hand track keeps a low note on the right', () => {
  const out = splitHands([note({ midi: 45, track: 0, trackName: 'Piano right' })]);
  assert.deepEqual(hands(out), ['R']);
});

test('a LilyPond staff title names a hand: up is right and down is left', () => {
  // A Mutopia export names the staves "up:1" and "down:1".
  const out = splitHands([
    note({ midi: 66, track: 0, trackName: 'up:1' }),
    note({ midi: 50, track: 1, trackName: 'down:1' }),
  ]);
  assert.deepEqual(at(out, 66), ['R']);
  assert.deepEqual(at(out, 50), ['L']);
});

test('dotted hand abbreviations resolve in track titles', () => {
  const out = splitHands([
    note({ midi: 45, time: 0, track: 0, trackName: 'Piano R.H.' }),
    note({ midi: 72, time: 1, track: 1, trackName: 'Piano L.H.' }),
    note({ midi: 47, time: 2, track: 2, trackName: 'm.d.' }),
    note({ midi: 74, time: 3, track: 3, trackName: 'm.s.' }),
  ]);
  assert.deepEqual(at(out, 45), ['R']);
  assert.deepEqual(at(out, 72), ['L']);
  assert.deepEqual(at(out, 47), ['R']);
  assert.deepEqual(at(out, 74), ['L']);
});

test('a track name that merely contains ms or md names no hand', () => {
  // "MS Basic" is the GM soundfont label that MuseScore and several Windows
  // exports put on a generic track. Matching the bare two-letter word pinned
  // the whole track to the left hand, E5 included. Only the dotted m.d. / m.s.
  // forms name a hand.
  const out = splitHands([
    note({ midi: 45, time: 0, track: 0, trackName: 'MS Basic' }),
    note({ midi: 72, time: 0.5, track: 0, trackName: 'MS Basic' }),
    note({ midi: 50, time: 1.0, track: 0, trackName: 'MS Basic' }),
    note({ midi: 76, time: 1.5, track: 0, trackName: 'MS Basic' }),
  ]);
  assert.deepEqual(at(out, 45), ['L']);
  assert.deepEqual(at(out, 72), ['R'], 'a high note stays with the right hand');
  assert.deepEqual(at(out, 50), ['L']);
  assert.deepEqual(at(out, 76), ['R']);
});

test('the bare tokens MD and MS do not name a hand', () => {
  const out = splitHands([
    note({ midi: 43, time: 0, track: 0, trackName: 'MD' }),
    note({ midi: 79, time: 0, track: 1, trackName: 'MS' }),
  ]);
  assert.deepEqual(at(out, 43), ['L']);
  assert.deepEqual(at(out, 79), ['R']);
});

test('a left-hand octave stays whole when the right hand sounds with it', () => {
  // The opening bar of the Moonlight: C#2 and C#3 are one left-hand octave,
  // and the right hand enters on G#3 at the same moment. A split at the widest
  // gap would hand C#3 to the right hand and break the octave.
  const out = splitHands([
    note({ midi: 37, track: 1, trackName: 'Piano left' }),
    note({ midi: 49, track: 1, trackName: 'Piano left' }),
    note({ midi: 56, track: 0, trackName: 'Piano right' }),
  ]);
  assert.deepEqual(at(out, 37), ['L']);
  assert.deepEqual(at(out, 49), ['L'], 'the octave keeps both notes');
  assert.deepEqual(at(out, 56), ['R']);
});

test('each staff keeps its own notes when both hands sound together', () => {
  const out = splitHands([
    note({ midi: 43, track: 1, trackName: 'Accompaniment left' }),
    note({ midi: 67, track: 0, trackName: 'Piano right' }),
    note({ midi: 72, track: 0, trackName: 'Piano right' }),
  ]);
  assert.deepEqual(at(out, 43), ['L']);
  assert.deepEqual(at(out, 67), ['R']);
  assert.deepEqual(at(out, 72), ['R']);
});

test('a lone bass note in an unnamed track goes to the left hand', () => {
  // A single-track file carries both hands, so the register decides. A bass
  // note under C3 must not follow the track average up into the right hand.
  const out = splitHands([
    note({ midi: 35, time: 1 }),
    note({ midi: 72, time: 2 }),
  ]);
  assert.deepEqual(at(out, 35), ['L']);
  assert.deepEqual(at(out, 72), ['R']);
});

test('an octave across middle C stays on one hand', () => {
  const out = splitHands([note({ midi: 48 }), note({ midi: 60 })]);
  assert.deepEqual(hands(out), ['L', 'L']);
});

test('middle C alone goes to the right hand', () => {
  const out = splitHands([note({ midi: 60 })]);
  assert.deepEqual(hands(out), ['R']);
});

test('a chord wider than one hand divides where both hands can reach', () => {
  // Six notes over two octaves: no single hand reaches this, and a reachable
  // division exists, so the split must find it.
  const midis = [41, 48, 55, 72, 79, 84];
  const out = splitHands(midis.map((midi) => note({ midi })));
  const left = out.filter((n) => n.hand === 'L').map((n) => n.midi);
  const right = out.filter((n) => n.hand === 'R').map((n) => n.midi);
  assert.ok(left.length && right.length, 'both hands play');
  assert.ok(Math.max(...left) < Math.min(...right), 'the left hand takes the lower notes');
  assert.ok(Math.max(...left) - Math.min(...left) <= 15, 'the left hand spans no more than a tenth');
  assert.ok(Math.max(...right) - Math.min(...right) <= 15, 'the right hand spans no more than a tenth');
});

test('every note leaves the split with a hand', () => {
  const notes = [];
  for (let i = 0; i < 40; i++) {
    notes.push(note({ midi: 40 + i, time: i * 0.05, track: i % 2, trackName: i % 2 ? 'Piano left' : 'Piano right' }));
  }
  for (const n of splitHands(notes)) assert.ok(n.hand === 'L' || n.hand === 'R');
});

test('a track name that names no hand leaves the register in charge', () => {
  const out = splitHands([
    note({ midi: 40, track: 0, trackName: 'Elec. Piano (Classic)' }),
    note({ midi: 80, track: 0, trackName: 'Elec. Piano (Classic)' }),
  ]);
  assert.deepEqual(at(out, 40), ['L']);
  assert.deepEqual(at(out, 80), ['R']);
});

// --- A file that names no hand, but keeps one part per track ------------
// A file can leave every track unnamed and still say where the hands are: if a
// track never sounds two notes beyond one hand's reach at the same instant, it
// is one hand's part, and its register names that hand. Comptine d'un autre été
// and the Yiruma files are written this way, and before the register stood in
// their low notes crossed to the right hand whenever a melody note sounded with
// them.

test('a bass track keeps its notes when a melody track sounds over it', () => {
  // Two notes at one instant from two tracks are two voices, not one chord. The
  // chord average landed on the melody note and gave the bass note away.
  const out = splitHands([
    note({ midi: 59, track: 0, trackName: 'piano1' }),
    note({ midi: 67, track: 2, trackName: 'piano3' }),
  ]);
  assert.deepEqual(at(out, 59), ['L']);
  assert.deepEqual(at(out, 67), ['R']);
});

test('an accompaniment that climbs over middle C stays on the left', () => {
  // Kiss the Rain: the left hand arpeggio reaches above middle C and sounds at
  // the same instant as the melody. Judged note by note it reads as the right
  // hand with the tune; judged as the track it plays in, it is the left hand.
  const notes = [];
  ['48', '55', '62', '70'].forEach((midi, i) => {
    notes.push(note({ midi: Number(midi), time: i * 0.25, track: 1, trackName: 'Track 2' }));
  });
  ['76', '81', '84', '88'].forEach((midi, i) => {
    notes.push(note({ midi: Number(midi), time: i * 0.25, track: 0, trackName: 'Piano' }));
  });
  const out = splitHands(notes);
  assert.deepEqual(at(out, 70), ['L']);
  assert.deepEqual(out.filter((n) => n.track === 1).map((n) => n.hand),
    ['L', 'L', 'L', 'L'], 'the whole accompaniment stays on one hand');
});

test('a track that sounds both hands at once names no hand', () => {
  // A whole piano part on one track, beside a second track that is clearly one
  // hand. The part sounds a bass note under the melody at the same instant,
  // which no hand can do. Its median is high, so if the reach check did not
  // refuse it the two-hands-in-one-track file would all go to the right hand.
  const out = splitHands([
    note({ midi: 48, time: 0 }), note({ midi: 84, time: 0 }),
    note({ midi: 88, time: 1 }), note({ midi: 90, time: 1 }),
    note({ midi: 40, time: 3, track: 1, trackName: 'Bass' }),
  ]);
  assert.deepEqual(at(out, 48), ['L']);
  assert.deepEqual(at(out, 84), ['R']);
});

test('a file with one track leaves the register in charge', () => {
  // Nothing divides here, so no track can name a staff: a lone bass note and a
  // melody note on the one track still go to the hands their pitch names.
  const out = splitHands([note({ midi: 35, time: 1 }), note({ midi: 72, time: 2 })]);
  assert.deepEqual(at(out, 35), ['L']);
  assert.deepEqual(at(out, 72), ['R']);
});

test('a named hand outranks the register of its track', () => {
  // Direct evidence wins: this track sits below middle C and is still right hand.
  const out = splitHands([
    note({ midi: 45, track: 0, trackName: 'Piano right' }),
    note({ midi: 47, track: 0, trackName: 'Piano right' }),
  ]);
  assert.deepEqual(hands(out), ['R', 'R']);
});

test('a doubled bass line does not move the track that carries it', () => {
  // Comptine writes one ostinato across two tracks. Merging the doubled notes
  // before the split stripped one track of every low note it had, moved its
  // register above middle C, and handed the accompaniment to the right hand.
  const notes = [];
  for (let i = 0; i < 8; i++) {
    notes.push(note({ midi: 50, time: i * 0.5, track: 0, trackName: 'piano1' }));
    notes.push(note({ midi: 50, time: i * 0.5, track: 1, trackName: 'piano2' }));
    notes.push(note({ midi: 62, time: i * 0.5, track: 1, trackName: 'piano2' }));
    notes.push(note({ midi: 74 + (i % 2) * 2, time: i * 0.5, track: 2, trackName: 'piano3' }));
  }
  const out = assignFingering(notes);
  const right = out.filter((n) => n.hand === 'R');
  assert.ok(right.length, 'the melody still plays');
  assert.ok(right.every((n) => n.track === 2), 'only the melody track reaches the right hand');
});

// --- Continuity, anti-crossover, and relative register ------------------

test('a right-hand melody dipping below middle C stays on the right hand', () => {
  // Single-track piece: LH anchors in the bass while RH descends D4 -> C4 -> B3 -> A3.
  const out = splitHands([
    note({ midi: 43, time: 0.0, duration: 1.5 }),
    note({ midi: 64, time: 0.0, duration: 0.2 }),
    note({ midi: 62, time: 0.25, duration: 0.2 }),
    note({ midi: 60, time: 0.5, duration: 0.2 }),
    note({ midi: 59, time: 0.75, duration: 0.2 }),
    note({ midi: 57, time: 1.0, duration: 0.2 }),
  ]);
  assert.deepEqual(at(out, 43), ['L']);
  assert.deepEqual(at(out, 59), ['R'], 'B3 stays on the right hand instead of flipping to L');
  assert.deepEqual(at(out, 57), ['R'], 'A3 stays on the right hand while L holds G2');
});

test('a left-hand accompaniment climbing above middle C stays on the left hand', () => {
  // Single-track piece: RH anchors high while LH arpeggios climb G3 -> C4 -> E4.
  const out = splitHands([
    note({ midi: 55, time: 0.0, duration: 0.2 }),
    note({ midi: 79, time: 0.0, duration: 1.2 }),
    note({ midi: 60, time: 0.25, duration: 0.2 }),
    note({ midi: 64, time: 0.5, duration: 0.2 }),
  ]);
  assert.deepEqual(at(out, 79), ['R']);
  assert.deepEqual(at(out, 60), ['L']);
  assert.deepEqual(at(out, 64), ['L'], 'E4 stays with the rising left-hand line');
});

test('staggered onsets do not cross over a note held by the other hand', () => {
  // LH holds E4 (64) while a lower note C4 (60) enters 150 ms later:
  // assigning C4 to R would cross R underneath the held L hand.
  const out = splitHands([
    note({ midi: 64, time: 0.0, duration: 1.0, track: 0, trackName: 'Piano left' }),
    note({ midi: 60, time: 0.15, duration: 0.3, track: 1, trackName: 'Track 2' }),
  ]);
  assert.deepEqual(at(out, 64), ['L']);
  assert.deepEqual(at(out, 60), ['L'], 'avoids crossing R underneath held L');
});

test('two unnamed tracks in the same high register divide relatively', () => {
  // High-register duet: both tracks sit above middle C, separated by > an octave.
  const notes = [];
  for (let i = 0; i < 4; i++) {
    notes.push(note({ midi: 64 + i, time: i * 0.25, track: 0, trackName: 'Part 1' }));
    notes.push(note({ midi: 79 + i, time: i * 0.25, track: 1, trackName: 'Part 2' }));
  }
  const out = splitHands(notes);
  assert.ok(out.filter((n) => n.track === 0).every((n) => n.hand === 'L'), 'lower treble track takes L');
  assert.ok(out.filter((n) => n.track === 1).every((n) => n.hand === 'R'), 'upper treble track takes R');
});

test('a partially named file infers the unnamed single-hand partner track', () => {
  const out = splitHands([
    note({ midi: 45, time: 0.0, track: 1, trackName: 'Bass' }),
    note({ midi: 72, time: 0.0, track: 0, trackName: 'Piano' }),
    note({ midi: 58, time: 0.5, track: 0, trackName: 'Piano' }),
    note({ midi: 76, time: 1.0, track: 0, trackName: 'Piano' }),
  ]);
  assert.deepEqual(at(out, 45), ['L']);
  assert.deepEqual(out.filter((n) => n.track === 0).map((n) => n.hand), ['R', 'R', 'R']);
});

test('wide-chord splitting follows recent hand positions instead of pulling to middle C', () => {
  // Both hands play high in the treble, then hit a wide 4-note chord spanning 20 semitones.
  const out = splitHands([
    note({ midi: 67, time: 0.0, duration: 0.2 }),
    note({ midi: 84, time: 0.0, duration: 0.2 }),
    note({ midi: 67, time: 0.3, duration: 0.3 }),
    note({ midi: 71, time: 0.3, duration: 0.3 }),
    note({ midi: 83, time: 0.3, duration: 0.3 }),
    note({ midi: 87, time: 0.3, duration: 0.3 }),
  ]);
  const chord = out.filter((n) => Math.abs(n.time - 0.3) < 0.01);
  assert.deepEqual(
    chord.map((n) => [n.midi, n.hand]),
    [[67, 'L'], [71, 'L'], [83, 'R'], [87, 'R']],
  );
});

// --- Fast-passage fingering, crossings, and rapid repeats (Phase 1) -----

test('fast stepwise run never reuses the same finger across consecutive different pitches', () => {
  const midis = [60, 62, 64, 65, 67, 69, 71, 72];
  const notes = midis.map((midi, i) => note({
    midi, time: i * 0.07, duration: 0.06, track: 0, trackName: 'Piano right',
  }));
  const out = assignFingering(notes);
  assert.equal(out.length, midis.length);
  for (let i = 1; i < out.length; i++) {
    assert.notEqual(
      out[i].finger,
      out[i - 1].finger,
      `step ${i} (${out[i - 1].midi} -> ${out[i].midi}) should not reuse finger ${out[i].finger}`,
    );
  }
});

test('rapid single-note repeats rotate fingers instead of repeating one finger', () => {
  const notes = Array.from({ length: 6 }, (_, i) => note({
    midi: 72, time: i * 0.08, duration: 0.05, track: 0, trackName: 'Piano right',
  }));
  const out = assignFingering(notes);
  assert.equal(out.length, 6, 'rapid repeats 80 ms apart are preserved');
  for (let i = 1; i < out.length; i++) {
    assert.notEqual(
      out[i].finger,
      out[i - 1].finger,
      `fast repeat ${i} should alternate fingers rather than repeating ${out[i].finger}`,
    );
  }
});

test('same-track rapid repeated notes 30 ms apart are not dropped by dedup', () => {
  const notes = [
    note({ midi: 67, time: 0.00, duration: 0.025, track: 0, trackName: 'Piano right' }),
    note({ midi: 67, time: 0.03, duration: 0.025, track: 0, trackName: 'Piano right' }),
    note({ midi: 67, time: 0.06, duration: 0.025, track: 0, trackName: 'Piano right' }),
  ];
  const out = assignFingering(notes);
  assert.equal(out.length, 3, 'same-track 30 ms repeats survive dedup');
});

test('ascending fast C-major scale uses thumb-under crossing instead of non-thumb crossing', () => {
  const midis = [60, 62, 64, 65, 67, 69, 71, 72];
  const notes = midis.map((midi, i) => note({
    midi, time: i * 0.08, duration: 0.07, track: 0, trackName: 'Piano right',
  }));
  const out = assignFingering(notes);
  // Every crossing in an ascending RH scale should involve the thumb (1), not e.g. 3 over 4.
  for (let i = 1; i < out.length; i++) {
    if (out[i].finger < out[i - 1].finger) {
      assert.equal(out[i].finger, 1, `ascending RH crossing at index ${i} should tuck the thumb under`);
    }
  }
});

test('markMelody keeps solo left-hand arpeggios as accompaniment while a right-hand melody phrase is active', () => {
  const notes = [
    { midi: 48, time: 0.0, duration: 0.5, velocity: 0.6, hand: 'L' },
    { midi: 76, time: 0.0, duration: 1.0, velocity: 0.6, hand: 'R' },
    { midi: 55, time: 0.25, duration: 0.5, velocity: 0.6, hand: 'L' },
    { midi: 60, time: 0.5, duration: 0.5, velocity: 0.6, hand: 'L' },
    { midi: 79, time: 0.75, duration: 0.5, velocity: 0.6, hand: 'R' },
    // Far later solo left-hand melody (no RH nearby) still gets promoted
    { midi: 52, time: 3.0, duration: 0.5, velocity: 0.6, hand: 'L' },
  ];
  markMelody(notes);
  assert.equal(notes[0].melody, false, 'simultaneous LH bass is not melody');
  assert.equal(notes[1].melody, true, 'simultaneous RH top note is melody');
  assert.equal(notes[2].melody, false, 'mid-phrase LH arpeggio note stays accompaniment');
  assert.equal(notes[3].melody, false, 'mid-phrase LH arpeggio note stays accompaniment');
  assert.equal(notes[4].melody, true, 'next RH melody note is melody');
  assert.equal(notes[5].melody, true, 'isolated solo LH melody without nearby RH is promoted');
});
