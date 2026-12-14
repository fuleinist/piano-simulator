import {
  cameraPosition, clamp, dot, exp, float, max, mix, normalize,
  positionWorld, pow, smoothstep, vec2, vec3,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import { createPlateMaterial, measureBuilder } from '../backdropcommon.js';
import { World, createPlateMesh } from './base.js';

/**
 * An oil-paint flow-field seen from above. Painterly strokes follow a curl
 * noise field whose turbulence rises with uEnergy, while the palette shifts
 * from warm burnt sienna to cool Prussian indigo with uPitchBalance. Dark,
 * subdued mid-tones keep the keybed, hands and note bars clear.
 */
function buildImpasto(ctx, u) {
  const p = positionWorld.xz.mul(0.11);
  const t = u.uTime.mul(0.055);
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);

  // Curl of a slowly drifting potential field; energy boosts stroke curl gain.
  const pt = p.add(vec2(t, t.mul(0.62)));
  const eps = 0.08;
  const n0 = ctx.fbm(pt);
  const nx = ctx.fbm(pt.add(vec2(eps, 0.0)));
  const ny = ctx.fbm(pt.add(vec2(0.0, eps)));
  const curl = vec2(ny.sub(n0), nx.sub(n0).negate()).div(eps);

  const curlGain = energy.mul(0.85).add(0.45);
  const flowP = p.add(curl.mul(curlGain).mul(0.52));
  const dir = normalize(curl.add(vec2(1e-4, 0.0)));
  const perp = vec2(dir.y.negate(), dir.x);

  // Anisotropic brush-stroke coordinates aligned with the local curl flow.
  const strokeUv = vec2(dot(flowP, dir).mul(0.72).sub(t.mul(1.1)), dot(flowP, perp).mul(3.6));
  const stroke = ctx.fbm(strokeUv.add(curl.mul(0.22)));
  const bristle = ctx.fbm(strokeUv.mul(vec2(1.4, 3.1)).add(4.1));

  // Thick oil impasto relief lit by the gallery key light.
  const grad = vec2(nx.sub(n0), ny.sub(n0)).div(eps);
  const N = normalize(vec3(
    grad.x.mul(-0.24).sub(bristle.sub(0.5).mul(0.42)),
    1.0,
    grad.y.mul(-0.24),
  ));
  const V = normalize(cameraPosition.sub(positionWorld));
  const H = normalize(u.uSunDir.add(V));
  const spec = pow(max(dot(N, H), 0.0), 20.0).mul(energy.mul(0.10).add(0.14));

  // Colour temperature shifts from warm ochre (bass) to cool indigo (treble).
  const cool = smoothstep(0.15, 0.85, balance);
  const darkBase = mix(vec3(0.032, 0.024, 0.022), vec3(0.020, 0.025, 0.042), cool);
  const midPigment = mix(vec3(0.145, 0.072, 0.038), vec3(0.045, 0.082, 0.145), cool);
  const highlightPigment = mix(vec3(0.24, 0.135, 0.068), vec3(0.085, 0.155, 0.235), cool);

  const load = smoothstep(0.25, 0.75, stroke);
  const ridge = smoothstep(0.42, 0.84, bristle);
  const col = mix(darkBase, midPigment, load).toVar();
  col.assign(mix(col, highlightPigment, ridge.mul(0.65)));
  col.addAssign(u.uSunColor.mul(spec).mul(ridge.mul(0.55).add(0.45)));

  // Subdue the area directly under the keybed and bars for readability.
  // Squaring with x * x avoids WGSL pow(negative, 2.0) NaN on negative world coords.
  const kx = positionWorld.x.div(32.0);
  const kz = positionWorld.z.add(5.0).div(14.0);
  const keyZone = exp(kx.mul(kx).negate().sub(kz.mul(kz)));
  col.mulAssign(float(1.0).sub(keyZone.mul(0.18)));

  return ctx.finish(col);
}

export class ImpastoWorld extends World {
  static id = 'impasto';
  static label = BACKDROPS.impasto.label;
  static budget = budgetFor('impasto');
  static midiUniforms = Object.freeze(['uEnergy', 'uPitchBalance']);

  _build() {
    const material = createPlateMaterial(buildImpasto, this.uniforms);
    this._group.add(createPlateMesh(material, this.policy));
  }

  usage() {
    return measureBuilder(buildImpasto, this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }
}
