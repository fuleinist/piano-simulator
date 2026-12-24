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
  eq: Object.freeze({
    low: 1.5,
    mid: -1.5,
    high: 1.0,
    lowFrequency: 200,
    highFrequency: 4000,
  }),
  compressor: Object.freeze({
    threshold: -18,
    ratio: 2.5,
    attack: 0.015,
    release: 0.18,
    knee: 12,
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
  melodyLift: 0.05,
  softScale: 0.6,
});

/**
 * Three acoustic register zones sharing preloaded sample banks.
 * Gives bass strings slightly slower felt damping, mid keys crisp damping,
 * and top treble keys (MIDI 90–108) natural undamped ring-out, while placing
 * bass slightly left and treble slightly right from the pianist's bench.
 */
export const REGISTER_ZONES = Object.freeze([
  Object.freeze({ id: 'bass', minMidi: MIDI_MIN, maxMidi: 52, release: 0.52, pan: -0.28 }),
  Object.freeze({ id: 'mid', minMidi: 53, maxMidi: UNDAMPED_MIDI - 1, release: 0.34, pan: 0 }),
  Object.freeze({ id: 'treble', minMidi: UNDAMPED_MIDI, maxMidi: MIDI_MAX, release: 1.65, pan: 0.28 }),
]);

/**
 * Four acoustic velocity layers bridging Tier-0 instant core samples and
 * progressive multi-velocity Salamander Grand layers (`v3`, `v7`, `v11`, `v15`).
 * Each layer has its own low-pass felt-hammer brightness cutoff so crescendos
 * produce a genuine warm-felt -> harmonic-bloom timbral transition immediately,
 * even before optional multi-velocity audio slices finish hydrating.
 */
export const VELOCITY_LAYERS = Object.freeze([
  Object.freeze({ id: 'pp', minVel: 0, maxVel: 0.30, cutoffHz: 2800, salamanderLayer: 'v3' }),
  Object.freeze({ id: 'mp', minVel: 0.30, maxVel: 0.58, cutoffHz: 5600, salamanderLayer: 'v7' }),
  Object.freeze({ id: 'mf', minVel: 0.58, maxVel: 0.82, cutoffHz: 10200, salamanderLayer: 'v11' }),
  Object.freeze({ id: 'ff', minVel: 0.82, maxVel: 1.0, cutoffHz: 16000, salamanderLayer: 'v15' }),
]);

/** Piano voice presets exposed in the Sound control panel. */
export const DEFAULT_VOICE = 'grand';
export const VOICE_ORDER = Object.freeze(['grand', 'upright', 'studio']);
export const VOICE_PRESETS = Object.freeze({
  grand: Object.freeze({
    id: 'grand',
    panWidth: 1.0,
    toneOpenHz: TONE_FILTER.openHz,
    toneSoftHz: TONE_FILTER.softHz,
    eq: Object.freeze({ low: 1.5, mid: -1.5, high: 1.0 }),
    compressor: Object.freeze({ threshold: -18, ratio: 2.5 }),
  }),
  upright: Object.freeze({
    id: 'upright',
    panWidth: 0.55,
    toneOpenHz: 9400,
    toneSoftHz: 2600,
    eq: Object.freeze({ low: 2.4, mid: 0.6, high: -3.0 }),
    compressor: Object.freeze({ threshold: -20, ratio: 2.0 }),
  }),
  studio: Object.freeze({
    id: 'studio',
    panWidth: 0.85,
    toneOpenHz: 12600,
    toneSoftHz: 3100,
    eq: Object.freeze({ low: 1.0, mid: -0.5, high: -0.8 }),
    compressor: Object.freeze({ threshold: -22, ratio: 3.0 }),
  }),
});

/** Room acoustic presets exposed in the Sound control panel. */
export const DEFAULT_ROOM = 'hall';
export const ROOM_ORDER = Object.freeze(['dry', 'studio', 'hall', 'cathedral']);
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

export const DEFAULT_ACOUSTIC_DETAIL = true;
export const HUMANIZE_MODES = Object.freeze(['off', 'subtle', 'expressive']);
export const DEFAULT_HUMANIZE = 'off';

/**
 * Sympathetic string resonance bus parameters.
 * When the sustain pedal lifts the dampers, unplayed strings vibrate
 * sympathetically with the overtones of struck notes (~180 Hz – 2.8 kHz).
 */
export const RESONANCE_CONFIG = Object.freeze({
  centerHz: 780,
  Q: 0.7,
  dryGain: 0.015,
  sustainGain: 0.14,
  duration: 1.45,
  decay: 2.3,
  rampSeconds: 0.055,
  seed: 0x5245534f,
});

/**
 * Procedural mechanical micro-details (damper pedal felt thump/whoosh and
 * subtle key-release damper touch). Kept at very low gain (~-28 to -34 dBFS).
 */
export const ACOUSTIC_DETAIL_CONFIG = Object.freeze({
  defaultEnabled: DEFAULT_ACOUSTIC_DETAIL,
  masterGain: 0.045,
  pedalDownGain: 0.75,
  pedalUpGain: 0.55,
  keyReleaseGain: 0.35,
  pedalDownDuration: 0.16,
  pedalUpDuration: 0.14,
  keyReleaseDuration: 0.075,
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
});

function clamp(value, lo, hi) {
  if (!Number.isFinite(value)) return lo;
  return Math.min(hi, Math.max(lo, value));
}

/**
 * Map a normalized MIDI note velocity [0..1] through an acoustic piano dynamic
 * curve, applying optional melody voicing lift and una corda soft-pedal scaling.
 *
 * Guarantees exact endpoints:
 *   mapVelocity(1) === 1
 *   mapVelocity(1, { soft: true }) === 0.6
 *
 * @param {number} rawVelocity MIDI velocity in [0, 1]
 * @param {{ soft?: boolean, melody?: boolean }} [options]
 * @returns {number} mapped trigger velocity in [0, 1]
 */
export function mapVelocity(rawVelocity, { soft = false, melody = false } = {}) {
  const v = clamp(rawVelocity, 0, 1);
  let level = VELOCITY_CURVE.floor + (1 - VELOCITY_CURVE.floor) * (v ** VELOCITY_CURVE.exponent);
  if (melody && v > 0) level = Math.min(1, level + VELOCITY_CURVE.melodyLift);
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
 * Pianist-perspective stereo pan position in [-width, +width] for a MIDI note.
 * Bass keys sit slightly left, treble keys sit slightly right, middle keys center.
 */
export function panForMidi(midi, width = 0.32) {
  const w = clamp(width, 0, 1);
  const norm = (clamp(midi, MIDI_MIN, MIDI_MAX) - MIDI_MIN) / (MIDI_MAX - MIDI_MIN);
  return (norm * 2 - 1) * w;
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
  const humanize = typeof src.humanize === 'string' && HUMANIZE_MODES.includes(src.humanize)
    ? src.humanize
    : DEFAULT_HUMANIZE;
  return {
    voice: voicePresetFor(src.voice).id,
    room: roomPresetFor(src.room).id,
    matchBackdrop: Boolean(src.matchBackdrop),
    acousticDetail: src.acousticDetail === undefined ? DEFAULT_ACOUSTIC_DETAIL : Boolean(src.acousticDetail),
    humanize,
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

/**
 * Smoothly map continuous CC64 damper depth [0..1] to the sympathetic
 * resonance return gain. Keeps a tiny open-string body sheen at rest and
 * swells warmly as the dampers lift.
 */
export function resonanceGainForDamper(damperDepth = 0) {
  const d = clamp(damperDepth, 0, 1);
  const curved = d * d * (3 - 2 * d);
  return RESONANCE_CONFIG.dryGain + (RESONANCE_CONFIG.sustainGain - RESONANCE_CONFIG.dryGain) * curved;
}

/**
 * Synthesize a deterministic stereo sympathetic string-resonance impulse
 * response combining warm harmonic/modal ringing with subtle soundboard body
 * diffusion. Peak-normalized to 0.75 for clip-free parallel bus blending.
 */
export function generateResonanceIRSamples({
  sampleRate = 44100,
  duration = RESONANCE_CONFIG.duration,
  decay = RESONANCE_CONFIG.decay,
  seed = RESONANCE_CONFIG.seed,
} = {}) {
  const sr = clamp(Math.round(sampleRate), 8000, 192000);
  const dur = clamp(duration, 0.25, 4.0);
  const dec = clamp(decay, 0.5, 8.0);
  const length = Math.max(1, Math.round(sr * dur));

  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const rand = mulberry32(seed);

  // Subtle harmonic partials evoking open-string overtones (C3, G3, C4, E4, G4, B4, D5, A5).
  const modes = [130.81, 196.0, 261.63, 329.63, 392.0, 493.88, 587.33, 880.0];
  const phasesL = modes.map(() => rand() * Math.PI * 2);
  const phasesR = modes.map((_, idx) => phasesL[idx] + 0.6 + rand() * 0.9);
  const attackSamples = Math.max(1, Math.round(0.018 * sr));

  let lpL = 0;
  let lpR = 0;
  for (let i = 0; i < length; i++) {
    const t = i / sr;
    const progress = i / length;
    const attack = i < attackSamples ? i / attackSamples : 1;
    const env = attack * Math.exp(-dec * 2.2 * progress);

    let modL = 0;
    let modR = 0;
    for (let m = 0; m < modes.length; m++) {
      const w = (1 / (1 + m * 0.35)) * Math.exp(-progress * (1 + m * 0.3));
      const angle = 2 * Math.PI * modes[m] * t;
      modL += Math.sin(angle + phasesL[m]) * w;
      modR += Math.sin(angle + phasesR[m]) * w;
    }

    const whiteL = rand() * 2 - 1;
    const whiteR = rand() * 2 - 1;
    const cutoff = 2400 * (1 - 0.55 * progress);
    const alpha = Math.min(0.95, (2 * Math.PI * cutoff) / (sr + 2 * Math.PI * cutoff));
    lpL += alpha * (whiteL - lpL);
    lpR += alpha * (whiteR - lpR);

    left[i] = (modL * 0.28 + lpL * 0.45) * env;
    right[i] = (modR * 0.28 + lpR * 0.45) * env;
  }

  let peak = 0;
  for (let i = 0; i < length; i++) {
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  }
  if (peak > 1e-6) {
    const scale = 0.75 / peak;
    for (let i = 0; i < length; i++) {
      left[i] *= scale;
      right[i] *= scale;
    }
  }
  return { left, right, length, sampleRate: sr };
}

/**
 * Synthesize a tiny deterministic mono buffer for damper-pedal mechanical noise:
 * - down=true: soft low-frequency wood/felt thump as the damper rail lifts
 * - down=false: gentle damped felt settle as dampers return to the strings
 */
export function generatePedalNoiseSamples({
  sampleRate = 44100,
  down = true,
  seed = down ? 0x50454431 : 0x50454430,
} = {}) {
  const sr = clamp(Math.round(sampleRate), 8000, 192000);
  const dur = down ? ACOUSTIC_DETAIL_CONFIG.pedalDownDuration : ACOUSTIC_DETAIL_CONFIG.pedalUpDuration;
  const length = Math.max(1, Math.round(sr * dur));
  const samples = new Float32Array(length);
  const rand = mulberry32(seed);

  const attackSamples = Math.max(1, Math.round((down ? 0.008 : 0.012) * sr));
  const bodyHz = down ? 72 : 95;
  const cutoffHz = down ? 260 : 420;
  const alpha = Math.min(0.95, (2 * Math.PI * cutoffHz) / (sr + 2 * Math.PI * cutoffHz));
  let lp = 0;

  for (let i = 0; i < length; i++) {
    const t = i / sr;
    const progress = i / length;
    const attack = i < attackSamples ? i / attackSamples : 1;
    const env = attack * Math.exp(-(down ? 5.5 : 6.2) * progress);
    const white = rand() * 2 - 1;
    lp += alpha * (white - lp);
    const thump = Math.sin(2 * Math.PI * bodyHz * t) * Math.exp(-18 * t) * (down ? 0.55 : 0.25);
    samples[i] = (lp * 0.75 + thump) * env;
  }

  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  if (peak > 1e-6) {
    const scale = 0.7 / peak;
    for (let i = 0; i < length; i++) samples[i] *= scale;
  }
  return { samples, length, sampleRate: sr };
}

/**
 * Synthesize a tiny deterministic mono buffer for key-release felt damper touch.
 */
export function generateKeyReleaseSamples({
  sampleRate = 44100,
  seed = 0x4b455952,
} = {}) {
  const sr = clamp(Math.round(sampleRate), 8000, 192000);
  const length = Math.max(1, Math.round(sr * ACOUSTIC_DETAIL_CONFIG.keyReleaseDuration));
  const samples = new Float32Array(length);
  const rand = mulberry32(seed);

  const attackSamples = Math.max(1, Math.round(0.004 * sr));
  const alpha = Math.min(0.95, (2 * Math.PI * 520) / (sr + 2 * Math.PI * 520));
  let lp = 0;

  for (let i = 0; i < length; i++) {
    const progress = i / length;
    const attack = i < attackSamples ? i / attackSamples : 1;
    const env = attack * Math.exp(-7.5 * progress);
    const white = rand() * 2 - 1;
    lp += alpha * (white - lp);
    samples[i] = lp * env;
  }

  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  if (peak > 1e-6) {
    const scale = 0.65 / peak;
    for (let i = 0; i < length; i++) samples[i] *= scale;
  }
  return { samples, length, sampleRate: sr };
}
