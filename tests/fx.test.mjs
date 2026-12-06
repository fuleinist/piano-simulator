// Key FX tests: the particle lists of a strike and the draw pools. Run: node --test tests/fx.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  FX_ORDER, FX_NAMES, FX_COLOURS, FX_PARAMS, MAX_POINTS, MAX_GLOWS, LIGHT_COUNT, LIGHT_HEIGHT,
  nextFx, normaliseHex, strikePoint, fxPoint, lightPeak, burstFor, FxSettings,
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

// --- The draw pools, with a real scene -------------------------------------

const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
camera.updateProjectionMatrix();
const step = (fx, seconds) => {
  for (let t = 0; t < seconds; t += 1 / 60) fx.update(1 / 60, camera);
};

test('a strike draws particles above its key and lights the pool', () => {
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
  fx.burst(60, 0.9);
  step(fx, 0.1);
  const s = fx.state();
  assert.ok(s.points > 0, 'fire draws no points');
  assert.equal(s.glows, 1, 'fire pools one glow on the key top');
  const lit = fx.lights.filter((l) => l.intensity > 0);
  assert.equal(lit.length, 1, 'a strike lights one light');
  assert.equal(lit[0].position.x, keyX(60));
  assert.equal(lit[0].position.y, LIGHT_HEIGHT);
  assert.equal(lit[0].position.z, keyStrikeZ(60));
  assert.equal(lit[0].color.getHexString(), FX_COLOURS.fire.slice(1), 'the light takes the main colour');

  // Every point sits over its key and above the key top.
  const geo = fx.points.geometry;
  const pos = geo.attributes.position.array;
  assert.equal(geo.drawRange.count, s.points);
  for (let i = 0; i < geo.drawRange.count; i++) {
    assert.ok(Math.abs(pos[i * 3] - keyX(60)) < 0.6, `point ${i} is off the key`);
    assert.ok(pos[i * 3 + 1] > keyTopY(60), `point ${i} is inside the key`);
  }
});

test('a point sprite grows over its life and its alpha rises then falls', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');
  fx.burst(60, 1);
  step(fx, 0.02);
  const geo = fx.points.geometry;
  const size0 = geo.attributes.size.array[0];
  const alpha0 = geo.attributes.aColor.array[3];
  step(fx, 0.1);
  const size1 = geo.attributes.size.array[0];
  const alpha1 = geo.attributes.aColor.array[3];
  assert.ok(size1 > size0, 'a sprite grows as it rises');
  assert.ok(alpha1 > alpha0, 'the alpha curve rises to its peak first');
  // Fire lives at most 0.9 s; by 1.2 s the pool is empty and the alpha is gone.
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
  assert.equal(fx._glowFree.length, MAX_GLOWS, 'the glow pool lost a slot');
});

test('every particle dies on time and the pool takes the next strike', () => {
  const fx = new KeyFx(new THREE.Scene());
  for (const effect of EFFECTS) {
    fx.setEffect(effect);
    for (let k = 0; k < 12; k++) fx.burst(48 + k, 1);
    step(fx, 0.1);
    assert.ok(fx.state().points > 0 && fx.state().points <= MAX_POINTS);
    step(fx, 3);
    const s = fx.state();
    assert.equal(s.points, 0, `${effect} points outlive their lifetime`);
    assert.equal(s.glows, 0, `${effect} glows outlive their lifetime`);
    assert.deepEqual(s.lights, s.lights.map(() => 0), `${effect} lights never fade`);
    // The pool is whole again: every slot is free for the next strike.
    assert.equal(fx.systems[effect].pool.freeCount, MAX_POINTS, `${effect} lost part of its point pool`);
    assert.equal(fx._glowFree.length, MAX_GLOWS, `${effect} lost part of its glow pool`);
  }
});

test('a burst that outgrows the pool draws fewer particles and never throws', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');
  for (let k = 0; k < 200; k++) fx.burst(21 + (k % 88), 1);
  step(fx, 0.05);
  assert.equal(fx.state().points, MAX_POINTS, 'the pool fills to its size');
  assert.ok(fx.state().glows <= MAX_GLOWS);
});

test('a colour change reaches the particles and the light', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('sparkle');
  assert.equal(fx.setColour('#00ffaa'), true);
  assert.equal(fx.colour, '#00ffaa');
  fx.burst(72, 1);
  const light = fx.lights.find((l) => l.intensity > 0);
  assert.equal(light.color.getHexString(), '00ffaa');
  step(fx, 0.2);
  const col = fx.points.geometry.attributes.aColor.array;
  // A sparkle stays near the main colour with a little white in it.
  assert.ok(col[1] > col[0] && col[1] > col[2], 'the point colour is not the chosen green');
  assert.equal(fx.setColour('not a colour'), false);
  assert.equal(fx.colour, '#00ffaa', 'a bad colour changes nothing');
});

test('the point size tracks the camera and the drawing buffer', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');
  fx.burst(60, 1);
  // A stand-in renderer: a 1080p drawing buffer and a 512 px point cap.
  const renderer = {
    getDrawingBufferSize: (v) => v.set(1920, 1080),
    getContext: () => ({ ALIASED_POINT_SIZE_RANGE: 0x846e, getParameter: () => [1, 512] }),
  };
  fx.update(1 / 60, camera, renderer);
  const u = fx.points.material.uniforms;
  const expected = 1080 * 0.5 * camera.projectionMatrix.elements[5];
  assert.ok(Math.abs(u.pointMultiplier.value - expected) < 1e-6, 'the multiplier must use the real camera');
  assert.equal(u.maxPoint.value, 512, 'the point size must respect the hardware cap');
  // A taller buffer scales the sprite up, so it keeps its world size.
  renderer.getDrawingBufferSize = (v) => v.set(1920, 2160);
  fx.update(1 / 60, camera, renderer);
  assert.ok(Math.abs(u.pointMultiplier.value - expected * 2) < 1e-6, 'the multiplier must track the buffer height');
});

test('switching effects clears the pool of the effect left behind', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');
  fx.burst(60, 1);
  step(fx, 0.1);
  assert.ok(fx.state().points > 0);
  fx.setEffect('smoke');
  assert.equal(fx.state().points, 0, 'a switch must not carry fire into smoke');
  assert.equal(fx.systems.fire.pool.freeCount, MAX_POINTS, 'the fire pool must be whole again');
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
