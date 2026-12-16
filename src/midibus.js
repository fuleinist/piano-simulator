import * as THREE from 'three';
import { MidiBusState } from './midibuspolicy.js';

// The bus that supplies neutral idle uniforms to the backdrop shaders.
//
// Background animations run purely on their own ambient clocks without
// reacting to key drops or the sustain pedal. This wrapper keeps the shared
// 88x1 zero-filled texture and neutral idle uniform contract (`uEnergy = 0`,
// `uPitchBalance = 0.5`, `uSustain = 0`) so every backdrop world compiles and
// renders cleanly with zero key-drop reaction and zero per-frame texture uploads.

const IDLE_ENERGY = 0;
const IDLE_PITCH_BALANCE = 0.5;
const IDLE_SUSTAIN = 0;

export class MidiBus {
  constructor() {
    this.state = new MidiBusState();
    this.state.dirty = false;
    // One byte per key, read straight from the zero-filled state buffer:
    // no copy, no per-frame allocation, and no key-drop uploads.
    this.keyTexture = new THREE.DataTexture(
      this.state.keyBytes, 88, 1, THREE.RedFormat, THREE.UnsignedByteType,
    );
    this.keyTexture.magFilter = THREE.LinearFilter;
    this.keyTexture.minFilter = THREE.LinearFilter;
    this.keyTexture.generateMipmaps = false;
    this.uniforms = {
      uEnergy: { value: IDLE_ENERGY },
      uPitchBalance: { value: IDLE_PITCH_BALANCE },
      uSustain: { value: IDLE_SUSTAIN },
      uKeyTexture: { value: this.keyTexture },
    };
  }

  /** Key drops do not drive background animations. */
  onPress() {}

  /** Damper pedal state does not drive background animations. */
  setSustain() {}

  /**
   * One frame: keep backdrop MIDI uniforms pinned to their neutral idle values
   * so background animations never react to key drops and never upload textures.
   */
  update() {
    this.uniforms.uEnergy.value = IDLE_ENERGY;
    this.uniforms.uPitchBalance.value = IDLE_PITCH_BALANCE;
    this.uniforms.uSustain.value = IDLE_SUSTAIN;
  }

  /** Copy neutral idle MIDI scalar state into a set of TSL uniform nodes. */
  bindUniforms(uniforms) {
    if (!uniforms) return;
    uniforms.uEnergy.value = IDLE_ENERGY;
    uniforms.uPitchBalance.value = IDLE_PITCH_BALANCE;
    uniforms.uSustain.value = IDLE_SUSTAIN;
  }

  dispose() {
    this.keyTexture.dispose();
  }
}
