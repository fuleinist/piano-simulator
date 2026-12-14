import * as THREE from 'three';
import { MidiBusState } from './midibuspolicy.js';

// The bus that feeds the backdrop shaders.
//
// The policy in src/midibuspolicy.js holds the state; this wrapper owns the
// one texture the shaders sample: 88 bytes, one per key, laid out along the
// keyboard. Every frame the policy runs, the floats are copied into the
// uniforms, and the texture is re-uploaded only when a byte actually changed.

export class MidiBus {
  constructor() {
    this.state = new MidiBusState();
    // One byte per key, read straight from the state buffer: no copy, no
    // per-frame allocation.
    this.keyTexture = new THREE.DataTexture(
      this.state.keyBytes, 88, 1, THREE.RedFormat, THREE.UnsignedByteType,
    );
    this.keyTexture.magFilter = THREE.LinearFilter;
    this.keyTexture.minFilter = THREE.LinearFilter;
    this.keyTexture.generateMipmaps = false;
    this.uniforms = {
      uEnergy: { value: this.state.energy },
      uPitchBalance: { value: this.state.pitchBalance },
      uSustain: { value: this.state.sustain },
      uKeyTexture: { value: this.keyTexture },
    };
  }

  /** A key goes down: the bus carries it to the policy and the shaders. */
  onPress(midi, velocity) {
    this.state.onPress(midi, velocity);
  }

  /** The damper pedal, from the pedal state. */
  setSustain(down) {
    this.state.setSustain(down);
  }

  /**
   * One frame: run the policy, copy the floats into the uniforms, and mark
   * the texture for upload only when the policy says a byte changed.
   */
  update(dt) {
    this.state.update(dt);
    this.uniforms.uEnergy.value = this.state.energy;
    this.uniforms.uPitchBalance.value = this.state.pitchBalance;
    this.uniforms.uSustain.value = this.state.sustain;
    if (this.state.dirty) this.keyTexture.needsUpdate = true;
  }

  /** Copy the current MIDI scalar state into a set of TSL uniform nodes. */
  bindUniforms(uniforms) {
    if (!uniforms) return;
    uniforms.uEnergy.value = this.state.energy;
    uniforms.uPitchBalance.value = this.state.pitchBalance;
    uniforms.uSustain.value = this.state.sustain;
  }

  dispose() {
    this.keyTexture.dispose();
  }
}