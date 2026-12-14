// Key FX tests: the particle lists of a strike and the draw pools. Run: node --test tests/fx.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  MeshBasicNodeMaterial,
  SpriteNodeMaterial,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu';
import {
  FX_ORDER, FX_NAMES, FX_COLOURS, FX_PARAMS, MAX_POINTS, MAX_GLOWS, LIGHT_COUNT, LIGHT_HEIGHT,
  nextFx, normaliseHex, strikePoint, fxPoint, lightPeak, emitBurst, burstFor, FxSettings,
} from '../src/fxpolicy.js';
import { KeyFx } from '../src/fx.js';
import { keyX, keyTopY, keyStrikeZ, keyFxZ } from '../src/layout.js';

const EFFECTS = FX_ORDER.filter((id) => id !== 'off');

test('the effect cycle runs off, fire, smoke, sparkle and back to off', () => {
  assert.deepEqual(FX_ORDER, ['off', 'fire', 'smoke', 'sparkle']);
  let id = 'off';
  const walk = [];
  for (let i = 0; i < 4; i++) { id = nextFx(id); walk.push(id); }
  assert.deepEqual(walk, ['fire', 'smoke', 'sparkle', 'off']);
  // Every effect has a button name, a main colour, and a particle table.
  for (const id of FX_ORDER) {
    assert.match(FX_NAMES[id], /\S/);
    if (id === 'off') continue;
    assert.match(FX_COLOURS[id], /^#[0-9a-f]{6}$/);
    assert.ok(FX_PARAMS[id], `${id} has no parameters`);
    assert.match(FX_PARAMS[id].texture, /\.png$/, `${id} needs a sprite texture`);
  }
});

test('a colour is normalised to #rrggbb or rejected', () => {
  assert.equal(normaliseHex('#ABC123'), '#abc123');
  assert.equal(normaliseHex(' ff7a1a '), '#ff7a1a');
  for (const bad of ['red', '#12345', '#1234567', '', null, undefined, '#gggggg']) {
    assert.equal(normaliseHex(bad), null, `${bad} must not be a colour`);
  }
});

test('the settings keep one colour per effect', () => {
  const s = new FxSettings();
  assert.equal(s.effect, 'off', 'the page opens with no effect');
  assert.equal(s.colour, FX_COLOURS.fire, 'the picker shows the default colour while off');
  assert.equal(s.setColour('#123456'), false, 'the colour of off cannot change');
  assert.equal(s.setEffect('smoke'), 'smoke');
  assert.equal(s.colour, FX_COLOURS.smoke, 'an effect opens on its own default colour');
  assert.equal(s.setColour('#00ff00'), true);
  assert.equal(s.setColour('nope'), false, 'a bad colour changes nothing');
  assert.equal(s.colour, '#00ff00');
  s.setEffect('fire');
  assert.equal(s.colour, FX_COLOURS.fire, 'another effect keeps its own colour');
  s.setEffect('smoke');
  assert.equal(s.colour, '#00ff00', 'a return brings the chosen colour back');
  assert.equal(s.setEffect('ripple'), 'off', 'an unknown effect selects off');
  assert.equal(s.cycle(), 'fire');
});

test('a strike starts where the finger meets the key', () => {
  for (const midi of [21, 36, 60, 61, 108]) {
    const at = strikePoint(midi);
    assert.equal(at.x, keyX(midi));
    assert.equal(at.y, keyTopY(midi));
    assert.equal(at.z, keyStrikeZ(midi));
  }
});

test('the effect pools at the top of the keyboard, behind the finger', () => {
  for (const midi of [21, 60, 61, 108]) {
    const at = fxPoint(midi);
    assert.equal(at.x, keyX(midi));
    assert.equal(at.y, keyTopY(midi));
    assert.equal(at.z, keyFxZ());
    assert.ok(at.z < keyStrikeZ(midi), 'the effect sits behind the strike point');
  }
  // Every layer of the burst starts at the top edge, not at the finger.
  for (const effect of EFFECTS) {
    const { points, glows } = burstFor(effect, 60, 0.9, 3);
    for (const p of [...points, ...glows]) {
      assert.ok(Math.abs(p.z - keyFxZ()) <= 0.2, `${effect} starts away from the top edge`);
    }
  }
});

test('every effect breaks into a bounded set of finite particles', () => {
  for (const effect of EFFECTS) {
    const { points, glows } = burstFor(effect, 60, 0.9, 3);
    assert.ok(points.length >= FX_PARAMS[effect].points[0] * 0.7, `${effect} draws no points`);
    assert.ok(points.length <= FX_PARAMS[effect].points[1], `${effect} draws too many points`);
    assert.ok(points.length <= MAX_POINTS && glows.length <= MAX_GLOWS);
    assert.equal(glows.length, 1, `${effect} draws no glow on the key top`);
    for (const p of [...points, ...glows]) {
      for (const k of ['x', 'y', 'z', 'life']) assert.ok(Number.isFinite(p[k]), `${effect} ${k} is not finite`);
      assert.ok(p.life > 0, `${effect} life must be positive`);
      assert.ok(p.delay >= 0);
    }
    for (const s of points) {
      assert.ok(s.vy > 0, `${effect} points must rise from the key`);
      assert.ok(s.size > 0 && s.grow > 0);
      assert.ok(s.tone0 >= 0 && s.tone0 <= 1 && s.tone1 >= 0 && s.tone1 <= 1);
      assert.ok(s.alpha > 0 && s.alpha <= 1 && s.alphaRise > 0 && s.alphaRise < 1);
      assert.ok(Math.abs(s.x - keyX(60)) <= 0.2, `${effect} point starts off its key`);
    }
  }
  assert.equal(burstFor('off', 60).points.length, 0);
  assert.equal(burstFor('off', 60).glows.length, 0);
});

test('fire cools to the main colour, smoke lingers, sparkle pulses', () => {
  const fire = burstFor('fire', 60, 1, 1);
  // Fire cools towards the main colour, and never starts at pure white,
  // because a white particle does not show on a white key.
  for (const s of fire.points) {
    assert.ok(s.tone0 > s.tone1, 'fire must cool');
    assert.ok(s.tone0 < 1, 'fire must not start white');
    assert.equal(s.tone1, 0, 'fire ends on the main colour');
  }

  const smoke = burstFor('smoke', 60, 1, 1);
  for (const s of smoke.points) {
    assert.ok(s.life > FX_PARAMS.fire.life[1], 'smoke outlives a spark');
    assert.ok(s.grow > 1.5, 'smoke spreads wide as it rises');
    assert.ok(s.alpha < FX_PARAMS.fire.alpha, 'smoke is a faint haze, not a flame');
  }

  const sparkle = burstFor('sparkle', 60, 1, 1);
  for (const s of sparkle.points) {
    assert.ok(s.blinkFreq > 0, 'a sparkle pulses');
    assert.ok(s.wanderAmp > 0, 'a sparkle wanders');
    assert.ok(s.life > FX_PARAMS.fire.life[1], 'a sparkle outlives a spark');
  }
});

test('the same seed replays a strike, a soft strike draws less', () => {
  const a = burstFor('fire', 60, 0.8, 5);
  const b = burstFor('fire', 60, 0.8, 5);
  assert.deepEqual(a, b);
  const c = burstFor('fire', 60, 0.8, 6);
  assert.notDeepEqual(a, c, 'another seed gives another strike');
  const soft = burstFor('fire', 60, 0, 5);
  const hard = burstFor('fire', 60, 1, 5);
  assert.ok(soft.points.length < hard.points.length, 'a soft strike draws fewer points');
  const softRise = Math.max(...soft.points.map((s) => s.vy));
  const hardRise = Math.max(...hard.points.map((s) => s.vy));
  assert.ok(softRise < hardRise, 'a soft strike rises less');
  for (const v of [undefined, NaN, 2, -1]) {
    const { points } = burstFor('smoke', 60, v, 1);
    assert.ok(points.length > 0, `velocity ${v} draws nothing`);
  }
});

test('the strike light follows the effect and the velocity', () => {
  assert.equal(lightPeak('off', 1), 0);
  for (const effect of EFFECTS) {
    assert.ok(lightPeak(effect, 1) > 0);
    assert.ok(lightPeak(effect, 0) < lightPeak(effect, 1), 'a soft strike lights less');
    assert.ok(Number.isFinite(lightPeak(effect, NaN)));
  }
});

test('emitBurst replays burstFor with the same seed and reuses scratch objects', () => {
  for (const effect of EFFECTS) {
    const expected = burstFor(effect, 60, 0.85, 7);
    const points = [];
    const glows = [];
    const pointRefs = new Set();
    const glowRefs = new Set();
    emitBurst(
      effect, 60, 0.85, 7,
      (p) => { pointRefs.add(p); points.push({ ...p }); },
      (g) => { glowRefs.add(g); glows.push({ ...g }); },
    );
    assert.deepEqual({ points, glows }, expected, `${effect} emitBurst disagrees with burstFor`);
    assert.equal(pointRefs.size, 1, `${effect} emitBurst allocated more than one point descriptor`);
    assert.equal(glowRefs.size, 1, `${effect} emitBurst allocated more than one glow descriptor`);
  }
  let called = 0;
  emitBurst('off', 60, 1, 1, () => called++, () => called++);
  assert.equal(called, 0, 'off must emit no particles');
});

// --- The draw pools, with a real scene -------------------------------------

const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
camera.updateProjectionMatrix();
const step = (fx, seconds) => {
  for (let t = 0; t < seconds; t += 1 / 60) fx.update(1 / 60, camera);
};

// JS reference implementation of src/fx.js VERT shader maths so tests can
// verify that the written birth attributes produce the exact visual curves.
function evalVert(attrs, slot, uTime, uMainColor) {
  const i3 = slot * 3;
  const i4 = slot * 4;
  const pos = attrs.aPosition.array;
  const vd = attrs.aVelDrag.array;
  const tl = attrs.aTimeLife.array;
  const sh = attrs.aShape.array;
  const tc = attrs.aToneCurve.array;
  const wn = attrs.aWander.array;

  const spawnTime = tl[i4];
  const life = tl[i4 + 1];
  const delay = tl[i4 + 2];
  const baseAlpha = tl[i4 + 3];
  const age = uTime - spawnTime - delay;
  if (age < 0 || age >= life) return { dead: true, age };

  const t = age / life;
  const drag = vd[i4 + 3];
  const disp = drag > 1e-6 ? (1 - Math.exp(-drag * age)) / drag : age;
  const sway = wn[i4] !== 0
    ? wn[i4] * Math.sin(2 * Math.PI * wn[i4 + 1] * age + wn[i4 + 2])
    : 0;
  const x = pos[i3] + vd[i4] * disp + sway;
  const y = pos[i3 + 1] + vd[i4 + 1] * disp;
  const z = pos[i3 + 2] + vd[i4 + 2] * disp;
  const size = sh[i4] * (1 + (sh[i4 + 1] - 1) * t);
  const angle = sh[i4 + 2] + sh[i4 + 3] * age;
  const ar = tc[i4 + 2];
  let alpha = t < ar ? t / ar : 1 - (t - ar) / (1 - ar);
  alpha *= baseAlpha;
  if (tc[i4 + 3] > 0) {
    alpha *= 0.3 + 0.7 * Math.abs(Math.sin(Math.PI * tc[i4 + 3] * age + wn[i4 + 3]));
  }
  const tone = tc[i4] + (tc[i4 + 1] - tc[i4]) * t;
  const r = uMainColor.r + (1 - uMainColor.r) * tone;
  const g = uMainColor.g + (1 - uMainColor.g) * tone;
  const b = uMainColor.b + (1 - uMainColor.b) * tone;
  return { dead: false, age, t, disp, sway, x, y, z, size, angle, alpha, tone, r, g, b };
}

test('a strike writes birth attributes above its key and lights the pool', () => {
  const scene = new THREE.Scene();
  const fx = new KeyFx(scene);
  assert.equal(scene.children.filter((o) => o.isPointLight).length, LIGHT_COUNT);
  assert.equal(fx.effect, 'off');
  assert.equal(fx.state().visible, false, 'the page opens with no effect');

  fx.burst(60, 0.9);
  assert.equal(fx.state().points, 0, 'no effect draws nothing');

  fx.setEffect('fire');
  assert.equal(fx.state().visible, true);
  assert.equal(fx.colour, FX_COLOURS.fire);

  // Advance the clock before bursting so spawnTime matches a non-zero uTime.
  step(fx, 0.25);
  const u = fx.systems.fire.uniforms;
  assert.ok(u.uTime && u.uTime.value > 0, 'uTime uniform must exist and advance');
  assert.ok(u.uMainColor && u.uMainColor.value.isColor, 'uMainColor uniform must exist');
  assert.equal(u.uMainColor.value.getHexString(), FX_COLOURS.fire.slice(1));
  const spawnClock = u.uTime.value;

  fx.burst(60, 0.9);
  const spawned = fx.state().points;
  assert.ok(spawned > 0, 'fire draws no points');
  step(fx, 0.1);
  assert.ok(u.uTime.value > spawnClock, 'uTime must advance on update');
  const s = fx.state();
  assert.ok(s.points > 0, 'fire points died too early');
  assert.equal(s.glows, 1, 'fire pools one glow on the key top');
  const lit = fx.lights.filter((l) => l.intensity > 0);
  assert.equal(lit.length, 1, 'a strike lights one light');
  assert.equal(lit[0].position.x, keyX(60));
  assert.equal(lit[0].position.y, LIGHT_HEIGHT);
  assert.equal(lit[0].position.z, keyStrikeZ(60));
  assert.equal(lit[0].color.getHexString(), FX_COLOURS.fire.slice(1), 'the light takes the main colour');

  // All six write-once instanced birth attributes exist and instanceCount covers the ring.
  const geo = fx.points.geometry;
  assert.equal(geo.instanceCount, MAX_POINTS, 'instanceCount must cover the full ring cap');
  assert.equal(geo.attributes.position.count, 4, 'unit quad keeps 4 corner vertices');
  const expectedSizes = { aPosition: 3, aVelDrag: 4, aTimeLife: 4, aShape: 4, aToneCurve: 4, aWander: 4 };
  for (const [name, itemSize] of Object.entries(expectedSizes)) {
    const attr = geo.attributes[name];
    assert.ok(attr, `missing birth attribute ${name}`);
    assert.equal(attr.isInstancedBufferAttribute, true, `${name} must be an InstancedBufferAttribute`);
    assert.equal(attr.itemSize, itemSize);
    assert.equal(attr.count, MAX_POINTS);
    assert.equal(attr.usage, THREE.DynamicDrawUsage);
    assert.ok(attr.updateRanges.length >= 1, `${name} must record a partial update range`);
    assert.equal(attr.updateRanges[0].start, 0);
    assert.equal(attr.updateRanges[0].count, spawned * itemSize);
  }

  // Every written birth slot sits over its key, stamps spawnClock, and carries a valid life.
  const pos = geo.attributes.aPosition.array;
  const tl = geo.attributes.aTimeLife.array;
  const vd = geo.attributes.aVelDrag.array;
  const [minLife, maxLife] = FX_PARAMS.fire.life;
  for (let i = 0; i < spawned; i++) {
    assert.ok(Math.abs(pos[i * 3] - keyX(60)) <= 0.2, `point ${i} birth x is off the key`);
    assert.ok(pos[i * 3 + 1] > keyTopY(60), `point ${i} birth y is inside the key`);
    assert.ok(Math.abs(pos[i * 3 + 2] - keyFxZ()) <= 0.2, `point ${i} birth z is off the top edge`);
    assert.ok(Math.abs(tl[i * 4] - spawnClock) < 1e-6, `point ${i} spawnTime disagrees with clock`);
    assert.ok(tl[i * 4 + 1] >= minLife - 1e-6 && tl[i * 4 + 1] <= maxLife + 1e-6, `point ${i} life out of range`);
    assert.equal(tl[i * 4 + 2], 0, `point ${i} delay should be 0`);
    assert.ok(Math.abs(tl[i * 4 + 3] - FX_PARAMS.fire.alpha) < 1e-6);
    assert.ok(vd[i * 4 + 1] > 0, `point ${i} must rise`);
    assert.ok(Math.abs(vd[i * 4 + 3] - FX_PARAMS.fire.drag) < 1e-6);
  }
});

test('VERT analytic maths match growth, drag, alpha rise-then-fall, cooling, wander and blink', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');
  fx.burst(60, 1);
  const attrs = fx.points.geometry.attributes;
  const uMain = fx.systems.fire.uniforms.uMainColor.value;
  const spawnTime = attrs.aTimeLife.array[0];
  const life = attrs.aTimeLife.array[1];
  const drag = attrs.aVelDrag.array[3];
  const vy = attrs.aVelDrag.array[1];
  const yBirth = attrs.aPosition.array[1];
  const ar = attrs.aToneCurve.array[2];

  // Discarded before birth and at/after death.
  assert.equal(evalVert(attrs, 0, spawnTime - 0.01, uMain).dead, true);
  assert.equal(evalVert(attrs, 0, spawnTime + life, uMain).dead, true);

  // Sample during rise (before alphaRise), near peak, and during fall (after alphaRise).
  const early = evalVert(attrs, 0, spawnTime + life * ar * 0.25, uMain);
  const peak = evalVert(attrs, 0, spawnTime + life * ar, uMain);
  const late = evalVert(attrs, 0, spawnTime + life * 0.85, uMain);
  assert.equal(early.dead, false);
  assert.equal(peak.dead, false);
  assert.equal(late.dead, false);

  // Analytic drag integral: disp = (1 - exp(-drag * age)) / drag.
  const expectedDisp = (1 - Math.exp(-drag * peak.age)) / drag;
  assert.ok(Math.abs(peak.disp - expectedDisp) < 1e-9);
  assert.ok(Math.abs(peak.y - (yBirth + vy * expectedDisp)) < 1e-9);
  assert.ok(peak.y > early.y && late.y > peak.y, 'a sprite rises over its life');

  // Growth and alpha spline: grows monotonically, alpha rises to peak then falls.
  assert.ok(peak.size > early.size && late.size > peak.size, 'a sprite grows as it rises');
  assert.ok(peak.alpha > early.alpha, 'alpha rises to its peak first');
  assert.ok(late.alpha < peak.alpha, 'alpha falls after alphaRise');

  // Fire cools toward uMainColor (tone decreases toward 0).
  assert.ok(late.tone < early.tone, 'fire cools toward the main colour');

  // Zero-drag analytic limit: disp === age.
  attrs.aVelDrag.array[3] = 0;
  const zeroDrag = evalVert(attrs, 0, spawnTime + 0.1, uMain);
  assert.ok(Math.abs(zeroDrag.disp - 0.1) < 1e-9, 'drag == 0 must reduce to disp == age');

  // Sparkle adds sideways wander on x only and modulates alpha with blink.
  fx.setEffect('sparkle');
  fx.burst(60, 1);
  const sAttrs = fx.points.geometry.attributes;
  const sMain = fx.systems.sparkle.uniforms.uMainColor.value;
  const sp = evalVert(sAttrs, 0, sAttrs.aTimeLife.array[0] + 0.3, sMain);
  assert.equal(sp.dead, false);
  assert.ok(sAttrs.aWander.array[0] > 0, 'sparkle carries wanderAmp');
  assert.ok(sAttrs.aToneCurve.array[3] > 0, 'sparkle carries blinkFreq');
  const noBlinkAlpha = (sp.t < sAttrs.aToneCurve.array[2]
    ? sp.t / sAttrs.aToneCurve.array[2]
    : 1 - (sp.t - sAttrs.aToneCurve.array[2]) / (1 - sAttrs.aToneCurve.array[2])) * sAttrs.aTimeLife.array[3];
  assert.ok(sp.alpha <= noBlinkAlpha + 1e-9 && sp.alpha >= noBlinkAlpha * 0.3 - 1e-9,
    'sparkle blink must stay in [0.3, 1.0] of the envelope');

  // Fire lives at most 0.9 s; by 1.2 s the pool is empty.
  fx.setEffect('fire');
  fx.burst(60, 1);
  step(fx, 1.2);
  assert.equal(fx.state().points, 0, 'a sprite outlives its lifetime');
});

test('a glow lies flat on the key, spreads over its neighbours, and fades', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');
  fx.burst(60, 1);
  step(fx, 0.05);
  assert.equal(fx.state().glows, 1);
  const m = new THREE.Matrix4();
  fx.glows.getMatrixAt(0, m);
  const pos = new THREE.Vector3().setFromMatrixPosition(m);
  assert.ok(Math.abs(pos.y - keyTopY(60) - 0.02) < 1e-6, 'a glow lies on the key top');
  // The instance matrix stores floats, so compare with a small tolerance.
  assert.ok(Math.abs(pos.x - keyX(60)) < 1e-4);
  assert.ok(Math.abs(pos.z - keyFxZ()) < 1e-4);
  const scale = new THREE.Vector3().setFromMatrixScale(m);
  const before = scale.x;
  const alphaBefore = fx.glows.geometry.attributes.instanceAlpha.array[0];
  step(fx, 0.4);
  fx.glows.getMatrixAt(0, m);
  scale.setFromMatrixScale(m);
  assert.ok(scale.x > before, 'a glow spreads');
  // The glow covers more than the struck key: its radius passes one key width.
  assert.ok(scale.x / 2 > 1, 'a glow must reach the neighbouring keys');
  const alphaAfter = fx.glows.geometry.attributes.instanceAlpha.array[0];
  assert.ok(alphaAfter < alphaBefore, 'a glow fades');
  // The glow draws under the points, and over the keys.
  assert.ok(fx.glows.renderOrder < fx.points.renderOrder);
  assert.equal(fx.glows.material.depthTest, false);
  assert.equal(fx.points.material.depthTest, false);
  step(fx, 2);
  assert.equal(fx.state().glows, 0, 'a glow outlives its lifetime');
  assert.equal(fx._glow.freeCount, MAX_GLOWS, 'the glow pool lost a slot');
});

test('every particle dies on time and the pool takes the next strike', () => {
  const fx = new KeyFx(new THREE.Scene());
  for (const effect of EFFECTS) {
    fx.setEffect(effect);
    for (let k = 0; k < 12; k++) fx.burst(48 + k, 1);
    const total = fx.state().points;
    assert.ok(total > 0 && total <= MAX_POINTS);

    // Inspect each written slot's end time (spawnTime + delay + life) and step
    // to a midpoint where some slots have expired and others are still live.
    const tl = fx.points.geometry.attributes.aTimeLife.array;
    const ends = [];
    for (let i = 0; i < total; i++) ends.push(tl[i * 4] + tl[i * 4 + 2] + tl[i * 4 + 1]);
    const minEnd = Math.min(...ends);
    const maxEnd = Math.max(...ends);
    assert.ok(maxEnd > minEnd, `${effect} particles must span a range of lifetimes`);

    const midTarget = (minEnd + maxEnd) * 0.5;
    while (fx.systems[effect].uniforms.uTime.value < midTarget) fx.update(1 / 60, camera);
    const now = fx.systems[effect].uniforms.uTime.value;
    const expectedLive = ends.filter((end) => end > now).length;
    assert.ok(expectedLive > 0 && expectedLive < total, `${effect} midpoint should be partially expired`);
    assert.equal(fx.state().points, expectedLive,
      `${effect} live count must drop for expired slots and keep live slots`);

    step(fx, 3);
    const s = fx.state();
    assert.equal(s.points, 0, `${effect} points outlive their lifetime`);
    assert.equal(s.glows, 0, `${effect} glows outlive their lifetime`);
    assert.deepEqual(s.lights, s.lights.map(() => 0), `${effect} lights never fade`);
    // The pool is whole again: every slot is free for the next strike.
    assert.equal(fx.systems[effect].ring.freeCount, MAX_POINTS, `${effect} lost part of its point pool`);
    assert.equal(fx._glow.freeCount, MAX_GLOWS, `${effect} lost part of its glow pool`);
  }
});

test('ring buffer wraps around when bursts exceed MAX_POINTS and caps live count', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');
  const ring = fx.systems.fire.ring;
  let totalSpawned = 0;
  for (let k = 0; k < 40; k++) {
    const midi = 21 + (k % 88);
    const seed = fx._seed;
    totalSpawned += burstFor('fire', midi, 1, seed).points.length;
    fx.burst(midi, 1);
  }
  assert.ok(totalSpawned > MAX_POINTS, 'test must overflow the ring buffer');
  assert.equal(ring.cursor, totalSpawned % MAX_POINTS, 'ring cursor must wrap modulo MAX_POINTS');
  assert.equal(fx.state().points, MAX_POINTS, 'live point count must cap at MAX_POINTS');
  step(fx, 0.05);
  assert.equal(fx.state().points, MAX_POINTS, 'live points stay capped at MAX_POINTS while fresh');
  assert.ok(fx.state().glows <= MAX_GLOWS);

  // Verify partial upload splits into two ranges when a single burst wraps across MAX_POINTS.
  const aTimeLife = fx.points.geometry.attributes.aTimeLife;
  aTimeLife.clearUpdateRanges();
  ring.cursor = MAX_POINTS - 3;
  fx.burst(60, 1);
  assert.equal(aTimeLife.updateRanges.length, 2, 'a wrapping burst must emit two update ranges');
  assert.equal(aTimeLife.updateRanges[0].start, (MAX_POINTS - 3) * 4);
  assert.equal(aTimeLife.updateRanges[0].count, 3 * 4);
  assert.equal(aTimeLife.updateRanges[1].start, 0);
  assert.ok(aTimeLife.updateRanges[1].count > 0);

  step(fx, 2);
  assert.equal(fx.state().points, 0, 'wrapped slots must still expire cleanly');
  assert.equal(ring.freeCount, MAX_POINTS);
  assert.equal(fx._glow.freeCount, MAX_GLOWS);
});

test('a colour change reaches uMainColor, the shaded particles, and the light', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('sparkle');
  assert.equal(fx.setColour('#00ffaa'), true);
  assert.equal(fx.colour, '#00ffaa');
  const uMain = fx.systems.sparkle.uniforms.uMainColor.value;
  assert.equal(uMain.getHexString(), '00ffaa', 'uMainColor must follow setColour');
  fx.burst(72, 1);
  const light = fx.lights.find((l) => l.intensity > 0);
  assert.equal(light.color.getHexString(), '00ffaa');
  step(fx, 0.2);
  const sample = evalVert(fx.points.geometry.attributes, 0, fx.systems.sparkle.uniforms.uTime.value, uMain);
  assert.equal(sample.dead, false);
  // A sparkle stays near the main colour with a little white in it.
  assert.ok(sample.g > sample.r && sample.g > sample.b, 'the point colour is not the chosen green');
  assert.equal(fx.setColour('not a colour'), false);
  assert.equal(fx.colour, '#00ffaa', 'a bad colour changes nothing');
  assert.equal(uMain.getHexString(), '00ffaa', 'a bad colour must not change uMainColor');
});

test('instanced sprites use sizeAttenuation and update() does not touch WebGL getContext()', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');
  fx.burst(60, 1);
  // A stand-in WebGPU-style renderer with no WebGL getContext().
  let getContextCalled = false;
  const renderer = {
    getDrawingBufferSize: (v) => v.set(1920, 1080),
    getContext: () => { getContextCalled = true; throw new Error('WebGPURenderer has no WebGL context'); },
  };
  fx.update(1 / 60, camera, renderer);
  assert.equal(getContextCalled, false, 'update() must not call renderer.getContext()');
  const mat = fx.points.material;
  assert.ok(mat instanceof SpriteNodeMaterial, 'particle material must be a SpriteNodeMaterial');
  assert.equal(mat.sizeAttenuation, true, 'sprite size attenuation handles world-to-pixel sizing');
  assert.equal(mat.transparent, true);
  assert.equal(mat.depthTest, false);
  assert.equal(mat.depthWrite, false);
  assert.equal(mat.blending, THREE.NormalBlending);
  assert.ok(fx.glows.material instanceof MeshBasicNodeMaterial, 'glow material must be a MeshBasicNodeMaterial');
  const u = fx.systems.fire.uniforms;
  assert.ok(u.uTime.value > 0, 'uTime must advance on update');

  // Compile both TSL node materials to WGSL to confirm valid shader graphs.
  const wgslRenderer = new WebGPURenderer({
    canvas: { width: 1, height: 1, style: {}, addEventListener() {}, removeEventListener() {} },
  });
  wgslRenderer._bindings = { getSharedBindGroup: (g) => g };
  wgslRenderer.hasFeature = () => true;
  const compile = (mesh) => {
    const builder = new WGSLNodeBuilder(mesh, wgslRenderer);
    builder.camera = camera;
    builder.scene = new THREE.Scene();
    builder.build();
    return { vertex: builder.vertexShader, fragment: builder.fragmentShader };
  };
  const spriteWgsl = compile(fx.points);
  assert.ok(spriteWgsl.vertex.includes('aPosition'), 'sprite WGSL reads aPosition');
  assert.ok(spriteWgsl.vertex.includes('uTime'), 'sprite WGSL reads uTime');
  assert.ok(spriteWgsl.vertex.includes('uMainColor'), 'sprite WGSL reads uMainColor');
  assert.ok(spriteWgsl.fragment.includes('uMap'), 'sprite WGSL samples uMap');
  const glowWgsl = compile(fx.glows);
  assert.ok(glowWgsl.vertex.includes('instanceTint'), 'glow WGSL reads instanceTint');
  assert.ok(glowWgsl.vertex.includes('instanceAlpha'), 'glow WGSL reads instanceAlpha');
  assert.ok(glowWgsl.fragment.includes('uSoft'), 'glow WGSL reads uSoft');
});

test('switching effects clears the pool of the effect left behind', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');
  fx.burst(60, 1);
  step(fx, 0.1);
  assert.ok(fx.state().points > 0);
  fx.setEffect('smoke');
  assert.equal(fx.state().points, 0, 'a switch must not carry fire into smoke');
  assert.equal(fx.systems.fire.ring.freeCount, MAX_POINTS, 'the fire pool must be whole again');
  assert.equal(fx.systems.fire.ring.cursor, 0, 'the fire ring cursor must reset on clear');
  assert.equal(fx.systems.fire.geometry.attributes.aTimeLife.array[1], 0,
    'clearing a ring must zero life so the shader clips every slot');
  assert.equal(fx.points, fx.systems.smoke.points, 'the active system follows the effect');
});

test('off hides every particle and darkens every light', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');
  fx.burst(60, 1);
  step(fx, 0.05);
  assert.ok(fx.state().lights.some((v) => v > 0));
  fx.setEffect('off');
  assert.equal(fx.state().visible, false);
  assert.deepEqual(fx.state().lights, [0, 0, 0, 0]);
  fx.burst(61, 1);
  step(fx, 0.05);
  assert.equal(fx.state().points, 0, 'off must not draw');
  assert.equal(fx.state().glows, 0, 'off must keep no glow from the last effect');
  fx.setEffect('nope');
  assert.equal(fx.effect, 'off');
});

test('burst(), setEffect() and update() avoid hot-path object/array helper allocations', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');

  const counts = {
    assign: 0, values: 0, keys: 0, entries: 0,
    from: 0, map: 0, filter: 0, slice: 0,
  };
  const orig = {
    assign: Object.assign,
    values: Object.values,
    keys: Object.keys,
    entries: Object.entries,
    from: Array.from,
    map: Array.prototype.map,
    filter: Array.prototype.filter,
    slice: Array.prototype.slice,
  };

  Object.assign = (...a) => { counts.assign++; return orig.assign(...a); };
  Object.values = (...a) => { counts.values++; return orig.values(...a); };
  Object.keys = (...a) => { counts.keys++; return orig.keys(...a); };
  Object.entries = (...a) => { counts.entries++; return orig.entries(...a); };
  Array.from = (...a) => { counts.from++; return orig.from(...a); };
  Array.prototype.map = function map(...a) { counts.map++; return orig.map.apply(this, a); };
  Array.prototype.filter = function filter(...a) { counts.filter++; return orig.filter.apply(this, a); };
  Array.prototype.slice = function slice(...a) { counts.slice++; return orig.slice.apply(this, a); };

  try {
    for (let i = 0; i < 30; i++) fx.burst(48 + (i % 24), 0.8);
    for (let i = 0; i < 10; i++) fx.update(1 / 60, camera);
    fx.setEffect('smoke');
    for (let i = 0; i < 10; i++) fx.burst(60 + (i % 12), 0.9);
    fx.setEffect('sparkle');
    fx.setEffect('off');
  } finally {
    Object.assign = orig.assign;
    Object.values = orig.values;
    Object.keys = orig.keys;
    Object.entries = orig.entries;
    Array.from = orig.from;
    Array.prototype.map = orig.map;
    Array.prototype.filter = orig.filter;
    Array.prototype.slice = orig.slice;
  }

  assert.deepEqual(counts, {
    assign: 0, values: 0, keys: 0, entries: 0,
    from: 0, map: 0, filter: 0, slice: 0,
  }, `unexpected hot-path helper allocations: ${JSON.stringify(counts)}`);
});
