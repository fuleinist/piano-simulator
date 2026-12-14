import { mix, negate, positionView, screenCoordinate, smoothstep, vec4 } from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import { createPlateMaterial, hash12, measureBuilder } from '../backdropcommon.js';
import { World, createPlateMesh } from './base.js';

/** A flat dark ground, the look the stage had before any backdrop. */
function buildOff(_ctx, u) {
  // The ground colour is already a display colour, measured off the lit
  // floor, so it only takes the fog and the dither.
  const fogDepth = negate(positionView.z);
  const fog = smoothstep(u.uFogNear, u.uFogFar, fogDepth);
  const c = mix(u.uOffColor, u.uFogColor, fog);
  const dither = hash12(screenCoordinate.xy).sub(0.5).div(255.0);
  return vec4(c.add(dither), 1.0);
}

export class OffWorld extends World {
  static id = 'off';
  static label = BACKDROPS.off.label;
  static budget = budgetFor('off');
  static midiUniforms = Object.freeze([]);

  _build() {
    const material = createPlateMaterial(buildOff, this.uniforms);
    this._group.add(createPlateMesh(material, this.policy));
  }

  usage() {
    return measureBuilder(buildOff, this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }
}
