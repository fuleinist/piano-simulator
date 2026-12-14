import {
  cameraPosition, clamp, cos, dot, float, max, mix, negate, normalize,
  positionView, positionWorld, pow, reflect, sin, smoothstep, vec2, vec3,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import { ROT, createPlateMaterial, keyGlow, measureBuilder } from '../backdropcommon.js';
import { World, createPlateMesh } from './base.js';

/**
 * Blue-hour waves rolling onto a dark shore, seen from above. Two crossing
 * swells meet near the keys, reflecting the twilight sky at grazing angles and
 * catching a silver-rose glitter path toward the dusk horizon.
 */
function buildOcean(ctx, u) {
  const fogDepth = negate(positionView.z);
  const xz = positionWorld.xz;
  const t = u.uTime;

  // The water line kisses the bottom edge of the overhead view.
  const shoreZ = float(16.8).add(ctx.vnoise(vec2(xz.x.mul(0.06), 3.7)).mul(2.8)).add(sin(t.mul(0.45)).mul(0.55));
  const depth = shoreZ.sub(xz.y);

  // Two crossing swells carried by a slow coastal current.
  const wob = ctx.fbm(vec2(xz.x.mul(0.09), xz.y.mul(0.045).add(t.mul(0.035)))).mul(4.2);
  const d1 = vec2(0.16, 0.987);
  const d2 = vec2(-0.36, 0.933);
  const p1 = dot(xz, d1).mul(1.45).sub(t.mul(0.95)).add(wob);
  const p2 = dot(xz, d2).mul(0.92).sub(t.mul(0.62)).sub(wob.mul(0.45));
  const wave = sin(p1).mul(0.5).add(0.5).mul(0.64).add(sin(p2).mul(0.5).add(0.5).mul(0.36));
  // Multi-octave rotated chop removes grid alignment under the overhead view.
  const chop = ctx.fbm(ROT.mul(vec2(xz.x.mul(0.85).sub(t.mul(0.22)), xz.y.mul(0.95).sub(t.mul(0.48)))));

  // Analytical wave normal, softened past the overhead view distance.
  const slopeFade = float(1.0).sub(smoothstep(65.0, 220.0, fogDepth));
  const slope = d1.mul(cos(p1).mul(0.34)).add(d2.mul(cos(p2).mul(0.20))).mul(slopeFade);
  const N = normalize(vec3(
    slope.x.negate().add(chop.sub(0.5).mul(0.22).mul(slopeFade)),
    1.0,
    slope.y.negate().add(chop.sub(0.5).mul(0.16).mul(slopeFade)),
  ));
  const V = normalize(positionWorld.sub(cameraPosition));

  // Fresnel sky reflection matched to the blue-hour horizon haze.
  const fresnel = float(0.04).add(pow(clamp(float(1.0).sub(max(dot(N, V.negate()), 0.0)), 0.0, 1.0), 4.2).mul(0.96));
  const R = reflect(V, N);
  const horizonGlow = pow(float(1.0).sub(clamp(R.y, 0.0, 1.0)), 2.8);
  const duskAlign = max(dot(normalize(R.xz.add(1e-5)), normalize(u.uSunDir.xz)), 0.0);
  const skyRefl = mix(vec3(0.04, 0.10, 0.25), vec3(0.16, 0.26, 0.44), horizonGlow)
    .add(vec3(0.36, 0.20, 0.22).mul(horizonGlow).mul(duskAlign.mul(duskAlign)));

  const deep = vec3(0.012, 0.045, 0.12);
  const shallow = vec3(0.03, 0.20, 0.30);
  const waterBody = mix(shallow, deep, smoothstep(0.0, 12.0, depth))
    .mul(wave.mul(0.34).add(0.80))
    .add(vec3(0.025, 0.07, 0.10).mul(chop).mul(slopeFade));
  const water = mix(waterBody, skyRefl, fresnel.mul(0.86));

  // Foam: lacy crests break in shallow water and along the swash.
  const band = smoothstep(0.0, 3.2, depth).mul(float(1.0).sub(smoothstep(5.0, 11.0, depth)));
  const lace = pow(smoothstep(0.42, 0.76, chop), 1.5);
  const foamCrest = smoothstep(0.72, 0.95, wave).mul(band).mul(lace);
  const foamSwash = float(1.0).sub(smoothstep(0.0, 1.4, depth)).mul(smoothstep(0.45, 0.72, chop));
  const foam = max(foamCrest, foamSwash).mul(slopeFade.mul(0.55).add(0.45));

  // Dual-lobe twilight glitter path along the waves toward the horizon glow.
  const reflSun = reflect(u.uSunDir.negate(), N);
  const reflDot = max(dot(reflSun, V.negate()), 0.0);
  const glint = pow(reflDot, 140.0);
  const sheen = pow(reflDot, 18.0);
  const glintCol = mix(u.uSunColor, vec3(1.0, 0.78, 0.68), 0.35);

  const sand = vec3(0.20, 0.20, 0.24).mul(chop.mul(0.24).add(0.88));
  const wetSand = mix(vec3(0.08, 0.10, 0.15), skyRefl, fresnel.mul(0.45));
  const col = mix(wetSand, sand, smoothstep(-1.6, 0.0, depth.add(0.6))).toVar();
  col.assign(mix(col, water, smoothstep(0.0, 0.6, depth)));
  col.assign(mix(col, vec3(0.72, 0.80, 0.90), foam.mul(smoothstep(0.0, 0.3, depth))));
  col.addAssign(glintCol.mul(glint.mul(1.15).add(sheen.mul(0.22))).mul(smoothstep(0.4, 2.2, depth)));

  // The MIDI bus: the twilight glitter brightens with the energy, and a
  // streak of it lies under the sounding keys. The strip is sampled once
  // at the world x the streak answers to, so the cost is one texture read.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const keyX = keyGlow(xz.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  col.addAssign(glintCol.mul(glint).mul(energy).mul(0.12));
  col.addAssign(glintCol.mul(sheen).mul(keyV).mul(energy).mul(0.10));

  return ctx.finish(col);
}

export class OceanWorld extends World {
  static id = 'ocean';
  static label = BACKDROPS.ocean.label;
  static budget = budgetFor('ocean');
  static midiUniforms = Object.freeze(['uEnergy', 'uKeyTexture']);

  _build() {
    const material = createPlateMaterial(buildOcean, this.uniforms);
    this._group.add(createPlateMesh(material, this.policy));
  }

  usage() {
    return measureBuilder(buildOcean, this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }
}
