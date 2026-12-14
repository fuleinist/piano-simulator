import {
  clamp, cos, dot, exp, float, floor, fract, fwidth, length, mat2, mix,
  negate, positionWorld, pow, sin, smoothstep, vec2, vec3,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import { createPlateMaterial, hash12, keyGlow, measureBuilder } from '../backdropcommon.js';
import { World, createPlateMesh } from './base.js';

/**
 * The Milky Way seen from above. A tilted band carries the galactic plane
 * with noise for the dust lanes, a warm core and cool edges. One star sits
 * in each cell of a grid, bounded inside its cell so halos never clip into
 * squares. The sky turns about the point under the piano.
 */
function buildStars(ctx, u) {
  // The slow turn of the sky.
  const a = u.uTime.mul(u.uSpin);
  const p = mat2(cos(a), negate(sin(a)), sin(a), cos(a)).mul(positionWorld.xz.mul(0.32));
  const cell = floor(p);
  const f = fract(p);
  const h = hash12(cell);

  const col = vec3(0.002, 0.004, 0.012).toVar();

  // The band and its dust.
  const dir = vec2(cos(float(0.6)), sin(float(0.6)));
  const b = dot(p, vec2(dir.y.negate(), dir.x));
  const band = exp(b.mul(b).negate().div(11.0));
  const dust = smoothstep(0.28, 0.64, ctx.fbm(p.mul(0.35).add(3.1)));
  const glow = mix(vec3(0.18, 0.30, 0.62), vec3(0.88, 0.66, 0.48), band);
  col.addAssign(glow.mul(band).mul(float(1.0).sub(dust.mul(0.86))).mul(0.32));
  col.addAssign(vec3(0.10, 0.06, 0.18).mul(ctx.fbm(p.mul(0.12).add(7.0))).mul(0.20));

  // The MIDI bus: a soft bloom lifts the nebula while the damper pedal is
  // down, and the energy and the key strip below steady the twinkle. Both
  // stay small, so the sky keeps its place behind the piano.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);
  const keyX = keyGlow(positionWorld.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  col.addAssign(glow.mul(band).mul(sustain).mul(0.10));

  // Stars are denser inside the band; jitter and halo stay inside the cell.
  const threshold = float(0.85).sub(band.mul(0.09));
  ctx.if(h.greaterThan(threshold), () => {
    const jitter = vec2(hash12(cell.add(7.1)), hash12(cell.add(3.7))).sub(0.5).mul(0.42);
    const h2 = hash12(cell.add(1.3));
    const r = float(0.03).add(pow(h2, 8.0).mul(0.085));
    const d = length(f.sub(0.5).sub(jitter));
    const fw = fwidth(d).add(1e-4);
    // Ascending smoothstep edges (1 - smoothstep(lo, hi, x)) match GLSL
    // smoothstep(hi, lo, x) identically while remaining well-defined in WGSL.
    const core = float(1.0).sub(smoothstep(r.sub(fw.mul(1.5)), r, d));
    const haloMask = float(1.0).sub(smoothstep(0.10, 0.28, d));
    const halo = exp(d.mul(d).negate().div(r.mul(r).mul(2.0))).mul(0.28).mul(haloMask);
    const bright = pow(h2, 3.0).mul(2.1).add(0.45).mul(band.mul(0.55).add(0.8));
    const twinkle = sin(u.uTime.mul(h2.mul(2.6).add(1.2)).add(h.mul(40.0))).mul(0.14).add(0.86);
    const tint = mix(vec3(0.68, 0.82, 1.0), vec3(1.0, 0.84, 0.62), hash12(cell.add(9.9)));
    const starLight = tint.mul(core.add(halo)).mul(bright).mul(twinkle);
    col.addAssign(starLight);
    // The bus adds a gentle boost where the keys sound.
    col.addAssign(starLight.mul(energy).mul(keyV).mul(0.12));
  });

  return ctx.finish(col);
}

export class StarsWorld extends World {
  static id = 'stars';
  static label = BACKDROPS.stars.label;
  static budget = budgetFor('stars');
  static midiUniforms = Object.freeze(['uEnergy', 'uSustain', 'uKeyTexture']);

  _build() {
    const material = createPlateMaterial(buildStars, this.uniforms);
    this._group.add(createPlateMesh(material, this.policy));
  }

  usage() {
    return measureBuilder(buildStars, this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }
}
