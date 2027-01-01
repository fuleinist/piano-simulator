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
  BALANCE_CURVE,
  registerBalanceScale,
  polyphonyHeadroomScale,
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
  sampleNoteUrl,
  DamperTimeline,
  LID_POSITIONS,
  DEFAULT_LID,
  SOUNDBOARD_IMAGING,
  monoBassPanScale,
  soundboardImagingFor,
  VELOCITY_NORMALISER,
  midiVelocityStats,
  normaliseMidiVelocities,
} from '../src/audiopolicy.js';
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

test('register zones partition all 88 keys with 4 static stereo zones and acoustic release', () => {
  assert.equal(REGISTER_ZONES.length, 4);
  assert.equal(REGISTER_ZONES[0].minMidi, MIDI_MIN);
  assert.equal(REGISTER_ZONES[REGISTER_ZONES.length - 1].maxMidi, MIDI_MAX);
  for (let i = 1; i < REGISTER_ZONES.length; i++) {
    assert.equal(REGISTER_ZONES[i].minMidi, REGISTER_ZONES[i - 1].maxMidi + 1, 'zones must partition contiguously');
  }

  const bass = zoneForMidi(21);
  const lowMid = zoneForMidi(60);
  const highMid = zoneForMidi(76);
  const treble = zoneForMidi(96);

  assert.equal(bass.id, 'bass');
  assert.equal(lowMid.id, 'lowMid');
  assert.equal(highMid.id, 'highMid');
  assert.equal(treble.id, 'treble');

  // Bass damps slightly slower than mid zones; treble (MIDI >= 90) rings undamped.
  assert.ok(bass.release > lowMid.release, 'bass should damp slightly slower than lowMid');
  assert.ok(lowMid.release >= highMid.release, 'lowMid release >= highMid release');
  assert.ok(treble.release > 1.2, 'undamped treble should ring out naturally');
  assert.ok(lowMid.release >= 0.25 && lowMid.release <= 0.45, 'lowMid release should be crisp');
  assert.ok(highMid.release >= 0.25 && highMid.release <= 0.45, 'highMid release should be crisp');

  // Pianist perspective: strictly monotonic pan left -> right across the 4 static zones.
  assert.ok(bass.pan < lowMid.pan && lowMid.pan < 0 && highMid.pan > 0 && highMid.pan < treble.pan);
  assert.ok(bass.pan >= -0.4 && treble.pan <= 0.4);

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
  assert.deepEqual(VOICE_ORDER, ['grand', 'upright', 'studio', 'intimate']);
  assert.deepEqual(ROOM_ORDER, ['dry', 'studio', 'chamber', 'hall', 'cathedral']);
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

test('SamplerBank wires mono-bass anchoring into static zone panners without per-note panner pulling', async () => {
  const fs = await import('node:fs');
  const sbSrc = fs.readFileSync(new URL('../src/samplerbank.js', import.meta.url), 'utf8');
  assert.match(sbSrc, /monoBassPanScale\s*\(/, 'SamplerBank must apply monoBassPanScale to zone panners');
  const triggerBody = sbSrc.slice(sbSrc.indexOf('triggerAttack('), sbSrc.indexOf('triggerRelease('));
  assert.doesNotMatch(
    triggerBody,
    /panner\?\.pan/,
    'SamplerBank.triggerAttack must not modulate shared zone panners per note',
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

test('registerBalanceScale tames low-mid weight, stays unity at C4, and lifts cantabile melody range', () => {
  assert.equal(registerBalanceScale(60), 1, 'middle C stays exact unity');
  assert.equal(registerBalanceScale(Number.NaN), 1);
  const c3 = registerBalanceScale(48);
  const a0 = registerBalanceScale(21);
  const e5 = registerBalanceScale(76);
  const c8 = registerBalanceScale(108);

  assert.equal(c3, BALANCE_CURVE.lowMidMinScale);
  assert.ok(a0 > c3 && a0 < 1, 'deep bass stays firmer than C3 low-mid dip');
  assert.equal(e5, BALANCE_CURVE.melodyMaxScale);
  assert.equal(c8, 1, 'undamped top treble returns to unity');
});

test('polyphonyHeadroomScale leaves triads untouched and smoothly trims dense pedaled chords', () => {
  assert.equal(polyphonyHeadroomScale(0), 1);
  assert.equal(polyphonyHeadroomScale(3), 1);
  const s6 = polyphonyHeadroomScale(6);
  const s10 = polyphonyHeadroomScale(10);
  const s20 = polyphonyHeadroomScale(20);
  assert.ok(s6 < 1 && s10 < s6 && s20 <= s10 && s20 >= BALANCE_CURVE.polyphonyMinScale);
});

test('mapVelocity separates right-hand melody from left-hand accompaniment and applies register/polyphony balance', () => {
  const neutral = mapVelocity(0.55);
  const lhAccomp = mapVelocity(0.55, { hand: 'L', melody: false });
  const rhMelody = mapVelocity(0.55, { hand: 'R', melody: true });
  assert.ok(lhAccomp < neutral && neutral < rhMelody, 'LH accompaniment < neutral < RH melody');

  const c3 = mapVelocity(0.55, { midi: 48 });
  const c4 = mapVelocity(0.55, { midi: 60 });
  const e5 = mapVelocity(0.55, { midi: 76 });
  assert.ok(c3 < c4 && c4 < e5, 'register balance tames C3 and lifts E5');

  // Headroom-preserving melody lift keeps top ~10% dynamic range unsquashed on cantabile E5.
  const e5High90 = mapVelocity(0.9, { melody: true, midi: 76 });
  const e5High95 = mapVelocity(0.95, { melody: true, midi: 76 });
  assert.ok(e5High90 < e5High95 && e5High95 < 1, `expected top headroom preserved, got 0.90->${e5High90}, 0.95->${e5High95}`);

  const dense = mapVelocity(0.55, { midi: 60, sounding: 10 });
  assert.ok(dense < c4, 'dense polyphony trims attack headroom');
});

test('player.js routes reverbReturn post-compressor and inserts a 200 Hz high-pass filter on the reverb send', async () => {
  const fs = await import('node:fs');
  const playerSrc = fs.readFileSync(new URL('../src/player.js', import.meta.url), 'utf8');
  assert.match(playerSrc, /reverbReturn\s*=\s*new Tone\.Gain\(preset\.wet\)\.connect\(this\.limiter\)/);
  assert.match(playerSrc, /reverbSendHpf\s*=\s*new Tone\.Filter\(/);
  assert.match(playerSrc, /MASTERING_CHAIN\.reverbSendHpfHz/);
  assert.ok(MASTERING_CHAIN.reverbSendHpfHz >= 160 && MASTERING_CHAIN.reverbSendHpfHz <= 240);
});

test('intimate felt voice and chamber room presets provide warm dark-damped acoustics and soft attack rounding', async () => {
  const fs = await import('node:fs');
  const intimate = voicePresetFor('intimate');
  const chamber = roomPresetFor('chamber');

  assert.equal(intimate.id, 'intimate');
  assert.ok(intimate.toneOpenHz <= 4000 && intimate.toneOpenHz < VOICE_PRESETS.upright.toneOpenHz, 'intimate voice is audibly darker than upright');
  assert.ok(intimate.softAttackS > 0 && intimate.softAttackS <= 0.02, 'intimate voice rounds soft-layer attack');
  assert.equal(VOICE_PRESETS.grand.softAttackS, 0);
  assert.ok(intimate.eq.high < -2, 'intimate voice rolls off treble smoothly');

  assert.equal(chamber.id, 'chamber');
  assert.ok(chamber.duration > ROOM_PRESETS.studio.duration && chamber.duration < ROOM_PRESETS.hall.duration);
  assert.ok(chamber.dampingHz < ROOM_PRESETS.hall.dampingHz, 'chamber room tail is darker than concert hall');
  assert.ok(chamber.preDelay < ROOM_PRESETS.hall.preDelay, 'chamber room sits closer than concert hall');

  assert.deepEqual(normaliseAudioSettings({ voice: 'intimate', room: 'chamber', lid: 'half', matchBackdrop: false }), {
    voice: 'intimate',
    room: 'chamber',
    lid: 'half',
    matchBackdrop: false,
  });

  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /data-sound-voice="intimate"/, 'index.html exposes Intimate voice button');
  assert.match(html, /data-sound-room="chamber"/, 'index.html exposes Chamber room button');

  const playerSrc = fs.readFileSync(new URL('../src/player.js', import.meta.url), 'utf8');
  assert.match(playerSrc, /setSoftAttack\s*\(/, 'Player._applyVoicePreset wires setSoftAttack');
});

test('normaliseMidiVelocities recenters hot narrow MIDIs and leaves expressive MIDIs untouched', async () => {
  const fs = await import('node:fs');

  // Hot, flat MIDI (velocities 0.76..0.88 -> p50 ~0.82, spread < 0.25)
  const hotFlat = Array.from({ length: 16 }, (_, i) => ({
    midi: 60 + (i % 8),
    time: i * 0.25,
    duration: 0.25,
    velocity: 0.76 + (i % 4) * 0.04,
    hand: i % 2 === 0 ? 'R' : 'L',
    melody: i % 2 === 0,
  }));
  const hotStats = midiVelocityStats(hotFlat);
  assert.equal(hotStats.needsNormalisation, true);
  assert.ok(hotStats.p50 > VELOCITY_NORMALISER.hotMedianThreshold);
  assert.ok(hotStats.spread < VELOCITY_NORMALISER.narrowSpreadThreshold);

  const norm = normaliseMidiVelocities(hotFlat);
  assert.notEqual(norm, hotFlat, 'hot flat MIDI returns a new normalized array');
  const normStats = midiVelocityStats(norm);
  assert.ok(
    Math.abs(normStats.p50 - VELOCITY_NORMALISER.targetMedian) < 0.01,
    `expected normalized median ~${VELOCITY_NORMALISER.targetMedian}, got ${normStats.p50}`,
  );
  // Relative ordering and metadata (hand, melody) are preserved.
  assert.ok(norm[3].velocity > norm[0].velocity, 'relative accents preserved');
  assert.equal(norm[0].hand, 'R');
  assert.equal(norm[0].melody, true);
  assert.equal(norm[1].hand, 'L');

  // Already-expressive MIDI (wide spread 0.22..0.94) passes through untouched.
  const expressive = Array.from({ length: 16 }, (_, i) => ({
    midi: 60,
    time: i * 0.25,
    duration: 0.25,
    velocity: 0.22 + (i / 15) * 0.72,
  }));
  assert.equal(midiVelocityStats(expressive).needsNormalisation, false);
  assert.equal(normaliseMidiVelocities(expressive), expressive);

  // Quiet narrow MIDI (p50 ~0.40) passes through untouched.
  const quiet = Array.from({ length: 16 }, (_, i) => ({
    midi: 60,
    time: i * 0.25,
    duration: 0.25,
    velocity: 0.36 + (i % 4) * 0.03,
  }));
  assert.equal(midiVelocityStats(quiet).needsNormalisation, false);
  assert.equal(normaliseMidiVelocities(quiet), quiet);

  // Short note arrays (< minNotes) pass through untouched.
  const shortArr = [{ midi: 60, time: 0, duration: 0.5, velocity: 0.85 }];
  assert.equal(normaliseMidiVelocities(shortArr), shortArr);

  // Player.loadBuffer wires normaliseMidiVelocities right after markMelody(assignFingering(raw)).
  const playerSrc = fs.readFileSync(new URL('../src/player.js', import.meta.url), 'utf8');
  assert.match(playerSrc, /normaliseMidiVelocities\s*\(\s*markMelody\s*\(\s*assignFingering\s*\(/);
});

/**
 * Minimal pure-JS Standard MIDI File Note-On velocity reader (skips channel 9
 * percussion and out-of-range pitches) so Node tests can verify real bundled
 * MIDI files in `public/midi/` without external parser dependencies.
 */
function readMidiNoteVelocities(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 0;
  const readU32 = () => { const v = view.getUint32(pos); pos += 4; return v; };
  const readU16 = () => { const v = view.getUint16(pos); pos += 2; return v; };
  const readVarLen = () => {
    let v = 0;
    while (pos < view.byteLength) {
      const b = view.getUint8(pos++);
      v = (v << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return v;
  };
  pos += 4; // 'MThd'
  const hdrLen = readU32();
  pos += 2; // format
  const nTracks = readU16();
  pos = 8 + hdrLen;

  const notes = [];
  for (let t = 0; t < nTracks && pos + 8 <= view.byteLength; t++) {
    pos += 4; // 'MTrk'
    const trkLen = readU32();
    const end = pos + trkLen;
    let runningStatus = 0;
    while (pos < end) {
      readVarLen(); // delta-time
      let status = view.getUint8(pos);
      if (status & 0x80) {
        pos += 1;
        if (status < 0xf0) runningStatus = status;
      } else {
        status = runningStatus;
      }
      if (status === 0xff) {
        pos += 1; // meta type
        const len = readVarLen();
        pos += len;
      } else if (status === 0xf0 || status === 0xf7) {
        const len = readVarLen();
        pos += len;
      } else {
        const type = status & 0xf0;
        const ch = status & 0x0f;
        const d1 = view.getUint8(pos++);
        const d2 = (type === 0xc0 || type === 0xd0) ? 0 : view.getUint8(pos++);
        if (type === 0x90 && d2 > 0 && ch !== 9 && d1 >= MIDI_MIN && d1 <= MIDI_MAX) {
          notes.push({ midi: d1, velocity: d2 / 127 });
        }
      }
    }
    pos = end;
  }
  return notes;
}

test('normaliseMidiVelocities handles real bundled MIDI corpus accurately', async () => {
  const fs = await import('node:fs');
  const load = (file) => readMidiNoteVelocities(fs.readFileSync(new URL(`../public/midi/${file}`, import.meta.url)));

  // Flat hot MIDI (Comptine: constant vel 80/127 ~= 0.630, spread 0) -> normalized to ~0.52.
  const comptine = load('comptine.mid');
  const comptineStats = midiVelocityStats(comptine);
  assert.equal(comptineStats.needsNormalisation, true, `expected comptine to normalize, got ${JSON.stringify(comptineStats)}`);
  const comptineNorm = normaliseMidiVelocities(comptine);
  assert.ok(
    Math.abs(midiVelocityStats(comptineNorm).p50 - VELOCITY_NORMALISER.targetMedian) < 0.01,
    'comptine median recenters near targetMedian',
  );

  // Hot narrow MIDI (River Flows in You: p50 ~= 0.630, spread ~= 0.142) -> normalized to ~0.52.
  const river = load('river_flows_in_you.mid');
  const riverStats = midiVelocityStats(river);
  assert.equal(riverStats.needsNormalisation, true, `expected river_flows_in_you to normalize, got ${JSON.stringify(riverStats)}`);
  const riverNorm = normaliseMidiVelocities(river);
  assert.ok(
    Math.abs(midiVelocityStats(riverNorm).p50 - VELOCITY_NORMALISER.targetMedian) < 0.01,
    'river_flows_in_you median recenters near targetMedian',
  );

  // Quiet flat MIDI (The Entertainer: p50 ~= 0.394, spread 0) -> untouched.
  const entertainer = load('entertainer.mid');
  assert.equal(midiVelocityStats(entertainer).needsNormalisation, false);
  assert.equal(normaliseMidiVelocities(entertainer), entertainer);

  // Expressive loud MIDI (Liszt Consolation No. 3: p50 ~= 0.709, spread ~= 0.291) -> untouched.
  const liszt = load('liszt_consolation3.mid');
  assert.equal(midiVelocityStats(liszt).needsNormalisation, false);
  assert.equal(normaliseMidiVelocities(liszt), liszt);
});

test('sampleNoteUrl and normaliseSampleManifest support Salamander CDN suffix, sharp encoding, and fallbackBaseUrl', () => {
  const norm = normaliseSampleManifest({
    layers: {
      pp: {
        baseUrl: 'https://cdn.jsdelivr.net/npm/@audio-samples/piano-mp3-velocity3@1.0.5/audio',
        fallbackBaseUrl: 'https://unpkg.com/@audio-samples/piano-mp3-velocity3@1.0.5/audio',
        suffix: 'v3',
        sharp: '#',
        ext: 'mp3',
      },
    },
  });
  assert.deepEqual(norm, {
    layers: {
      pp: {
        baseUrl: 'https://cdn.jsdelivr.net/npm/@audio-samples/piano-mp3-velocity3@1.0.5/audio',
        fallbackBaseUrl: 'https://unpkg.com/@audio-samples/piano-mp3-velocity3@1.0.5/audio',
        suffix: 'v3',
        sharp: '#',
        ext: 'mp3',
      },
    },
  });
  assert.equal(
    sampleNoteUrl(norm.layers.pp, 'C4'),
    'https://cdn.jsdelivr.net/npm/@audio-samples/piano-mp3-velocity3@1.0.5/audio/C4v3.mp3',
  );
  assert.equal(
    sampleNoteUrl(norm.layers.pp, 'Ds4'),
    'https://cdn.jsdelivr.net/npm/@audio-samples/piano-mp3-velocity3@1.0.5/audio/D%234v3.mp3',
  );
  assert.equal(
    sampleNoteUrl(norm.layers.pp, 'Fs1', norm.layers.pp.fallbackBaseUrl),
    'https://unpkg.com/@audio-samples/piano-mp3-velocity3@1.0.5/audio/F%231v3.mp3',
  );
  // Local self-hosted naming stays unchanged when suffix/sharp are omitted.
  assert.equal(
    sampleNoteUrl({ baseUrl: '/samples/piano/v3/', ext: 'mp3' }, 'Ds4'),
    '/samples/piano/v3/Ds4.mp3',
  );
});

test('public/samples/piano/manifest.json publishes valid progressive pp (v3) and mp (v7) Salamander layers', async () => {
  const fs = await import('node:fs');
  const raw = JSON.parse(fs.readFileSync(new URL('../public/samples/piano/manifest.json', import.meta.url), 'utf8'));
  const norm = normaliseSampleManifest(raw);
  assert.ok(norm, 'manifest.json must pass normaliseSampleManifest');
  assert.ok(norm.layers.pp, 'manifest.json must define pp layer');
  assert.ok(norm.layers.mp, 'manifest.json must define mp layer');
  assert.equal(norm.layers.pp.suffix, 'v3');
  assert.equal(norm.layers.mp.suffix, 'v7');
  assert.equal(norm.layers.pp.sharp, '#');
  assert.equal(norm.layers.mp.sharp, '#');
  assert.match(norm.layers.pp.baseUrl, /^https:\/\//);
  assert.match(norm.layers.pp.fallbackBaseUrl, /^https:\/\//);
  assert.match(norm.layers.mp.baseUrl, /^https:\/\//);
  assert.match(norm.layers.mp.fallbackBaseUrl, /^https:\/\//);

  // Hydrated filter cutoffs open smoothly above Tier-0 simulated cutoffs.
  for (let i = 0; i < VELOCITY_LAYERS.length; i++) {
    assert.ok(
      VELOCITY_LAYERS[i].hydratedCutoffHz >= VELOCITY_LAYERS[i].cutoffHz,
      `layer ${VELOCITY_LAYERS[i].id} hydratedCutoffHz >= cutoffHz`,
    );
    if (i > 0) {
      assert.ok(VELOCITY_LAYERS[i].hydratedCutoffHz >= VELOCITY_LAYERS[i - 1].hydratedCutoffHz);
    }
  }

  // SamplerBank uses sampleNoteUrl and relaxes filter cutoff upon hydration.
  const bankSrc = fs.readFileSync(new URL('../src/samplerbank.js', import.meta.url), 'utf8');
  assert.match(bankSrc, /sampleNoteUrl\s*\(/);
  assert.match(bankSrc, /hydratedCutoffHz/);
});
