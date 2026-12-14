import {
  cameraPosition, clamp, dot, float, max, mix, negate, normalize,
  positionView, positionWorld, pow, smoothstep, vec2, vec3,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import { createPlateMaterial, keyGlow, measureBuilder } from '../backdropcommon.js';
import { World, createPlateMesh } from './base.js';

/**
 * A golden-hour cloud deck seen from above, far below the piano. Two warped
 * noise fields make the cloud shapes. The light comes from a low sun: a sample
 * toward the sun tells a thin edge from a thick body, so the tops catch warm
 * light and the bodies keep a violet shade. The gaps show the ground far
 * below, hazed toward the sun.
 *
 * The deck drifts downwind at CLOUD_DRIFT scene units a second. Its warp
 * follows at a slightly different rate, so the shapes keep growing and
 * dissolving as they move, the way a real deck does, instead of scrolling as
 * one picture. The drift costs no extra noise samples: every field is sampled
 * at the moved position.
 */
function buildClouds(ctx, u) {
  const fogDepth = negate(positionView.z);
  // The cloud shapes are a few units across, so the overhead view holds a
  // dozen of them rather than one flat mass.
  const p = positionWorld.xz.mul(0.12);
  const t = u.uTime;
  const sun2 = normalize(u.uSunDir.xz);

  // The deck moves with the wind. The warp follows at a slightly different
  // rate, so the shapes evolve as they drift.
  const drift = u.uWind.mul(u.uDrift).mul(t);
  const pc = p.add(drift);
  const q = vec2(
    ctx.fbm(pc.add(drift.mul(0.08)).add(1.7)),
    ctx.fbm(pc.add(vec2(5.2, 1.3)).sub(drift.mul(0.06))),
  );
  const d = ctx.fbm(pc.add(q.mul(1.15))).toVar();
  // A fine layer breaks the smooth tops and shears faster downwind for parallax.
  d.addAssign(ctx.fbm(pc.mul(2.3).add(q).add(drift.mul(0.18))).sub(0.5).mul(0.16));
  const cover = smoothstep(0.38, 0.65, d);

  // How much cloud stands between a point and the sun. Fewer samples on a
  // phone, and on the lowest tier a single offset sample stands in. The
  // samples read the same moved field as the cover, so the light follows the
  // shapes as they drift.
  const toward = float(0.0).toVar();
  ctx.if(u.uMarch.greaterThan(0), () => {
    const acc = float(0.0).toVar();
    ctx.loop({ start: 1, end: 8, type: 'int', condition: '<=' }, ({ i }) => {
      ctx.if(i.greaterThan(u.uMarch), () => {
        ctx.break();
      });
      acc.addAssign(ctx.fbm(pc.add(sun2.mul(float(i)).mul(0.10)).add(q.mul(1.15))));
    });
    toward.assign(acc.div(float(u.uMarch)));
  }).Else(() => {
    toward.assign(ctx.fbm(pc.add(sun2.mul(0.28)).add(q.mul(1.15))));
  });

  // Combine sun occlusion with local crest height above its sunward neighbour.
  const lit = clamp(float(1.26).sub(toward.mul(1.9)).add(d.sub(toward).mul(1.4)), 0.0, 1.0);
  const crest = smoothstep(0.48, 0.80, d);

  const toPoint = normalize(positionWorld.xz.sub(cameraPosition.xz));
  const sunAlign = max(dot(toPoint, sun2).mul(0.5).add(0.5), 0.0);

  const sunLit = u.uSunColor.mul(crest.mul(0.68).add(1.42));
  const midTone = vec3(0.56, 0.33, 0.43);
  const shade = vec3(0.11, 0.09, 0.23);
  const cloud = mix(shade, midTone, smoothstep(0.0, 0.55, lit)).toVar();
  cloud.assign(mix(cloud, sunLit, smoothstep(0.35, 1.0, lit)));
  // Thin backlit edges glow bright toward the low sun.
  const edge = smoothstep(0.38, 0.48, d).mul(float(1.0).sub(smoothstep(0.48, 0.64, d)));
  const sunAlign2 = sunAlign.mul(sunAlign);
  cloud.addAssign(u.uSunColor.mul(edge).mul(sunAlign2.mul(0.85).add(0.35)));

  // The MIDI bus answers here, and only here: a warm rim on the sunlit
  // crests as the energy rises, weighted toward whichever end of the
  // keyboard sounds, and a soft underglow through the thin edges where
  // the key strip is lit. Both terms stay small, so the deck keeps its
  // place behind the piano.
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);
  const balance = clamp(ctx.midi('uPitchBalance'), 0.0, 1.0);
  const keyX = keyGlow(positionWorld.x);
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0);
  cloud.addAssign(u.uSunColor.mul(smoothstep(0.35, 1.0, lit)).mul(energy).mul(balance.mul(0.4).add(0.6)).mul(0.10));
  cloud.addAssign(vec3(1.0, 0.72, 0.45).mul(edge).mul(keyV).mul(energy).mul(0.12));

  const gap = mix(vec3(0.06, 0.06, 0.16), vec3(1.15, 0.50, 0.22), pow(sunAlign, 1.5).mul(0.88));
  const col = mix(gap, cloud, cover);
  // Distant valleys warm softly toward the setting sun.
  const out = mix(col, vec3(1.05, 0.56, 0.30), smoothstep(24.0, 140.0, fogDepth).mul(sunAlign2).mul(0.26));

  return ctx.finish(out);
}

export class CloudsWorld extends World {
  static id = 'clouds';
  static label = BACKDROPS.clouds.label;
  static budget = budgetFor('clouds');
  static midiUniforms = Object.freeze(['uEnergy', 'uPitchBalance', 'uKeyTexture']);

  _build() {
    const material = createPlateMaterial(buildClouds, this.uniforms);
    this._group.add(createPlateMesh(material, this.policy));
  }

  usage() {
    return measureBuilder(buildClouds, this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }
}
