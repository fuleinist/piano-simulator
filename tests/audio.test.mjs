// Audio DSP policy, procedural concert-hall IR, and schedule integration tests.
// Run: node --test tests/audio.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MIDI_MIN,
  MIDI_MAX,
  UNDAMPED_MIDI,
  MASTERING_CHAIN,
  REVERB_CONFIG,
  TONE_FILTER,
  VELOCITY_CURVE,
  REGISTER_ZONES,
  mapVelocity,
  zoneForMidi,
  releaseTimeForMidi,
  panForMidi,
  toneCutoffHz,
  generateHallIRSamples,
} from '../src/audiopolicy.js';
import { NoteSchedule } from '../src/schedule.js';

test('mapVelocity follows a convex curve with wide pianissimo range and exact endpoints', () => {
  assert.equal(mapVelocity(0), VELOCITY_CURVE.floor);
  assert.equal(mapVelocity(1), 1);
  assert.equal(mapVelocity(1, { soft: true }), 0.6);

  // Convex response: mid-velocity sits well below the old 0.65 linear level,
  // giving soft passages genuine dynamic headroom.
  const pp = mapVelocity(0.2);
  const mf = mapVelocity(0.5);
  const ff = mapVelocity(0.9);
  assert.ok(pp > 0.08 && pp < 0.2, `expected pp in (0.08, 0.2), got ${pp}`);
  assert.ok(mf > pp && mf < 0.45, `expected mf in (pp, 0.45), got ${mf}`);
  assert.ok(ff > mf && ff < 1, `expected ff in (mf, 1), got ${ff}`);

  // Strictly monotonic across the 128 MIDI velocity steps.
  let prev = -1;
  for (let i = 0; i <= 127; i++) {
    const out = mapVelocity(i / 127);
    assert.ok(out > prev, `velocity did not rise at MIDI ${i}`);
    prev = out;
  }

  // Melody lift subtly boosts non-zero notes without exceeding 1.
  assert.ok(mapVelocity(0.5, { melody: true }) > mapVelocity(0.5));
  assert.equal(mapVelocity(1, { melody: true }), 1);
  assert.equal(mapVelocity(0, { melody: true }), VELOCITY_CURVE.floor);

  // Clamps invalid / out-of-range inputs safely.
  assert.equal(mapVelocity(-2), VELOCITY_CURVE.floor);
  assert.equal(mapVelocity(5), 1);
  assert.equal(mapVelocity(Number.NaN), VELOCITY_CURVE.floor);
});

test('register zones partition all 88 keys with acoustic release and pianist-perspective pan', () => {
  assert.equal(REGISTER_ZONES.length, 3);
  assert.equal(REGISTER_ZONES[0].minMidi, MIDI_MIN);
  assert.equal(REGISTER_ZONES[REGISTER_ZONES.length - 1].maxMidi, MIDI_MAX);

  const bass = zoneForMidi(21);
  const mid = zoneForMidi(60);
  const treble = zoneForMidi(96);

  assert.equal(bass.id, 'bass');
  assert.equal(mid.id, 'mid');
  assert.equal(treble.id, 'treble');

  // Bass damps slightly slower than mid; treble (MIDI >= 90) rings undamped.
  assert.ok(bass.release > mid.release, 'bass should damp slightly slower than mid');
  assert.ok(treble.release > 1.2, 'undamped treble should ring out naturally');
  assert.ok(mid.release >= 0.25 && mid.release <= 0.45, 'mid release should be crisp');

  // Pianist perspective: bass left, mid center, treble right.
  assert.ok(bass.pan < 0 && bass.pan >= -0.4);
  assert.equal(mid.pan, 0);
  assert.ok(treble.pan > 0 && treble.pan <= 0.4);

  // Continuous helpers agree with acoustic expectations.
  assert.ok(releaseTimeForMidi(21) > releaseTimeForMidi(60));
  assert.ok(releaseTimeForMidi(UNDAMPED_MIDI) > 1.2);
  assert.ok(panForMidi(MIDI_MIN) < 0);
  assert.ok(Math.abs(panForMidi((MIDI_MIN + MIDI_MAX) / 2)) < 1e-9);
  assert.ok(panForMidi(MIDI_MAX) > 0);
});

test('una corda toneCutoffHz darkens the filter when soft pedal is down', () => {
  assert.equal(toneCutoffHz({ soft: false }), TONE_FILTER.openHz);
  assert.equal(toneCutoffHz({ soft: true }), TONE_FILTER.softHz);
  assert.ok(TONE_FILTER.softHz < 5000 && TONE_FILTER.softHz >= 2500);
  assert.ok(TONE_FILTER.openHz >= 14000);
});

test('mastering chain constants stay in safe, distortion-free bounds', () => {
  assert.ok(MASTERING_CHAIN.hpfHz >= 20 && MASTERING_CHAIN.hpfHz <= 40);
  assert.ok(MASTERING_CHAIN.limiterDb <= -0.5 && MASTERING_CHAIN.limiterDb >= -3);
  assert.ok(MASTERING_CHAIN.compressor.threshold < 0);
  assert.ok(MASTERING_CHAIN.compressor.ratio >= 1.5 && MASTERING_CHAIN.compressor.ratio <= 4);
  assert.ok(REVERB_CONFIG.preDelay >= 0.01 && REVERB_CONFIG.preDelay <= 0.05);
  assert.ok(REVERB_CONFIG.wet > 0 && REVERB_CONFIG.wet <= 0.35);
});

test('generateHallIRSamples produces a deterministic, bounded, decaying stereo IR', () => {
  const a = generateHallIRSamples({ sampleRate: 16000, duration: 1.5 });
  const b = generateHallIRSamples({ sampleRate: 16000, duration: 1.5 });

  assert.equal(a.length, 24000);
  assert.equal(a.left.length, a.length);
  assert.equal(a.right.length, a.length);
  assert.deepEqual(a.left, b.left, 'IR generation must be deterministic');
  assert.deepEqual(a.right, b.right, 'IR generation must be deterministic');

  let peak = 0;
  let diffEnergy = 0;
  let earlyRms = 0;
  let lateRms = 0;
  const earlyEnd = Math.floor(a.length * 0.15);
  const lateStart = Math.floor(a.length * 0.85);

  for (let i = 0; i < a.length; i++) {
    const l = a.left[i];
    const r = a.right[i];
    assert.ok(Number.isFinite(l) && Number.isFinite(r), `non-finite sample at ${i}`);
    peak = Math.max(peak, Math.abs(l), Math.abs(r));
    diffEnergy += (l - r) * (l - r);
    if (i < earlyEnd) earlyRms += l * l + r * r;
    if (i >= lateStart) lateRms += l * l + r * r;
  }

  assert.ok(peak > 0.5 && peak <= 0.9, `expected normalized peak in (0.5, 0.9], got ${peak}`);
  assert.ok(diffEnergy > 1, 'stereo channels must be decorrelated');
  assert.ok(lateRms < earlyRms * 0.02, 'reverb tail must decay smoothly toward silence');
});

test('NoteSchedule notifies sink.pedal on soft-pedal transitions and resets on drain', () => {
  const pedalEvents = [];
  const attacks = [];
  const sink = {
    attack: (midi, time, vel) => attacks.push({ midi, time, vel }),
    release: () => {},
    pedal: (name, down, time) => pedalEvents.push({ name, down, time }),
  };

  const notes = [
    { midi: 60, time: 0.2, duration: 0.5, velocity: 0.5 },
    { midi: 64, time: 1.0, duration: 0.5, velocity: 0.5 },
    { midi: 67, time: 2.0, duration: 0.5, velocity: 0.5, melody: true },
  ];
  const pedals = [
    { time: 0.8, name: 'soft', down: true },
    { time: 1.8, name: 'soft', down: false },
  ];
  const schedule = new NoteSchedule(notes, pedals);
  schedule.pump(3, sink);
  schedule.drain(3, sink);

  assert.deepEqual(pedalEvents, [
    { name: 'soft', down: true, time: 0.8 },
    { name: 'soft', down: false, time: 1.8 },
  ]);
  assert.ok(attacks[1].vel < attacks[0].vel, 'soft pedal attenuates mid-velocity attack');
  assert.ok(attacks[2].vel > attacks[0].vel, 'melody note receives subtle voicing lift');

  // A piece ending with soft pedal still down resets it on drain.
  const pedalEvents2 = [];
  const sink2 = {
    attack: () => {},
    release: () => {},
    pedal: (name, down, time) => pedalEvents2.push({ name, down, time }),
  };
  const schedule2 = new NoteSchedule(
    [{ midi: 60, time: 0.2, duration: 0.5, velocity: 0.8 }],
    [{ time: 0.1, name: 'soft', down: true }],
  );
  schedule2.pump(1, sink2);
  schedule2.drain(1, sink2);
  assert.deepEqual(pedalEvents2, [
    { name: 'soft', down: true, time: 0.1 },
    { name: 'soft', down: false, time: 1 },
  ]);
});

test('player.js passes explicit urls to Tone.Sampler so Tone.js never remaps options as pitches', async () => {
  const fs = await import('node:fs');
  const playerSrc = fs.readFileSync(new URL('../src/player.js', import.meta.url), 'utf8');
  const calls = [...playerSrc.matchAll(/new Tone\.Sampler\(\{([\s\S]*?)\}\)/g)];
  assert.ok(calls.length > 0, 'expected at least one Tone.Sampler construction in src/player.js');
  for (const match of calls) {
    assert.match(match[1], /\burls\s*:/, 'Tone.Sampler options must include an explicit urls property');
  }
});

test('player.js preserves public loader methods loadBuffer, loadFile, and loadSong', async () => {
  const fs = await import('node:fs');
  const playerSrc = fs.readFileSync(new URL('../src/player.js', import.meta.url), 'utf8');
  assert.match(playerSrc, /\basync loadBuffer\s*\(/, 'Player.loadBuffer must exist');
  assert.match(playerSrc, /\basync loadFile\s*\(/, 'Player.loadFile must exist');
  assert.match(playerSrc, /\basync loadSong\s*\(/, 'Player.loadSong must exist');
});
