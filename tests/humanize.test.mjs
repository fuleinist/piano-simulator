// Pure MIDI humanizer & rigid-MIDI detection tests.
// Run: node --test tests/humanize.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HUMANIZE_MODES,
  DEFAULT_HUMANIZE,
  HUMANIZE_PRESETS,
  normaliseHumanizeMode,
  analyzeRigidMidi,
  humanizeNotes,
} from '../src/humanizepolicy.js';
import { NoteSchedule } from '../src/schedule.js';

function makeRigidPiece() {
  return [
    { midi: 48, time: 0.0, duration: 0.5, velocity: 0.63 },
    { midi: 60, time: 0.0, duration: 0.5, velocity: 0.63 },
    { midi: 64, time: 0.0, duration: 0.5, velocity: 0.63 },
    { midi: 67, time: 0.0, duration: 0.5, velocity: 0.63, melody: true },
    { midi: 53, time: 0.5, duration: 0.5, velocity: 0.63 },
    { midi: 65, time: 0.5, duration: 0.5, velocity: 0.63, melody: true },
    { midi: 55, time: 1.0, duration: 0.5, velocity: 0.63 },
    { midi: 67, time: 1.0, duration: 0.5, velocity: 0.63, melody: true },
    { midi: 60, time: 1.5, duration: 0.75, velocity: 0.63, melody: true },
  ];
}

test('normaliseHumanizeMode validates known modes and falls back to off', () => {
  assert.deepEqual(HUMANIZE_MODES, ['off', 'subtle', 'expressive']);
  assert.equal(DEFAULT_HUMANIZE, 'off');
  assert.equal(normaliseHumanizeMode('subtle'), 'subtle');
  assert.equal(normaliseHumanizeMode('expressive'), 'expressive');
  assert.equal(normaliseHumanizeMode('wild'), 'off');
  assert.equal(normaliseHumanizeMode(null), 'off');
});

test('analyzeRigidMidi distinguishes quantized flat-velocity notation exports from expressive performances', () => {
  const rigid = analyzeRigidMidi(makeRigidPiece());
  assert.equal(rigid.rigid, true);
  assert.ok(rigid.velocitySpread < 0.01);
  assert.ok(rigid.gridAlignment >= 0.8);

  const expressive = analyzeRigidMidi([
    { midi: 60, time: 0.012, duration: 0.4, velocity: 0.35 },
    { midi: 62, time: 0.487, duration: 0.4, velocity: 0.52 },
    { midi: 64, time: 0.961, duration: 0.4, velocity: 0.78 },
    { midi: 65, time: 1.519, duration: 0.4, velocity: 0.41 },
    { midi: 67, time: 1.982, duration: 0.4, velocity: 0.91 },
    { midi: 69, time: 2.573, duration: 0.4, velocity: 0.64 },
  ]);
  assert.equal(expressive.rigid, false);
  assert.ok(expressive.velocitySpread > 0.15);
});

test('humanizeNotes off mode preserves timing/velocity without mutating input', () => {
  const input = makeRigidPiece();
  const snapshot = structuredClone(input);
  const out = humanizeNotes(input, { mode: 'off' });
  assert.deepEqual(out, snapshot);
  assert.deepEqual(input, snapshot);
  assert.notEqual(out[0], input[0]);
});

test('humanizeNotes is deterministic, preserves pitches/count, and stays within bounds', () => {
  const input = makeRigidPiece();
  const snapshot = structuredClone(input);

  for (const mode of ['subtle', 'expressive']) {
    const a = humanizeNotes(input, { mode, seed: 12345 });
    const b = humanizeNotes(input, { mode, seed: 12345 });
    assert.deepEqual(a, b, `${mode} must be deterministic for a given seed`);
    assert.deepEqual(input, snapshot, `${mode} must not mutate input notes`);

    assert.equal(a.length, input.length);
    const inPitches = input.map((n) => n.midi).sort((x, y) => x - y);
    const outPitches = a.map((n) => n.midi).sort((x, y) => x - y);
    assert.deepEqual(outPitches, inPitches, `${mode} must preserve pitch multiset`);

    const preset = HUMANIZE_PRESETS[mode];
    const maxDeltaS = (preset.timingMs * 1.25 + preset.chordRollMs) / 1000 + 1e-6;
    let prevTime = -1;
    for (const n of a) {
      assert.ok(n.time >= 0, 'time must be non-negative');
      assert.ok(n.time >= prevTime, 'output must be monotonically ordered');
      assert.ok(n.duration >= 0.02, 'duration must stay positive');
      assert.ok(n.velocity > 0 && n.velocity <= 1, 'velocity must stay in (0, 1]');
      prevTime = n.time;
    }

    // First chord rolls gently upward (low pitch <= high pitch onset).
    const firstChord = a.slice(0, 4);
    assert.ok(
      firstChord[firstChord.length - 1].time >= firstChord[0].time,
      `${mode} chord roll should progress bottom-to-top`,
    );
    assert.ok(
      firstChord[firstChord.length - 1].time - firstChord[0].time <= maxDeltaS,
      `${mode} chord roll must stay tightly bounded`,
    );
  }
});

test('humanized notes pump cleanly through NoteSchedule with zero stuck voices', () => {
  const input = makeRigidPiece();
  const humanized = humanizeNotes(input, { mode: 'expressive', seed: 99 });
  const pedals = [
    { time: 0.1, name: 'damper', down: true },
    { time: 1.2, name: 'damper', down: false },
  ];

  const sounding = new Set();
  let attacks = 0;
  const sink = {
    attack: (midi) => {
      attacks++;
      sounding.add(midi);
    },
    release: (midi) => {
      sounding.delete(midi);
    },
    pedal: () => {},
  };

  const schedule = new NoteSchedule(humanized, pedals);
  schedule.pump(3.0, sink);
  schedule.drain(3.0, sink);

  assert.equal(attacks, input.length);
  assert.equal(sounding.size, 0, 'no tones left sounding after drain');
});
