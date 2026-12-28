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
 *
 * The player schedules events up to LOOKAHEAD_S ahead on the audio clock, so
 * held-key and damper state are tracked as time-stamped events and resolved at
 * the event's own audio-clock time rather than at pump time.
 */
export class SympatheticResonanceBus {
  constructor({ context = null, voice = DEFAULT_VOICE, maxVoices = MAX_SYMPATHETIC_VOICES } = {}) {
    this._ctx = context;
    this._voice = voice;
    this._maxVoices = Math.max(1, Math.min(MAX_SYMPATHETIC_VOICES, maxVoices | 0));
    this._damperDepth = 0;
    this._damperEvents = [];
    this._keyEvents = [];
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
    // Narrowband resonator returns are quiet: with return gain 1 a full-damper
    // grand passage measured +0.14% RMS (-57 dB relative). Gain 32 lands the
    // additive bloom near +3.2% RMS (-30 dB relative) with peak 0.056 unchanged.
    this._output.gain.value = 32;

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
    const at = this._at(atTime);
    this._damperDepth = next;
    let i = this._damperEvents.length;
    while (i > 0 && this._damperEvents[i - 1].at > at) i -= 1;
    this._damperEvents.splice(i, 0, { at, depth: next });
    this._prune();
    if (this._active && this._ctx && this._damperGain) {
      const target = damperResonanceGain(next, this._voice);
      this._damperGain.gain.setTargetAtTime(target, at, 0.04);
    }
  }

  noteOn(midi, velocity, atTime) {
    const at = this._at(atTime);
    this._keyEvents.push({ midi, on: at, off: null });
    this._prune();
    if (!this._active || !this._ctx) return 0;

    const depth = this._damperAt(at);
    const held = this._heldAt(at);
    const targets = sympatheticCoupling(midi, held, depth, {
      voice: this._voice,
      velocity,
      maxVoices: Math.min(4, this._maxVoices),
    });
    if (targets.length === 0) return 0;

    // Ensure bus output opens even when damper=0 for silently held sympathetic keys.
    if (this._damperGain && depth <= 0.02) {
      const heldGain = damperResonanceGain(0.45, this._voice);
      this._damperGain.gain.setTargetAtTime(heldGain, at, 0.03);
    }

    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const slot = this._pickSlot(t.midi, at);
      slot.midi = t.midi;
      slot.until = at + t.decayS;
      slot.filter.frequency.setValueAtTime(t.freq, at);
      slot.env.gain.cancelScheduledValues(at);
      slot.env.gain.setTargetAtTime(t.gain, at, 0.025);
      slot.env.gain.setTargetAtTime(0.0001, at + 0.06, t.decayS * 0.35);
    }
    return targets.length;
  }

  noteOff(midi, atTime) {
    const at = this._at(atTime);
    for (let i = this._keyEvents.length - 1; i >= 0; i -= 1) {
      const e = this._keyEvents[i];
      if (e.midi === midi && e.off === null) { e.off = at; break; }
    }
    this._prune();
    if (!this._active || !this._ctx) return;
    if (this._damperAt(at) <= 0.02) {
      const held = this._heldAt(at);
      if (held.size === 0 && this._damperGain) {
        this._damperGain.gain.setTargetAtTime(0, at, 0.04);
      }
    }
  }

  reset() {
    this._damperEvents.length = 0;
    this._keyEvents.length = 0;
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

  _at(atTime) {
    const now = this._ctx && Number.isFinite(this._ctx.currentTime) ? this._ctx.currentTime : 0;
    return Number.isFinite(atTime) ? Math.max(now, atTime) : now;
  }

  _damperAt(t) {
    let depth = 0;
    for (let i = 0; i < this._damperEvents.length; i += 1) {
      const e = this._damperEvents[i];
      if (e.at <= t && (this._damperEvents[i + 1] === undefined || this._damperEvents[i + 1].at > t)) depth = e.depth;
    }
    return depth;
  }

  _heldAt(t) {
    const held = new Set();
    for (let i = 0; i < this._keyEvents.length; i += 1) {
      const e = this._keyEvents[i];
      if (e.on <= t && (e.off === null || e.off > t)) held.add(e.midi);
    }
    return held;
  }

  _prune() {
    const now = this._ctx && Number.isFinite(this._ctx.currentTime) ? this._ctx.currentTime : 0;
    const cutoff = now - 8;
    if (this._keyEvents.length > 64) {
      this._keyEvents = this._keyEvents.filter((e) => e.off === null || e.off >= cutoff);
    }
    if (this._damperEvents.length > 32) {
      let lastOld = -1;
      for (let i = 0; i < this._damperEvents.length; i += 1) {
        if (this._damperEvents[i].at <= cutoff) lastOld = i;
      }
      if (lastOld > 0) this._damperEvents = this._damperEvents.slice(lastOld);
    }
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
    const target = damperResonanceGain(this._damperAt(now), this._voice);
    this._damperGain.gain.cancelScheduledValues(now);
    this._damperGain.gain.setTargetAtTime(target, now, 0.04);
  }
}
