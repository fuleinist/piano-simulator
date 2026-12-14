import {
  cameraPosition, clamp, dot, float, fract, fwidth, max, mix, normalize,
  positionWorld, pow, sin, smoothstep, vec2, vec3,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import { createPlateMaterial, measureBuilder } from '../backdropcommon.js';
import { World, createPlateMesh } from './base.js';

/**
 * A sand sea in the late afternoon, seen from above. Long dunes run across
 * the wind with golden windward slopes, cool shaded slip faces, and gusts of
 * sand blowing off the backlit crests.
 */
function buildDunes(ctx, u) {
  const p = positionWorld.xz.mul(0.12);
  const t = u.uTime;
  // The wind that built the dunes and now carries the sand.
  const wind = normalize(u.uWind);
  const cross2 = vec2(wind.y.negate(), wind.x);
  const along = dot(p, wind);
  const across = dot(p, cross2);

  // The ridge lines wander, so no two dunes repeat. One dune every 1.7 units
  // of the shader's space, about 14 scene units.
  const wander = ctx.fbm(p.mul(0.55).add(3.3));
  const d = fract(along.div(1.7).add(wander.mul(0.9)));
  // The profile: a long windward rise to the crest at 0.72, then the slip face.
  const h = smoothstep(0.0, 0.72, d).mul(float(1.0).sub(smoothstep(0.72, 0.86, d)));
  const dOff = d.add(0.02);
  const h2 = smoothstep(0.0, 0.72, dOff).mul(float(1.0).sub(smoothstep(0.72, 0.86, dOff)));
  // The slope in scene units: a dune stands about 2.5 units above its trough.
  const slope = h2.sub(h).div(0.02).mul(2.5).div(1.7);
  const grad = wind.mul(slope).mul(0.12);
  const N = normalize(vec3(grad.x.negate(), 1.0, grad.y.negate()));

  // Ripples on the windward slopes: fine stripes across the wind, gone on the
  // slip face and where the footprint is wider than a ripple.
  const rp = across.mul(26.0).add(wander.mul(8.0));
  const ripple = sin(rp).mul(0.5).add(0.5)
    .mul(float(1.0).sub(smoothstep(1.2, 3.0, fwidth(rp))))
    .mul(float(1.0).sub(smoothstep(0.70, 0.76, d)));

  const ndl = max(dot(N, u.uSunDir), 0.0);
  const V = normalize(cameraPosition.sub(positionWorld));
  const H = normalize(u.uSunDir.add(V));
  const sheen = pow(max(dot(N, H), 0.0), 12.0).mul(0.14).mul(ndl);
  const sand = mix(vec3(0.92, 0.68, 0.39), vec3(1.06, 0.82, 0.52), smoothstep(0.35, 0.95, h));
  const shade = vec3(0.27, 0.24, 0.35);
  const col = mix(shade, sand, ndl.mul(0.76).add(0.24))
    .add(u.uSunColor.mul(sheen))
    .mul(float(1.0).sub(ripple.mul(0.11)))
    .toVar();

  // Sand blowing off the crests in slow gusts.
  const crest = smoothstep(0.50, 0.72, d).mul(float(1.0).sub(smoothstep(0.72, 0.82, d)));
  const gp = vec2(across.mul(9.0), along.mul(1.8).sub(t.mul(2.0)));
  const grain = ctx.vnoise(gp).mul(0.6).add(ctx.vnoise(gp.mul(2.1).add(5.0)).mul(0.4));
  const stream = ctx.vnoise(vec2(across.mul(2.4).add(1.5), along.mul(0.6).sub(t.mul(0.4))));
  const gust = sin(along.mul(0.32).sub(t.mul(0.55)).add(stream.mul(2.4))).mul(0.30).add(0.70);
  const blow = crest.mul(smoothstep(0.40, 0.78, grain.mul(0.6).add(stream.mul(0.4)))).mul(gust);
  col.addAssign(u.uSunColor.mul(crest).mul(0.14));
  col.assign(mix(col, vec3(1.05, 0.90, 0.68), blow.mul(0.58)));
  // A haze of dust drifts over the troughs.
  col.assign(mix(col, vec3(0.90, 0.76, 0.58), float(1.0).sub(h).mul(smoothstep(0.52, 0.94, stream)).mul(gust).mul(0.18)));

  // The MIDI bus: the crests catch a little more sun as the energy rises,
  // and the dust haze over the troughs lifts with the sustain pedal. Both
  // stay small, so the sand keeps its place behind the piano.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  col.addAssign(u.uSunColor.mul(crest).mul(energy).mul(0.12));
  col.addAssign(vec3(0.90, 0.76, 0.58).mul(float(1.0).sub(h)).mul(sustain).mul(0.10));

  return ctx.finish(col);
}

export class DunesWorld extends World {
  static id = 'dunes';
  static label = BACKDROPS.dunes.label;
  static budget = budgetFor('dunes');
  static midiUniforms = Object.freeze(['uEnergy', 'uSustain']);

  _build() {
    const material = createPlateMaterial(buildDunes, this.uniforms);
    this._group.add(createPlateMesh(material, this.policy));
  }

  usage() {
    return measureBuilder(buildDunes, this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }
}
