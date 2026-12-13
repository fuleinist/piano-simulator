// The state of the MIDI uniform bus, as pure arithmetic.
//
// The 88 keys hold their energy as floats, and the same strip is quantised
// into bytes for the data texture the backdrop shaders sample. Everything
// else the shaders read is a single number: how much of the keyboard is
// sounding, where on the keyboard that sound sits, and whether the damper
// pedal is down.
//
// No Three.js, no DOM, and no per-frame allocation: the typed arrays are made
// once, and every method writes into them.

const KEY_COUNT = 88;
const MIDI_MIN = 21;

// How fast a key's energy falls, per second: quickly with the damper up,
// slowly while it is held down.
const DECAY_RATE = 2.2;
const SUSTAIN_DECAY_RATE = 0.25;

// A strike adds this share of its velocity to the overall energy, which then
// falls on its own clock.
const ENERGY_GAIN = 0.5;
const ENERGY_DECAY_RATE = 1.4;

// The balance chases the intensity-weighted mean pitch while the keyboard
// sounds, and slides back to the middle of it once the keyboard falls silent.
// The rate is per second.
const BALANCE_RATE = 4;

// Below this much total key energy the keyboard counts as silent.
const SILENT = 1e-4;

// The pedal eases towards its target on this rate, per second.
const SUSTAIN_RAMP_RATE = 12;

export class MidiBusState {
  constructor() {
    this.keys = new Float32Array(KEY_COUNT);
    this.keyBytes = new Uint8Array(KEY_COUNT);
    this.energy = 0;
    this.pitchBalance = 0.5;
    this.sustain = 0;
    this.dirty = true;
    this._sustainTarget = 0;
  }

  /**
   * A key goes down. The louder of the old and the new velocity wins, so a
   * re-strike never sums into an over-bright key. Notes outside A0..C8 clamp
   * to the ends of the strip rather than being dropped.
   */
  onPress(midi, velocity = 0.8) {
    let idx = Math.round(midi) - MIDI_MIN;
    if (idx < 0) idx = 0;
    else if (idx > KEY_COUNT - 1) idx = KEY_COUNT - 1;
    if (velocity > this.keys[idx]) this.keys[idx] = velocity;
    this.energy = Math.min(1, this.energy + velocity * ENERGY_GAIN);
    this.dirty = true;
  }

  /** The damper pedal. Its target is 0 or 1, and the state eases towards it. */
  setSustain(down) {
    this._sustainTarget = down ? 1 : 0;
  }

  /**
   * One frame of the policy. A dt of zero or less changes nothing, so a
   * paused or late frame leaves the state exactly as it was. Each key falls
   * by one exponential, so ten small frames and one large frame agree.
   */
  update(dt) {
    if (!(dt > 0)) return;

    // The pedal eases towards its target, and the damper slows the decay.
    const ramp = Math.min(1, dt * SUSTAIN_RAMP_RATE);
    this.sustain += (this._sustainTarget - this.sustain) * ramp;
    if (Math.abs(this._sustainTarget - this.sustain) < 1e-4) this.sustain = this._sustainTarget;

    const rate = this._sustainTarget > 0.5 ? SUSTAIN_DECAY_RATE : DECAY_RATE;
    const decay = Math.exp(-rate * dt);
    let total = 0;
    let weighted = 0;
    let changed = false;
    for (let i = 0; i < KEY_COUNT; i++) {
      const v = this.keys[i] * decay;
      this.keys[i] = v;
      total += v;
      weighted += v * (i + MIDI_MIN);
      const byte = Math.round(Math.min(1, v) * 255);
      if (byte !== this.keyBytes[i]) {
        this.keyBytes[i] = byte;
        changed = true;
      }
    }

    // The energy falls on its own clock, with the keyboard.
    this.energy *= Math.exp(-ENERGY_DECAY_RATE * dt);

    // The balance chases the sounding mean pitch, and returns to the middle
    // of the keyboard once nothing is sounding.
    if (total > SILENT) {
      const target = (weighted / total - MIDI_MIN) / (KEY_COUNT - 1);
      this.pitchBalance += (target - this.pitchBalance) * Math.min(1, dt * BALANCE_RATE);
    } else {
      this.pitchBalance += (0.5 - this.pitchBalance) * Math.min(1, dt * BALANCE_RATE);
    }

    // Dirty only when a byte actually moved, so the texture uploads only when
    // its pixels changed.
    this.dirty = changed;
  }
}