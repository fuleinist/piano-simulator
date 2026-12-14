import {
  abs, cameraPosition, clamp, dot, exp, float, length, max, min, mix,
  normalize, positionWorld, pow, smoothstep, step, vec2, vec3,
} from 'three/tsl';
import { BACKDROPS, budgetFor } from '../backdroppolicy.js';
import {
  BOARD_W, X_MIN, createPlateMaterial, keyGlow, measureBuilder,
} from '../backdropcommon.js';
import { World, createPlateMesh } from './base.js';

/**
 * A dark concert void with subtle volumetric light pillars standing over the
 * active keys from uKeyTexture and faint stage-floor reflections. Near-black
 * floor rising into a mid-grey horizon haze.
 */
function buildStage(ctx, u) {
  const xz = positionWorld.xz;
  const energy = clamp(ctx.midi('uEnergy'), 0.0, 1.0);

  // Near-black brushed concert stage floor.
  const grain = ctx.fbm(vec2(xz.x.mul(0.35), xz.y.mul(0.08)));
  const air = ctx.fbm(vec2(xz.x.mul(0.14), xz.y.mul(0.14).sub(u.uTime.mul(0.05))));
  const col = vec3(0.007, 0.008, 0.012).mul(grain.mul(0.5).add(0.75)).toVar();
  // Subtle stage haze breath when the piano sounds.
  col.addAssign(vec3(0.010, 0.012, 0.018).mul(energy).mul(air));

  // Faint stage-floor reflection streaks aligned to each active key.
  const V = normalize(positionWorld.sub(cameraPosition));
  const fresnel = pow(clamp(float(1.0).sub(max(dot(vec3(0.0, 1.0, 0.0), V.negate()), 0.0)), 0.0, 1.0), 1.8);
  const kx = keyGlow(xz.x);
  const inBoard = step(X_MIN, xz.x).mul(step(xz.x, X_MIN + BOARD_W));
  const keyHere = clamp(ctx.sampleKey(vec2(kx, 0.5)).r, 0.0, 1.0).mul(inBoard);
  const beamCol = mix(vec3(0.95, 0.80, 0.62), vec3(0.66, 0.82, 1.0), kx);
  const reflFade = exp(abs(xz.y.add(2.0)).mul(-0.085));
  col.addAssign(beamCol.mul(keyHere).mul(reflFade).mul(grain.mul(0.55).add(0.45)).mul(fresnel.mul(0.075).add(0.045)));

  // Volumetric light pillars standing over active keys behind the keybed.
  const C = cameraPosition;
  const D = positionWorld.sub(C);
  const s0 = float(0.0).toVar();
  const s1 = float(1.0).toVar();
  ctx.if(abs(D.z).greaterThan(1e-4), () => {
    const za = float(-5.0).sub(C.z).div(D.z);
    const zb = float(0.5).sub(C.z).div(D.z);
    s0.assign(max(s0, min(za, zb)));
    s1.assign(min(s1, max(za, zb)));
  }).ElseIf(C.z.lessThan(-5.0).or(C.z.greaterThan(0.5)), () => {
    s0.assign(1.0);
    s1.assign(0.0);
  });
  ctx.if(D.y.lessThan(-1e-4), () => {
    s0.assign(max(s0, float(20.0).sub(C.y).div(D.y)));
  }).ElseIf(C.y.greaterThan(20.0), () => {
    s0.assign(1.0);
    s1.assign(0.0);
  });

  const pillar = vec3(0.0).toVar();
  ctx.if(s1.greaterThan(s0), () => {
    const ds = s1.sub(s0).div(6.0);
    const stepLen = length(D).mul(ds);
    ctx.loop(6, ({ i }) => {
      const s = s0.add(float(i).add(0.5).mul(ds));
      const P = C.add(D.mul(s));
      const px = keyGlow(P.x);
      const pIn = step(X_MIN, P.x).mul(step(P.x, X_MIN + BOARD_W));
      const pv = clamp(ctx.sampleKey(vec2(px, 0.5)).r, 0.0, 1.0).mul(pIn);
      const pz = P.z.add(2.0).mul(0.55);
      const zMask = exp(pz.mul(pz).negate());
      const yFade = smoothstep(-8.5, -3.0, P.y).mul(float(1.0).sub(smoothstep(4.0, 20.0, P.y)));
      const pCol = mix(vec3(0.95, 0.80, 0.62), vec3(0.66, 0.82, 1.0), px);
      pillar.addAssign(pCol.mul(pv).mul(zMask).mul(yFade).mul(stepLen));
    });
    col.addAssign(pillar.mul(air.mul(0.56).add(0.72)).mul(0.032));
  });

  return ctx.finish(col);
}

export class StageWorld extends World {
  static id = 'stage';
  static label = BACKDROPS.stage.label;
  static budget = budgetFor('stage');
  static midiUniforms = Object.freeze(['uEnergy', 'uKeyTexture']);

  _build() {
    const material = createPlateMaterial(buildStage, this.uniforms);
    this._group.add(createPlateMesh(material, this.policy));
  }

  usage() {
    return measureBuilder(buildStage, this.uniforms);
  }

  cost() {
    return this.usage().cost;
  }
}
