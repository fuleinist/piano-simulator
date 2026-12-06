// Key FX tests: the particle lists of a strike and the draw pools. Run: node --test tests/fx.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  FX_ORDER, FX_NAMES, FX_COLOURS, FX_PARAMS, MAX_SPRITES, MAX_RINGS, MAX_GLOWS, LIGHT_COUNT, LIGHT_HEIGHT,
  nextFx, normaliseHex, strikePoint, fxPoint, lightPeak, burstFor, FxSettings,
} from '../src/fxpolicy.js';
import { KeyFx } from '../src/fx.js';
import { keyX, keyTopY, keyStrikeZ, keyFxZ } from '../src/layout.js';

const EFFECTS = FX_ORDER.filter((id) => id !== 'off');

test('the effect cycle runs off, fire, ripple, firefly and back to off', () => {
  assert.deepEqual(FX_ORDER, ['off', 'fire', 'ripple', 'firefly']);
  let id = 'off';
  const walk = [];
  for (let i = 0; i < 4; i++) { id = nextFx(id); walk.push(id); }
  assert.deepEqual(walk, ['fire', 'ripple', 'firefly', 'off']);
  // Every effect has a button name, a main colour, and a particle table.
  for (const id of FX_ORDER) {
    assert.match(FX_NAMES[id], /\S/);
    if (id === 'off') continue;
    assert.match(FX_COLOURS[id], /^#[0-9a-f]{6}$/);
    assert.ok(FX_PARAMS[id], `${id} has no parameters`);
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
  assert.equal(s.setEffect('ripple'), 'ripple');
  assert.equal(s.colour, FX_COLOURS.ripple, 'an effect opens on its own default colour');
  assert.equal(s.setColour('#00ff00'), true);
  assert.equal(s.setColour('nope'), false, 'a bad colour changes nothing');
  assert.equal(s.colour, '#00ff00');
  s.setEffect('fire');
  assert.equal(s.colour, FX_COLOURS.fire, 'another effect keeps its own colour');
  s.setEffect('ripple');
  assert.equal(s.colour, '#00ff00', 'a return brings the chosen colour back');
  assert.equal(s.setEffect('sparkle'), 'off', 'an unknown effect selects off');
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
    const { sprites, rings, glows } = burstFor(effect, 60, 0.9, 3);
    for (const p of [...sprites, ...rings, ...glows]) {
      assert.ok(Math.abs(p.z - keyFxZ()) <= 0.2, `${effect} starts away from the top edge`);
    }
  }
});

test('every effect breaks into a bounded set of finite particles', () => {
  for (const effect of EFFECTS) {
    const { sprites, rings, glows } = burstFor(effect, 60, 0.9, 3);
    assert.ok(sprites.length >= FX_PARAMS[effect].sparks[0] * 0.7, `${effect} draws no sprites`);
    assert.ok(sprites.length <= FX_PARAMS[effect].sparks[1], `${effect} draws too many sprites`);
    assert.ok(sprites.length <= MAX_SPRITES && rings.length <= MAX_RINGS && glows.length <= MAX_GLOWS);
    assert.equal(glows.length, 1, `${effect} draws no glow on the key top`);
    for (const p of [...sprites, ...rings, ...glows]) {
      for (const k of ['x', 'y', 'z', 'life']) assert.ok(Number.isFinite(p[k]), `${effect} ${k} is not finite`);
      assert.ok(p.life > 0, `${effect} life must be positive`);
      assert.ok(p.delay >= 0);
    }
    for (const s of sprites) {
      assert.ok(s.vy > 0, `${effect} sprites must rise from the key`);
      assert.ok(s.size0 > 0 && s.size1 > 0);
      assert.ok(s.tone0 >= 0 && s.tone0 <= 1 && s.tone1 >= 0 && s.tone1 <= 1);
      assert.ok(Math.abs(s.x - keyX(60)) <= 0.2, `${effect} sprite starts off its key`);
    }
  }
  assert.equal(burstFor('off', 60).sprites.length, 0);
  assert.equal(burstFor('off', 60).rings.length, 0);
  assert.equal(burstFor('off', 60).glows.length, 0);
});

test('fire cools to the main colour, a ripple is three rings, fireflies pulse', () => {
  const fire = burstFor('fire', 60, 1, 1);
  assert.equal(fire.rings.length, 1, 'fire carries one flash ring');
  // Fire cools towards the main colour, and never starts at pure white,
  // because a white particle does not show on a white key.
  for (const s of fire.sprites) {
    assert.ok(s.tone0 > s.tone1, 'fire must cool');
    assert.ok(s.tone0 < 1, 'fire must not start white');
  }
  for (const s of fire.sprites) assert.equal(s.tone1, 0, 'fire ends on the main colour');

  const ripple = burstFor('ripple', 60, 1, 1);
  assert.equal(ripple.rings.length, FX_PARAMS.ripple.rings);
  const delays = ripple.rings.map((r) => r.delay);
  assert.deepEqual(delays, [...delays].sort(), 'ripple rings open in order');
  assert.ok(delays[delays.length - 1] > 0, 'the rings do not all open at once');
  for (const r of ripple.rings) assert.ok(r.r1 > r.r0, 'a ripple opens outward');

  const fly = burstFor('firefly', 60, 1, 1);
  assert.equal(fly.rings.length, 0);
  for (const s of fly.sprites) {
    assert.ok(s.blinkFreq > 0, 'a firefly pulses');
    assert.ok(s.wanderAmp > 0, 'a firefly wanders');
    assert.ok(s.life > FX_PARAMS.fire.life[1], 'a firefly outlives a spark');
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
  assert.ok(soft.sprites.length < hard.sprites.length, 'a soft strike draws fewer sparks');
  const softRise = Math.max(...soft.sprites.map((s) => s.vy));
  const hardRise = Math.max(...hard.sprites.map((s) => s.vy));
  assert.ok(softRise < hardRise, 'a soft strike rises less');
  for (const v of [undefined, NaN, 2, -1]) {
    const { sprites } = burstFor('ripple', 60, v, 1);
    assert.ok(sprites.length > 0, `velocity ${v} draws nothing`);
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
  assert.equal(fx.state().sprites, 0, 'no effect draws nothing');

  fx.setEffect('fire');
  assert.equal(fx.state().visible, true);
  assert.equal(fx.colour, FX_COLOURS.fire);
  fx.burst(60, 0.9);
  step(fx, 0.1);
  const s = fx.state();
  assert.ok(s.sprites > 0, 'fire draws no sprites');
  assert.ok(s.rings === 1, 'fire draws one flash ring');
  assert.equal(s.glows, 1, 'fire pools one glow on the key top');
  const lit = fx.lights.filter((l) => l.intensity > 0);
  assert.equal(lit.length, 1, 'a strike lights one light');
  assert.equal(lit[0].position.x, keyX(60));
  assert.equal(lit[0].position.y, LIGHT_HEIGHT);
  assert.equal(lit[0].position.z, keyStrikeZ(60));
  assert.equal(lit[0].color.getHexString(), FX_COLOURS.fire.slice(1), 'the light takes the main colour');

  // Every sprite sits over its key and above the key top.
  const m = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  for (let i = 0; i < fx.sprites.count; i++) {
    fx.sprites.getMatrixAt(i, m);
    pos.setFromMatrixPosition(m);
    assert.ok(Math.abs(pos.x - keyX(60)) < 0.6, `sprite ${i} at x ${pos.x} is off the key`);
    assert.ok(pos.y > keyTopY(60), `sprite ${i} at y ${pos.y} is inside the key`);
  }
});

test('a ripple lies flat on the key and opens outward', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('ripple');
  fx.burst(48, 1);
  step(fx, 0.05);
  assert.equal(fx.state().rings, 1, 'the first ring opens at once');
  step(fx, 0.3);
  assert.ok(fx.state().rings >= 2, 'the later rings follow');
  const m = new THREE.Matrix4();
  const scale = new THREE.Vector3();
  fx.rings.getMatrixAt(0, m);
  const pos = new THREE.Vector3().setFromMatrixPosition(m);
  assert.ok(Math.abs(pos.y - keyTopY(48) - 0.03) < 1e-6, 'a ring lies on the key top');
  scale.setFromMatrixScale(m);
  const before = scale.x;
  step(fx, 0.3);
  fx.rings.getMatrixAt(0, m);
  scale.setFromMatrixScale(m);
  assert.ok(scale.x > before, 'a ring grows');
});

test('a glow lies flat on the key, spreads over its neighbours, and fades', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('ripple');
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
  // The glow draws under the rings and the sprites, and over the keys.
  assert.ok(fx.glows.renderOrder < fx.rings.renderOrder);
  assert.ok(fx.rings.renderOrder < fx.sprites.renderOrder);
  assert.equal(fx.glows.material.depthTest, false);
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
    assert.ok(fx.state().sprites > 0 && fx.state().sprites <= MAX_SPRITES);
    step(fx, 3);
    const s = fx.state();
    assert.equal(s.sprites, 0, `${effect} sprites outlive their lifetime`);
    assert.equal(s.rings, 0, `${effect} rings outlive their lifetime`);
    assert.equal(s.glows, 0, `${effect} glows outlive their lifetime`);
    assert.deepEqual(s.lights, s.lights.map(() => 0), `${effect} lights never fade`);
    // The pool is whole again: every slot is free for the next strike.
    assert.equal(fx._free.length, MAX_SPRITES, `${effect} lost part of its sprite pool`);
    assert.equal(fx._ringFree.length, MAX_RINGS, `${effect} lost part of its ring pool`);
    assert.equal(fx._glowFree.length, MAX_GLOWS, `${effect} lost part of its glow pool`);
  }
});

test('a burst that outgrows the pool draws fewer particles and never throws', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('fire');
  for (let k = 0; k < 200; k++) fx.burst(21 + (k % 88), 1);
  step(fx, 0.05);
  assert.equal(fx.state().sprites, MAX_SPRITES, 'the pool fills to its size');
  assert.ok(fx.state().rings <= MAX_RINGS);
});

test('a colour change reaches the particles and the light', () => {
  const fx = new KeyFx(new THREE.Scene());
  fx.setEffect('firefly');
  assert.equal(fx.setColour('#00ffaa'), true);
  assert.equal(fx.colour, '#00ffaa');
  fx.burst(72, 1);
  const light = fx.lights.find((l) => l.intensity > 0);
  assert.equal(light.color.getHexString(), '00ffaa');
  step(fx, 0.2);
  const c = new THREE.Color();
  fx.sprites.getColorAt(0, c);
  // A firefly stays near the main colour with a little white in it.
  assert.ok(c.g > c.r && c.g > c.b, `sprite colour ${c.getHexString()} is not the chosen green`);
  assert.equal(fx.setColour('not a colour'), false);
  assert.equal(fx.colour, '#00ffaa', 'a bad colour changes nothing');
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
  assert.equal(fx.state().sprites, 0, 'off must not draw');
  assert.equal(fx.state().rings, 0, 'off must keep no ring from the last effect');
  assert.equal(fx.state().glows, 0, 'off must keep no glow from the last effect');
  fx.setEffect('nope');
  assert.equal(fx.effect, 'off');
});
