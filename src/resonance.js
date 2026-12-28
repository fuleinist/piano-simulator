import {
  DEFAULT_VOICE,
  MAX_SYMPATHETIC_VOICES,
  damperResonanceGain,
  sympatheticCoupling,
} from './audiopolicy.js';

/**
 * Lightweight sympathetic & damper-down string resonance bus (#156).
 *
 * Feeds a fixed, pre-allocated pool of high-Q modal bandpass resonators from
 * `toneFilter` (pre-reverb) and routes the warmed harmonic bloom back into the
 * hall reverb / mastering bus. Steady-state note excitation performs zero
 * Web Audio node allocations and degrades cleanly to a no-op when no Web Audio
 * context is available (e.g. headless Node tests).
 */
export class SympatheticResonanceBus {
  constructor({ context = null, voice = DEFAULT_VOICE, maxVoices = MAX_SYMPATHETIC_VOICES } = {}) {
    this._ctx = context;
    this._voice = voice;
    this._maxVoices = Math.max(1, Math.min(MAX_SYMPATHETIC_VOICES, maxVoices | 0));
    this._damperDepth = 0;
    this._heldKeys = new Set();
    this._active = false;
    this._input = null;
    this._output = null;
    this._damperGain = null;
    this._slots = [];
    this._cursor = 0;

    if (this._ctx && typeof this._ctx.createGain === 'function' && typeof this._ctx.createBiquadFilter === 'function') {
      this._buildGraph(this._ctx);
    }
  }

  _buildGraph(ctx) {
    this._input = ctx.createGain();
    this._input.gain.value = 0.65;

    // Softly low-pass the resonance return so high-Q partials stay warm & woody.
    const warmth = ctx.createBiquadFilter();
    warmth.type = 'lowpass';
    warmth.frequency.value = 3400;
    warmth.Q.value = 0.7;

    this._damperGain = ctx.createGain();
    this._damperGain.gain.value = 0;

    this._output = ctx.createGain();
    this._output.gain.value = 1;

    warmth.connect(this._damperGain);
    this._damperGain.connect(this._output);
    this._warmth = warmth;

    for (let i = 0; i < this._maxVoices; i++) {
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = 440;
      filter.Q.value = 28;

      const env = ctx.createGain();
      env.gain.value = 0;

      this._input.connect(filter);
      filter.connect(env);
      env.connect(warmth);
      this._slots.push({ filter, env, midi: -1, until: 0 });
    }
    this._active = true;
  }

  get active() {
    return this._active;
  }

  get input() {
    return this._input;
  }

  get output() {
    return this._output;
  }

  setVoice(voiceId) {
    this._voice = voiceId || DEFAULT_VOICE;
    this._syncMasterGain();
  }

  setDamperDepth(depth, atTime) {
    const next = Math.max(0, Math.min(1, Number(depth) || 0));
    this._damperDepth = next;
    this._syncMasterGain(atTime);
  }

  noteOn(midi, velocity, atTime) {
    this._heldKeys.add(midi);
    if (!this._active || !this._ctx) return 0;

    const targets = sympatheticCoupling(midi, this._heldKeys, this._damperDepth, {
      voice: this._voice,
      velocity,
      maxVoices: Math.min(4, this._maxVoices),
    });
    if (targets.length === 0) return 0;

    const now = Number.isFinite(atTime) ? Math.max(this._ctx.currentTime, atTime) : this._ctx.currentTime;
    // Ensure bus output opens even when damper=0 for silently held sympathetic keys.
    if (this._damperGain && this._damperDepth <= 0.02) {
      const heldGain = damperResonanceGain(0.45, this._voice);
      this._damperGain.gain.setTargetAtTime(heldGain, now, 0.03);
    }

    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const slot = this._pickSlot(t.midi, now);
      slot.midi = t.midi;
      slot.until = now + t.decayS;
      slot.filter.frequency.setValueAtTime(t.freq, now);
      slot.env.gain.cancelScheduledValues(now);
      slot.env.gain.setTargetAtTime(t.gain, now, 0.025);
      slot.env.gain.setTargetAtTime(0.0001, now + 0.06, t.decayS * 0.35);
    }
    return targets.length;
  }

  noteOff(midi) {
    this._heldKeys.delete(midi);
    if (!this._active || !this._ctx) return;
    if (this._damperDepth <= 0.02 && this._heldKeys.size === 0) {
      this._syncMasterGain(this._ctx.currentTime);
    }
  }

  reset() {
    this._heldKeys.clear();
    this._damperDepth = 0;
    if (!this._active || !this._ctx) return;
    const now = this._ctx.currentTime;
    if (this._damperGain) {
      this._damperGain.gain.cancelScheduledValues(now);
      this._damperGain.gain.setValueAtTime(0, now);
    }
    for (let i = 0; i < this._slots.length; i++) {
      const s = this._slots[i];
      s.midi = -1;
      s.until = 0;
      s.env.gain.cancelScheduledValues(now);
      s.env.gain.setValueAtTime(0, now);
    }
  }

  dispose() {
    this.reset();
    if (!this._active) return;
    try {
      this._input?.disconnect();
      this._warmth?.disconnect();
      this._damperGain?.disconnect();
      this._output?.disconnect();
      for (let i = 0; i < this._slots.length; i++) {
        this._slots[i].filter.disconnect();
        this._slots[i].env.disconnect();
      }
    } catch {
      // Ignore already-disconnected nodes on teardown.
    }
    this._slots.length = 0;
    this._active = false;
  }

  _pickSlot(midi, now) {
    // Reuse an existing slot tuned to the same string, or an expired slot, else round-robin.
    for (let i = 0; i < this._slots.length; i++) {
      if (this._slots[i].midi === midi) return this._slots[i];
    }
    for (let i = 0; i < this._slots.length; i++) {
      if (this._slots[i].until <= now) return this._slots[i];
    }
    const slot = this._slots[this._cursor];
    this._cursor = (this._cursor + 1) % this._slots.length;
    return slot;
  }

  _syncMasterGain(atTime) {
    if (!this._active || !this._ctx || !this._damperGain) return;
    const now = Number.isFinite(atTime) ? Math.max(this._ctx.currentTime, atTime) : this._ctx.currentTime;
    const target = damperResonanceGain(this._damperDepth, this._voice);
    this._damperGain.gain.cancelScheduledValues(now);
    this._damperGain.gain.setTargetAtTime(target, now, 0.04);
  }
}
