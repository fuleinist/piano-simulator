import {
  atan, clamp, dot, exp, float, floor, fract, length, max, mix,
  positionWorld, pow, select, sin, smoothstep, step, vec2, vec3,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import {
  BOARD_W, X_MIN, createPlateMaterial, hash12, keyGlow, measureBuilder,
} from '../backdropcommon.js';
import { World, createPlateMesh } from './base.js';

/**
 * A night sky of stylised swirling vortices, keeping the Milky Way darkness
 * of the stars scene so falling note bars stay readable. Vortices expand with
 * uSustain (damper pedal) and pulse softly where uKeyTexture reports a strike.
 */
function buildSwirl(ctx, u) {
  const p = positionWorld.xz.mul(0.075);
  const t = u.uTime;
  const sustain = clamp(ctx.midi('uSustain'), 0.0, 1.0);

  const col = vec3(0.002, 0.004, 0.012).toVar();

  // Deep Milky Way dust band and nebula backdrop.
  const bd = dot(p, vec2(-0.55, 0.83));
  const band = exp(bd.mul(bd).negate().div(2.2));
  const dust = ctx.fbm(p.mul(1.1).add(vec2(t.mul(0.015), t.mul(-0.01))));
  const nebula = ctx.fbm(p.mul(0.45).add(vec2(4.2, 1.8)).sub(t.mul(0.01)));
  col.addAssign(
    mix(vec3(0.05, 0.09, 0.22), vec3(0.18, 0.13, 0.16), band)
      .mul(band)
      .mul(float(1.0).sub(dust.mul(0.65)))
      .mul(0.35),
  );
  col.addAssign(vec3(0.04, 0.03, 0.10).mul(nebula).mul(0.24));

  // Primary vortex lattice (bounded inside each cell so edges never clip).
  const c1 = floor(p);
  const f1 = fract(p).sub(0.5);
  const j1 = vec2(hash12(c1.add(1.3)), hash12(c1.add(7.9))).sub(0.5).mul(0.20);
  const d1 = f1.sub(j1);
  const r1 = length(d1);
  const maxR1 = sustain.mul(0.12).add(0.24).mul(hash12(c1.add(3.1)).mul(0.22).add(0.78));
  const dir1 = select(hash12(c1.add(5.7)).greaterThan(0.5), float(1.0), float(-1.0));
  const a1 = atan(d1.y, d1.x);
  const sp1 = sin(
    a1.mul(3.0)
      .add(dir1.mul(r1.mul(11.5).div(max(maxR1, 0.05)).sub(t.mul(0.9))))
      .add(hash12(c1.add(9.2)).mul(6.283)),
  );
  const mask1 = float(1.0).sub(smoothstep(0.02, maxR1, r1)).mul(smoothstep(0.01, 0.06, r1));
  const rib1 = smoothstep(-0.15, 0.78, sp1).mul(mask1).mul(dust.mul(0.45).add(0.55));

  // Secondary offset vortex lattice for overlapping eddies.
  const p2 = p.mul(0.58).add(vec2(0.37, 0.61));
  const c2 = floor(p2);
  const f2 = fract(p2).sub(0.5);
  const j2 = vec2(hash12(c2.add(11.1)), hash12(c2.add(4.3))).sub(0.5).mul(0.18);
  const d2 = f2.sub(j2);
  const r2 = length(d2);
  const maxR2 = sustain.mul(0.12).add(0.25).mul(hash12(c2.add(2.9)).mul(0.22).add(0.78));
  const dir2 = select(hash12(c2.add(8.4)).greaterThan(0.5), float(1.0), float(-1.0));
  const a2 = atan(d2.y, d2.x);
  const sp2 = sin(
    a2.mul(2.0)
      .add(dir2.mul(r2.mul(9.5).div(max(maxR2, 0.05)).sub(t.mul(0.65))))
      .add(hash12(c2.add(6.1)).mul(6.283)),
  );
  const mask2 = float(1.0).sub(smoothstep(0.02, maxR2, r2)).mul(smoothstep(0.01, 0.06, r2));
  const rib2 = smoothstep(-0.15, 0.78, sp2).mul(mask2).mul(nebula.mul(0.45).add(0.55));

  const swirlEnergy = clamp(rib1.add(rib2.mul(0.85)), 0.0, 1.0);
  const swirlCol = mix(vec3(0.07, 0.14, 0.34), vec3(0.16, 0.26, 0.50), swirlEnergy);
  col.addAssign(swirlCol.mul(swirlEnergy).mul(sustain.mul(0.24).add(0.38)));

  // Struck-key pulse from uKeyTexture, bounded near the keyboard band.
  const keyX = keyGlow(positionWorld.x);
  const inBoard = step(X_MIN, positionWorld.x).mul(step(positionWorld.x, X_MIN + BOARD_W));
  const keyV = clamp(ctx.sampleKey(vec2(keyX, 0.5)).r, 0.0, 1.0).mul(inBoard);
  const kz = positionWorld.z.div(16.0);
  const keyBand = exp(kz.mul(kz).negate());
  col.addAssign(
    mix(vec3(0.24, 0.46, 0.88), vec3(0.75, 0.62, 0.42), band.mul(0.35))
      .mul(keyV)
      .mul(keyBand)
      .mul(swirlEnergy.mul(0.22).add(0.14)),
  );

  // Pinpoint starfield in the dark spaces between swirl ribbons.
  const sp = positionWorld.xz.mul(0.32);
  const sc = floor(sp);
  const sf = fract(sp);
  const sh = hash12(sc.add(19.7));
  ctx.if(sh.greaterThan(0.86), () => {
    const sj = vec2(hash12(sc.add(23.1)), hash12(sc.add(29.3))).sub(0.5).mul(0.42);
    const sd = length(sf.sub(0.5).sub(sj));
    const sr = float(0.025).add(pow(hash12(sc.add(31.7)), 6.0).mul(0.06));
    const star = float(1.0).sub(smoothstep(0.0, sr, sd)).mul(float(1.0).sub(swirlEnergy.mul(0.65)));
    col.addAssign(vec3(0.72, 0.84, 1.0).mul(star).mul(hash12(sc.add(37.9)).mul(0.45).add(0.45)));
  });

  return ctx.finish(col);
}

export class SwirlWorld extends World {
  static id = 'swirl';
  static label = BACKDROPS.swirl.label;
  static budget = budgetFor('swirl');
  static midiUniforms = Object.freeze(['uSustain', 'uKeyTexture']);

  _build() {
    const material = createPlateMaterial(buildSwirl, this.uniforms);
    this._group.add(createPlateMesh(material, this.policy));
  }

  usage() {
    return measureBuilder(buildSwirl, this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }
}
