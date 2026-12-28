// Zero-asset procedural mechanical piano action noise bus (key-off damper thump,
// pedal felt-bar movement, and high-velocity hammer felt onset).
// Pre-allocates one short deterministic noise buffer at startup and degrades to
// a safe no-op in headless or non-WebAudio environments.
import {
  DEFAULT_VOICE,
  MECHANICAL_NOISE_CONFIG,
  hammerOnsetSpec,
  keyReleaseThumpSpec,
  pedalNoiseSpec,
} from './audiopolicy.js';

function fillDeterministicNoise(channel) {
  let state = 0x4d454348; // 'MECH'
  for (let i = 0; i < channel.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const white = (state / 4294967296) * 2 - 1;
    // Gentle pinking taper keeps transient warmth without harsh hiss.
    channel[i] = white * 0.85;
  }
}

export class MechanicalNoiseBus {
  constructor({ context = null, voice = DEFAULT_VOICE } = {}) {
    this._ctx = context;
    this._voice = voice;
    this._activeVoices = new Set();
    this.active = false;
    this.output = null;
    this._buffer = null;

    if (
      context &&
      typeof context.createBuffer === 'function' &&
      typeof context.createBufferSource === 'function' &&
      typeof context.createBiquadFilter === 'function' &&
      typeof context.createGain === 'function'
    ) {
      const sr = context.sampleRate || 44100;
      const len = Math.max(64, Math.round(sr * MECHANICAL_NOISE_CONFIG.bufferDurationS));
      const buf = context.createBuffer(1, len, sr);
      if (buf && typeof buf.getChannelData === 'function') {
        fillDeterministicNoise(buf.getChannelData(0));
      }
      this._buffer = buf;
      this.output = context.createGain();
      if (this.output.gain) this.output.gain.value = 1.0;
      this.active = true;
    }
  }

  setVoice(voice) {
    this._voice = voice || DEFAULT_VOICE;
  }

  _fire(spec, at) {
    if (!this.active || !spec || !this._buffer || !this._ctx || !this.output) return false;
    if (this._activeVoices.size >= MECHANICAL_NOISE_CONFIG.maxActiveVoices) return false;

    const now = typeof this._ctx.currentTime === 'number' ? this._ctx.currentTime : 0;
    const startAt = Number.isFinite(at) ? Math.max(now, at) : now;
    const endAt = startAt + spec.durationS;

    try {
      const src = this._ctx.createBufferSource();
      src.buffer = this._buffer;

      const filter = this._ctx.createBiquadFilter();
      filter.type = 'bandpass';
      if (filter.frequency?.setValueAtTime) filter.frequency.setValueAtTime(spec.cutoffHz, startAt);
      if (filter.Q?.setValueAtTime) filter.Q.setValueAtTime(spec.q, startAt);

      const env = this._ctx.createGain();
      if (env.gain?.setValueAtTime) {
        env.gain.setValueAtTime(0.0001, startAt);
        env.gain.linearRampToValueAtTime(spec.gain, startAt + Math.min(0.004, spec.durationS * 0.25));
        env.gain.exponentialRampToValueAtTime(0.0001, endAt);
      }

      src.connect(filter);
      filter.connect(env);
      env.connect(this.output);

      const handle = { src, filter, env };
      this._activeVoices.add(handle);
      src.onended = () => {
        this._activeVoices.delete(handle);
        try { src.disconnect(); } catch {}
        try { filter.disconnect(); } catch {}
        try { env.disconnect(); } catch {}
      };
      src.start(startAt);
      src.stop(endAt + 0.01);
      return true;
    } catch {
      return false;
    }
  }

  triggerKeyOff(midi, heldSeconds = 0.25, at = null) {
    return this._fire(keyReleaseThumpSpec(midi, heldSeconds, { voice: this._voice }), at);
  }

  triggerPedal(name, down, at = null) {
    return this._fire(pedalNoiseSpec(name, down, { voice: this._voice }), at);
  }

  triggerHammerOnset(velocity, at = null) {
    return this._fire(hammerOnsetSpec(velocity, { voice: this._voice }), at);
  }

  reset() {
    for (const handle of this._activeVoices) {
      try { handle.src.stop(); } catch {}
      try { handle.src.disconnect(); } catch {}
      try { handle.filter.disconnect(); } catch {}
      try { handle.env.disconnect(); } catch {}
    }
    this._activeVoices.clear();
  }

  dispose() {
    this.reset();
    if (this.output) {
      try { this.output.disconnect(); } catch {}
    }
    this.output = null;
    this._buffer = null;
    this.active = false;
  }
}
