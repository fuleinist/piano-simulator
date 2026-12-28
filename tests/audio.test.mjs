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
  VELOCITY_LAYERS,
  VOICE_ORDER,
  VOICE_PRESETS,
  ROOM_ORDER,
  ROOM_PRESETS,
  DEFAULT_VOICE,
  DEFAULT_ROOM,
  velocityLayerFor,
  halfPedalRelease,
  voicePresetFor,
  roomPresetFor,
  roomForBackdrop,
  normaliseAudioSettings,
  toneCutoffHz,
  generateHallIRSamples,
  MAX_SYMPATHETIC_VOICES,
  RESONANCE_VOICE_DEPTH,
  damperResonanceGain,
  midiToFreq,
  sympatheticCoupling,
  RESTRIKE_MASK_LEAD_S,
  DEFAULT_SAMPLE_MANIFEST_URL,
  restrikeMaskTime,
  normaliseSampleManifest,
  DamperTimeline,
  LID_POSITIONS,
  DEFAULT_LID,
  SOUNDBOARD_IMAGING,
  monoBassPanScale,
  soundboardImagingFor,
  MECHANICAL_NOISE_CONFIG,
  keyReleaseThumpSpec,
  pedalNoiseSpec,
  hammerOnsetSpec,
} from '../src/audiopolicy.js';
import { MechanicalNoiseBus } from '../src/mechanics.js';
import { SympatheticResonanceBus } from '../src/resonance.js';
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

test('SamplerBank and player pass explicit urls to Tone.Sampler so Tone.js never remaps options as pitches', async () => {
  const fs = await import('node:fs');
  const sources = [
    fs.readFileSync(new URL('../src/player.js', import.meta.url), 'utf8'),
    fs.readFileSync(new URL('../src/samplerbank.js', import.meta.url), 'utf8'),
  ];
  const calls = sources.flatMap((src) => [...src.matchAll(/new Tone\.Sampler\(\{([\s\S]*?)\}\)/g)]);
  assert.ok(calls.length > 0, 'expected at least one Tone.Sampler construction');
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

test('velocity layers partition [0, 1] with rising timbral brightness from pp to ff', () => {
  assert.equal(VELOCITY_LAYERS.length, 4);
  const soft = velocityLayerFor(mapVelocity(20 / 127));
  const loud = velocityLayerFor(mapVelocity(120 / 127));
  assert.equal(soft.id, 'pp');
  assert.equal(loud.id, 'ff');
  assert.ok(loud.cutoffHz > soft.cutoffHz * 4, 'ff layer should open significantly brighter than pp');

  let prevCutoff = 0;
  for (const layer of VELOCITY_LAYERS) {
    assert.ok(layer.cutoffHz > prevCutoff, `cutoff must rise at ${layer.id}`);
    prevCutoff = layer.cutoffHz;
  }
});

test('halfPedalRelease smoothly scales release duration across [0.25, 0.75]', () => {
  const base = 0.34;
  assert.equal(halfPedalRelease(base, 0), base);
  assert.equal(halfPedalRelease(base, 0.2), base);
  const mid = halfPedalRelease(base, 0.5);
  const full = halfPedalRelease(base, 0.85);
  assert.ok(mid > base && mid < full, `expected mid (${mid}) strictly between ${base} and ${full}`);
  assert.equal(halfPedalRelease(base, 1.0), full);
});

test('Voice and Room presets, backdrop mapping, and settings normalisation stay valid', () => {
  assert.deepEqual(VOICE_ORDER, ['grand', 'upright', 'studio']);
  assert.deepEqual(ROOM_ORDER, ['dry', 'studio', 'hall', 'cathedral']);
  assert.equal(voicePresetFor('unknown').id, DEFAULT_VOICE);
  assert.equal(roomPresetFor('unknown').id, DEFAULT_ROOM);

  assert.ok(VOICE_PRESETS.upright.toneOpenHz < VOICE_PRESETS.grand.toneOpenHz);
  assert.ok(VOICE_PRESETS.upright.panWidth < VOICE_PRESETS.grand.panWidth);
  assert.equal(toneCutoffHz({ soft: false, voice: 'upright' }), VOICE_PRESETS.upright.toneOpenHz);
  assert.equal(toneCutoffHz({ soft: true, voice: 'upright' }), VOICE_PRESETS.upright.toneSoftHz);

  assert.equal(ROOM_PRESETS.dry.wet, 0);
  assert.ok(ROOM_PRESETS.studio.duration < ROOM_PRESETS.hall.duration);
  assert.ok(ROOM_PRESETS.hall.duration < ROOM_PRESETS.cathedral.duration);

  assert.equal(roomForBackdrop('stage'), 'hall');
  assert.equal(roomForBackdrop('lake'), 'cathedral');
  assert.equal(roomForBackdrop('stars'), 'cathedral');
  assert.equal(roomForBackdrop('off'), 'studio');

  assert.deepEqual(normaliseAudioSettings(null), {
    voice: DEFAULT_VOICE,
    room: DEFAULT_ROOM,
    lid: DEFAULT_LID,
    matchBackdrop: false,
  });
  assert.deepEqual(normaliseAudioSettings({ voice: 'upright', room: 'cathedral', lid: 'closed', matchBackdrop: 1 }), {
    voice: 'upright',
    room: 'cathedral',
    lid: 'closed',
    matchBackdrop: true,
  });
});

test('NoteSchedule forwards continuous damper depth transitions to sink.pedal and resets on drain', () => {
  const pedalEventsOut = [];
  const sink = {
    attack: () => {},
    release: () => {},
    pedal: (name, down, time, depth) => pedalEventsOut.push({ name, down, time, depth }),
  };
  const e1 = { time: 0.2, name: 'damper', down: false };
  Object.defineProperty(e1, 'value', { value: 0.45, enumerable: false });
  const e2 = { time: 0.6, name: 'damper', down: true };
  Object.defineProperty(e2, 'value', { value: 0.9, enumerable: false });

  const schedule = new NoteSchedule([{ midi: 60, time: 0.1, duration: 0.4, velocity: 0.6 }], [e1, e2]);
  schedule.pump(1.0, sink);
  schedule.drain(1.0, sink);

  assert.equal(pedalEventsOut.length, 3);
  assert.equal(pedalEventsOut[0].name, 'damper');
  assert.equal(pedalEventsOut[0].depth, 0.45);
  assert.equal(pedalEventsOut[1].depth, 0.9);
  assert.equal(pedalEventsOut[2].depth, 0);
});


test('sympathetic resonance: damperResonanceGain scales smoothly by depth and voice preset', () => {
  assert.equal(damperResonanceGain(0, 'grand'), 0);
  assert.equal(damperResonanceGain(0.01, 'grand'), 0);
  const gHalf = damperResonanceGain(0.5, 'grand');
  const gFull = damperResonanceGain(1.0, 'grand');
  assert.ok(gHalf > 0 && gHalf < gFull, 'monotonic bloom with damper depth');
  assert.ok(gFull <= 0.22, 'capped safely below limiter headroom');
  assert.ok(
    damperResonanceGain(1, 'grand') > damperResonanceGain(1, 'studio') &&
    damperResonanceGain(1, 'studio') > damperResonanceGain(1, 'upright'),
    'voice depth ranking: grand > studio > upright',
  );
  assert.ok(RESONANCE_VOICE_DEPTH.grand === 1.0);
  assert.ok(Math.abs(midiToFreq(69) - 440) < 1e-9);
});

test('sympatheticCoupling excites harmonic partials when damper is down or keys are silently held', () => {
  // With damper lifted and no held keys, mid-register C4 (60) excites no damped partials.
  const dry = sympatheticCoupling(60, [], 0, { voice: 'grand', velocity: 0.8 });
  assert.equal(dry.length, 0, 'no sympathetic targets when dampers are down and no keys held');

  // Silently holding C5 (72) and G5 (79) excites those exact strings even at damper=0.
  const silentChord = sympatheticCoupling(60, [72, 79], 0, { voice: 'grand', velocity: 0.8 });
  assert.deepEqual(silentChord.map((t) => t.midi), [72, 79]);
  assert.ok(silentChord[0].gain > silentChord[1].gain, 'octave couples stronger than 12th');

  // Full damper pedal excites bounded harmonic targets sorted by gain.
  const pedaled = sympatheticCoupling(60, [], 1.0, { voice: 'grand', velocity: 0.9, maxVoices: 4 });
  assert.equal(pedaled.length, 4, 'respects maxVoices voice budget');
  for (let i = 1; i < pedaled.length; i++) {
    assert.ok(pedaled[i - 1].gain >= pedaled[i].gain, 'sorted by descending gain');
  }
  assert.ok(MAX_SYMPATHETIC_VOICES >= 8);
});

test('SympatheticResonanceBus degrades cleanly without Web Audio and handles mock AudioContext lifecycle', () => {
  const headless = new SympatheticResonanceBus({ context: null });
  assert.equal(headless.active, false);
  assert.equal(headless.noteOn(60, 0.8, 0), 0);
  assert.doesNotThrow(() => {
    headless.setDamperDepth(1, 0);
    headless.noteOff(60);
    headless.reset();
    headless.dispose();
  });

  // Minimal AudioContext mock verifying zero-throw excitation & teardown.
  const makeParam = () => ({
    value: 0,
    setValueAtTime() {},
    setTargetAtTime() {},
    cancelScheduledValues() {},
  });
  const mockCtx = {
    currentTime: 1.0,
    createGain: () => ({ gain: makeParam(), connect() {}, disconnect() {} }),
    createBiquadFilter: () => ({ type: 'bandpass', frequency: makeParam(), Q: makeParam(), connect() {}, disconnect() {} }),
  };
  const bus = new SympatheticResonanceBus({ context: mockCtx, maxVoices: 6 });
  assert.equal(bus.active, true);
  bus.setDamperDepth(1.0, 1.0);
  assert.ok(bus.noteOn(60, 0.85, 1.0) > 0, 'excites modal resonators when damper is down');
  bus.reset();
  bus.dispose();
  assert.equal(bus.active, false);
});

test('SympatheticResonanceBus resolves held keys and damper depth at the audio-clock time', () => {
  const makeParam = () => ({
    value: 0,
    setValueAtTime() {},
    setTargetAtTime() {},
    cancelScheduledValues() {},
  });
  const mockCtx = {
    currentTime: 0,
    createGain: () => ({ gain: makeParam(), connect() {}, disconnect() {} }),
    createBiquadFilter: () => ({ type: 'bandpass', frequency: makeParam(), Q: makeParam(), connect() {}, disconnect() {} }),
  };
  const bus = new SympatheticResonanceBus({ context: mockCtx, voice: 'grand' });

  // Damper down is scheduled 5 s ahead: an attack at 1 s must not see it.
  bus.setDamperDepth(1, 5.0);
  assert.equal(bus.noteOn(60, 0.8, 1.0), 0, 'future damper-down must not excite an earlier attack');
  assert.ok(bus.noteOn(60, 0.8, 6.0) > 0, 'attack after the damper time couples');

  // A key scheduled at 9 s is not held for an attack at 8 s, but is at 9.5 s.
  const bus2 = new SympatheticResonanceBus({ context: mockCtx, voice: 'grand' });
  bus2.noteOn(72, 0.8, 9.0);
  assert.equal(bus2.noteOn(60, 0.8, 8.0), 0, 'future held key must not couple an earlier attack');
  assert.ok(bus2.noteOn(60, 0.8, 9.5) > 0, 'held key couples a later attack');
  bus2.noteOff(72, 10.0);
  assert.equal(bus2.noteOn(60, 0.8, 10.5), 0, 'released key no longer couples');
});

test('restrikeMaskTime leads lookahead re-strikes and clamps live strikes to now', () => {
  assert.equal(restrikeMaskTime(10.0, 8.0), 10.0 - RESTRIKE_MASK_LEAD_S);
  assert.equal(restrikeMaskTime(5.0, 5.0), 5.0);
  assert.equal(restrikeMaskTime(4.999, 5.0), 5.0);
  assert.equal(restrikeMaskTime(Number.NaN, 2.5), 2.5);
});

test('normaliseSampleManifest validates known velocity layers and rejects empty manifests', () => {
  assert.equal(DEFAULT_SAMPLE_MANIFEST_URL, '/samples/piano/manifest.json');
  assert.equal(normaliseSampleManifest(null), null);
  assert.equal(normaliseSampleManifest({ layers: {} }), null);
  assert.equal(normaliseSampleManifest({ layers: { unknown: { baseUrl: '/x' } } }), null);

  const norm = normaliseSampleManifest({
    layers: {
      pp: { baseUrl: 'https://cdn.example/v3', ext: '.ogg' },
      ff: { baseUrl: 'https://cdn.example/v15' },
      bogus: { baseUrl: 'https://cdn.example/bogus' },
      mp: { baseUrl: '   ' },
    },
  });
  assert.deepEqual(norm, {
    layers: {
      pp: { baseUrl: 'https://cdn.example/v3', ext: 'ogg' },
      ff: { baseUrl: 'https://cdn.example/v15', ext: 'mp3' },
    },
  });
});

test('DamperTimeline delays half-pedal updates until their audio-clock time and cancels cleanly', () => {
  const timeline = new DamperTimeline();
  timeline.schedule(1.8, 0.85);
  timeline.schedule(1.2, 0.45);
  timeline.schedule(2.4, 0.0);

  assert.equal(timeline.size, 3);
  assert.equal(timeline.flush(1.0), null, 'future pedal transition must not fire early');
  assert.equal(timeline.flush(1.2), 0.45);
  assert.equal(timeline.size, 2);

  // Flushing past multiple events coalesces to the latest due depth.
  assert.equal(timeline.flush(2.5), 0.0);
  assert.equal(timeline.size, 0);

  // Cancellation on pause / seek drops pending future transitions.
  timeline.schedule(5.0, 1.0);
  timeline.clear();
  assert.equal(timeline.size, 0);
  assert.equal(timeline.flush(10.0), null);
});

test('player schedules damper depth via DamperTimeline and SamplerBank self-masks re-strikes', async () => {
  const fs = await import('node:fs');
  const playerSrc = fs.readFileSync(new URL('../src/player.js', import.meta.url), 'utf8');
  const bankSrc = fs.readFileSync(new URL('../src/samplerbank.js', import.meta.url), 'utf8');

  assert.match(playerSrc, /_damperTimeline\.schedule\(/, 'Player._pedal should schedule damper depth on the audio clock');
  assert.match(playerSrc, /_flushDamperTimeline\(/, 'Player should flush due damper transitions');
  assert.match(playerSrc, /hydrateFromManifestUrl\(/, 'Player should trigger non-blocking progressive layer hydration');
  assert.match(bankSrc, /restrikeMaskTime\(/, 'SamplerBank should self-mask prior active layers on rapid re-strikes');
});

test('monoBassPanScale anchors deep bass toward center while preserving mid/treble stereo width', () => {
  const a0 = monoBassPanScale(MIDI_MIN);
  const c2 = monoBassPanScale(36);
  const c4 = monoBassPanScale(60);
  const c8 = monoBassPanScale(MIDI_MAX);
  assert.equal(a0, SOUNDBOARD_IMAGING.monoBassMinScale);
  assert.ok(c2 > a0 && c2 < 1, 'mid-bass transitions smoothly toward full width');
  assert.equal(c4, 1.0);
  assert.equal(c8, 1.0);

  const wideBass = panForMidi(MIDI_MIN, 0.4, { monoBass: false });
  const anchoredBass = panForMidi(MIDI_MIN, 0.4, { monoBass: true });
  assert.ok(Math.abs(anchoredBass) < Math.abs(wideBass), 'monoBass pulls A0 pan inward');
  assert.equal(panForMidi(MIDI_MAX, 0.4, { monoBass: true }), panForMidi(MIDI_MAX, 0.4, { monoBass: false }));
});

test('soundboardImagingFor narrows width and darkens lid directivity from open to half to closed', () => {
  assert.deepEqual(LID_POSITIONS, ['open', 'half', 'closed']);
  const open = soundboardImagingFor({ voice: 'grand', lid: 'open' });
  const half = soundboardImagingFor({ voice: 'grand', lid: 'half' });
  const closed = soundboardImagingFor({ voice: 'grand', lid: 'closed' });

  assert.equal(open.lid, DEFAULT_LID);
  assert.ok(open.panWidth > half.panWidth && half.panWidth > closed.panWidth);
  assert.ok(open.directivityCutoffMul > half.directivityCutoffMul && half.directivityCutoffMul > closed.directivityCutoffMul);
  assert.ok(open.highShelfDb > half.highShelfDb && half.highShelfDb > closed.highShelfDb);

  // Unknown lid falls back safely to open.
  assert.equal(soundboardImagingFor({ voice: 'grand', lid: 'bogus' }).lid, 'open');
});

test('player.js wires lid directivity and soundboardImagingFor into voice presets and audioState()', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/player.js', import.meta.url), 'utf8');
  assert.match(src, /soundboardImagingFor\(/);
  assert.match(src, /setLid\(/);
  assert.match(src, /imaging:\s*soundboardImagingFor\(/);
});

test('SamplerBank wires mono-bass anchoring into live zone panners and triggerAttack note path', async () => {
  const fs = await import('node:fs');
  const sbSrc = fs.readFileSync(new URL('../src/samplerbank.js', import.meta.url), 'utf8');
  assert.match(sbSrc, /monoBassPanScale\s*\(/, 'SamplerBank must apply monoBassPanScale to zone panners');
  assert.match(
    sbSrc,
    /panForMidi\s*\([^)]*monoBass\s*:\s*true/,
    'SamplerBank.triggerAttack must call panForMidi(..., { monoBass: true })',
  );
});

test('Sound panel exposes open/half/closed lid buttons wired to player.setLid()', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const mainSrc = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  for (const pos of LID_POSITIONS) {
    assert.match(html, new RegExp(`data-sound-lid="${pos}"`), `index.html missing lid button for ${pos}`);
  }
  assert.match(mainSrc, /player\.setLid\s*\(/, 'src/main.js must wire lid buttons to player.setLid()');
});

test('keyReleaseThumpSpec scales with register and omits undamped upper-treble keys', () => {
  const bass = keyReleaseThumpSpec(28, 0.9, { voice: 'grand' });
  const mid = keyReleaseThumpSpec(64, 0.9, { voice: 'grand' });
  assert.ok(bass && mid, 'damped keys produce thump specs');
  assert.ok(bass.cutoffHz < mid.cutoffHz, 'bass dampers thump lower than mid dampers');
  assert.ok(bass.gain > mid.gain, 'heavier bass dampers produce slightly stronger thump');
  assert.ok(bass.gain <= MECHANICAL_NOISE_CONFIG.maxGain);

  assert.equal(keyReleaseThumpSpec(UNDAMPED_MIDI, 0.5), null, 'undamped top treble has no damper thump');
  assert.equal(keyReleaseThumpSpec(108, 0.5), null);
  assert.equal(keyReleaseThumpSpec(10, 0.5), null);

  const upright = keyReleaseThumpSpec(60, 0.5, { voice: 'upright' });
  const studio = keyReleaseThumpSpec(60, 0.5, { voice: 'studio' });
  assert.ok(upright.gain > studio.gain, 'upright voice has more audible action mechanics than studio');
});

test('pedalNoiseSpec and hammerOnsetSpec stay bounded and silent on soft strokes', () => {
  const damperDown = pedalNoiseSpec('damper', true);
  const damperUp = pedalNoiseSpec('damper', false);
  const softDown = pedalNoiseSpec('soft', true);
  assert.ok(damperDown && damperUp && softDown);
  assert.ok(damperDown.gain > softDown.gain, 'damper felt-bar noise exceeds soft pedal shift');
  assert.equal(pedalNoiseSpec('unknown', true), null);

  assert.equal(hammerOnsetSpec(0.2), null, 'pianissimo strikes omit hammer onset click');
  assert.equal(hammerOnsetSpec(0.44), null);
  const forte = hammerOnsetSpec(0.95);
  assert.ok(forte && forte.gain > 0 && forte.gain <= MECHANICAL_NOISE_CONFIG.maxGain);
  assert.ok(forte.cutoffHz > 1500);
});

test('MechanicalNoiseBus is headless-safe and respects voice caps with a fake Web Audio context', () => {
  const headless = new MechanicalNoiseBus();
  assert.equal(headless.active, false);
  assert.equal(headless.triggerKeyOff(60, 0.5, 1.0), false);
  assert.doesNotThrow(() => headless.dispose());

  let started = 0;
  let stopped = 0;
  const fakeCtx = {
    currentTime: 1.0,
    sampleRate: 44100,
    createBuffer(ch, len) {
      const data = new Float32Array(len);
      return { length: len, getChannelData: () => data };
    },
    createBufferSource() {
      return {
        buffer: null,
        onended: null,
        connect() {},
        disconnect() {},
        start() { started += 1; },
        stop() { stopped += 1; },
      };
    },
    createBiquadFilter() {
      return {
        type: 'lowpass',
        frequency: { setValueAtTime() {} },
        Q: { setValueAtTime() {} },
        connect() {},
        disconnect() {},
      };
    },
    createGain() {
      return {
        gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
        disconnect() {},
      };
    },
  };

  const bus = new MechanicalNoiseBus({ context: fakeCtx, voice: 'grand' });
  assert.equal(bus.active, true);
  for (let i = 0; i < 10; i++) {
    bus.triggerKeyOff(48 + i, 0.5, 1.0 + i * 0.01);
  }
  assert.equal(started, MECHANICAL_NOISE_CONFIG.maxActiveVoices, 'caps concurrent mechanical noise voices');
  bus.reset();
  assert.ok(stopped >= started, 'reset stops active mechanical noise nodes');
  bus.dispose();
  assert.equal(bus.active, false);
});

test('player.js wires MechanicalNoiseBus into attack, release, pedal, and stop paths', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/player.js', import.meta.url), 'utf8');
  assert.match(src, /new MechanicalNoiseBus\(/);
  assert.match(src, /mechanics\.triggerHammerOnset\(/);
  assert.match(src, /mechanics\.triggerKeyOff\(/);
  assert.match(src, /mechanics\.triggerPedal\(/);
  assert.match(src, /mechanics\.reset\(/);

});
