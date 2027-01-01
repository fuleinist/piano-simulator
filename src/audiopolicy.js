// Audio DSP policy, presets, velocity-layer routing, half-pedaling math, and
// procedural impulse-response synthesis. Pure module: zero Tone.js, Three.js,
// or DOM imports so Node tests can verify every curve, preset, and IR buffer
// without a browser.

export const MIDI_MIN = 21; // A0
export const MIDI_MAX = 108; // C8

// Acoustic grand pianos have no dampers on the top ~19 keys (F#6–C8, MIDI 90+).
export const UNDAMPED_MIDI = 90;

export const AUDIO_STORAGE_KEY = 'piano-simulator:audio';

// Continuous CC64 half-pedaling thresholds (normalized 0..1).
export const HALF_PEDAL_LOW = 0.25;
export const HALF_PEDAL_HIGH = 0.75;

/**
 * Mastering bus configuration placed between the piano samplers and the
 * master volume `Tone.Gain` (which remains connected to `Tone.Destination`
 * so `#volume` and `Recorder` keep working unchanged).
 */
export const MASTERING_CHAIN = Object.freeze({
  masterGain: 0.9,
  samplerVolumeDb: -5,
  hpfHz: 28, // clears sub-audible rumble below A0 (27.5 Hz)
  reverbSendHpfHz: 200, // keeps low bass fundamentals out of the stereo room tail
  eq: Object.freeze({
    low: 0.8,
    mid: -1.0,
    high: 0.2,
    lowFrequency: 200,
    highFrequency: 4000,
  }),
  compressor: Object.freeze({
    threshold: -14,
    ratio: 1.6,
    attack: 0.032,
    release: 0.25,
    knee: 18,
  }),
  limiterDb: -1,
});

/**
 * Procedural stereo concert-hall convolution reverb parameters (default room).
 * Zero external audio assets: `generateHallIRSamples` synthesizes a smooth,
 * frequency-damped stereo impulse response once at startup.
 */
export const REVERB_CONFIG = Object.freeze({
  duration: 2.1,
  preDelay: 0.022,
  decay: 2.8,
  wet: 0.22,
  dampingHz: 4800,
  earlyReflectionMs: Object.freeze([11, 17, 23, 31, 43, 53]),
  seed: 0x5049414e,
});

/**
 * Low-pass tone filter driven by CC67 (una corda / soft pedal).
 * Soft-pedal presses shift the felt hammer onto fewer strings, darkening
 * high harmonics in addition to reducing attack level.
 */
export const TONE_FILTER = Object.freeze({
  openHz: 16000,
  softHz: 3600,
  rampSeconds: 0.035,
});

/**
 * Non-linear hammer velocity mapping. Lowering the floor from 0.30 to 0.08
 * and applying a convex exponent lets pianissimo passages whisper while
 * preserving full fortissimo impact (mapVelocity(1) === 1).
 */
export const VELOCITY_CURVE = Object.freeze({
  floor: 0.08,
  exponent: 1.55,
  melodyLift: 0.10,
  accompanimentScale: 0.86,
  softScale: 0.6,
});

/**
 * Register loudness compensation & polyphony headroom parameters.
 * Tames heavy low-mid Salamander sample energy (C2–G3), gently lifts the
 * cantabile melody zone (G4–C6), and trims dense pedaled chords so they do
 * not slam the mastering compressor.
 */
export const BALANCE_CURVE = Object.freeze({
  lowMidCenterMidi: 48, // C3
  lowMidMinScale: 0.86,
  deepBassScale: 0.92,
  melodyCenterMidi: 76, // E5
  melodyMaxScale: 1.06,
  polyphonyFreeVoices: 3,
  polyphonyExponent: 0.14,
  polyphonyMinScale: 0.76,
});

/**
 * Four acoustic register zones sharing preloaded sample banks.
 * Splitting the mid register into `lowMid` and `highMid` gives stable static
 * stereo placement across arpeggios without per-note shared-panner pulling.
 */
export const REGISTER_ZONES = Object.freeze([
  Object.freeze({ id: 'bass', minMidi: MIDI_MIN, maxMidi: 52, release: 0.52, pan: -0.24 }),
  Object.freeze({ id: 'lowMid', minMidi: 53, maxMidi: 68, release: 0.36, pan: -0.12 }),
  Object.freeze({ id: 'highMid', minMidi: 69, maxMidi: UNDAMPED_MIDI - 1, release: 0.32, pan: 0.12 }),
  Object.freeze({ id: 'treble', minMidi: UNDAMPED_MIDI, maxMidi: MIDI_MAX, release: 1.65, pan: 0.26 }),
]);

/**
 * Four acoustic velocity layers bridging Tier-0 instant core samples and
 * progressive multi-velocity Salamander Grand layers (`v3`, `v7`, `v11`, `v15`).
 * Each layer has its own low-pass felt-hammer brightness cutoff so crescendos
 * produce a genuine warm-felt -> harmonic-bloom timbral transition immediately,
 * even before optional multi-velocity audio slices finish hydrating.
 */
export const VELOCITY_LAYERS = Object.freeze([
  Object.freeze({ id: 'pp', minVel: 0, maxVel: 0.30, cutoffHz: 2800, hydratedCutoffHz: 7500, salamanderLayer: 'v3' }),
  Object.freeze({ id: 'mp', minVel: 0.30, maxVel: 0.58, cutoffHz: 5600, hydratedCutoffHz: 11500, salamanderLayer: 'v7' }),
  Object.freeze({ id: 'mf', minVel: 0.58, maxVel: 0.82, cutoffHz: 10200, hydratedCutoffHz: 14500, salamanderLayer: 'v11' }),
  Object.freeze({ id: 'ff', minVel: 0.82, maxVel: 1.0, cutoffHz: 16000, hydratedCutoffHz: 16000, salamanderLayer: 'v15' }),
]);

/** Piano voice presets exposed in the Sound control panel. */
export const DEFAULT_VOICE = 'grand';
export const VOICE_ORDER = Object.freeze(['grand', 'upright', 'studio', 'intimate']);
export const VOICE_PRESETS = Object.freeze({
  grand: Object.freeze({
    id: 'grand',
    panWidth: 1.0,
    toneOpenHz: TONE_FILTER.openHz,
    toneSoftHz: TONE_FILTER.softHz,
    softAttackS: 0,
    eq: Object.freeze({ low: 0.8, mid: -1.0, high: 0.2 }),
    compressor: Object.freeze({ threshold: -14, ratio: 1.6 }),
  }),
  upright: Object.freeze({
    id: 'upright',
    panWidth: 0.55,
    toneOpenHz: 9400,
    toneSoftHz: 2600,
    softAttackS: 0,
    eq: Object.freeze({ low: 2.4, mid: 0.6, high: -3.0 }),
    compressor: Object.freeze({ threshold: -20, ratio: 2.0 }),
  }),
  studio: Object.freeze({
    id: 'studio',
    panWidth: 0.85,
    toneOpenHz: 12600,
    toneSoftHz: 3100,
    softAttackS: 0,
    eq: Object.freeze({ low: 1.0, mid: -0.5, high: -0.8 }),
    compressor: Object.freeze({ threshold: -22, ratio: 3.0 }),
  }),
  intimate: Object.freeze({
    id: 'intimate',
    panWidth: 0.72,
    toneOpenHz: 3400,
    toneSoftHz: 1600,
    softAttackS: 0.012,
    eq: Object.freeze({ low: 0.6, mid: -1.2, high: -4.2 }),
    compressor: Object.freeze({ threshold: -15, ratio: 1.5 }),
  }),
});

/** Room acoustic presets exposed in the Sound control panel. */
export const DEFAULT_ROOM = 'hall';
export const ROOM_ORDER = Object.freeze(['dry', 'studio', 'chamber', 'hall', 'cathedral']);
export const ROOM_PRESETS = Object.freeze({
  dry: Object.freeze({
    id: 'dry',
    wet: 0,
    duration: 0.35,
    preDelay: 0.006,
    decay: 4.2,
    dampingHz: 5600,
    seed: 0x44525931,
  }),
  studio: Object.freeze({
    id: 'studio',
    wet: 0.14,
    duration: 0.9,
    preDelay: 0.012,
    decay: 3.4,
    dampingHz: 5200,
    seed: 0x53545544,
  }),
  chamber: Object.freeze({
    id: 'chamber',
    wet: 0.24,
    duration: 1.75,
    preDelay: 0.014,
    decay: 2.5,
    dampingHz: 2600,
    seed: 0x4348414d,
  }),
  hall: Object.freeze({
    id: 'hall',
    wet: REVERB_CONFIG.wet,
    duration: REVERB_CONFIG.duration,
    preDelay: REVERB_CONFIG.preDelay,
    decay: REVERB_CONFIG.decay,
    dampingHz: REVERB_CONFIG.dampingHz,
    seed: REVERB_CONFIG.seed,
  }),
  cathedral: Object.freeze({
    id: 'cathedral',
    wet: 0.34,
    duration: 3.8,
    preDelay: 0.036,
    decay: 2.2,
    dampingHz: 3800,
    seed: 0x43415448,
  }),
});

const BACKDROP_ROOM_MAP = Object.freeze({
  off: 'studio',
  video: 'studio',
  stage: 'hall',
  forest: 'hall',
  beach: 'hall',
  impasto: 'hall',
  lake: 'cathedral',
  stars: 'cathedral',
  ocean: 'cathedral',
  clouds: 'cathedral',
  dunes: 'cathedral',
  blackhole: 'cathedral',
  nebula: 'cathedral',
});

function clamp(value, lo, hi) {
  if (!Number.isFinite(value)) return lo;
  return Math.min(hi, Math.max(lo, value));
}

/**
 * Smooth register loudness compensation multiplier in [0.86, 1.06].
 * - Attenuates heavy low-mid sample weight around C3 (MIDI 48) while keeping
 *   deep sub-bass fundamentals (A0–C2) anchored.
 * - Returns exact 1.0 at middle C (MIDI 60) and above the undamped threshold.
 * - Gently lifts the cantabile melody register (G4–C6, centered on E5).
 */
export function registerBalanceScale(midi) {
  if (!Number.isFinite(midi)) return 1;
  const m = clamp(midi, MIDI_MIN, MIDI_MAX);
  if (m === 60) return 1;
  if (m < 60) {
    if (m >= BALANCE_CURVE.lowMidCenterMidi) {
      const t = (60 - m) / (60 - BALANCE_CURVE.lowMidCenterMidi);
      const smooth = t * t * (3 - 2 * t);
      return 1 - (1 - BALANCE_CURVE.lowMidMinScale) * smooth;
    }
    const t = (BALANCE_CURVE.lowMidCenterMidi - m) / (BALANCE_CURVE.lowMidCenterMidi - MIDI_MIN);
    const smooth = t * t * (3 - 2 * t);
    return BALANCE_CURVE.lowMidMinScale + (BALANCE_CURVE.deepBassScale - BALANCE_CURVE.lowMidMinScale) * smooth;
  }
  if (m > 64 && m < UNDAMPED_MIDI) {
    const halfSpan = m <= BALANCE_CURVE.melodyCenterMidi
      ? (BALANCE_CURVE.melodyCenterMidi - 64)
      : (UNDAMPED_MIDI - BALANCE_CURVE.melodyCenterMidi);
    const dist = Math.abs(m - BALANCE_CURVE.melodyCenterMidi) / halfSpan;
    const bell = 0.5 * (1 + Math.cos(Math.PI * clamp(dist, 0, 1)));
    return 1 + (BALANCE_CURVE.melodyMaxScale - 1) * bell;
  }
  return 1;
}

/**
 * Polyphony headroom multiplier in [0.76, 1.0].
 * Leaves single notes, dyads, and triads untouched (1.0) and smoothly trims
 * dense pedaled chords so summed energy stays clear of compressor pumping.
 */
export function polyphonyHeadroomScale(sounding = 0) {
  if (!Number.isFinite(sounding) || sounding <= BALANCE_CURVE.polyphonyFreeVoices) return 1;
  const ratio = sounding / BALANCE_CURVE.polyphonyFreeVoices;
  return clamp(1 / Math.pow(ratio, BALANCE_CURVE.polyphonyExponent), BALANCE_CURVE.polyphonyMinScale, 1);
}

/**
 * Map a normalized MIDI note velocity [0..1] through an acoustic piano dynamic
 * curve, applying optional melody voicing lift, left-hand accompaniment trim,
 * register loudness balance, polyphony headroom scaling, and una corda soft-pedal scaling.
 *
 * Guarantees exact endpoints:
 *   mapVelocity(1) === 1
 *   mapVelocity(1, { soft: true }) === 0.6
 *
 * @param {number} rawVelocity MIDI velocity in [0, 1]
 * @param {{ soft?: boolean, melody?: boolean, hand?: string | null, midi?: number | null, sounding?: number }} [options]
 * @returns {number} mapped trigger velocity in [0, 1]
 */
export function mapVelocity(
  rawVelocity,
  { soft = false, melody = false, hand = null, midi = null, sounding = 0 } = {},
) {
  const v = clamp(rawVelocity, 0, 1);
  let level = VELOCITY_CURVE.floor + (1 - VELOCITY_CURVE.floor) * (v ** VELOCITY_CURVE.exponent);
  if (v > 0) {
    if (melody) {
      level += (1 - level) * VELOCITY_CURVE.melodyLift;
    } else if (hand === 'L') {
      level *= VELOCITY_CURVE.accompanimentScale;
    }
    if (Number.isFinite(midi)) {
      level *= registerBalanceScale(midi);
    }
    if (Number.isFinite(sounding) && sounding > BALANCE_CURVE.polyphonyFreeVoices) {
      level *= polyphonyHeadroomScale(sounding);
    }
  }
  if (soft) level *= VELOCITY_CURVE.softScale;
  return clamp(level, 0, 1);
}

/**
 * Select the velocity layer descriptor for a mapped trigger velocity in [0, 1].
 */
export function velocityLayerFor(velocity) {
  const v = clamp(velocity, 0, 1);
  for (let i = 0; i < VELOCITY_LAYERS.length - 1; i++) {
    if (v < VELOCITY_LAYERS[i].maxVel) return VELOCITY_LAYERS[i];
  }
  return VELOCITY_LAYERS[VELOCITY_LAYERS.length - 1];
}

/**
 * Return the acoustic register zone for a MIDI note number.
 * Out-of-range pitches clamp to the bass or treble zone.
 */
export function zoneForMidi(midi) {
  const m = Number.isFinite(midi) ? midi : 60;
  for (const zone of REGISTER_ZONES) {
    if (m <= zone.maxMidi) return zone;
  }
  return REGISTER_ZONES[REGISTER_ZONES.length - 1];
}

/**
 * Continuous register-aware release time in seconds for a MIDI pitch:
 * - Bass (A0) damps slightly slower (~0.55 s) due to heavier string mass
 * - Mid register (C4–F6) damps crisply (~0.32 s)
 * - Treble (F#6–C8, MIDI >= 90) has no dampers on a grand piano (~1.65 s)
 */
export function releaseTimeForMidi(midi) {
  const m = clamp(midi, MIDI_MIN, MIDI_MAX);
  if (m >= UNDAMPED_MIDI) return 1.65;
  const bassRatio = clamp((60 - m) / (60 - MIDI_MIN), 0, 1);
  return 0.32 + 0.23 * bassRatio;
}

/**
 * Compute smooth half-pedaling release duration in seconds.
 * - Below HALF_PEDAL_LOW (0.25): dampers sit firmly on strings -> base release.
 * - Between 0.25 and 0.75: partial damper contact smoothly stretches release
 *   up to ~3.2x base release (capped at 2.2 s) for expressive half-pedaling.
 * - At/above HALF_PEDAL_HIGH (0.75): full sustain release (~2.2 s).
 */
export function halfPedalRelease(baseRelease, damperDepth = 0) {
  const base = clamp(baseRelease, 0.1, 3.0);
  const depth = clamp(damperDepth, 0, 1);
  if (depth < HALF_PEDAL_LOW) return base;
  const norm = clamp((depth - HALF_PEDAL_LOW) / (HALF_PEDAL_HIGH - HALF_PEDAL_LOW), 0, 1);
  const curved = norm * norm * (3 - 2 * norm); // smoothstep
  const target = Math.min(2.2, Math.max(base, base * 3.2));
  return base + (target - base) * curved;
}

/**
 * Public pure geometry helper: pianist-perspective stereo pan position in
 * [-width, +width] for a MIDI note (bass left, treble right, middle center).
 * Retained as a public export; SamplerBank uses static per-zone panners.
 */
export function panForMidi(midi, width = 0.32, { monoBass = false } = {}) {
  const w = clamp(width, 0, 1);
  const clamped = clamp(midi, MIDI_MIN, MIDI_MAX);
  const norm = (clamped - MIDI_MIN) / (MIDI_MAX - MIDI_MIN);
  const bassScale = monoBass ? monoBassPanScale(clamped) : 1;
  return (norm * 2 - 1) * w * bassScale;
}

/** Resolve a piano voice preset by id, falling back to Concert Grand. */
export function voicePresetFor(id) {
  return (typeof id === 'string' && VOICE_PRESETS[id]) || VOICE_PRESETS[DEFAULT_VOICE];
}

/** Resolve a room acoustic preset by id, falling back to Concert Hall. */
export function roomPresetFor(id) {
  return (typeof id === 'string' && ROOM_PRESETS[id]) || ROOM_PRESETS[DEFAULT_ROOM];
}

/** Map a 3D backdrop id to its paired acoustic room preset id. */
export function roomForBackdrop(backdropId) {
  return (typeof backdropId === 'string' && BACKDROP_ROOM_MAP[backdropId]) || 'studio';
}

/** Normalise persisted Sound panel settings safely. */
export function normaliseAudioSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    voice: voicePresetFor(src.voice).id,
    room: roomPresetFor(src.room).id,
    lid: soundboardImagingFor({ lid: src.lid }).lid,
    matchBackdrop: Boolean(src.matchBackdrop),
  };
}

/**
 * Target low-pass filter cutoff (Hz) for the una corda soft pedal state and
 * active piano voice preset.
 */
export function toneCutoffHz({ soft = false, voice = DEFAULT_VOICE } = {}) {
  const preset = voicePresetFor(voice);
  return soft ? preset.toneSoftHz : preset.toneOpenHz;
}

/** Deterministic PRNG (Mulberry32) so synthesized IR buffers are reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthesize a deterministic stereo concert-hall impulse response as two
 * Float32Arrays (left and right). Combines asymmetric early reflections with
 * a decorrelated, air-damped exponential diffuse tail so the reverb sounds
 * warm and spatial without shipping external WAV/MP3 IR files.
 *
 * @param {{
 *   sampleRate?: number,
 *   duration?: number,
 *   decay?: number,
 *   dampingHz?: number,
 *   seed?: number,
 * }} [options]
 * @returns {{ left: Float32Array, right: Float32Array, length: number, sampleRate: number }}
 */
export function generateHallIRSamples({
  sampleRate = 44100,
  duration = REVERB_CONFIG.duration,
  decay = REVERB_CONFIG.decay,
  dampingHz = REVERB_CONFIG.dampingHz,
  seed = REVERB_CONFIG.seed,
} = {}) {
  const sr = clamp(Math.round(sampleRate), 8000, 192000);
  const dur = clamp(duration, 0.2, 6.0);
  const dec = clamp(decay, 0.5, 10.0);
  const damp = clamp(dampingHz, 500, sr * 0.45);
  const length = Math.max(1, Math.round(sr * dur));

  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const rand = mulberry32(seed);

  // Asymmetric early reflections establish room geometry and stereo width.
  REVERB_CONFIG.earlyReflectionMs.forEach((ms, idx) => {
    const baseSample = Math.round((ms / 1000) * sr);
    const amp = 0.42 * (0.78 ** idx);
    const sign = idx % 2 === 0 ? 1 : -1;
    const offset = Math.round(0.0022 * sr);
    if (baseSample < length) {
      if (idx % 2 === 0) {
        left[baseSample] += amp;
        if (baseSample + offset < length) right[baseSample + offset] += amp * 0.65 * sign;
      } else {
        right[baseSample] += amp;
        if (baseSample + offset < length) left[baseSample + offset] += amp * 0.65 * sign;
      }
    }
  });

  // Decorrelated stereo diffuse tail with progressive high-frequency air damping.
  const fadeSamples = Math.max(1, Math.round(0.004 * sr));
  let lpL = 0;
  let lpR = 0;
  for (let i = 0; i < length; i++) {
    const progress = i / length;
    const attack = i < fadeSamples ? i / fadeSamples : 1;
    // Exponential envelope reaches ~-60 dB by the end of `duration`.
    const env = attack * Math.exp(-dec * 2.3 * progress);
    const whiteL = rand() * 2 - 1;
    const whiteR = rand() * 2 - 1;

    // Cutoff smoothly darkens from `dampingHz` toward 1200 Hz over the tail.
    const cutoff = damp * (1 - 0.68 * progress);
    const alpha = Math.min(0.99, (2 * Math.PI * cutoff) / (sr + 2 * Math.PI * cutoff));
    lpL += alpha * (whiteL - lpL);
    lpR += alpha * (whiteR - lpR);

    left[i] += lpL * env * 0.55;
    right[i] += lpR * env * 0.55;
  }

  // Peak-normalize to 0.85 so convolution gain stays predictable and clip-free.
  let peak = 0;
  for (let i = 0; i < length; i++) {
    const aL = Math.abs(left[i]);
    const aR = Math.abs(right[i]);
    if (aL > peak) peak = aL;
    if (aR > peak) peak = aR;
  }
  if (peak > 1e-6) {
    const scale = 0.85 / peak;
    for (let i = 0; i < length; i++) {
      left[i] *= scale;
      right[i] *= scale;
    }
  }

  return { left, right, length, sampleRate: sr };
}

// ── Sympathetic & damper-down string resonance policy (#156) ────────────────

/** Maximum concurrent sympathetic modal resonators to keep CPU flat on dense passages. */
export const MAX_SYMPATHETIC_VOICES = 12;

/**
 * Acoustic partial coupling intervals (semitones from struck pitch) and relative
 * bridge/soundboard coupling weights. Positive intervals excite upper overtones
 * when dampers are lifted or matching keys are held; negative intervals excite
 * lower undamped strings whose partials align with the struck note.
 */
export const SYMPATHETIC_HARMONICS = Object.freeze([
  Object.freeze({ semitones: 12, weight: 0.42, decayMul: 1.0 }),   // octave (2nd partial)
  Object.freeze({ semitones: 19, weight: 0.24, decayMul: 0.85 }),  // 12th (3rd partial)
  Object.freeze({ semitones: 24, weight: 0.16, decayMul: 0.72 }),  // double octave (4th)
  Object.freeze({ semitones: 28, weight: 0.09, decayMul: 0.62 }),  // 17th (5th)
  Object.freeze({ semitones: -12, weight: 0.30, decayMul: 1.15 }), // sub-octave bass string
  Object.freeze({ semitones: -19, weight: 0.14, decayMul: 1.05 }), // sub-12th bass string
]);

/** Voice-preset resonance depth scaling (concert grand > studio > upright). */
export const RESONANCE_VOICE_DEPTH = Object.freeze({
  grand: 1.0,
  studio: 0.72,
  intimate: 0.62,
  upright: 0.55,
});

/** Convert a MIDI note number to fundamental frequency in Hz (A4 = 440 Hz). */
export function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Smooth nonlinear damper-pedal resonance gain in [0, 0.22].
 * Capped well below unity so harmonic bloom warms the soundboard without
 * muddying articulation or clipping the -1 dB mastering limiter.
 */
export function damperResonanceGain(damperDepth = 0, voice = DEFAULT_VOICE) {
  const depth = Math.max(0, Math.min(1, Number(damperDepth) || 0));
  const voiceScale = RESONANCE_VOICE_DEPTH[voice] ?? RESONANCE_VOICE_DEPTH[DEFAULT_VOICE];
  if (depth <= 0.02 || voiceScale <= 0) return 0;
  return 0.22 * Math.pow(depth, 1.4) * voiceScale;
}

/**
 * Compute bounded sympathetic resonance modal targets for a struck note.
 * - When `damperDepth > 0.02`, all harmonically coupled strings in [MIDI_MIN, MIDI_MAX]
 *   are excited proportionally to `damperDepth`.
 * - Even when `damperDepth === 0`, any silently held key (`heldMidis`) whose string
 *   shares a coupled partial with `midi` is excited (silent-chord resonance).
 * Returns targets sorted by descending gain, capped at `maxVoices`.
 */
export function sympatheticCoupling(
  midi,
  heldMidis = [],
  damperDepth = 0,
  { voice = DEFAULT_VOICE, velocity = 0.7, maxVoices = MAX_SYMPATHETIC_VOICES } = {},
) {
  const m = Math.round(midi);
  if (!Number.isFinite(m) || m < MIDI_MIN || m > MIDI_MAX) return [];
  const cap = Math.max(0, Math.min(MAX_SYMPATHETIC_VOICES, maxVoices | 0));
  if (cap === 0) return [];

  const voiceScale = RESONANCE_VOICE_DEPTH[voice] ?? RESONANCE_VOICE_DEPTH[DEFAULT_VOICE];
  if (voiceScale <= 0) return [];

  const depth = Math.max(0, Math.min(1, Number(damperDepth) || 0));
  const vel = Math.max(0, Math.min(1, Number(velocity) || 0));
  if (vel <= 0.01) return [];

  const heldSet = heldMidis instanceof Set ? heldMidis : new Set(heldMidis || []);
  const damperOpen = depth > 0.02;
  const targets = [];

  for (let i = 0; i < SYMPATHETIC_HARMONICS.length; i++) {
    const h = SYMPATHETIC_HARMONICS[i];
    const targetMidi = m + h.semitones;
    if (targetMidi < MIDI_MIN || targetMidi > MIDI_MAX) continue;
    const isHeld = heldSet.has(targetMidi);
    const isUndampedTop = targetMidi >= UNDAMPED_MIDI;
    if (!damperOpen && !isHeld && !isUndampedTop) continue;

    // Silently held keys couple more strongly than general open-damper wash.
    const openFactor = isHeld ? 1.0 : (damperOpen ? Math.pow(depth, 1.35) * 0.72 : 0.25);
    const gain = Math.min(0.18, vel * h.weight * openFactor * voiceScale * 0.28);
    if (gain < 0.002) continue;

    const baseDecay = releaseTimeForMidi(targetMidi) * 2.4;
    const decayS = Math.min(4.2, Math.max(0.35, baseDecay * h.decayMul));
    targets.push({
      midi: targetMidi,
      freq: midiToFreq(targetMidi),
      gain,
      decayS,
    });
  }

  targets.sort((a, b) => b.gain - a.gain);
  if (targets.length > cap) targets.length = cap;
  return targets;
}

/** Lead time (seconds) before a same-pitch re-strike to damp the prior voice (self-masking). */
export const RESTRIKE_MASK_LEAD_S = 0.004;

/** Default relative URL for optional progressive multi-velocity Salamander sample manifests. */
export const DEFAULT_SAMPLE_MANIFEST_URL = '/samples/piano/manifest.json';

/**
 * Compute the Web Audio clock timestamp at which a prior sounding voice on the
 * same MIDI pitch should begin damping before a re-strike at `attackTime`.
 * Clamps safely to `now` so live-keyboard attacks never schedule in the past.
 */
export function restrikeMaskTime(attackTime, now = 0) {
  const safeNow = Number.isFinite(now) ? Math.max(0, now) : 0;
  const safeAttack = Number.isFinite(attackTime) ? Math.max(safeNow, attackTime) : safeNow;
  return Math.max(safeNow, safeAttack - RESTRIKE_MASK_LEAD_S);
}

const VALID_LAYER_IDS = new Set(VELOCITY_LAYERS.map((l) => l.id));

/**
 * Validate and normalise an optional progressive multi-velocity sample manifest.
 * Returns `{ layers }` containing only known velocity layer IDs with non-empty
 * `baseUrl` strings, or `null` when no valid layers are present.
 */
export function normaliseSampleManifest(raw) {
  if (!raw || typeof raw !== 'object' || !raw.layers || typeof raw.layers !== 'object') {
    return null;
  }
  const layers = {};
  let count = 0;
  for (const [id, spec] of Object.entries(raw.layers)) {
    if (!VALID_LAYER_IDS.has(id) || !spec || typeof spec !== 'object') continue;
    const baseUrl = typeof spec.baseUrl === 'string' ? spec.baseUrl.trim() : '';
    if (!baseUrl) continue;
    const ext = typeof spec.ext === 'string' && spec.ext.trim() ? spec.ext.trim().replace(/^\./, '') : 'mp3';
    const entry = { baseUrl, ext };
    const fallbackBaseUrl = typeof spec.fallbackBaseUrl === 'string' ? spec.fallbackBaseUrl.trim() : '';
    if (fallbackBaseUrl) entry.fallbackBaseUrl = fallbackBaseUrl;
    const suffix = typeof spec.suffix === 'string' ? spec.suffix.trim() : '';
    if (suffix) entry.suffix = suffix;
    if (spec.sharp === '#') entry.sharp = '#';
    layers[id] = entry;
    count += 1;
  }
  return count > 0 ? { layers } : null;
}

/**
 * Resolve the fetch URL for a single Salamander sample note (e.g. `Ds4` or `C4`)
 * from a normalised manifest layer spec. Supports both local `Ds4.mp3` naming
 * and Salamander CDN `D%234v3.mp3` naming (`sharp: '#'`, `suffix: 'v3'`).
 */
export function sampleNoteUrl(spec, note, baseUrl = spec?.baseUrl) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/$/, '');
  const ext = (typeof spec?.ext === 'string' && spec.ext.trim() ? spec.ext.trim().replace(/^\./, '') : 'mp3');
  const suffix = typeof spec?.suffix === 'string' ? spec.suffix.trim() : '';
  const encodedNote = spec?.sharp === '#' ? String(note).replace('s', '%23') : String(note);
  return `${cleanBase}/${encodedNote}${suffix}.${ext}`;
}

/**
 * Lightweight, pure audio-clock queue for continuous CC64 half-pedal damper
 * depth transitions. Decouples lookahead scheduling (`LOOKAHEAD_S`) from
 * `SamplerBank.setDamperDepth()` so pedal changes land on-beat and cancel
 * cleanly on pause, seek, or tempo changes without `setTimeout` churn.
 */
export class DamperTimeline {
  constructor() {
    this._queue = [];
    this._head = 0;
  }

  /** Number of pending scheduled damper transitions. */
  get size() {
    return this._queue.length - this._head;
  }

  /** Schedule a damper depth (`0..1`) to take effect at audio clock time `at`. */
  schedule(at, depth) {
    if (!Number.isFinite(at)) return;
    const clampedDepth = clamp(Number.isFinite(depth) ? depth : 0, 0, 1);
    const entry = { at, depth: clampedDepth };
    // Fast path: chronological append (normal lookahead pump).
    if (this._head < this._queue.length && this._queue[this._queue.length - 1].at > at) {
      let idx = this._queue.length;
      while (idx > this._head && this._queue[idx - 1].at > at) idx -= 1;
      this._queue.splice(idx, 0, entry);
      return;
    }
    this._queue.push(entry);
  }

  /**
   * Consume every transition whose scheduled time `<= now` and return the
   * latest due damper depth, or `null` when nothing is due yet.
   */
  flush(now) {
    if (!Number.isFinite(now)) return null;
    let latest = null;
    while (this._head < this._queue.length && this._queue[this._head].at <= now) {
      latest = this._queue[this._head].depth;
      this._head += 1;
    }
    if (this._head > 0 && (this._head === this._queue.length || this._head >= 64)) {
      if (this._head === this._queue.length) {
        this._queue.length = 0;
      } else {
        this._queue.splice(0, this._head);
      }
      this._head = 0;
    }
    return latest;
  }

  /** Cancel all pending transitions (used on pause, seek, speed change, stop). */
  clear() {
    this._queue.length = 0;
    this._head = 0;
  }
}


// ── Soundboard stereo imaging, mono-bass anchor & lid directivity (#165) ───

export const LID_POSITIONS = Object.freeze(['open', 'half', 'closed']);
export const DEFAULT_LID = 'open';

export const SOUNDBOARD_IMAGING = Object.freeze({
  monoBassCrossoverMidi: 48, // C3 — fundamentals below ~130 Hz pull toward center
  monoBassMinScale: 0.28,
  lids: Object.freeze({
    open: Object.freeze({ id: 'open', panScale: 1.0, directivityCutoffMul: 1.0, highShelfDb: 0 }),
    half: Object.freeze({ id: 'half', panScale: 0.84, directivityCutoffMul: 0.84, highShelfDb: -1.4 }),
    closed: Object.freeze({ id: 'closed', panScale: 0.65, directivityCutoffMul: 0.66, highShelfDb: -3.2 }),
  }),
});

/**
 * Smooth mono-bass pan anchor multiplier in [0.28, 1.0].
 * Low bass fundamentals (A0–C3) pull closer to stereo center to preserve
 * headphone/speaker low-end weight, while mid and treble keep full stereo spread.
 */
export function monoBassPanScale(midi) {
  const m = clamp(midi, MIDI_MIN, MIDI_MAX);
  const crossover = SOUNDBOARD_IMAGING.monoBassCrossoverMidi;
  const fullSpreadMidi = crossover + 6;
  if (m >= fullSpreadMidi) return 1.0;
  const t = clamp((m - MIDI_MIN) / (fullSpreadMidi - MIDI_MIN), 0, 1);
  const smooth = t * t * (3 - 2 * t);
  return SOUNDBOARD_IMAGING.monoBassMinScale + (1 - SOUNDBOARD_IMAGING.monoBassMinScale) * smooth;
}

/**
 * Compute soundboard stereo width and lid-directivity spectral parameters for a
 * given piano voice preset and grand-lid position (`'open' | 'half' | 'closed'`).
 */
export function soundboardImagingFor({ voice = DEFAULT_VOICE, lid = DEFAULT_LID } = {}) {
  const preset = voicePresetFor(voice);
  const lidSpec = (typeof lid === 'string' && SOUNDBOARD_IMAGING.lids[lid]) || SOUNDBOARD_IMAGING.lids[DEFAULT_LID];
  return Object.freeze({
    voice: preset.id,
    lid: lidSpec.id,
    panWidth: clamp(preset.panWidth * lidSpec.panScale, 0.2, 1.0),
    directivityCutoffMul: lidSpec.directivityCutoffMul,
    highShelfDb: lidSpec.highShelfDb,
    monoBassCrossoverMidi: SOUNDBOARD_IMAGING.monoBassCrossoverMidi,
  });
}

// ── Per-MIDI dynamic velocity normalizer (Phase 4, #198) ──────────────────

export const VELOCITY_NORMALISER = Object.freeze({
  minNotes: 8,
  hotMedianThreshold: 0.62,
  narrowSpreadThreshold: 0.25,
  targetMedian: 0.52,
});

function percentile(sorted, q) {
  if (!sorted.length) return 0;
  const idx = (sorted.length - 1) * clamp(q, 0, 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * Inspect the velocity distribution of a parsed MIDI note array.
 * Detects overly hot, dynamically narrow MIDIs (`p50 > 0.62` and
 * `p90 - p10 < 0.25`) that would otherwise stay pinned in the bright upper
 * velocity filter layers.
 */
export function midiVelocityStats(notes) {
  if (!Array.isArray(notes) || notes.length === 0) {
    return { count: 0, p10: 0, p50: 0, p90: 0, spread: 0, needsNormalisation: false, scale: 1 };
  }
  const vels = [];
  for (let i = 0; i < notes.length; i++) {
    const v = notes[i]?.velocity;
    if (Number.isFinite(v) && v > 0) vels.push(clamp(v, 0, 1));
  }
  if (vels.length < VELOCITY_NORMALISER.minNotes) {
    return { count: vels.length, p10: 0, p50: 0, p90: 0, spread: 0, needsNormalisation: false, scale: 1 };
  }
  vels.sort((a, b) => a - b);
  const p10 = percentile(vels, 0.1);
  const p50 = percentile(vels, 0.5);
  const p90 = percentile(vels, 0.9);
  const spread = p90 - p10;
  const needsNormalisation = (
    p50 > VELOCITY_NORMALISER.hotMedianThreshold
    && spread < VELOCITY_NORMALISER.narrowSpreadThreshold
  );
  const scale = needsNormalisation ? (VELOCITY_NORMALISER.targetMedian / p50) : 1;
  return { count: vels.length, p10, p50, p90, spread, needsNormalisation, scale };
}

/**
 * Smoothly recenter hot, dynamically narrow MIDI files toward a musical
 * working median (`~0.52`) while preserving relative dynamic accents and
 * leaving already-expressive MIDIs untouched.
 */
export function normaliseMidiVelocities(notes) {
  if (!Array.isArray(notes) || notes.length === 0) return notes;
  const stats = midiVelocityStats(notes);
  if (!stats.needsNormalisation) return notes;
  const { scale } = stats;
  return notes.map((n) => {
    if (!n || !Number.isFinite(n.velocity) || n.velocity <= 0) return n;
    return {
      ...n,
      velocity: clamp(n.velocity * scale, 0, 1),
    };
  });
}
